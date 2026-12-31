// The SDK's auth lifecycle against a real server, through the published build: realtime across
// auth changes (docs/design/13-ssr.md, "Browser client and realtime"), and scripts that must exit
// on their own.
import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Client, { BaseAuthStore } from "@iglo.tech/iglo.base";
import { createServiceClient } from "@iglo.tech/iglo.base/ssr";
import { copyDataDir, fixtureDir } from "@test/scenarios/fixture";
import { setMFA } from "@test/scenarios/record-auth-prepare";
import { superuserToken } from "@test/scenarios/record-crud";
import { startServer, tempDir } from "@test/support/executable";

const email = "test@example.com";
const other = "test2@example.com";
const password = "1234567890";

async function backend(run: (url: string, admin: Client, root: string) => Promise<void>) {
  const root = tempDir();
  const dataDir = join(root, "pb_data");
  try {
    copyDataDir(fixtureDir, dataDir);
    setMFA("users", false, "")({ dataDir });
    const server = await startServer([], dataDir);
    try {
      const admin = new Client(server.url, new BaseAuthStore());
      admin.authStore.save(superuserToken);
      await admin.collections.update("users", { updateRule: "id = @request.auth.id" });
      const open = { listRule: "", viewRule: "" };
      const priv = { listRule: "@request.auth.id != ''", viewRule: "@request.auth.id != ''" };
      const fields = [{ name: "n", type: "number" }];
      await admin.collections.create({ name: "open", type: "base", fields, ...open });
      await admin.collections.create({ name: "priv", type: "base", fields, ...priv });
      await run(server.url, admin, root);
    } finally {
      await server.stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The `n` of every event, and a promise for the event whose `n` is `last`. */
function collect(last: number) {
  const seen: Array<number> = [];
  const done = Promise.withResolvers<void>();
  return {
    seen,
    done: done.promise,
    listener: ({ record }: { record: { [field: string]: number } }) => {
      seen.push(record["n"] ?? -1);
      if (record["n"] === last) {
        done.resolve();
      }
    },
  };
}

const COUNT = 30;
const all = Array.from({ length: COUNT }, (_, i) => i);

/** Creates 30 records one after another, with `change` running from the tenth on. */
async function createDuring<T>(admin: Client, collection: string, change: () => Promise<T>) {
  let changing: Promise<T> | undefined;
  for (const n of all) {
    if (n === 10) {
      changing = change();
    }
    await admin.collection(collection).create({ n });
  }
  await changing;
}

/**
 * Creates a record every 20 ms from before `change` starts until half a second after it ended, so
 * that a gap in the subscription around the change always loses one. The last one has `n` -1.
 */
async function createAround(admin: Client, collection: string, change: () => Promise<void>) {
  const sent: Array<number> = [];
  let end = Number.POSITIVE_INFINITY;
  let changing: Promise<void> | undefined;
  for (let n = 0; performance.now() < end; n++) {
    if (n === 10) {
      changing = change().then(
        () => {
          end = performance.now() + 500;
        },
        (error: unknown) => {
          end = 0;
          throw error;
        },
      );
    }
    await admin.collection(collection).create({ n });
    sent.push(n);
    await Bun.sleep(20);
  }
  await changing;
  await admin.collection(collection).create({ n: -1 });
  return [...sent, -1];
}

/** Waits for the next second: a token issued in the same second as another one is equal to it. */
async function nextSecond() {
  const second = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === second) {
    await Bun.sleep(20);
  }
}

test(
  "subscribe() right after a sign-in or a user switch resolves with the subscription in place",
  () =>
    backend(async (url, admin) => {
      const pb = new Client(url, new BaseAuthStore());
      try {
        await pb.collection("open").subscribe("*", () => {});
        for (const [n, identity] of [email, other].entries()) {
          await pb.collection("users").authWithPassword(identity, password);
          const events = collect(n);
          const stop = await pb.collection("priv").subscribe("*", events.listener);
          expect(pb.realtime.isConnected).toBe(true);
          await admin.collection("priv").create({ n });
          await events.done;
          expect(events.seen).toEqual([n]);
          await stop();
        }
      } finally {
        await pb.realtime.unsubscribe();
      }
    }),
  120_000,
);

test(
  "no event is lost during a sign-in, a profile update or a token renewal",
  () =>
    backend(async (url, admin) => {
      const pb = new Client(url, new BaseAuthStore());
      const users = pb.collection("users");
      try {
        const signIn = collect(COUNT - 1);
        const stop = await pb.collection("open").subscribe("*", signIn.listener);
        await createDuring(admin, "open", () => users.authWithPassword(email, password));
        await signIn.done;
        expect(signIn.seen).toEqual(all);
        await stop();

        const id = pb.authStore.record?.id ?? "";
        const token = pb.authStore.token;
        await nextSecond();
        const updateProfile = async () => {
          await users.update(id, { name: "new" });
        };
        const renewToken = async () => {
          await users.authRefresh();
        };
        for (const change of [updateProfile, renewToken]) {
          const events = collect(COUNT - 1);
          const stopPriv = await pb.collection("priv").subscribe("*", events.listener);
          await createDuring(admin, "priv", change);
          await events.done;
          expect(events.seen).toEqual(all);
          await stopPriv();
        }
        expect(pb.authStore.token).not.toBe(token);
      } finally {
        await pb.realtime.unsubscribe();
      }
    }),
  120_000,
);

test(
  "a service worker loses no event during a session renewal",
  () =>
    backend(async (url, admin) => {
      let offset = 0;
      const worker = await createServiceClient({
        url,
        collection: "users",
        identity: email,
        password,
        clock: () => Date.now() + offset,
      });
      try {
        const events = collect(-1);
        await worker.collection("priv").subscribe("*", events.listener);
        const token = worker.authStore.token;
        await nextSecond();
        const sent = await createAround(admin, "priv", async () => {
          offset = 10 * 365 * 24 * 3600 * 1000; // the next request renews the session
          await worker.collection("priv").getList(1, 1);
        });
        expect(worker.authStore.token).not.toBe(token);
        await events.done;
        expect(events.seen).toEqual(sent);
      } finally {
        await worker.realtime.unsubscribe();
      }
    }),
  120_000,
);

test(
  "a script that signs in exits on its own, in Node and Bun",
  () =>
    backend(async (url, _admin, root) => {
      const script = join(root, "script.mjs");
      const sdk = Bun.resolveSync("@iglo.tech/iglo.base", import.meta.dir);
      writeFileSync(
        script,
        `import Client from ${JSON.stringify(sdk)};
const pb = new Client(${JSON.stringify(url)});
await pb.collection("users").authWithPassword(${JSON.stringify(email)}, ${JSON.stringify(password)});
await pb.collection("open").getList(1, 1);
pb.autoAuthRefresh(true);
await pb.collection("open").subscribe("*", () => {});
await pb.realtime.unsubscribe();
console.log("done", pb.authStore.isValid);
`,
      );
      for (const runtime of ["node", process.execPath]) {
        const proc = Bun.spawn([runtime, script], { cwd: root, stdout: "pipe", stderr: "pipe" });
        try {
          // a refresh timer that keeps the process alive runs into the test's timeout
          const [out, err] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
          ]);
          expect(err).toBe("");
          expect(out).toBe("done true\n");
          expect(await proc.exited).toBe(0);
        } finally {
          proc.kill();
        }
      }
    }),
  120_000,
);
