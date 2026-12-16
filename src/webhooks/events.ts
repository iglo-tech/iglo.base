// Upstream: core/app.go and plugins/jsvm/binds.go (hooksBinds).
const collection = "/api/collections/{collection}";
const records = collection + "/records";
export const routes = new Map([
  ["GET /api/settings", "onSettingsListRequest"],
  ["PATCH /api/settings", "onSettingsUpdateRequest"],
  ["GET /api/realtime", "onRealtimeConnectRequest"],
  ["POST /api/realtime", "onRealtimeSubscribeRequest"],
  ["GET /api/files/{collection}/{recordId}/{filename}", "onFileDownloadRequest"],
  ["POST /api/files/token", "onFileTokenRequest"],
  ["POST /api/batch", "onBatchRequest"],
  ["GET /api/collections", "onCollectionsListRequest"],
  ["POST /api/collections", "onCollectionCreateRequest"],
  ["PUT /api/collections/import", "onCollectionsImportRequest"],
  ["GET " + collection, "onCollectionViewRequest"],
  ["PATCH " + collection, "onCollectionUpdateRequest"],
  ["DELETE " + collection, "onCollectionDeleteRequest"],
  ["GET " + records, "onRecordsListRequest"],
  ["POST " + records, "onRecordCreateRequest"],
  ["GET " + records + "/{id}", "onRecordViewRequest"],
  ["PATCH " + records + "/{id}", "onRecordUpdateRequest"],
  ["DELETE " + records + "/{id}", "onRecordDeleteRequest"],
  ["POST " + collection + "/auth-refresh", "onRecordAuthRefreshRequest"],
  ["POST " + collection + "/auth-with-password", "onRecordAuthWithPasswordRequest"],
  ["GET " + collection + "/oauth2/callback", "onRecordAuthWithOAuth2Request"],
  ["POST " + collection + "/auth-with-oauth2", "onRecordAuthWithOAuth2Request"],
  ["POST " + collection + "/auth-with-otp", "onRecordAuthWithOTPRequest"],
  ["POST " + collection + "/request-otp", "onRecordRequestOTPRequest"],
  ["POST " + collection + "/request-password-reset", "onRecordRequestPasswordResetRequest"],
  ["POST " + collection + "/confirm-password-reset", "onRecordConfirmPasswordResetRequest"],
  ["POST " + collection + "/request-email-change", "onRecordRequestEmailChangeRequest"],
  ["POST " + collection + "/confirm-email-change", "onRecordConfirmEmailChangeRequest"],
  ["POST " + collection + "/request-verification", "onRecordRequestVerificationRequest"],
  ["POST " + collection + "/confirm-verification", "onRecordConfirmVerificationRequest"],
]);
export const policies = new Set([
  ...routes.values(),
  "onRecordAuthRequest",
  "onBackupCreate",
  "onBackupRestore",
  "onMailerSend",
  "onMailerRecordAuthAlertSend",
  "onMailerRecordPasswordResetSend",
  "onMailerRecordVerificationSend",
  "onMailerRecordEmailChangeSend",
  "onMailerRecordOTPSend",
]);
export const events = new Set([
  ...policies,
  "onBootstrap",
  "onBootstrapClear",
  "onTerminate",
  "onSettingsReload",
  "onRecordEnrich",
  "onRealtimeMessageSend",
]);
for (const family of ["Model", "Record", "Collection"]) {
  events.add("on" + family + "Validate");
  for (const op of ["Create", "Update", "Delete"]) {
    for (const suffix of [op, op + "Execute", "After" + op + "Success", "After" + op + "Error"]) {
      events.add("on" + family + suffix);
    }
  }
}
