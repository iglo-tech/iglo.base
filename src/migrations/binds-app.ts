// Upstream: core/app.go, with core/db.go's Save, SaveNoValidate, Delete and
// Validate choosing the model's save path
//
// The `app` a migration's up and down get: goja exposes the whole core.App
// with lowerCamelCase names (plugins/jsvm/mapper.go). This is a thin object
// over the transaction's internal modules, with the same names. Everything
// is synchronous, as it runs inside the synchronous write transaction
// (D8), and it stops working when the migration ends, so nothing left
// running can reach the closed transaction. A core.App method it does not
// have fails with an error that names it.

import type { App } from "@/app/app";
import {
  importCollections,
  importCollectionsByMarshaledJSON,
} from "@/collections/collection-import";
import { Collection } from "@/collections/collection-model";
import {
  collectionQuery,
  findAllCollections,
  findCachedCollectionByNameOrId,
  findCachedCollectionReferences,
  findCollectionByNameOrId,
  findCollectionReferences,
  isCollectionNameUnique,
  reloadCachedCollections,
  runInAppTransaction,
  truncateCollection,
} from "@/collections/collection-query";
import {
  deleteCollection,
  saveCollection,
  saveCollectionNoValidate,
} from "@/collections/collection-save";
import { validateCollection } from "@/collections/collection-validate";
import { EmbeddedBuilder } from "@/db/dbx/builder";
import type { Builder } from "@/db/dbx/builder";
import type { Params } from "@/db/dbx/query";
import {
  auxHasTable,
  auxVacuum,
  deleteTable,
  deleteView,
  hasTable,
  tableColumns,
  tableIndexes,
  tableInfo,
  vacuum,
} from "@/db/table";
import { auxRunInTransaction } from "@/db/tx";
import { goArgs, goMethod } from "@/migrations/go-class";
import type { Method } from "@/migrations/go-class";
import type { Adapter, Membrane, MigrationObject } from "@/migrations/membrane";
import { pass } from "@/migrations/membrane";
import { Record as RecordModel } from "@/records/record-model";
import { expandRecordsSync } from "@/records/record-query-expand";
import type { ExpandFetchSyncFunc } from "@/records/record-query-expand";
import {
  canAccessRecord,
  findFirstRecordByFilter,
  findRecordsByFilter,
} from "@/records/record-query-filter";
import {
  countRecords,
  findAllRecords,
  findAuthRecordByEmail,
  findAuthRecordByToken,
  findFirstRecordByData,
  findRecordById,
  findRecordsByIds,
  recordQuery,
} from "@/records/record-query";
import {
  deleteRecordSync,
  saveRecordNoValidateSync,
  saveRecordSync,
  validateRecordSync,
} from "@/records/record-save";
import type { SettingsExport } from "@/settings/settings-model";
import { Settings } from "@/settings/settings-model";
import { saveSettingsSync } from "@/settings/settings-query";
import { isInstance } from "@/tools/types/is-instance";

// A function of the migration file with the (txApp) => error signature.
export type RunTxFunc = (fn: unknown, txApp: App) => void;

export class AppBinding {
  closed = false;
  // oxlint-disable-next-line quality/no-unknown-returns -- the app methods return Go values of many types, which a migration file receives through toVm unchanged
  readonly methods: Record<string, (...args: Array<never>) => unknown>;

  constructor(
    readonly app: App,
    runTxFunc: RunTxFunc,
  ) {
    this.methods = newAppMethods(app, runTxFunc);
  }

  close(): void {
    this.closed = true;
  }

  // Settings.DBExport(app)
  exportSettings(settings: Settings): SettingsExport {
    return settings.dbExportSync(this.app.clock, this.app.getenv(this.app.encryptionEnv));
  }
}

// core/db_context_builder.go: what app.db() and the others give. The
// transaction's commit and rollback are only on the unwrapped builder.
export class ContextBuilder extends EmbeddedBuilder {
  constructor(public builder: Builder) {
    super();
  }

  unwrap(): Builder {
    return this.builder;
  }
}

