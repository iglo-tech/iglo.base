// Upstream: core/field_file.go (processFilesToUpload), split around a
// transaction
//
// Upstream uploads a record's files from inside the save, so also from inside
// a batch's or an OAuth2 sign-up's transaction. Network calls never run in a
// write transaction (AGENTS.md), and those transactions run synchronously
// (D8, D28). So with S3 enabled their callers store the files here first, and
// the save only checks on the File what happened to them (src/fields/file.ts):
//
//   - a file is stored under its record's id: the one the request gave, or one
//     reserved here that the new record takes (src/records/record-save.ts);
//   - a failed upload is kept on the File and reported by the save that
//     reaches it, so what the client gets is what upstream's order gives:
//     an earlier item's validation error goes first;
//   - after the first failure nothing more is sent: the rest get its error;
//   - finish() deletes what no committed record refers to and the save did not
//     try to clean up itself.
//
// Some unreferenced files stay, as upstream's do: the save's own cleanup
// (deleteNewlyUploadedFiles in src/fields/file.ts) refuses to delete under an
// id that belongs to a record by then. That is the loser of concurrent
// creates of one id, and a delete and create of one id in a batch that rolls
// back. They cannot be downloaded.
//
// A file the save will refuse is not sent when that is known here: the
// record's id cannot be used (a new record's belongs to another record), or
// the file is over its field's size limit.
// Then the save fails in its validation, before it looks for the upload.
// But the id of an existing record is known here to callers the rules will
// refuse too, and a skipped upload would show them by the response time that the
// record exists. So unless the caller is a superuser, those files are stored
// under a random id in place of the record's, and deleted once the
// transaction ended.
//
// Files of a rejected request do reach S3 for as long as the request runs,
// which upstream's order avoids: a rule is only evaluated in the transaction.

import type { App } from "@/app/app";
import type { Collection } from "@/collections/collection-model";
import { FieldNameId } from "@/fields/field";
import type { DataMap } from "@/records/record-model";
import { newRecord } from "@/records/record-model";
import { autogenerateModifier, TextField } from "@/fields/text";
import { findRecordById } from "@/records/record-query";
import type { File } from "@/tools/filesystem/file";
import { pseudorandomString } from "@/tools/security/random";
import { randomStringByRegex } from "@/tools/security/random-by-regex";
import { toString } from "@/tools/types/cast";
import { isInstance } from "@/tools/types/is-instance";
import { UniqueId } from "@/validators/db";

export interface UploadTarget {
  collection: Collection;
  // "" for a record whose id is generated
  recordId: string;
  // the save cannot succeed when a record with recordId exists already
  mustBeNew: boolean;
  // the caller passes every rule
  superuser: boolean;
  files: Array<File>;
}

// the files stored for one transaction
export class PreUploads {
  readonly #app: App;
  readonly #files: Array<File>;

  constructor(app: App, files: Array<File>) {
    this.#app = app;
    this.#files = files;
  }

  // Deletes the stored files that no record of the ended transaction refers
  // to, but for those the save's own cleanup took over (preUpload is null). A
  // failed delete is logged, as the failed cleanup of a save is.
  async finish(committed: boolean): Promise<void> {
    const leftover = this.#files.filter((file) => {
      const preUpload = file.preUpload;
      return preUpload !== null && preUpload.error === null && !(committed && preUpload.saved);
    });
    if (leftover.length === 0) {
      return;
    }

    let fsys;
    try {
      fsys = this.#app.filesystem.newFilesystem();
    } catch (error) {
      this.#logFailure(leftover, error);
      return;
    }

    try {
      for (const file of leftover) {
        const key = (file.preUpload as NonNullable<File["preUpload"]>).key;
        file.preUpload = null;
        try {
          await fsys.delete(key);
        } catch (error) {
          this.#logFailure([file], error);
        }
      }
    } finally {
      fsys.close();
    }
  }

  #logFailure(files: Array<File>, err: unknown): void {
    this.#app.logger.warn("Failed to cleanup the new uploaded file after record db write failure", {
      error: err,
      failedToDelete: files.map((f) => f.name),
    });
  }
}

// Returns the submitted data with an "id:autogenerate" modifier resolved, so
// that the save takes the id the files are stored under.
export function resolveIdModifier(collection: Collection, data: DataMap): DataMap {
  const key = FieldNameId + autogenerateModifier;
  if (!Object.hasOwn(data, key)) {
    return data;
  }

  const { [key]: value, ...rest } = data;
  const resolved = newRecord(collection).replaceModifiers({ [key]: value });
  return { ...rest, [FieldNameId]: toString(resolved[FieldNameId]) };
}

interface UploadPlace {
  // the id of the record to save
  recordId: string;
  // the id in the files' keys
  directory: string;
}

// where a target's files are stored, or null when the save cannot get to its
// upload and that is no secret. The id field checks only a new record's id: an
// existing one may come from an import (core/field_text.go).
function uploadPlace(app: App, target: UploadTarget): UploadPlace | null {
  const field = target.collection.fields.getByName(FieldNameId);
  if (!isInstance(TextField, field)) {
    return null;
  }

  let recordId = target.recordId;
  if (recordId === "") {
    if (field.autogeneratePattern === "") {
      return null;
    }
    recordId = randomStringByRegex(field.autogeneratePattern);
  }

  const valid = field.validatePlainValue(recordId) === null;
  if (target.mustBeNew && !valid) {
    return null;
  }

  const usable = target.mustBeNew
    ? !recordMayExist(app, target, recordId)
    : valid || recordExists(app, target, recordId);
  if (usable) {
    return { recordId, directory: recordId };
  }

  return target.superuser ? null : { recordId, directory: pseudorandomString(15) };
}

function recordExists(app: App, target: UploadTarget, id: string): boolean {
  try {
    findRecordById(app, target.collection, id);
    return true;
  } catch {
    return false;
  }
}

// a failed lookup counts as an existing record, as in validators.UniqueId
function recordMayExist(app: App, target: UploadTarget, id: string): boolean {
  const idError = UniqueId(app.databases.concurrentDB(), target.collection.name)(id);
  return idError !== null;
}

// Stores the targets' files, before the transaction that saves them opens. A
// local storage is written by the save itself, inside the transaction.
export async function preUploadFiles(
  app: App,
  targets: ReadonlyArray<UploadTarget>,
): Promise<PreUploads> {
  const stored: Array<File> = [];
  if (!app.settings.S3.Enabled) {
    return new PreUploads(app, stored);
  }

  // oxlint-disable-next-line quality/no-known-value-widening -- a caught value of any thrown type (newFilesystem), kept on each pre-upload as the error it was thrown as
  let failure: unknown = null;
  let fsys;
  try {
    fsys = app.filesystem.newFilesystem();
  } catch (error) {
    failure = error;
  }

  try {
    for (const target of targets) {
      const place = uploadPlace(app, target);
      if (place === null) {
        continue;
      }
      const { recordId, directory } = place;

      for (const file of target.files) {
        const key = target.collection.baseFilesPath() + "/" + directory + "/" + file.name;
        const preUpload = { recordId, key, error: failure, saved: false };
        file.preUpload = preUpload;
        if (failure !== null || fsys === undefined) {
          continue;
        }

        stored.push(file);
        try {
          await fsys.uploadFile(file, key);
        } catch (error) {
          preUpload.error = error;
          failure = error;
        }
      }
    }
  } finally {
    fsys?.close();
  }

  return new PreUploads(app, stored);
}
