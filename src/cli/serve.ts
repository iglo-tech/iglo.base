// Upstream: cmd/serve.go, with the app bootstrap that pocketbase.go's
// Execute runs before the command (core/base.go Bootstrap, see
// @/app/bootstrap) and its ClearBootstrap on termination
//
// `serve` and `superuser` (@/cli/superuser) open pb_data with bootstrapApp;
// upstream also bootstraps for the root command without --help/--version.
//
// Also logs the one warning about a pb_hooks directory, which upstream's
// prebuilt binary would load (examples/base/main.go, jsvm default
// "pb_data/../pb_hooks"), and runs the app migrations before the server
// starts (apis/serve.go Serve).
//
// app.restart (core/base.go Restart) stops the server and the app, as
// OnTerminate's pbGracefulShutdown and ClearBootstrap do, and calls execve
// (ctx.restart). If execve fails, the failed restore reverts pb_data and
// this loop bootstraps and serves again; upstream bootstraps and reverts
// but its server stays down, and the process exits after 3 seconds.

import { Webhooks } from "@/webhooks/delivery";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import type { FlagSpec, FlagValue } from "@/cli/flags";
import { httpsNotSupportedMessage, ignoredDirWarning } from "@/cli/removed";
import type { AppConfig, CliContext } from "@/cli/root";
import type { App } from "@/app/app";
import { bootstrap, clearBootstrap } from "@/app/bootstrap";
import { applySchema } from "@/schema/apply";
import { loadSchemaMigrationsFor, schemaMigrationsDir } from "@/schema/migration-files";
import { SchemaSync } from "@/schema/sync";
import { schemaURL } from "@/schema/url";
import { up } from "@/migrations/migrations-runner";
import type { Migration } from "@/migrations/migrations-runner";
import { logTime, serve } from "@/server/serve";
import { reloadSettings } from "@/settings/settings-query";

export const serveShort =
  "Starts the web server (default to 127.0.0.1:8090 if no domain is specified)";

export const serveUse = "[domain(s)]";

export const serveFlags: Array<FlagSpec> = [
  {
    name: "origins",
    kind: "stringSlice",
    usage: "CORS allowed domain origins list",
    defaultText: "[*]",
  },
  {
    name: "http",
    kind: "string",
    usage:
      "TCP address to listen for the HTTP server\n(if domain args are specified - default to 0.0.0.0:80, otherwise - default to 127.0.0.1:8090)",
  },
  {
    name: "https",
    kind: "string",
    usage:
      "TCP address to listen for the HTTPS server\n(if domain args are specified - default to 0.0.0.0:443, otherwise - default to empty string, aka. no TLS)\nThe incoming HTTP traffic also will be auto redirected to the HTTPS version",
  },
  {
    name: "schema",
    kind: "string",
    usage:
      "the schema file (iglo.schema.json) to apply before the server starts, at every start (D40)",
  },
  {
    name: "allow-data-loss",
    kind: "bool",
    usage:
      "with --schema: let the apply delete fields and collections that hold data (without it the apply stops)",
  },
  {
    name: "schemaMigrationsDir",
    kind: "string",
    usage:
      "with --schema: the directory of the TypeScript migrations (default migrations/ next to the schema file)",
  },
  {
    name: "mode",
    kind: "string",
    usage:
      "with --schema: dev writes the dashboard's collection changes back to the file and applies the file's changes while the server runs; prod applies the file at startup and locks the collections and settings (dev or prod)",
    defaultText: "dev",
  },
  {
    name: "types",
    kind: "string",
    usage:
      "with --schema: the TypeScript types file to write from the applied schema (regenerated after each change in dev)",
  },
];

type AppContextRestart = App["restart"];

// the app a sync callback reads once bootstrap has opened it
interface SyncAppRef {
  current?: App;
}

// the schema file's hooks of the app (D40, D41): see App.schemaLocked and
// App.collectionsChanged
export type SchemaHooks = Pick<App, "schemaLocked" | "collectionsChanged">;

