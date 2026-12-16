// Upstream: core/base.go (initDataDB, initAuxDB, DB, ConcurrentDB,
// NonconcurrentDB, AuxDB, AuxConcurrentDB, AuxNonconcurrentDB, TxInfo,
// IsTransactional, ClearBootstrap/ResetBootstrapState closing the
// databases, normalizeSQLLog) and core/db_tx.go (createTxApp)
//
// Databases is the database part of upstream's BaseApp. Modules receive it
// instead of reaching for global state; a transaction hands its callback a
// copy whose builders are the transaction (createTxApp).
//
// Upstream opens two connection pools per file: a concurrent one for reads
// (DefaultDataMaxOpenConns 120 / DefaultAuxMaxOpenConns 20 connections) and
// a nonconcurrent one with a single connection for writes. Here (D8) both
// builders of a file share one main-thread connection, which runs every
// write, every transaction and every synchronous resolver. With
// `readWorkers`, the concurrent builders' async resolvers (OneAsync,
// AllAsync, RowAsync, ColumnAsync) read on the read worker pool instead
// (read-pool.ts); in a transaction both builders are the transaction, so
// its reads stay on its connection. committedReads() gives the reads of
// upstream's root app inside a transaction (a separate read-only
// connection, opened on first use). QueryTimeout (--queryTimeout) is the
// deadline ModelQuery and AuxModelQuery give their queries (db.ts).

import type { Webhooks } from "@/webhooks/delivery";
import { join } from "node:path";

import { defaultDBConnect, openReadOnly } from "@/db/connect";
import type { DBConnectFunc } from "@/db/connect";
import type { Builder } from "@/db/dbx/builder";
import { Errors, newFromDB } from "@/db/dbx/db";
import type { DB } from "@/db/dbx/db";
import type { Tx } from "@/db/dbx/tx";
import { DualDBBuilder } from "@/db/dual-builder";
import { ReadPool } from "@/db/read-pool";
import { defaultAsyncSleep, defaultNow, defaultSleep } from "@/db/retry";
import type { AsyncSleepFunc, NowFunc, SleepFunc } from "@/db/retry";
import { TxAppInfo } from "@/db/tx";

export const dataDBFilename = "data.db";
export const auxDBFilename = "auxiliary.db";

// DefaultQueryTimeout, in milliseconds
export const defaultQueryTimeout = 30_000;

// the read pool size `serve` uses (D8, docs/perf/M0.6-read-path.md)
export const defaultReadWorkers = 4;

export interface DatabasesConfig {
  // the pb_data directory; it must exist (upstream's bootstrap creates it)
  dataDir: string;
  // opens one database file (core.BaseAppConfig.DBConnect)
  dbConnect?: DBConnectFunc;
  // the wait between busy retries; Bun.sleepSync unless set
  sleep?: SleepFunc;
  // the wait between busy retries of the async resolvers; Bun.sleep unless set
  asyncSleep?: AsyncSleepFunc;
  // the clock of query deadlines (monotonic ms); performance.now unless set
  now?: NowFunc;
  // QueryTimeout in milliseconds (--queryTimeout); 0 or less: DefaultQueryTimeout
  queryTimeout?: number;
  // the number of read workers (D8); 0 or unset: no pool, the async
  // resolvers read on the main-thread connection
  readWorkers?: number;
  // --dev: receives every data.db statement, as upstream prints it
  devSQLLog?: (line: string) => void;
}

interface Shared {
  webhooks?: Webhooks;
  readonly sleep: SleepFunc;
  readonly asyncSleep: AsyncSleepFunc;
  readonly now: NowFunc;
  readonly queryTimeout: number;
  readonly pool: ReadPool | null;
  poolClosed: Promise<void>;
  // the distinct connections, closed once
  readonly dbs: Array<DB>;
  readonly dataPath: string;
  readonly logSQL: ((ms: number, sql: string) => void) | null;
  // the read-only data.db connection of committedReads(), once opened
  committedDB: DB | null;
  closed: boolean;
}

interface Handles {
  concurrentDB: Builder;
  nonconcurrentDB: Builder;
  auxConcurrentDB: Builder;
  auxNonconcurrentDB: Builder;
}

export class Databases {
  private constructor(
    private readonly handles: Handles,
    private readonly shared: Shared,
    private readonly tx: TxAppInfo | null,
  ) {}

