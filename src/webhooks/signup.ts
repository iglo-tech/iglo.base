// The generated external-auth row ID is a commit witness for managed signup.
// It is created in the account transaction and never sent to the receiver.
import type { Database } from "bun:sqlite";
import { findRecordById } from "@/records/record-query";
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

  // Transfer ownership of the same event. The ordinary completion handler
  // will find no pending row, including when activation is interrupted.
  prepare(id: string, link: string, collectionId: string, recordId: string) {
    this.db.transaction(() => {
      this.db.run("INSERT INTO signup_intents SELECT id,?,?,?,event,data FROM pending WHERE id=?", [
        link,
        collectionId,
        recordId,
        id,
      ]);
      if (this.db.run("DELETE FROM pending WHERE id=?", [id]).changes !== 1) {
        throw new Error("Missing staged signup notification");
      }
    })();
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
      // The owner can unlink while a failed promotion awaits restart.
      // An account alone cannot prove this exact transaction committed.
      if (!committed) {
        try {
          findRecordById(app, item.collectionId, item.recordId);
          this.db.transaction(() => {
            this.db.run(
              "INSERT INTO pending(id,event,data,created) SELECT id,event,data,? FROM signup_intents WHERE id=?",
              [now, item.id],
            );
            this.db.run("DELETE FROM signup_intents WHERE id=?", [item.id]);
          })();
          continue;
        } catch (error) {
          if (!isNoRows(error)) {
            throw error;
          }
        }
      }
      this.finish(item.id, committed, now);
    }
  }
}