// func(txApp core.App) error
// oxlint-disable-next-line quality/no-unknown-returns -- returns the migration file's own function, of any signature, passed through unchanged; its inferred type is Function, which the lint rule bans, and an explicit signature would need an assertion
function txFunc(m: Membrane, fn: unknown): unknown {
  if (typeof fn !== "function") {
    throw new m.vm.TypeError(
      `could not convert function call parameter 0: could not convert ${String(fn)} to func(core.App) error`,
    );
  }
  return fn;
}

// the ExpandFetchFunc of a migration file: a thrown error becomes the
// failure of its expand path
function expandFetch(m: Membrane, fn: unknown): ExpandFetchSyncFunc | null {
  if (fn === undefined || fn === null) {
    return null;
  }
  if (typeof fn !== "function") {
    throw new m.vm.TypeError(
      `could not convert function call parameter 2: could not convert ${String(fn)} to core.ExpandFetchFunc`,
    );
  }
  return (relField, relIds) => {
    // oxlint-disable-next-line quality/no-unknown-returns -- a migration file's function returns a value of any JS type, which is converted by toHost
    const result = (fn as (...args: Array<unknown>) => unknown)(m.toVm(relField), m.toVm(relIds));
    if (result === undefined || result === null) {
      return [];
    }
    const records = m.toHost(result);
    if (!Array.isArray(records)) {
      throw new Error(`could not convert ${String(result)} to []*core.Record`);
    }
    return records as Array<RecordModel>;
  };
}

// the Go signatures of core.App, with the names of go-class.ts
const appMethods = {
  dataDir: "",
  encryptionEnv: "",
  isDev: "",
  settings: "",
  isTransactional: "",
  db: "",
  concurrentDB: "",
  nonconcurrentDB: "",
  auxDB: "",
  auxConcurrentDB: "",
  auxNonconcurrentDB: "",
  runInTransaction: (methods: AppMethods, args, m) => {
    methods.runInTransaction?.(txFunc(m, args[0]) as never);
  },
  auxRunInTransaction: (methods: AppMethods, args, m) => {
    methods.auxRunInTransaction?.(txFunc(m, args[0]) as never);
  },
  save: "M",
  saveNoValidate: "M",
  delete: "M",
  validate: "M",
  collectionQuery: "",
  findAllCollections: "...s",
  findCollectionByNameOrId: "s",
  findCachedCollectionByNameOrId: "s",
  findCollectionReferences: "a,...s",
  findCachedCollectionReferences: "a,...s",
  isCollectionNameUnique: "s,...s",
  truncateCollection: "a",
  reloadCachedCollections: "",
  importCollections: "a,b",
  importCollectionsByMarshaledJSON: "B,b",
  hasTable: "s",
  auxHasTable: "s",
  tableColumns: "s",
  tableInfo: "s",
  tableIndexes: "s",
  deleteTable: "s",
  deleteView: "s",
  vacuum: "",
  auxVacuum: "",
  recordQuery: "a",
  findRecordById: "a,s,...Q",
  findRecordsByIds: "a,L,...Q",
  findAllRecords: "a,...E",
  findFirstRecordByData: "a,s,H",
  findRecordsByFilter: "a,s,s,i,i,...P",
  findFirstRecordByFilter: "a,s,...P",
  countRecords: "a,...E",
  findAuthRecordByEmail: "a,s",
  findAuthRecordByToken: "s,...s",
  canAccessRecord: "a,a,a",
  expandRecord: (methods: AppMethods, args, m) => {
    const [record, expands] = goArgs(m, "a,L", args);
    return m.toVm(
      methods.expandRecord?.(record as never, expands as never, expandFetch(m, args[2]) as never),
    );
  },
  expandRecords: (methods: AppMethods, args, m) => {
    const [records, expands] = goArgs(m, "a,L", args);
    return m.toVm(
      methods.expandRecords?.(
        (records ?? []) as never,
        expands as never,
        expandFetch(m, args[2]) as never,
      ),
    );
  },
} satisfies Readonly<Record<string, Method>>;

type AppMethods = AppBinding["methods"];

export const appBindingAdapter: Adapter = {
  get(target, key, m) {
    const binding = target as AppBinding;

    if (key === "then" || key === "toJSON") {
      return undefined; // not a thenable, not serializable
    }

    if (binding.closed) {
      throw new Error(`app.${key} was called after its migration ended`);
    }

    if (key === "newFilesystem" && binding.app.settings.S3.Enabled) {
      throw new Error(
        "app.newFilesystem is not available with S3 file storage: a migration runs synchronously in a transaction and cannot make network calls",
      );
    }

    if (!Object.hasOwn(binding.methods, key)) {
      throw new Error(`app.${key} is not available in iglo.base migrations`);
    }

    return goMethod(m, binding.methods, key, appMethods[key as keyof typeof appMethods]);
  },
  set() {
    return pass;
  },
};