  get webhooks(): Webhooks | undefined {
    return this.shared.webhooks;
  }
  set webhooks(value: Webhooks | undefined) {
    this.shared.webhooks = value;
  }
  static open(config: DatabasesConfig): Databases {
    const connect = config.dbConnect ?? defaultDBConnect;
    const sleep = config.sleep ?? defaultSleep;
    const queryTimeout =
      config.queryTimeout !== undefined && config.queryTimeout > 0
        ? config.queryTimeout
        : defaultQueryTimeout;
    const dataPath = join(config.dataDir, dataDBFilename);
    const auxPath = join(config.dataDir, auxDBFilename);

    // initDataDB
    const dataDB = connect(dataPath);
    const nonconcurrentDB = dataDB.clone();
    let logSQL: ((ms: number, sql: string) => void) | null = null;
    if (config.devSQLLog) {
      const log = config.devSQLLog;
      logSQL = (ms: number, sql: string): void => {
        log(`[${Math.trunc(ms).toFixed(2)}ms] ${normalizeSQLLog(sql)}`);
      };
      for (const db of [dataDB, nonconcurrentDB]) {
        db.queryLogFunc = logSQL;
        db.execLogFunc = logSQL;
      }
    }

    // initAuxDB
    // note: renamed to "auxiliary" because "aux" is a reserved Windows filename
    let auxDB: DB;
    try {
      auxDB = connect(auxPath);
    } catch (error) {
      dataDB.close();
      throw error;
    }
    const auxNonconcurrentDB = auxDB.clone();

    // the read pool opens its connections after the write connections,
    // which put the files in WAL mode
    let pool: ReadPool | null = null;
    if (config.readWorkers !== undefined && config.readWorkers > 0) {
      try {
        pool = ReadPool.open(config.readWorkers);
      } catch (error) {
        dataDB.close();
        auxDB.close();
        throw error;
      }
    }
    const concurrentDB = pool === null ? dataDB : dataDB.withReader(pool.reader(dataPath));
    const auxConcurrentDB = pool === null ? auxDB : auxDB.withReader(pool.reader(auxPath));

    return new Databases(
      { concurrentDB, nonconcurrentDB, auxConcurrentDB, auxNonconcurrentDB },
      {
        sleep,
        asyncSleep: config.asyncSleep ?? defaultAsyncSleep,
        now: config.now ?? defaultNow,
        queryTimeout,
        pool,
        poolClosed: Promise.resolve(),
        dbs: [dataDB, auxDB],
        dataPath,
        logSQL,
        committedDB: null,
        closed: false,
      },
      null,
    );
  }

  // DB returns the default app data.db builder instance.
  //
  // To minimize SQLITE_BUSY errors, it automatically routes the
  // SELECT queries to the underlying concurrent db pool and everything
  // else to the nonconcurrent one.
  db(): Builder {
    const h = this.open();
    // transactional
    if (h.concurrentDB === h.nonconcurrentDB) {
      return h.concurrentDB;
    }
    return new DualDBBuilder(h.concurrentDB, h.nonconcurrentDB);
  }

  // ConcurrentDB returns the concurrent app data.db builder instance.
  //
  // In a transaction the ConcurrentDB() and NonconcurrentDB() refer to the same *dbx.TX instance.
  concurrentDB(): Builder {
    return this.open().concurrentDB;
  }

  // NonconcurrentDB returns the nonconcurrent app data.db builder instance.
  //
  // In a transaction the ConcurrentDB() and NonconcurrentDB() refer to the same *dbx.TX instance.
  nonconcurrentDB(): Builder {
    return this.open().nonconcurrentDB;
  }

  // AuxDB returns the app auxiliary.db builder instance.
  //
  // To minimize SQLITE_BUSY errors, it automatically routes the
  // SELECT queries to the underlying concurrent db pool and everything
  // else to the nonconcurrent one.
  auxDB(): Builder {
    const h = this.open();
    // transactional
    if (h.auxConcurrentDB === h.auxNonconcurrentDB) {
      return h.auxConcurrentDB;
    }
    return new DualDBBuilder(h.auxConcurrentDB, h.auxNonconcurrentDB);
  }

  // AuxConcurrentDB returns the concurrent app auxiliary.db builder instance.
  //
  // In a transaction the AuxConcurrentDB() and AuxNonconcurrentDB() refer to the same *dbx.TX instance.
  auxConcurrentDB(): Builder {
    return this.open().auxConcurrentDB;
  }

  // AuxNonconcurrentDB returns the nonconcurrent app auxiliary.db builder instance.
  //
  // In a transaction the AuxConcurrentDB() and AuxNonconcurrentDB() refer to the same *dbx.TX instance.
  auxNonconcurrentDB(): Builder {
    return this.open().auxNonconcurrentDB;
  }

