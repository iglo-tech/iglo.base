// The generated external-auth row ID is a commit witness for managed signup.
// It is created in the account transaction and never sent to the receiver.
import type { Database } from "bun:sqlite";
import type { RecordsApp } from "@/records/record-query";
import { findFirstExternalAuthByExpr } from "@/records/external-auth-query";
import { HashExp } from "@/db/dbx/expression";
import { isNoRows } from "@/records/record-save";

interface Intent {
  id: string;
  link: string;
  collectionId: string;
  recordId: string;
}

export class SignupIntents {
  constructor(private db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS signup_intents(
      id TEXT PRIMARY KEY, link TEXT NOT NULL, collectionId TEXT NOT NULL,
      recordId TEXT NOT NULL, event TEXT NOT NULL, data TEXT NOT NULL
    )`);
  }

  prepare(link: string, collectionId: string, recordId: string, event: string, data: string) {
    const id = crypto.randomUUID();
    this.db.run("INSERT INTO signup_intents VALUES(?,?,?,?,?,?)", [
      id,
      link,
      collectionId,
      recordId,
      event,
      data,
    ]);
    return id;
  }

  finish(id: string, committed: boolean, now: number) {
    this.db.transaction(() => {
      if (committed) {
        this.db.run(
          "INSERT INTO jobs(id,event,data,attempts,due) SELECT id,event,data,0,? FROM signup_intents WHERE id=?",
          [now, id],
        );
      }
      this.db.run("DELETE FROM signup_intents WHERE id=?", [id]);
    })();
  }

  recover(app: RecordsApp, now: number) {
    const pending = this.db
      .query<Intent, []>("SELECT id,link,collectionId,recordId FROM signup_intents")
      .all();
    for (const item of pending) {
      let committed = false;
      try {
        findFirstExternalAuthByExpr(
          app,
          new HashExp({
            id: item.link,
            collectionRef: item.collectionId,
            recordRef: item.recordId,
          }),
        );
        committed = true;
      } catch (error) {
        if (!isNoRows(error)) {
          throw error;
        }
      }
      this.finish(item.id, committed, now);
    }
  }
}
