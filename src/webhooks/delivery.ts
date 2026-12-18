import { SignupIntents } from "@/webhooks/signup";
import type { RecordsApp } from "@/records/record-query";
import { hasForbiddenPKCharacter } from "@/fields/text";
import type { RequestInfo } from "@/app/event-request";
import { Database } from "bun:sqlite";
import { mkdirSync, existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import type { Clock } from "@/app/clock";
import type { Record as Row } from "@/records/record-model";
import type { Collection } from "@/collections/collection-model";
import type { Databases } from "@/db/base";
import { events, policies } from "@/webhooks/events";
import { post, sign, authentic, publicAddress, destination } from "@/webhooks/wire";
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
  ip?: string;
  id?: string;
  responseSecretEnv?: string;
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
function valid(value: unknown, modern: boolean): value is Config {
  if (!value || typeof value !== "object") {
    return false;
  }
  const c = value as Config;
  return (
    Object.keys(c).every((k) =>
      [
        "appId",
        "url",
        ...(modern ? ["id", "responseSecretEnv"] : ["ip"]),
        "secretEnv",
        "notify",
        "policy",
        "collectionId",
        "fields",
      ].includes(k),
    ) &&
    typeof c.appId === "string" &&
    /^[\w-]{1,64}$/.test(c.appId) &&
    typeof c.url === "string" &&
    (modern
      ? typeof c.id === "string" &&
        /^[a-z0-9_-]{1,64}$/.test(c.id) &&
        typeof c.responseSecretEnv === "string" &&
        /^[A-Z_][A-Z_0-9]*$/.test(c.responseSecretEnv)
      : typeof c.ip === "string" && publicAddress(c.ip)) &&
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
  private constructor(private receivers: Array<Receiver>) {}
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
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
    } catch {
      throw new Error("Cannot read webhook configuration");
    }
    const invalid = new Error("Invalid webhook configuration");
    if (!raw || typeof raw !== "object") {
      throw invalid;
    }
    const multi = "subscriptions" in raw;
    const list: Array<unknown> =
      "subscriptions" in raw && Array.isArray(raw.subscriptions) ? raw.subscriptions : [raw];
    if (
      multi &&
      (!("appId" in raw) || Object.keys(raw).length !== 2 || !list.length || list.length > 64)
    ) {
      throw invalid;
    }
    const receivers: Array<Receiver> = [];
    const ids = new Set<string>(),
      keys = new Set<string>();
    try {
      for (const entry of list) {
        if (!entry || typeof entry !== "object" || (multi && "appId" in entry)) {
          throw invalid;
        }
        const config = multi && "appId" in raw ? { ...entry, appId: raw.appId } : entry;
        if (!valid(config, multi)) {
          throw invalid;
        }
        const url = destination(config.url);
        const key = getenv(config.secretEnv);
        const reply = config.responseSecretEnv ? getenv(config.responseSecretEnv) : key;
        if (
          key.length < 32 ||
          reply.length < 32 ||
          keys.has(key) ||
          keys.has(reply) ||
          (multi && key === reply)
        ) {
          throw new Error("Invalid webhook destination or key");
        }
        keys.add(key);
        keys.add(reply);
        let folder = root;
        if (config.id) {
          if (ids.has(config.id)) {
            throw invalid;
          }
          ids.add(config.id);
          folder = join(root, "subscription-" + config.id);
          mkdirSync(folder, { recursive: true, mode: 0o700 });
          if (!lstatSync(folder).isDirectory() || (statSync(folder).mode & 0o077) !== 0) {
            throw invalid;
          }
        } else if (
          url.protocol !== "https:" ||
          url.port ||
          !/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(url.hostname)
        ) {
          throw invalid;
        }
        receivers.push(Receiver.open(folder, data, config, url, key, reply, clock, send, report));
      }
      return new Webhooks(receivers);
    } catch (error) {
      for (const r of receivers) {
        void r.close();
      }
      throw error;
    }
  }
  hasPolicy(event: string, collectionId: string) {
    return this.receivers.some((r) => r.hasPolicy(event, collectionId));
  }
  needsFields(event: string, collectionId: string) {
    return this.receivers.some((r) => r.needsFields(event, collectionId));
  }
  async allow(event: string, data: Data = {}) {
    return (await Promise.all(this.receivers.map((r) => r.allow(event, data)))).every(Boolean);
  }
  async before(event: string, data: Data = {}) {
    if (!(await this.allow(event, data))) {
      throw new Error("Webhook policy refused operation");
    }
    this.notify(event, data);
  }
  notify(event: string, data: Data = {}) {
    for (const r of this.receivers) {
      r.notify(event, data);
    }
  }
  synthetic(db: Databases, event: string, data: Data) {
    for (const r of this.receivers) {
      r.synthetic(db, event, data);
    }
  }
  projection(c: Collection, source: RequestInfo["body"], row?: Row): Data {
    const data: Data = { collectionId: c.id };
    for (const r of this.receivers) {
      const { fields } = r.projection(c, source, row);
      if (fields) {
        data.fields = { ...data.fields, ...fields };
      }
    }
    return data;
  }
  record(row: Row): Data {
    const c = row.collection();
    return c.system
      ? { collectionId: c.id }
      : { ...this.projection(c, null, row), recordId: row.id };
  }
  stageSignup(db: Databases, account: Row, link: string) {
    for (const r of this.receivers) {
      r.stageSignup(db, account, link);
    }
  }
  recoverSignups(app: RecordsApp) {
    for (const r of this.receivers) {
      r.recoverSignups(app);
    }
  }
  model(db: Databases, subject: Row | Collection | string, phase: string) {
    for (const r of this.receivers) {
      r.model(db, subject, phase);
    }
  }
  rollback(db: Databases, subject: Row | Collection | string, phase: string) {
    for (const r of this.receivers) {
      r.rollback(db, subject, phase);
    }
  }
  start() {
    for (const r of this.receivers) {
      r.start();
    }
  }
  async close() {
    await Promise.all(this.receivers.map((r) => r.close()));
  }
  async drain() {
    await Promise.all(this.receivers.map((r) => r.drain()));
  }
}
class Receiver {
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
    private reply: string,
    private db: Database,
    private clock: Clock,
    private send: Post,
    private report: (message: string) => void,
  ) {
    this.signups = new SignupIntents(db);
  }
  static open(
    root: string,
    data: string,
    config: Config,
    url: URL,
    key: string,
    reply: string,
    clock: Clock,
    send: Post,
    report: (message: string) => void,
  ) {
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
      const binding = JSON.stringify([
        config.appId,
        data,
        url.href,
        ...(config.id ? [config.id] : []),
      ]);
      db.run("INSERT OR IGNORE INTO owner VALUES(1,?)", [binding]);
      if (
        db.query<{ binding: string }, []>("SELECT binding FROM owner").get()?.binding !== binding
      ) {
        throw new Error("Webhook queue belongs to another application or destination");
      }
      return new Receiver(config, url, key, reply, db, clock, send, report);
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
  private async attempt(id: string, event: string, data: Data, mode: "policy" | "notify") {
    const nonce = this.config.id ? crypto.randomUUID() : undefined;
    const body = JSON.stringify({
      id,
      event,
      nonce,
      mode: nonce ? mode : undefined,
      subscription: this.config.id,
      timestamp: Math.floor(this.now() / 1000),
      appId: this.config.appId,
      data: JSON.parse(this.payload(data)) as Data,
    });
    if (Buffer.byteLength(body) > 131_072) {
      throw new Error("Webhook envelope too large");
    }
    const reply = await this.send(this.url, this.config.ip ?? "", body, sign(this.key, body));
    if (!nonce && mode === "notify") {
      return;
    }
    if (!authentic(this.reply, reply.body, reply.signature)) {
      throw new Error("Invalid webhook signature");
    }
    const result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(reply.body)) as {
      id?: unknown;
      nonce?: unknown;
      allow?: unknown;
      ack?: unknown;
    };
    if (
      result.id !== id ||
      result.nonce !== nonce ||
      Object.keys(result).length !== (nonce ? 3 : 2) ||
      (mode === "policy" ? result.allow : result.ack) !== true
    ) {
      throw new Error("Webhook refused");
    }
  }
  hasPolicy(event: string, collectionId: string) {
    return this.matches({ collectionId }) && this.config.policy.includes(event);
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
      await this.attempt(id, event, data, "policy");
      return true;
    } catch {
      return false;
    } finally {
      this.active--;
    }
  }
  private payload(data: Data) {
    const safe = { ...data };
    if (safe.fields) {
      if (this.config.fields && this.matches(data)) {
        safe.fields = Object.fromEntries(
          Object.entries(safe.fields).filter(([name]) => this.config.fields?.includes(name)),
        );
      } else {
        delete safe.fields;
      }
    }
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
        await this.attempt(job.id, job.event, data, "notify");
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
