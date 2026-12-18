// Run only in a disposable subprocess. Exit on either side of the application
// commit, before any completion handler can publish a staged notification.
import { openFixtureApp } from "@test/app/app";
import { findCollectionByNameOrId } from "@/collections/collection-query";
import { runInTransaction } from "@/db/tx";
import { newExternalAuth, saveExternalAuthSync } from "@/records/external-auth-model";
import { newRecord } from "@/records/record-model";
import { saveRecordNoValidateSync } from "@/records/record-save";
import { Webhooks } from "@/webhooks/delivery";

const [dataDir, directory, point] = Bun.argv.slice(2);
if (!dataDir || !directory || !["before", "after"].includes(point ?? "")) {
  throw new Error("Missing isolated fixture");
}
const app = await openFixtureApp({ dataDir });
const hooks = Webhooks.open(
  directory,
  dataDir,
  () => "x".repeat(32),
  app.clock,
  () => {},
);
app.databases.webhooks = hooks;
const users = findCollectionByNameOrId(app, "users");
runInTransaction(app.databases, (databases) => {
  databases.txInfo()?.onComplete((error) => {
    if (error === null) {
      process.exit(82);
    }
  });
  const active = { ...app, databases };
  const account = newRecord(users);
  account.setEmail("interrupted@example.com");
  account.setVerified(true);
  saveRecordNoValidateSync(active, account);
  const link = newExternalAuth(active);
  link.setProvider("google");
  link.setProviderId("fixture-subject");
  link.setRecordRef(account.id);
  link.setCollectionRef(users.id);
  saveExternalAuthSync(active, link);
  hooks.stageSignup(databases, account, link.id);
  if (point === "before") {
    process.exit(81);
  }
});
throw new Error("Expected an interrupted signup");
