import { SignupIntents } from "@/webhooks/signup";
import type { RecordsApp } from "@/records/record-query";
import { hasForbiddenPKCharacter } from "@/fields/text";
import type { RequestInfo } from "@/app/event-request";
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import type { Clock } from "@/app/clock";
import type { Record as Row } from "@/records/record-model";
import type { Collection } from "@/collections/collection-model";
import type { Databases } from "@/db/base";
import { events, policies } from "@/webhooks/events";
import { post, sign, authentic, publicAddress } from "@/webhooks/wire";
import type { Post } from "@/webhooks/wire";

function boundedRecordId(id: string) {
  return (
    id.length > 0 &&
    id.length <= 200 &&
    Array.from(id).length <= 100 &&
    !hasForbiddenPKCharacter(id)
  );
}

interface Config {
  appId: string;
  url: string;
  ip: string;
  secretEnv: string;
  notify: Array<string>;
  policy: Array<string>;
  collectionId?: string;
  fields?: Array<string>;
}
interface Data {
  collectionId?: string;
  recordId?: string;
  fields?: { [name: string]: string | boolean | number };
  success?: boolean;
  model?: string;
}
interface Job {
  id: string;
  event: string;
  data: string;
  attempts: number;
}
function valid(value: unknown): value is Config {
  if (!value || typeof value !== "object") {
    return false;
  }
  const c = value as Config;
  return (
    Object.keys(c).every((k) =>
      ["appId", "url", "ip", "secretEnv", "notify", "policy", "collectionId", "fields"].includes(k),
    ) &&
    typeof c.appId === "string" &&
    /^[\w-]{1,64}$/.test(c.appId) &&
    typeof c.url === "string" &&
    typeof c.ip === "string" &&
    publicAddress(c.ip) &&
    typeof c.secretEnv === "string" &&
    /^[A-Z_][A-Z_0-9]*$/.test(c.secretEnv) &&
    Array.isArray(c.notify) &&
    c.notify.every((e) => events.has(e)) &&
    Array.isArray(c.policy) &&
    c.policy.every((e) => policies.has(e) && !c.notify.includes(e)) &&
    (c.collectionId === undefined ||
      (typeof c.collectionId === "string" && /^\w{1,100}$/.test(c.collectionId))) &&
    (c.fields === undefined ||
      (!!c.collectionId &&
        Array.isArray(c.fields) &&
        c.fields.length <= 16 &&
        c.fields.every(
          (f) =>
            typeof f === "string" &&
            /^\w{1,100}$/.test(f) &&
            !/pass|secret|token|key|credential|auth|otp|code|hash|salt|cookie|session|signature/i.test(
              f,
            ),
        )))
  );
}