  // The reads upstream makes through the root app (the app a hook was
  // bound to) while a transaction runs: upstream's concurrent pool
  // connections never see the transaction's uncommitted writes. Outside a
  // transaction this is the app itself. In a data.db transaction it is the
  // app the transaction started from, without the transaction, whose
  // data.db concurrent builder is a read-only main-thread connection
  // (opened on first use), so its synchronous reads see data.db as last
  // committed. Only for reads: its other builders are the root app's.
  committedReads(): Databases {
    if (this.tx === null || this.tx.isForAuxDB) {
      return this;
    }
    const root = this.tx.parent;
    return new Databases({ ...root.open(), concurrentDB: this.committedDB() }, this.shared, null);
  }

  private committedDB(): DB {
    this.open();
    let db = this.shared.committedDB;
    if (db === null) {
      db = newFromDB(openReadOnly(this.shared.dataPath), "sqlite");
      if (this.shared.logSQL !== null) {
        db.queryLogFunc = this.shared.logSQL;
        db.execLogFunc = this.shared.logSQL;
      }
      this.shared.committedDB = db;
      this.shared.dbs.push(db);
    }
    return db;
  }

  // TxInfo returns the transaction associated with the current app instance (if any).
  txInfo(): TxAppInfo | null {
    return this.tx;
  }

  // IsTransactional checks if the current app instance is part of a transaction.
  isTransactional(): boolean {
    return this.tx !== null;
  }

  // the wait between busy retries
  sleep(ms: number): void {
    this.shared.sleep(ms);
  }

  // the wait between busy retries of the async resolvers
  asyncSleep(ms: number): Promise<void> {
    return this.shared.asyncSleep(ms);
  }

  // the clock of query deadlines (monotonic ms)
  now(): number {
    return this.shared.now();
  }

  // QueryTimeout in milliseconds
  queryTimeout(): number {
    return this.shared.queryTimeout;
  }

  // the read worker pool, null when the async resolvers read on the
  // main-thread connection
  readPool(): ReadPool | null {
    return this.shared.pool;
  }

  // createTxApp shallow clones the current app and assigns a new tx state.
  createTxApp(tx: Tx, isForAuxDB: boolean): Databases {
    const handles = isForAuxDB
      ? { ...this.handles, auxConcurrentDB: tx, auxNonconcurrentDB: tx }
      : { ...this.handles, concurrentDB: tx, nonconcurrentDB: tx };
    return new Databases(handles, this.shared, new TxAppInfo(this, isForAuxDB));
  }

  // ClearBootstrap releases the databases (closing the db connections).
  // Closing again is a no-op. The read pool's queries fail; its worker
  // threads exit in the background (see closed()).
  close(): void {
    if (this.shared.closed) {
      return;
    }
    this.shared.closed = true;

    if (this.shared.pool !== null) {
      this.shared.poolClosed = this.shared.pool.close();
    }
    const errs: Array<unknown> = [];
    for (const db of this.shared.dbs) {
      try {
        db.close();
      } catch (error) {
        errs.push(error);
      }
    }
    if (errs.length > 0) {
      throw new Errors(errs);
    }
  }

  // Shutdown closes the read pool, waits for its threads to exit and only
  // then closes the main-thread connections. SQLite checkpoints and removes
  // the -wal and -shm files when the last connection closes, and a read-only
  // connection cannot do that, so the read-write ones must close last.
  async shutdown(): Promise<void> {
    if (this.shared.pool !== null && !this.shared.closed) {
      this.shared.poolClosed = this.shared.pool.close();
      await this.shared.poolClosed;
    }
    this.close();
  }

  // resolves once close() was called and every read worker thread has
  // exited (a thread running a timed-out statement exits when it returns)
  closed(): Promise<void> {
    return this.shared.poolClosed;
  }

  private open(): Handles {
    if (this.shared.closed) {
      throw new Error("the databases are closed");
    }
    return this.handles;
  }
}

const sqlLogReplacements: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\[\[([^[\]{}.]+)\.([^[\]{}.]+)\]\]/g, replacement: "`$1`.`$2`" },
  { pattern: /\{\{([^[\]{}.]+)\.([^[\]{}.]+)\}\}/g, replacement: "`$1`.`$2`" },
  { pattern: /([^'"])?\{\{/g, replacement: "$1`" },
  { pattern: /\}\}([^'"])?/g, replacement: "`$1" },
  { pattern: /([^'"])?\[\[/g, replacement: "$1`" },
  { pattern: /\]\]([^'"])?/g, replacement: "`$1" },
  { pattern: /<nil>/g, replacement: "NULL" },
];

// normalizeSQLLog replaces common query builder characters with their plain SQL version for easier debugging.
// The query is still not suitable for execution and should be used only for log and debug purposes
// (the normalization is done here to avoid breaking changes in dbx).
export function normalizeSQLLog(sql: string): string {
  for (const item of sqlLogReplacements) {
    sql = sql.replace(item.pattern, item.replacement);
  }
  return sql;
}