// The app bootstrap that pocketbase.go's Execute runs before a command
// (serve, superuser).
export async function bootstrapApp(
  app: AppConfig,
  ctx: CliContext,
  restart?: AppContextRestart,
  schema: SchemaHooks = {},
): Promise<App> {
  return bootstrap({
    ...schema,
    dataDir: app.dataDir,
    isDev: app.isDev,
    encryptionEnv: app.encryptionEnv,
    queryTimeout: app.queryTimeout,
    clock: { now: () => ctx.out.now() },
    stderrLog: (line) => ctx.out.stderr(`${logTime(ctx.out.now())} ${line}\n`),
    logPrint: ctx.out.stdout,
    logColor: ctx.out.color,
    getenv: ctx.getenv,
    // color.HiBlack, as upstream's dev mode prints the statements
    devSQLLog: (line) =>
      ctx.out.stdout(ctx.out.color ? `\u001b[90m${line}\u001b[0m\n` : `${line}\n`),
    warn: (message) => ctx.out.stderr(`${logTime(ctx.out.now())} WARN ${message}\n`),
    automigrateDir: app.automigrate ? app.migrationsDir : undefined,
    restart,
  });
}

// apis/installer.go executablePath: os.Args[0], or how the program runs
// from source (upstream's "go run .").
function executablePath(ctx: CliContext): string {
  return ctx.isCompiled ? ctx.argv0 : "bun src/main.ts";
}

