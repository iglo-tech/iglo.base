// Upstream: core/field_file.go
//
// Intercept stores the new uploads before the record row is written
// (processFilesToUpload) and removes them when the write fails
// (afterRecordExecuteFailure, or deleteNewlyUploadedFiles when a commit
// outside a transaction fails); after a successful save it deletes the
// files the save removed from the value (rememberFilesToDelete,
// processFilesToDelete), with their thumbs. Errors upstream only logs go to
// the app logger.
//
// The storage work is written as generators that yield each storage call's
// result. On the local storage (src/tools/filesystem/filesystem.ts) the calls
// are synchronous, so Intercept stays synchronous inside a write transaction
// (D8, M1.8c). On S3 they return promises, and Intercept returns one: a route
// reaches the Execute actions outside of any transaction, as the transactions
// of a save open inside them. Network calls never run inside a transaction,
// so a caller that saves files in one uploads them first
// (src/files/pre-upload.ts): processFilesToUpload then only reports what that
// upload left on the File, at the point where upstream's upload would fail,
// and anything left behind is deleted by that caller once the transaction
// ended. A save that reaches S3 uploads any other way (a migration) fails.
//
// Values: a record value is a file name (string), a File
// (src/tools/filesystem/file.ts, a new upload) or an array of both. A JS
// array is Go's []any (each element is normalized on its own); Go's typed
// []string and []*filesystem.File give the same result for the values
// callers store.
//
// Not ported: the deprecation log line of the ":uploaded" getter (the
// fields have no logger, and upstream writes it with the standard log
// package, outside its app logger).

import {
  DefaultFieldHelpValidationRule,
  DefaultFieldIdValidationRule,
  DefaultFieldNameValidationRule,
  FieldNameId,
  InterceptorActionCreateExecute,
  InterceptorActionUpdateExecute,
  internalCustomFieldKeyPrefix,
  marshalStruct,
  maxSafeJSONInt,
  InterceptorActionAfterCreate,
  InterceptorActionAfterCreateError,
  InterceptorActionAfterUpdate,
  InterceptorActionAfterUpdateError,
} from "@/fields/field";
import type {
  DriverValuer,
  Field,
  FieldApp,
  FieldCollection,
  FieldRecord,
  GetterFinder,
  GetterFunc,
  InterceptorApp,
  InterceptorRecord,
  MaxBodySizeCalculator,
  MultiValuer,
  RecordInterceptor,
  SetterFinder,
  SetterFunc,
} from "@/fields/field";
import { joinErrors, wrapError } from "@/collections/view";
import { isNotFound } from "@/tools/filesystem/blob/bucket";
import { File } from "@/tools/filesystem/file";
import { TextField } from "@/fields/text";
import { ThumbSizeRegex } from "@/tools/filesystem/filesystem";
import type { System } from "@/tools/filesystem/filesystem";
import type { S3System } from "@/tools/filesystem/s3-system";
import { toUniqueStringSlice } from "@/tools/list/list";
import { lazyMustCompile } from "@/tools/regexp/regexp";
import {
  anyType,
  boolType,
  bytesToText,
  goInt,
  int64Type,
  intType,
  sliceOf,
  stringType,
  textToBytes,
  unmarshalStruct,
} from "@/tools/types/go-json";
import type { GoInt } from "@/tools/types/go-json";
import type { JSONArray } from "@/tools/types/json-array";
import { Each } from "@/validation/each";
import { Errors, NewError } from "@/validation/error";
import { Length } from "@/validation/length";
import { Match } from "@/validation/match";
import { Max, Min } from "@/validation/minmax";
import { NotIn } from "@/validation/not-in";
import { ErrRequired } from "@/validation/required";
import { Field as StructField, ValidateStruct } from "@/validation/struct";
import { By } from "@/validation/validation";
import { UploadedFileMimeType, UploadedFileSize } from "@/validators/file";
import { UniqueId } from "@/validators/db";
import { isInstance } from "@/tools/types/is-instance";

export const FieldTypeFile = "file";

// DefaultFileFieldMaxSize: 5 MiB
export const DefaultFileFieldMaxSize = 5 * 2 ** 20;

const looseFilenameRegex = lazyMustCompile(String.raw`^[^\./\\][^/\\]+$`);

// the record keys of the files to delete after a save and of the files
// uploaded by it (used by Intercept)
export const deletedFilesPrefix = internalCustomFieldKeyPrefix + "_deletedFilesPrefix_";
export const uploadedFilesPrefix = internalCustomFieldKeyPrefix + "_uploadedFilesPrefix_";