function newAppMethods(app: App, runTxFunc: RunTxFunc): AppBinding["methods"] {
  const db = app.databases;

  const contextBuilders = new Map<Builder, ContextBuilder>();
  const inContext = (builder: Builder): ContextBuilder => {
    const wrapped = contextBuilders.get(builder) ?? new ContextBuilder(builder);
    contextBuilders.set(builder, wrapped);
    return wrapped;
  };

  return {
    // -----------------------------------------------------------------
    // the app

    dataDir: () => app.dataDir,
    encryptionEnv: () => app.encryptionEnv,
    isDev: () => app.isDev,
    settings: () => app.settings,
    isTransactional: () => db.txInfo() !== null,

    db: () => inContext(db.db()),
    concurrentDB: () => inContext(db.concurrentDB()),
    nonconcurrentDB: () => inContext(db.nonconcurrentDB()),
    auxDB: () => inContext(db.auxDB()),
    auxConcurrentDB: () => inContext(db.auxConcurrentDB()),
    auxNonconcurrentDB: () => inContext(db.auxNonconcurrentDB()),

    runInTransaction: (fn: unknown) => {
      runInAppTransaction(app, (txApp) => runTxFunc(fn, txApp as App));
    },
    auxRunInTransaction: (fn: unknown) => {
      auxRunInTransaction(db, (txDatabases) => {
        runTxFunc(fn, txDatabases === db ? app : { ...app, databases: txDatabases });
      });
    },

    // -----------------------------------------------------------------
    // models

    save: (model: unknown) => save(app, model, true),
    saveNoValidate: (model: unknown) => save(app, model, false),
    delete: (model: unknown) => {
      if (isInstance(Collection, model)) {
        deleteCollection(app, model);
      } else if (isInstance(RecordModel, model)) {
        deleteRecordSync(app, model);
      } else {
        throw unsupportedModel(model);
      }
    },
    validate: (model: unknown) => {
      if (model === null) {
        return;
      }
      if (isInstance(Collection, model)) {
        const err = validateCollection(app, model);
        if (err !== null) {
          throw err;
        }
      } else if (isInstance(RecordModel, model)) {
        validateRecordSync(app, model);
      } else if (isInstance(Settings, model)) {
        const err = model.validate();
        if (err !== null) {
          throw err;
        }
      } else {
        throw unsupportedModel(model);
      }
    },

    // -----------------------------------------------------------------
    // collections

    collectionQuery: () => collectionQuery(app),
    findAllCollections: (...types: Array<string>) => findAllCollections(app, ...types),
    findCollectionByNameOrId: (nameOrId: string) => findCollectionByNameOrId(app, nameOrId),
    findCachedCollectionByNameOrId: (nameOrId: string) =>
      findCachedCollectionByNameOrId(app, nameOrId),
    findCollectionReferences: (c: Collection, ...excludeIds: Array<string>) =>
      findCollectionReferences(app, c, ...excludeIds),
    findCachedCollectionReferences: (c: Collection, ...excludeIds: Array<string>) =>
      findCachedCollectionReferences(app, c, ...excludeIds),
    isCollectionNameUnique: (name: string, ...excludeIds: Array<string>) =>
      isCollectionNameUnique(app, name, ...excludeIds),
    truncateCollection: (c: Collection) => truncateCollection(app, c),
    reloadCachedCollections: () => reloadCachedCollections(app),
    importCollections: (data: ReadonlyArray<MigrationObject | null>, deleteMissing: boolean) =>
      importCollections(app, data, deleteMissing === true),
    importCollectionsByMarshaledJSON: (raw: string | Uint8Array, deleteMissing: boolean) =>
      importCollectionsByMarshaledJSON(app, raw, deleteMissing === true),

    // -----------------------------------------------------------------
    // tables

    hasTable: (name: string) => hasTable(db, name),
    auxHasTable: (name: string) => auxHasTable(db, name),
    tableColumns: (name: string) => tableColumns(db, name),
    // Go's sql.NullString
    tableInfo: (name: string) =>
      tableInfo(db, name).map((row) => ({
        ...row,
        defaultValue: { string: row.defaultValue ?? "", valid: row.defaultValue !== null },
      })),
    tableIndexes: (name: string) => tableIndexes(db, name),
    deleteTable: (name: string) => deleteTable(db, name),
    deleteView: (name: string) => deleteView(db, name),
    vacuum: () => vacuum(db),
    auxVacuum: () => auxVacuum(db),

    // -----------------------------------------------------------------
    // records

    recordQuery: (c: Collection | string) => recordQuery(app, c),
    findRecordById: (
      c: Collection | string,
      id: string,
      ...filters: Array<Parameters<typeof findRecordById>[3]>
    ) => findRecordById(app, c, id, ...filters),
    findRecordsByIds: (
      c: Collection | string,
      ids: ReadonlyArray<string>,
      ...filters: Array<Parameters<typeof findRecordsByIds>[3]>
    ) => findRecordsByIds(app, c, ids, ...filters),
    findAllRecords: (
      c: Collection | string,
      ...exprs: Array<Parameters<typeof findAllRecords>[2]>
    ) => findAllRecords(app, c, ...exprs),
    findFirstRecordByData: (c: Collection | string, key: string, value: unknown) =>
      findFirstRecordByData(app, c, key, value),
    findRecordsByFilter: (
      c: Collection | string,
      filter: string,
      sort?: string,
      limit?: number,
      offset?: number,
      ...params: Array<Params>
    ) => findRecordsByFilter(app, c, filter, sort ?? "", limit ?? 0, offset ?? 0, ...params),
    findFirstRecordByFilter: (c: Collection | string, filter: string, ...params: Array<Params>) =>
      findFirstRecordByFilter(app, c, filter, ...params),
    countRecords: (c: Collection | string, ...exprs: Array<Parameters<typeof countRecords>[2]>) =>
      countRecords(app, c, ...exprs),
    findAuthRecordByEmail: (c: Collection | string, email: string) =>
      findAuthRecordByEmail(app, c, email),
    findAuthRecordByToken: (token: string, ...validTypes: Array<string>) =>
      findAuthRecordByToken(app, token, ...validTypes),
    canAccessRecord: (
      record: RecordModel,
      requestInfo: Parameters<typeof canAccessRecord>[2],
      accessRule: string | null,
    ) => canAccessRecord(app, record, requestInfo, accessRule),
    expandRecords: (
      records: Array<RecordModel>,
      expands: ReadonlyArray<string>,
      fetch: ExpandFetchSyncFunc | null,
    ) => expandRecordsSync(app, records, expands, fetch),
    expandRecord: (
      record: RecordModel,
      expands: ReadonlyArray<string>,
      fetch: ExpandFetchSyncFunc | null,
    ) => expandRecordsSync(app, [record], expands, fetch),
  };
}

