// Every ported scenario suite, in upstream file order. Both runners
// (test/scenarios/scenario-tests.ts and test/differential/scenario-tests.ts)
// read this list, so a suite added here runs in both modes.

import {
  backupUpload,
  backupsCreate,
  backupsDelete,
  backupsDownload,
  backupsList,
  backupsRestore,
} from "@test/scenarios/backup";
import {
  collectionCreate,
  collectionDelete,
  collectionOAuth2Providers,
  collectionScaffolds,
  collectionTestView,
  collectionTruncate,
  collectionUpdate,
  collectionView,
  collectionsList,
} from "@test/scenarios/collection";
import { collectionsImport } from "@test/scenarios/collection-import";
import { cronsList, cronsRun } from "@test/scenarios/cron";
import { fileDownload, fileToken } from "@test/scenarios/file";
import { healthAPI } from "@test/scenarios/health";
import { logView, logsList, logsStats, logsTruncate } from "@test/scenarios/logs";
import { superuserIPsWhitelist } from "@test/scenarios/middlewares";
import { sqlRun } from "@test/scenarios/sql";
import {
  recordAuthImpersonate,
  recordAuthMethodsList,
  recordAuthRefresh,
  recordAuthWithPassword,
} from "@test/scenarios/record-auth";
import { recordAuthWithOAuth2 } from "@test/scenarios/record-auth-oauth2";
import { recordAuthWithOTP, recordRequestOTP } from "@test/scenarios/record-auth-otp";
import {
  recordConfirmEmailChange,
  recordRequestEmailChange,
} from "@test/scenarios/record-auth-email-change";
import {
  recordConfirmPasswordReset,
  recordRequestPasswordReset,
} from "@test/scenarios/record-auth-password-reset";
import {
  recordConfirmVerification,
  recordRequestVerification,
} from "@test/scenarios/record-auth-verification";
import { recordCrudList, recordCrudView } from "@test/scenarios/record-crud";
import {
  recordCrudAuthOriginCreate,
  recordCrudAuthOriginDelete,
  recordCrudAuthOriginList,
  recordCrudAuthOriginUpdate,
  recordCrudAuthOriginView,
} from "@test/scenarios/record-crud-auth-origin";
import {
  recordCrudMFACreate,
  recordCrudMFADelete,
  recordCrudMFAList,
  recordCrudMFAUpdate,
  recordCrudMFAView,
} from "@test/scenarios/record-crud-mfa";
import {
  recordCrudOTPCreate,
  recordCrudOTPDelete,
  recordCrudOTPList,
  recordCrudOTPUpdate,
  recordCrudOTPView,
} from "@test/scenarios/record-crud-otp";
import {
  recordCrudExternalAuthCreate,
  recordCrudExternalAuthDelete,
  recordCrudExternalAuthList,
  recordCrudExternalAuthUpdate,
  recordCrudExternalAuthView,
} from "@test/scenarios/record-crud-external-auth";
import {
  recordCrudSuperuserCreate,
  recordCrudSuperuserDelete,
  recordCrudSuperuserList,
  recordCrudSuperuserUpdate,
  recordCrudSuperuserView,
} from "@test/scenarios/record-crud-superuser";
import {
  recordCrudCreate,
  recordCrudDelete,
  recordCrudUpdate,
} from "@test/scenarios/record-crud-write";
import { batchRequest } from "@test/scenarios/batch";
import type { Suite } from "@test/scenarios/scenario";
import {
  generateAppleClientSecret,
  settingsList,
  settingsSet,
  settingsTestEmail,
  settingsTestS3,
  testEmailSendValidateAndSubmit,
} from "@test/scenarios/settings";

export const suites: Array<Suite> = [
  backupsList,
  backupsCreate,
  backupUpload,
  backupsDownload,
  backupsDelete,
  backupsRestore,
  batchRequest,
  collectionsList,
  collectionView,
  collectionDelete,
  collectionCreate,
  collectionUpdate,
  collectionScaffolds,
  collectionTruncate,
  collectionOAuth2Providers,
  collectionTestView,
  collectionsImport,
  cronsList,
  cronsRun,
  logsList,
  logView,
  logsStats,
  logsTruncate,
  fileToken,
  fileDownload,
  healthAPI,
  superuserIPsWhitelist,
  recordAuthImpersonate,
  recordAuthMethodsList,
  recordAuthRefresh,
  recordAuthWithPassword,
  recordRequestOTP,
  recordAuthWithOAuth2,
  recordAuthWithOTP,
  recordRequestVerification,
  recordConfirmVerification,
  recordRequestPasswordReset,
  recordConfirmPasswordReset,
  recordRequestEmailChange,
  recordConfirmEmailChange,
  recordCrudList,
  recordCrudView,
  recordCrudDelete,
  recordCrudCreate,
  recordCrudUpdate,
  recordCrudSuperuserList,
  recordCrudSuperuserView,
  recordCrudSuperuserDelete,
  recordCrudSuperuserCreate,
  recordCrudSuperuserUpdate,
  recordCrudAuthOriginList,
  recordCrudAuthOriginView,
  recordCrudAuthOriginDelete,
  recordCrudAuthOriginCreate,
  recordCrudAuthOriginUpdate,
  recordCrudOTPList,
  recordCrudOTPView,
  recordCrudOTPDelete,
  recordCrudOTPCreate,
  recordCrudOTPUpdate,
  recordCrudExternalAuthList,
  recordCrudExternalAuthView,
  recordCrudExternalAuthDelete,
  recordCrudExternalAuthCreate,
  recordCrudExternalAuthUpdate,
  recordCrudMFAList,
  recordCrudMFAView,
  recordCrudMFADelete,
  recordCrudMFACreate,
  recordCrudMFAUpdate,
  settingsList,
  settingsSet,
  settingsTestS3,
  settingsTestEmail,
  testEmailSendValidateAndSubmit,
  generateAppleClientSecret,
  sqlRun,
];

// The scenarios are split over this many test files
// (test/scenarios/scenarios-<n>.test.ts, test/differential/scenarios-<n>.test.ts)
// so that `bun test --parallel` runs them in several processes: each scenario
// starts its own server, and as one file they were the longest file of a run.
export const scenarioShards = 4;

// The suites with the scenarios of one shard (1-based): every shard-th
// scenario in list order, so every scenario is in exactly one shard and the
// shards are about the same size. Suites without scenarios in the shard are
// left out.
export function suitesOfShard(shard: number): Array<Suite> {
  if (!Number.isInteger(shard) || shard < 1 || shard > scenarioShards) {
    throw new Error(`no scenario shard ${shard} of ${scenarioShards}`);
  }
  let index = 0;
  const out: Array<Suite> = [];
  for (const suite of suites) {
    const scenarios = suite.scenarios.filter(() => index++ % scenarioShards === shard - 1);
    if (scenarios.length > 0) {
      out.push({ ...suite, scenarios });
    }
  }
  return out;
}