export class Webhooks {
  private readonly signups: SignupIntents;
  private readonly staged = new WeakMap<Row, Array<string>>();
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private active = 0;
  private closing = false;
  private constructor(
    private config: Config,
    private url: URL,
    private key: string,
    private db: Database,
    private clock: Clock,
    private send: Post,
    private report: (message: string) => void,
  ) {
    this.signups = new SignupIntents(db);
  }
  static open(
    directory: string,
    dataDir: string,
    getenv: (name: string) => string,
    clock: Clock,
    report: (message: string) => void,
    send: Post = post,
  ): Webhooks {
    const root = realpathSync(directory),
      data = realpathSync(dataDir);
    if (root === data || root.startsWith(data + sep) || (statSync(root).mode & 0o077) !== 0) {
      throw new Error("Use a private webhook directory outside pb_data");
    }
    const config: unknown = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
    if (!valid(config)) {
      throw new Error("Invalid webhook configuration");
    }
    const url = new URL(config.url);
    const key = getenv(config.secretEnv);
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(url.hostname) ||
      key.length < 32
    ) {
      throw new Error("Invalid webhook destination or key");
    }
    const path = join(root, "queue.db");
    if (existsSync(path) && !lstatSync(path).isFile()) {
      throw new Error("Invalid webhook queue");
    }
    const db = new Database(path, { create: true, strict: true });
    try {
      db.exec(`PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1),binding TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,event TEXT NOT NULL,data TEXT NOT NULL,attempts INTEGER NOT NULL,due INTEGER);
 CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY,event TEXT NOT NULL,data TEXT NOT NULL,created INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS due ON jobs(due);`);
      const binding = JSON.stringify([config.appId, data, url.href]);
      db.run("INSERT OR IGNORE INTO owner VALUES(1,?)", [binding]);
      if (
        db.query<{ binding: string }, []>("SELECT binding FROM owner").get()?.binding !== binding
      ) {
        throw new Error("Webhook queue belongs to another application or destination");
      }
      return new Webhooks(config, url, key, db, clock, send, report);
    } catch (error) {
      db.close();
      throw error;
    }
  }
  private now() {
    return this.clock.now().getTime();
  }
  private matches(data: Data) {
    return !this.config.collectionId || this.config.collectionId === data.collectionId;
  }
  private attempt(id: string, event: string, data: Data) {
    const body = JSON.stringify({
      id,
      event,
      timestamp: Math.floor(this.now() / 1000),
      appId: this.config.appId,
      data: JSON.parse(this.payload(data)) as Data,
    });
    if (Buffer.byteLength(body) > 131_072) {
      throw new Error("Webhook envelope too large");
    }
    return this.send(this.url, this.config.ip, body, sign(this.key, body));
  }
  blocksBatch() {
    return this.config.policy.some((e) =>
      ["onRecordCreateRequest", "onRecordUpdateRequest", "onRecordDeleteRequest"].includes(e),
    );
  }
  needsFields(event: string, collectionId: string) {
    return (
      this.matches({ collectionId }) &&
      !!this.config.fields?.length &&
      (this.config.policy.includes(event) || this.config.notify.includes(event))
    );
  }
  async allow(event: string, data: Data = {}): Promise<boolean> {
    if (!this.config.policy.includes(event) || !this.matches(data)) {
      return true;
    }
    // A matching policy must never approve an ambiguous, omitted target.
    if (data.recordId !== undefined && !boundedRecordId(data.recordId)) {
      return false;
    }
    if (this.active >= 16) {
      return false;
    }
    this.active++;
    try {
      const id = crypto.randomUUID();
      const reply = await this.attempt(id, event, data);
      if (!authentic(this.key, reply.body, reply.signature)) {
        return false;
      }
      const decision = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(reply.body)) as {
        id?: unknown;
        allow?: unknown;
      };
      return decision.id === id && decision.allow === true && Object.keys(decision).length === 2;
    } catch {
      return false;
    } finally {
      this.active--;
    }
  }
  private payload(data: Data) {
    const safe = { ...data };
    if (safe.collectionId !== undefined && !/^\w{1,100}$/.test(safe.collectionId)) {
      delete safe.collectionId;
    }
    if (safe.recordId !== undefined && !boundedRecordId(safe.recordId)) {
      delete safe.recordId;
    }
    const raw = JSON.stringify(safe);
    if (Buffer.byteLength(raw) > 130_000) {
      throw new Error("Webhook payload too large");
    }
    return raw;
  }
  // The separate queue can't participate in the pb_data commit. Persist
  // intent first. Only the data transaction callback can make it runnable.
  private stage(tx: NonNullable<ReturnType<Databases["txInfo"]>>, event: string, data: Data) {
    if (!this.config.notify.includes(event) || !this.matches(data)) {
      return;
    }
    const id = crypto.randomUUID();
    this.db.run("INSERT INTO pending VALUES(?,?,?,?)", [id, event, this.payload(data), this.now()]);
    tx.onComplete((error) => {
      try {
        this.db.transaction(() => {
          if (error === null) {
            this.db.run("INSERT INTO jobs SELECT id,event,data,0,? FROM pending WHERE id=?", [
              this.now(),
              id,
            ]);
          }
          this.db.run("DELETE FROM pending WHERE id=?", [id]);
        })();
      } catch {
        this.report("Webhook requires reconciliation: " + id);
      }
    });
    return id;
  }
  synthetic(db: Databases, event: string, data: Data) {
    const tx = db.txInfo();
    if (!tx) {
      throw new Error("Synthetic request needs a transaction");
    }
    if (data.success) {
      this.stage(tx, event, data);
    }
    tx.onComplete((error) => {
      if (error !== null || !data.success) {
        this.notify(event, { ...data, success: false });
      }
    });
  }
  notify(event: string, data: Data = {}): void {
    if (!this.config.notify.includes(event) || !this.matches(data)) {
      return;
    }
    try {
      this.db.run("INSERT INTO jobs VALUES(?,?,?,0,?)", [
        crypto.randomUUID(),
        event,
        this.payload(data),
        this.now(),
      ]);
    } catch {
      this.report("Webhook enqueue failed for " + event);
    }
  }
  async before(event: string, data: Data = {}): Promise<void> {
    if (!(await this.allow(event, data))) {
      throw new Error("Webhook policy refused operation");
    }
    this.notify(event, data);
  }
  // Only caller-selected, non-hidden scalar fields. Never serialize a model.
  projection(c: Collection, source: RequestInfo["body"], row?: Row): Data {
    const data: Data = { collectionId: c.id };
    if (!this.config.fields || !this.matches(data) || c.system) {
      return data;
    }
    const entries: Array<[string, string | boolean | number]> = [];
    for (const name of this.config.fields) {
      const f = c.fields.getByName(name);
      if (
        !f ||
        f.getHidden() ||
        f.getSystem() ||
        !["text", "number", "bool", "email"].includes(f.type())
      ) {
        continue;
      }
      const v = row
        ? row.getRaw(name)
        : source && Object.hasOwn(source, name)
          ? source[name]
          : undefined;
      if (
        typeof v === "boolean" ||
        typeof v === "number" ||
        (typeof v === "string" && v.length <= 512)
      ) {
        entries.push([name, v]);
      }
    }
    data.fields = Object.fromEntries(entries);
    return data;
  }
  record(row: Row): Data {
    const collection = row.collection();
    if (collection.system) {
      return { collectionId: collection.id };
    }
    return { ...this.projection(collection, null, row), recordId: row.id };
  }
  // Called after saving both rows, before committing either. A failed
  // staging write aborts the transaction instead of losing registration.
  stageSignup(db: Databases, account: Row, link: string): void {
    const tx = db.txInfo();
    if (!tx || tx.isForAuxDB || !link || !account.id) {
      throw new Error("Expected an account transaction");
    }
    for (const id of this.staged.get(account) ?? []) {
      this.signups.prepare(id, link, account.collection().id, account.id);
      tx.onComplete((error) => {
        try {
          this.signups.finish(id, error === null, this.now());
        } catch {
          this.report("Pending signup webhook requires restart for recovery: " + id);
        }
      });
    }
    this.staged.delete(account);
  }
  recoverSignups(app: RecordsApp): void {
    this.signups.recover(app, this.now());
  }
  // Operation and Execute describe attempts. Only After...Success describes a commit.
  model(db: Databases, subject: Row | Collection | string, phase: string): void {
    const family =
      typeof subject === "string" ? "Model" : "collection" in subject ? "Record" : "Collection";
    const data =
      typeof subject === "string"
        ? { model: subject }
        : "collection" in subject
          ? this.record(subject)
          : { collectionId: subject.id };
    // A rejected update can carry a replacement primary key in the body.
    // Attribute attempts and failures only to the persisted target.
    if (typeof subject !== "string" && phase.includes("Update") && !phase.endsWith("Success")) {
      if ("collection" in subject) {
        if ("recordId" in data) {
          data.recordId = subject.lastSavedPK() || undefined;
        }
      } else {
        data.collectionId = subject.lastSavedPK() || undefined;
      }
    }
    if (
      phase === "Create" ||
      phase === "Validate" ||
      phase === "CreateExecute" ||
      phase === "AfterCreateError"
    ) {
      if ("recordId" in data) {
        delete data.recordId;
      }
      if (family === "Collection") {
        delete data.collectionId;
      }
    }
    const emit = (suffix: string) => {
      this.notify("onModel" + suffix, data);
      if (family !== "Model") {
        this.notify("on" + family + suffix, data);
      }
    };
    // A nested auxiliary transaction can finish while the data write is
    // still uncommitted. Only the data transaction determines its outcome.
    let tx = db.txInfo();
    while (tx?.isForAuxDB) {
      tx = tx.parent.txInfo();
    }
    if (phase.endsWith("Success")) {
      if (!tx) {
        throw new Error("Write success requires an active data transaction");
      }
      const modelId = this.stage(tx, "onModel" + phase, data);
      if (family !== "Model") {
        const id = this.stage(tx, "on" + family + phase, data);
        if (
          phase === "AfterCreateSuccess" &&
          typeof subject !== "string" &&
          "collection" in subject
        ) {
          this.staged.set(
            subject,
            [modelId, id].filter((value) => value !== undefined),
          );
          tx.onComplete(() => {
            this.staged.delete(subject);
          });
        }
      }
      return;
    }
    if (tx) {
      tx.onComplete(() => emit(phase));
    } else {
      emit(phase);
    }
  }
  rollback(db: Databases, subject: Row | Collection | string, phase: string) {
    let tx = db.txInfo();
    while (tx?.isForAuxDB) {
      tx = tx.parent.txInfo();
    }
    const parent = tx?.parent;
    if (tx && parent) {
      tx.onComplete((error) => {
        if (error !== null) {
          this.model(parent, subject, phase);
        }
      });
    }
  }
  start(): void {
    this.timer = setInterval(() => {
      void this.drain().catch(() => this.report("Webhook queue unavailable"));
    }, 500);
  }
  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.timer);
    try {
      await this.running;
    } finally {
      this.db.close();
    }
  }
  drain(): Promise<void> {
    this.running ??= this.deliver().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }
  private async deliver() {
    for (let n = 0; n < 32 && !this.closing; n++) {
      const job = this.db
        .query<Job, [number]>("SELECT * FROM jobs WHERE due<=? ORDER BY due,rowid LIMIT 1")
        .get(this.now());
      if (!job) {
        return;
      }
      const data = JSON.parse(job.data) as Data;
      try {
        if (
          !this.matches(data) ||
          !this.config.notify.includes(job.event) ||
          Object.keys(data.fields ?? {}).some((k) => !this.config.fields?.includes(k))
        ) {
          throw new Error("Subscription changed");
        }
        await this.attempt(job.id, job.event, data);
      } catch {
        const attempts = job.attempts + 1;
        const due = attempts >= 8 ? null : this.now() + 5000 * 2 ** job.attempts;
        this.db.run("UPDATE jobs SET attempts=?,due=? WHERE id=?", [attempts, due, job.id]);
        if (due === null) {
          this.report("Webhook delivery exhausted for " + job.id);
        }
        continue;
      }
      this.db.run("DELETE FROM jobs WHERE id=?", [job.id]);
    }
  }
}