// FileField defines "file" type field for managing record file(s).
//
// Only the file name is stored as part of the record value. New files (aka.
// files to upload) are expected to be of File.
//
// If MaxSelect is not set or <= 1, then the field value is expected to be a
// single record id.
//
// If MaxSelect is > 1, then the field value is expected to be a slice of
// record ids.
//
// The respective zero record field value is either empty string (single)
// or empty string slice (multiple).
//
// ---
//
// The following additional setter keys are available:
//
//   - "fieldName+" - append one or more files to the existing record one.
//     For example:
//
//     // ["old1.txt", "old2.txt", "new1_ajkvass.txt", "new2_klhfnwd.txt"]
//     record.set("documents+", [new1, new2])
//
//   - "+fieldName" - prepend one or more files to the existing record one.
//     For example:
//
//     // ["new1_ajkvass.txt", "new2_klhfnwd.txt", "old1.txt", "old2.txt"]
//     record.set("+documents", [new1, new2])
//
//   - "fieldName-" - subtract/delete one or more files from the existing
//     record one. For example:
//
//     // ["old2.txt"]
//     record.set("documents-", "old1.txt")
export class FileField
  implements
    Field,
    MultiValuer,
    DriverValuer,
    GetterFinder,
    SetterFinder,
    MaxBodySizeCalculator,
    RecordInterceptor
{
  // Name (required) is the unique name of the field.
  name = "";

  // Id is the unique stable field identifier.
  //
  // It is automatically generated from the name when adding to a
  // collection FieldsList.
  id = "";

  // System prevents the renaming and removal of the field.
  system = false;

  // Hidden hides the field from the API response.
  hidden = false;

  // ---

  // Presentable hints the Dashboard UI to use the underlying field record
  // value in the relation preview label.
  presentable = false;

  // Help is an extra text explaining what the field is about. It is
  // usually shown in Dashboard UI under the field input.
  help = "";

  // MaxSize specifies the maximum size of a single uploaded file (in bytes
  // and up to 2^53-1).
  //
  // If zero, a default limit of 5MB is applied.
  maxSize: GoInt = 0;

  // MaxSelect specifies the max allowed files.
  //
  // For multiple files the value must be > 1, otherwise fallbacks to
  // single (default).
  maxSelect: GoInt = 0;

  // MimeTypes specifies an optional list of the allowed file mime types.
  //
  // Leave it empty to disable the validator.
  mimeTypes: Array<string> = [];

  // Thumbs specifies an optional list of the supported thumbs for image
  // based files.
  //
  // Each entry must be in one of the following formats:
  //
  //   - WxH  (eg. 100x300) - crop to WxH viewbox (from center)
  //   - WxHt (eg. 100x300t) - crop to WxH viewbox (from top)
  //   - WxHb (eg. 100x300b) - crop to WxH viewbox (from bottom)
  //   - WxHf (eg. 100x300f) - fit inside a WxH viewbox (without cropping)
  //   - 0xH  (eg. 0x300)    - resize to H height preserving the aspect ratio
  //   - Wx0  (eg. 100x0)    - resize to W width preserving the aspect ratio
  thumbs: Array<string> = [];

  // Protected files use the record view rule. Without a valid file token
  // the rule is evaluated as a guest.
  protected: boolean;

  // Required will require the field value to have at least one file.
  required = false;

  constructor(init: Partial<FileFieldSettings> = {}) {
    Object.assign(this, init);
    this.protected = init.protected ?? true;
  }

  // Type implements [Field.Type] interface method.
  type(): string {
    return FieldTypeFile;
  }

  // GetId implements [Field.GetId] interface method.
  getId(): string {
    return this.id;
  }

  // SetId implements [Field.SetId] interface method.
  setId(id: string): void {
    this.id = id;
  }

  // GetName implements [Field.GetName] interface method.
  getName(): string {
    return this.name;
  }

  // SetName implements [Field.SetName] interface method.
  setName(name: string): void {
    this.name = name;
  }

  // GetSystem implements [Field.GetSystem] interface method.
  getSystem(): boolean {
    return this.system;
  }

  // SetSystem implements [Field.SetSystem] interface method.
  setSystem(system: boolean): void {
    this.system = system;
  }

  // GetHidden implements [Field.GetHidden] interface method.
  getHidden(): boolean {
    return this.hidden;
  }

  // SetHidden implements [Field.SetHidden] interface method.
  setHidden(hidden: boolean): void {
    this.hidden = hidden;
  }

  // IsMultiple implements MultiValuer interface and checks whether the
  // current field options support multiple values.
  isMultiple(): boolean {
    return this.maxSelect > 1;
  }

  // ColumnType implements [Field.ColumnType] interface method.
  columnType(_app: FieldApp): string {
    if (this.isMultiple()) {
      return "JSON DEFAULT '[]' NOT NULL";
    }

    return "TEXT DEFAULT '' NOT NULL";
  }

  // PrepareValue implements [Field.PrepareValue] interface method.
  prepareValue(_record: FieldRecord, raw: unknown): [unknown, Error | null] {
    return [this.normalizeValue(raw), null];
  }

  // DriverValue implements the [DriverValuer] interface. A multiple value
  // is a types.JSONArray (an array here); the db layer stores it with
  // JSONArray's Value (jsonArrayValue in src/tools/types/json-array.ts).
  driverValue(record: FieldRecord): [unknown, Error | null] {
    const files = this.toSliceValue(record.getRaw(this.name));

    if (this.isMultiple()) {
      const ja: JSONArray<string> = files.map((v) => this.getFileName(v));
      return [ja, null];
    }

    if (files.length === 0) {
      return ["", null];
    }

    return [this.getFileName(files.at(-1)), null];
  }

  // ValidateSettings implements [Field.ValidateSettings] interface method.
  validateSettings(_app: FieldApp, _collection: FieldCollection): Error | null {
    return ValidateStruct(
      StructField("id", this.id, By(DefaultFieldIdValidationRule)),
      StructField("name", this.name, By(DefaultFieldNameValidationRule)),
      StructField("help", this.help, By(DefaultFieldHelpValidationRule)),
      StructField("maxSelect", this.maxSelect, Min(0), Max(maxSafeJSONInt)),
      StructField("maxSize", this.maxSize, Min(0), Max(maxSafeJSONInt)),
      StructField(
        "thumbs",
        this.thumbs,
        Each(NotIn("0x0", "0x0t", "0x0b", "0x0f"), Match(ThumbSizeRegex)),
      ),
    );
  }

  // ValidateValue implements [Field.ValidateValue] interface method.
  validateValue(app: FieldApp, record: FieldRecord): Error | null {
    const files = this.toSliceValue(record.getRaw(this.name));
    if (files.length === 0) {
      if (this.required) {
        return ErrRequired;
      }
      return null; // nothing to check
    }

    // validate existing and disallow new plain string filenames submission
    // (new files must be File)
    // ---
    const oldExistingStrings = this.toSliceValue(this.getLatestOldValue(app, record));
    const existingStrings: Array<unknown> = this.extractPlainStrings(files);
    const addedStrings = this.excludeFiles(existingStrings, oldExistingStrings);

    if (addedStrings.length > 0) {
      const invalidFiles = addedStrings.map((invalid) => {
        // the first 250 bytes (Go's invalidStr[:250])
        const b = textToBytes(invalid as string);
        return b.length > 250 ? bytesToText(b.subarray(0, 250)) : (invalid as string);
      });

      return NewError("validation_invalid_file", "Invalid new files: {{.invalidFiles}}.").setParams(
        { invalidFiles },
      );
    }

    const maxSelect = this.getMaxSelect();
    if (files.length > maxSelect) {
      return NewError(
        "validation_too_many_files",
        "The maximum allowed files is {{.maxSelect}}",
      ).setParams({ maxSelect });
    }

    // validate uploaded
    // ---
    const uploads = this.extractUploadableFiles(files);
    for (const upload of uploads) {
      // loosely check the filename just in case it was manually changed after the normalization
      let err = Length(1, 150).validate(upload.name);
      if (err !== null) {
        return err;
      }
      err = Match(looseFilenameRegex).validate(upload.name);
      if (err !== null) {
        return err;
      }

      // check size
      err = UploadedFileSize(this.getMaxSize())(upload);
      if (err !== null) {
        return err;
      }

      // check type
      if (this.mimeTypes.length > 0) {
        err = UploadedFileMimeType(this.mimeTypes)(upload);
        if (err !== null) {
          return err;
        }
      }
    }

    return null;
  }

  // maxSize() of upstream (a getter here: maxSize is the setting)
  private getMaxSize(): GoInt {
    if (this.maxSize <= 0) {
      return DefaultFileFieldMaxSize;
    }

    return this.maxSize;
  }

  // maxSelect() of upstream (a getter here: maxSelect is the setting)
  private getMaxSelect(): GoInt {
    if (this.maxSelect <= 1) {
      return 1;
    }

    return this.maxSelect;
  }

  // Intercept implements the [RecordInterceptor] interface.
  //
  // It stays synchronous unless a storage call or actionFunc is async (see
  // the top of the file).
  intercept(
    app: InterceptorApp,
    record: InterceptorRecord,
    actionName: string,
    actionFunc: () => void | Promise<void>,
  ): void | Promise<void> {
    switch (actionName) {
      case InterceptorActionCreateExecute:
      case InterceptorActionUpdateExecute:
        return drive(this.onExecute(app, record, actionFunc));
      case InterceptorActionAfterCreateError:
      case InterceptorActionAfterUpdateError:
        // when in transaction we assume that the error was handled by afterRecordExecuteFailure
        if (app.isTransactional()) {
          return actionFunc();
        }
        return drive(this.onAfterError(app, record, actionFunc));
      case InterceptorActionAfterCreate:
      case InterceptorActionAfterUpdate:
        record.setRaw(uploadedFilesPrefix + this.name, null);
        return drive(this.onAfterSuccess(app, record, actionFunc));
      default:
        return actionFunc();
    }
  }

  private *onExecute(
    app: InterceptorApp,
    record: InterceptorRecord,
    actionFunc: () => void | Promise<void>,
  ): StorageSteps<void> {
    const oldValue = this.getLatestOldValue(app, record);

    yield* this.processFilesToUpload(app, record);

    try {
      yield actionFunc();
    } catch (error) {
      // oxlint-disable-next-line quality/no-known-value-widening -- a caught value of any thrown type from the cleanup, joined unchanged into the error
      let cleanupErr: unknown = null;
      try {
        yield* this.afterRecordExecuteFailure(app, record);
      } catch (error_) {
        cleanupErr = error_;
      }
      // errors.Join(err, cleanupErr): a joined error even when the cleanup
      // succeeded, which the request log's details show
      throw cleanupErr === null
        ? new AggregateError([error], (error as Error).message)
        : joinErrors([error, cleanupErr]);
    }

    this.rememberFilesToDelete(record, oldValue);

    this.afterRecordExecuteSuccess(record);
  }

  private *onAfterError(
    app: InterceptorApp,
    record: InterceptorRecord,
    actionFunc: () => void | Promise<void>,
  ): StorageSteps<void> {
    const [failedToDelete, deleteErr] = yield* this.deleteNewlyUploadedFiles(app, record);
    if (deleteErr !== null) {
      app.logger.warn("Failed to cleanup all new files after record commit failure", {
        error: deleteErr,
        failedToDelete,
      });
    }

    record.setRaw(deletedFilesPrefix + this.name, null);

    if (record.isNew()) {
      // try to delete the record directory if there are no other files
      //
      // note: executed only on create failure to avoid accidentally
      // deleting a concurrently updating directory due to the
      // eventual consistent nature of some storage providers
      try {
        yield* this.deleteEmptyRecordDir(app, record);
      } catch (error) {
        app.logger.warn("Failed to delete empty dir after new record commit failure", {
          error,
        });
      }
    }

    yield actionFunc();
  }

  private *onAfterSuccess(
    app: InterceptorApp,
    record: InterceptorRecord,
    actionFunc: () => void | Promise<void>,
  ): StorageSteps<void> {
    yield* this.processFilesToDelete(app, record);

    yield actionFunc();
  }

  // the id the record's files were stored under before its transaction
  // opened ("" when they were not), which a new record takes
  preUploadedId(record: InterceptorRecord): string {
    for (const upload of this.extractUploadableFiles(this.toSliceValue(record.getRaw(this.name)))) {
      if (upload.preUpload !== null) {
        return upload.preUpload.recordId;
      }
    }

    return "";
  }

  // whether the field accepts a file of this size
  allowsSize(size: number): boolean {
    return size <= this.getMaxSize();
  }

  // CalculateMaxBodySize implements the [MaxBodySizeCalculator] interface.
  // The int64 product wraps around on overflow, as in Go.
  calculateMaxBodySize(): GoInt {
    return goInt(BigInt.asIntN(64, BigInt(this.getMaxSize()) * BigInt(this.getMaxSelect())));
  }

  // getLatestOldValue: the field value of the latest saved record (read
  // again from the database for a record that is not new), else the
  // record's original value. The record save chain (src/records) passes
  // ValidateValue the interceptor app and a Record, which can look the
  // record up; other callers get the original value.
  // oxlint-disable-next-line quality/no-unknown-returns -- the field's stored value (getRaw: any value of any kind)
  private getLatestOldValue(app: FieldApp, record: FieldRecord): unknown {
    if (!record.isNew() && isInterceptorApp(app) && isInterceptorRecord(record)) {
      try {
        const latestOriginal = app.findRecordById(record.collection(), record.lastSavedPK());
        return latestOriginal.getRaw(this.name);
      } catch {
        // fall back to the original value
      }
    }

    return record.original().getRaw(this.name);
  }

  private afterRecordExecuteSuccess(record: InterceptorRecord): void {
    const uploaded = filesOf(record.getRaw(uploadedFilesPrefix + this.name));

    // replace the uploaded file objects with their plain string names
    const newValue = this.toSliceValue(record.getRaw(this.name));
    for (const [i, v] of newValue.entries()) {
      if (isInstance(File, v)) {
        if (v.preUpload !== null) {
          v.preUpload.saved = true;
        }
        uploaded.push(v);
        newValue[i] = v.name;
      }
    }
    this.setValue(record, newValue);

    record.setRaw(uploadedFilesPrefix + this.name, uploaded);
  }

  // Throws the delete error.
  private *afterRecordExecuteFailure(
    app: InterceptorApp,
    record: InterceptorRecord,
  ): StorageSteps<void> {
    const uploaded = this.extractUploadableFiles(this.toSliceValue(record.getRaw(this.name)));

    const toDelete = uploaded.map((file) => file.name);

    // delete previously uploaded files
    const [failedToDelete, deleteErr] = yield* this.deleteFilesByNamesList(
      app,
      record,
      toUniqueStringSlice(toDelete),
    );

    if (failedToDelete.length > 0) {
      app.logger.warn("Failed to cleanup the new uploaded file after record db write failure", {
        error: deleteErr,
        failedToDelete,
      });
    }

    if (deleteErr !== null) {
      throw deleteErr;
    }
  }

  // Throws the filesystem or delete error.
  private *deleteEmptyRecordDir(
    app: InterceptorApp,
    record: InterceptorRecord,
  ): StorageSteps<void> {
    // upstream also deletes inside this transaction. Network calls never run
    // in one, and a local delete follows without giving up the event loop.
    app.runInTransaction((txApp) => this.validateRecordForFilesOP(txApp, record));
    const fsys = app.newFilesystem();
    try {
      const dir = record.baseFilesPath();

      if (!((yield fsys.isEmptyDir(dir)) as boolean)) {
        return; // no-op
      }

      try {
        yield fsys.delete(dir);
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    } finally {
      fsys.close();
    }
  }

  // Throws the delete error.
  private *processFilesToDelete(
    app: InterceptorApp,
    record: InterceptorRecord,
  ): StorageSteps<void> {
    const markedForDelete = stringsOf(record.getRaw(deletedFilesPrefix + this.name));
    if (markedForDelete.length === 0) {
      return;
    }

    this.validateRecordForFilesOP(app, record);

    const old: Array<unknown> = markedForDelete;
    const nw: Array<unknown> = this.extractPlainStrings(
      this.toSliceValue(record.getRaw(this.name)),
    );
    const diff = this.excludeFiles(old, nw);

    const toDelete = diff.map((del) => this.getFileName(del));

    const [failedToDelete, err] = yield* this.deleteFilesByNamesList(
      app,
      record,
      toUniqueStringSlice(toDelete),
    );

    record.setRaw(
      deletedFilesPrefix + this.name,
      failedToDelete.length > 0 ? failedToDelete : null,
    );

    if (err !== null) {
      throw err;
    }
  }

  private rememberFilesToDelete(record: InterceptorRecord, oldValue: unknown): void {
    const old: Array<unknown> = this.extractPlainStrings(this.toSliceValue(oldValue));
    const nw: Array<unknown> = this.extractPlainStrings(
      this.toSliceValue(record.getRaw(this.name)),
    );
    const diff = this.excludeFiles(old, nw);

    const toDelete = stringsOf(record.getRaw(deletedFilesPrefix + this.name));

    for (const del of diff) {
      toDelete.push(this.getFileName(del));
    }

    record.setRaw(deletedFilesPrefix + this.name, toDelete);
  }

  // Throws the upload error (after removing the files it uploaded).
  private *processFilesToUpload(
    app: InterceptorApp,
    record: InterceptorRecord,
  ): StorageSteps<void> {
    const uploads = this.extractUploadableFiles(this.toSliceValue(record.getRaw(this.name)));
    if (uploads.length === 0) {
      return;
    }

    this.validateRecordForFilesOP(app, record);

    const fsys = app.newFilesystem();
    const failed: Array<unknown> = []; // list of upload errors
    const succeeded: Array<string> = []; // list of uploaded file names
    try {
      for (const upload of uploads) {
        const path = record.baseFilesPath() + "/" + upload.name;
        try {
          if (upload.preUpload !== null || (fsys.remote && app.isTransactional())) {
            checkPreUpload(upload, path);
          } else {
            yield fsys.uploadFile(upload, path);
          }
          succeeded.push(upload.name);
        } catch (error) {
          failed.push(wrapError(JSON.stringify(upload.name), error));
          break; // for now stop on the first error since we currently don't allow partial uploads
        }
      }
    } finally {
      fsys.close();
    }

    if (failed.length > 0) {
      // cleanup - try to delete the successfully uploaded files (if any)
      const [, cleanupErr] = yield* this.deleteFilesByNamesList(app, record, succeeded);
      if (cleanupErr !== null) {
        failed.push(cleanupErr);
      }

      throw wrapError("failed to upload all files", joinErrors(failed));
    }
  }

  // Returns the files that failed to delete and the error, if any.
  private *deleteNewlyUploadedFiles(
    app: InterceptorApp,
    record: InterceptorRecord,
  ): StorageSteps<[Array<string>, unknown]> {
    const uploaded = filesOf(record.getRaw(uploadedFilesPrefix + this.name));
    if (uploaded.length === 0) {
      return [[], null];
    }

    const names = uploaded.map((file) => file.name);

    // deleted here, not by the caller that uploaded them
    for (const file of uploaded) {
      file.preUpload = null;
    }

    const [failed, err] = yield* this.deleteFilesByNamesList(
      app,
      record,
      toUniqueStringSlice(names),
    );
    if (err !== null) {
      return [failed, err];
    }

    record.setRaw(uploadedFilesPrefix + this.name, null);
    return [[], null];
  }

  // deleteFilesByNamesList deletes a list of record files by their names.
  // Returns the failed/remaining files and the error.
  private *deleteFilesByNamesList(
    app: InterceptorApp,
    record: InterceptorRecord,
    filenames: Array<string>,
  ): StorageSteps<[Array<string>, Error | null]> {
    if (filenames.length === 0) {
      return [[], null]; // nothing to delete
    }

    try {
      this.validateRecordForFilesOP(app, record);
    } catch (error) {
      return [filenames, toError(error)];
    }

    let fsys: System | S3System;
    try {
      fsys = app.newFilesystem();
    } catch (error) {
      return [filenames, toError(error)];
    }

    if (fsys.remote && app.isTransactional()) {
      // no network calls in a transaction: these files were stored before
      // it opened, and whoever stored them deletes them once it ended
      fsys.close();
      return [[], null];
    }

    filenames = [...filenames];
    const failures: Array<unknown> = [];

    try {
      for (let i = filenames.length - 1; i >= 0; i--) {
        const filename = filenames[i] as string;
        if (filename === "" || filename.includes("/") || filename.includes("\\")) {
          continue; // empty or not a plain filename
        }

        const path = record.baseFilesPath() + "/" + filename;

        // oxlint-disable-next-line quality/no-known-value-widening -- a caught value of any thrown type from fsys.delete, tested against null and passed to wrapError unchanged
        let deleteErr: unknown = null;
        try {
          yield fsys.delete(path);
        } catch (error) {
          deleteErr = error;
        }
        if (deleteErr !== null && !isNotFound(deleteErr)) {
          // store the delete error
          failures.push(wrapError(`file ${i} (${JSON.stringify(filename)})`, deleteErr));
        } else {
          // remove the deleted file from the list
          filenames.splice(i, 1);

          // try to delete the related file thumbs (if any)
          const thumbsErr = (yield fsys.deletePrefix(
            record.baseFilesPath() + "/thumbs_" + filename + "/",
          )) as Array<unknown>;
          if (thumbsErr.length > 0) {
            app.logger.warn("Failed to delete file thumbs", { error: joinErrors(thumbsErr) });
          }
        }
      }
    } finally {
      fsys.close();
    }

    if (failures.length > 0) {
      return [filenames, wrapError("failed to delete all files", joinErrors(failures))];
    }

    return [[], null];
  }

  // validateRecordForFilesOP performs minimal checks to ensure that
  // the record can be safely utilized for file operations. Throws the
  // validation Errors.
  private validateRecordForFilesOP(app: InterceptorApp, record: InterceptorRecord): void {
    if (!record.isNew()) {
      return;
    }

    if (record.id === "") {
      throw new Errors({
        [FieldNameId]: NewError("validation_missing_id", "The record id is missing."),
      });
    }

    const idField = [...record.collection().fields].find((f) => f.getName() === FieldNameId);
    if (!isInstance(TextField, idField)) {
      throw new Errors({ [FieldNameId]: new Error("expect TextField instance for the id field") });
    }

    const idError = idField.validatePlainValue(record.id);
    if (idError !== null) {
      throw new Errors({ [FieldNameId]: idError });
    }

    const uniqueIdError = UniqueId(app.concurrentDB(), record.tableName())(record.id);
    if (uniqueIdError !== null) {
      throw new Errors({ [FieldNameId]: uniqueIdError });
    }
  }

  // -------------------------------------------------------------------

  // FindGetter implements the [GetterFinder] interface.
  findGetter(key: string): GetterFunc | null {
    switch (key) {
      case this.name:
        return (record) => record.getRaw(this.name);
      case this.name + ":unsaved":
        return (record) => this.extractUploadableFiles(this.toSliceValue(record.getRaw(this.name)));
      case this.name + ":uploaded":
        // deprecated (replaced by ":unsaved")
        return (record) => this.extractUploadableFiles(this.toSliceValue(record.getRaw(this.name)));
      default:
        return null;
    }
  }

  // -------------------------------------------------------------------

  // FindSetter implements the [SetterFinder] interface.
  findSetter(key: string): SetterFunc | null {
    switch (key) {
      case this.name:
        return (record, raw) => this.setValue(record, raw);
      case "+" + this.name:
        return (record, raw) => this.prependValue(record, raw);
      case this.name + "+":
        return (record, raw) => this.appendValue(record, raw);
      case this.name + "-":
        return (record, raw) => this.subtractValue(record, raw);
      default:
        return null;
    }
  }

  private setValue(record: FieldRecord, raw: unknown): void {
    const val = this.normalizeValue(raw);

    record.setRaw(this.name, val);
  }

  private prependValue(record: FieldRecord, toPrepend: unknown): void {
    let files = this.toSliceValue(record.getRaw(this.name));
    const prepends = this.toSliceValue(toPrepend);

    if (prepends.length > 0) {
      files = [...prepends, ...files];
    }

    this.setValue(record, files);
  }

  private appendValue(record: FieldRecord, toAppend: unknown): void {
    let files = this.toSliceValue(record.getRaw(this.name));
    const appends = this.toSliceValue(toAppend);

    if (appends.length > 0) {
      files = [...files, ...appends];
    }

    this.setValue(record, files);
  }

  private subtractValue(record: FieldRecord, toRemove: unknown): void {
    const files = this.excludeFiles(
      this.toSliceValue(record.getRaw(this.name)),
      this.toSliceValue(toRemove),
    );

    this.setValue(record, files);
  }

  private normalizeValue(raw: unknown) {
    const files = this.toSliceValue(raw);

    if (this.isMultiple()) {
      return files;
    }

    if (files.length > 0) {
      return files.at(-1); // the last selected
    }

    return "";
  }

  private toSliceValue(raw: unknown): Array<unknown> {
    let result: Array<unknown> = [];

    if (raw === null || raw === undefined) {
      // nothing to cast
    } else if (isInstance(File, raw)) {
      result.push(raw);
    } else if (Array.isArray(raw)) {
      for (const v of raw) {
        const casted = this.toSliceValue(v);
        if (casted.length === 1) {
          result.push(casted[0]);
        }
      }
    } else {
      result = toUniqueStringSlice(raw);
    }

    return this.uniqueFiles(result);
  }

  private uniqueFiles(files: Array<unknown>): Array<unknown> {
    const found = new Set<string>();
    const result: Array<unknown> = [];

    for (const fv of files) {
      const name = this.getFileName(fv);
      if (!found.has(name)) {
        result.push(fv);
        found.add(name);
      }
    }

    return result;
  }

  private extractPlainStrings(files: Array<unknown>): Array<string> {
    const result: Array<string> = [];

    for (const raw of files) {
      if (typeof raw === "string") {
        result.push(raw);
      }
    }

    return result;
  }

  private extractUploadableFiles(files: Array<unknown>): Array<File> {
    const result: Array<File> = [];

    for (const raw of files) {
      if (isInstance(File, raw)) {
        result.push(raw);
      }
    }

    return result;
  }

  private excludeFiles(base: Array<unknown>, toExclude: Array<unknown>): Array<unknown> {
    const result: Array<unknown> = [];

    for (const fv of base) {
      const name = this.getFileName(fv);
      if (toExclude.some((exclude) => this.getFileName(exclude) === name)) {
        continue; // skip
      }

      result.push(fv);
    }

    return result;
  }

  private getFileName(file: unknown): string {
    if (typeof file === "string") {
      return file;
    }
    if (isInstance(File, file)) {
      return file.name;
    }
    return "";
  }

  // json.Marshal: the Go struct field order
  marshalJSON(): string {
    return marshalStruct([
      ["name", this.name],
      ["id", this.id],
      ["system", this.system],
      ["hidden", this.hidden],
      ["presentable", this.presentable],
      ["help", this.help],
      ["maxSize", this.maxSize],
      ["maxSelect", this.maxSelect],
      ["mimeTypes", this.mimeTypes],
      ["thumbs", this.thumbs],
      ["protected", this.protected],
      ["required", this.required],
    ]);
  }

  // json.Unmarshal
  unmarshalJSON(data: string | Uint8Array): void {
    unmarshalStruct(
      data,
      {
        name: (v) => (this.name = v),
        id: (v) => (this.id = v),
        system: (v) => (this.system = v),
        hidden: (v) => (this.hidden = v),
        presentable: (v) => (this.presentable = v),
        help: (v) => (this.help = v),
        maxSize: (v) => (this.maxSize = v),
        maxSelect: (v) => (this.maxSelect = v),
        mimeTypes: (v) => (this.mimeTypes = v ?? []),
        thumbs: (v) => (this.thumbs = v ?? []),
        protected: (v) => {
          // A JSON null normally decodes to false for a Go bool. Keep the
          // creation or storage default unless the flag was set explicitly.
          if (v === null) {
            return;
          }
          if (typeof v !== "boolean") {
            throw new Error("protected must be a boolean");
          }
          this.protected = v;
        },
        required: (v) => (this.required = v),
      },
      {
        name: stringType,
        id: stringType,
        system: boolType,
        hidden: boolType,
        presentable: boolType,
        help: stringType,
        maxSize: int64Type,
        maxSelect: intType,
        mimeTypes: sliceOf(stringType),
        thumbs: sliceOf(stringType),
        protected: anyType,
        required: boolType,
      },
      () => Object.assign(this, new FileField()),
    );
  }
}

export type FileFieldSettings = Pick<
  FileField,
  | "name"
  | "id"
  | "system"
  | "hidden"
  | "presentable"
  | "help"
  | "maxSize"
  | "maxSelect"
  | "mimeTypes"
  | "thumbs"
  | "protected"
  | "required"
>;

// The storage work of the field: yields each storage call's result, a value on
// the local storage and a promise on S3, and gets it back resolved.
type StorageSteps<T> = Generator<unknown, T, unknown>;

// drive runs steps synchronously until one yields a promise, and
// asynchronously from there.
function drive<T>(steps: StorageSteps<T>): T | Promise<T> {
  let r = steps.next();
  while (r.done !== true) {
    if (isInstance(Promise, r.value)) {
      return driveAsync(steps, r.value);
    }
    r = steps.next(r.value);
  }
  return r.value;
}

async function driveAsync<T>(steps: StorageSteps<T>, pending: Promise<unknown>): Promise<T> {
  for (;;) {
    let input: unknown;
    let failed = false;
    try {
      input = await pending;
    } catch (error) {
      input = error;
      failed = true;
    }

    let r = failed ? steps.throw(input) : steps.next(input);
    while (r.done !== true && !isInstance(Promise, r.value)) {
      r = steps.next(r.value);
    }
    if (r.done === true) {
      return r.value;
    }
    pending = r.value as Promise<unknown>;
  }
}

// A file on S3 in a transaction: throws the failure of its upload before the
// transaction, or an error when it was not uploaded for this key.
function checkPreUpload(file: File, key: string): void {
  const preUpload = file.preUpload;
  if (preUpload === null || preUpload.key !== key) {
    throw new Error(
      "S3 file storage cannot store a file inside a transaction: network calls never run in one",
    );
  }
  if (preUpload.error !== null) {
    // oxlint-disable-next-line typescript/only-throw-error -- the file save path reports this upload failure as the record save's error response
    throw preUpload.error;
  }
}

// the files of a record value ([]*filesystem.File type assertion)
function filesOf(raw: unknown): Array<File> {
  return Array.isArray(raw) ? raw.filter((v): v is File => isInstance(File, v)) : [];
}

// the strings of a record value ([]string type assertion)
function stringsOf(raw: unknown): Array<string> {
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function isInterceptorApp(app: FieldApp): app is InterceptorApp {
  return typeof (app as Partial<InterceptorApp>).findRecordById === "function";
}

function isInterceptorRecord(record: FieldRecord): record is InterceptorRecord {
  return typeof (record as Partial<InterceptorRecord>).collection === "function";
}