export async function runServeCommand(
  app: AppConfig,
  values: Map<string, FlagValue>,
  domains: Array<string>,
  ctx: CliContext,
  migrations: ReadonlyArray<Migration>,
  version: string,
): Promise<void> {
  let httpAddr = (values.get("http") as string | undefined) ?? "";
  const httpsAddr = (values.get("https") as string | undefined) ?? "";
  const allowedOrigins = (values.get("origins") as Array<string> | undefined) ?? ["*"];

  // no TLS in the app (D30): refuse before pb_data is opened or created
  if (domains.length > 0 || httpsAddr !== "") {
    throw new Error(httpsNotSupportedMessage);
  }

  if (httpAddr === "") {
    httpAddr = "127.0.0.1:8090";
  }

  const hooksDir = join(app.dataDir, "..", "pb_hooks");
  if (existsSync(hooksDir)) {
    ctx.out.stderr(`${logTime(ctx.out.now())} WARN ${ignoredDirWarning(hooksDir)}\n`);
  }

  // the schema file is read at every start (D40): a restart after a restore
  // applies the file again
  const schemaPath = values.get("schema") as string | undefined;
  const allowDataLoss = values.get("allow-data-loss") === true;
  const migrationsDir = values.get("schemaMigrationsDir") as string | undefined;
  // --mode: dev (the default) or prod (D40, D41). Without --schema neither changes anything.
  const mode = (values.get("mode") as string | undefined) ?? "dev";
  if (mode !== "dev" && mode !== "prod") {
    throw new Error(`--mode must be dev or prod, not ${JSON.stringify(mode)}`);
  }
  const typesFlag = values.get("types") as string | undefined;
  if (typesFlag !== undefined && schemaPath === undefined) {
    throw new Error("--types needs --schema: the types are those of the schema file");
  }

  for (;;) {
    const schemaText =
      schemaPath === undefined
        ? undefined
        : readSchemaFile(resolve(ctx.cwd, schemaPath), schemaPath);
    // the TypeScript migrations load before the database opens: a file that
    // does not load stops the start (D40, S.5)
    const schemaMigrations =
      schemaPath === undefined
        ? []
        : await loadSchemaMigrationsFor(
            resolve(ctx.cwd, schemaPath),
            migrationsDir === undefined ? undefined : resolve(ctx.cwd, migrationsDir),
          );
    // --automigrate is off while --schema is set (D40)
    const dbApp = schemaText === undefined ? app : { ...app, automigrate: false };
    // the schema file's sync: the types, and in development the write-back
    // and the file watch (D40); the app is the one bootstrap opens below
    const syncApp: SyncAppRef = {};
    const sync =
      schemaText === undefined || schemaPath === undefined
        ? undefined
        : new SchemaSync({
            schemaPath: resolve(ctx.cwd, schemaPath),
            migrationsDir: schemaMigrationsDir(
              resolve(ctx.cwd, schemaPath),
              migrationsDir === undefined ? undefined : resolve(ctx.cwd, migrationsDir),
            ),
            migrationsNamed: migrationsDir !== undefined,
            typesPath: typesFlag === undefined ? undefined : resolve(ctx.cwd, typesFlag),
            schemaURL: schemaURL(version),
            migrations,
            allowDataLoss,
            log: (line) => ctx.out.stderr(`${logTime(ctx.out.now())} ${line}\n`),
            app: () => syncApp.current as App,
          });

    const stop = new AbortController();
    // every app.restart call of this app instance, oldest first: the ones
    // that join the first restart settle with it, and every one of them
    // reverts if the process does not execve
    const restarts: Array<{ revert: () => void; failed: (err: unknown) => void }> = [];

    const appContext = await bootstrapApp(
      dbApp,
      ctx,
      (revert) =>
        new Promise<void>((_resolve, reject) => {
          restarts.push({ revert, failed: reject });
          stop.abort();
        }),
      {
        // production: the file manages the collections and settings (D41)
        schemaLocked: schemaText !== undefined && mode === "prod",
        // development: the file follows the collection changes (D40)
        collectionsChanged:
          sync !== undefined && mode === "dev" ? (names) => sync.writeBack(names) : undefined,
      },
    );
    syncApp.current = appContext;

    let stopWatching: (() => void) | undefined;
    try {
      const directory = appContext.getenv("IGLO_WEBHOOK_DIR");
      if (directory) {
        if (
          existsSync(app.publicDir) &&
          (realpathSync(directory) + "/").startsWith(realpathSync(app.publicDir) + "/")
        ) {
          throw new Error("Keep the webhook directory outside the public directory");
        }
        appContext.databases.webhooks = Webhooks.open(
          directory,
          appContext.dataDir,
          (name) => appContext.getenv(name),
          appContext.clock,
          (message) => appContext.logger.error(message),
          ctx.webhookPost,
        );
        appContext.databases.webhooks.recoverSignups(appContext);
        appContext.databases.webhooks.notify("onBootstrap");
        appContext.databases.webhooks.start();
      }
      if (schemaText === undefined) {
        // ensure that the latest migrations are applied before starting the server
        up(appContext, migrations);
      } else {
        // the file's apply runs the migrations inside its transaction (D40)
        await applySchema(appContext, schemaText, { allowDataLoss, migrations, schemaMigrations });
        sync?.adopt(schemaText);
      }
      await reloadSettings(appContext);

      // the jobs tick only under serve (OnServe's __pbCronStart__)
      appContext.cron.start();

      // development: the file's changes are applied while the server runs (D40)
      if (sync !== undefined && mode === "dev") {
        stopWatching = sync.watchFiles();
      }

      await serve(
        appContext,
        {
          httpAddr,
          httpsAddr,
          certificateDomains: domains,
          allowedOrigins: allowedOrigins.length > 0 ? allowedOrigins : ["*"],
          publicDir: app.publicDir,
          indexFallback: app.indexFallback,
          showStartBanner: true,
          ui: ctx.ui,
          executablePath: executablePath(ctx),
          launchURL: ctx.launchURL ?? (() => {}),
        },
        ctx.out,
        AbortSignal.any([ctx.shutdown, stop.signal]),
      );
    } finally {
      stopWatching?.();
      const delivery = appContext.databases.webhooks;
      delivery?.notify("onTerminate");
      try {
        await clearBootstrap(appContext);
      } finally {
        delivery?.notify("onBootstrapClear");
        await delivery?.close();
      }
    }

    if (restarts.length === 0) {
      return;
    }

    // the restart did not happen: on a shutdown keep the new data dirs, else
    // (no execve) put them back, newest change first; settle every pending call
    // oxlint-disable-next-line quality/no-known-value-widening -- the restart error is a caught value of any thrown type (ctx.restart), passed on unchanged to pending.failed
    let failure: unknown = new Error("restart is not supported here");
    if (ctx.shutdown.aborted) {
      // a process that is shutting down starts on the new data next time
      // (upstream does not revert on a signal): reject the calls only
      const err = new Error("the app is shutting down");
      for (const pending of restarts) {
        pending.failed(err);
      }
      return;
    } else if (ctx.restart !== undefined) {
      try {
        ctx.restart();
        continue;
      } catch (error) {
        failure = error;
      }
    }
    for (const pending of restarts.toReversed()) {
      try {
        pending.revert();
      } catch (error) {
        pending.failed(error);
        continue;
      }
      pending.failed(failure);
    }
    if (ctx.shutdown.aborted) {
      return;
    }
  }
}

// the text of the schema file; a file that cannot be read stops the start
function readSchemaFile(path: string, given: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(
      `cannot read the schema file ${JSON.stringify(given)}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