function save(app: App, model: unknown, withValidations: boolean): void {
  if (isInstance(Collection, model)) {
    if (withValidations) {
      saveCollection(app, model);
    } else {
      saveCollectionNoValidate(app, model);
    }
  } else if (isInstance(RecordModel, model)) {
    if (withValidations) {
      saveRecordSync(app, model);
    } else {
      saveRecordNoValidateSync(app, model);
    }
  } else if (isInstance(Settings, model)) {
    saveSettings(app, model, withValidations);
  } else {
    throw unsupportedModel(model);
  }
}

// Upstream's settings hook reloads the app settings from the stored row
// after the outermost transaction commits, so a migration reads the old
// values of a saved clone until then, and a rolled back save changes nothing.
function saveSettings(app: App, s: Settings, withValidations: boolean): void {
  saveSettingsSync(app, s, withValidations);

  const stored = s.clone();
  const reload = (): void => {
    app.settings.merge(stored);
  };

  const txInfo = app.databases.txInfo();
  if (txInfo === null) {
    reload();
    return;
  }
  txInfo.onComplete((txErr) => {
    if (txErr === null || txErr === undefined) {
      reload();
    }
  });
}

function unsupportedModel(model: unknown): Error {
  return new Error(`the model ${String(model)} is not supported in iglo.base migrations`);
}
