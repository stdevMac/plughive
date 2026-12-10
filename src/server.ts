// src/server.ts
//
// IMPORTANT: ./lib/network.js MUST be the first import. It sets the global
// undici dispatcher (IPv4-first, longer connect timeout) at module load,
// before any other module has a chance to call fetch().
import "./lib/network.js";

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { type CreatedApp, createApp, createHttpServer } from "./app.js";
import { currentScope } from "./core/mcp/scope.js";
import { ApprovalStore } from "./core/policy/approvals.js";
import { PolicyGate } from "./core/policy/gate.js";
import { TELEGRAM_TOKEN_SECRET, TelegramApprover } from "./core/policy/telegram.js";
import { ProfileStore } from "./core/profiles.js";
import { type PackRuntime, createPackRuntime, vendorOf } from "./core/runtime.js";
import { createSecretStore } from "./core/secrets/index.js";
import { createPathScrubber } from "./core/tools/registry.js";
import { createArtifactSigner } from "./http/artifacts.js";
import {
  assertEncryptedSecretsOnNetwork,
  assertNoMultiKeyConfig,
  assertSafeBind,
  isLoopbackHost,
} from "./lib/access-key.js";
import { dashboardUrl, loadOrCreateAdminToken } from "./lib/admin-token.js";
import { daemonOrigin, loadConfig } from "./lib/config.js";
import { createCrashHandler } from "./lib/crash.js";
import { JobQueue } from "./lib/jobs.js";
import { Library } from "./lib/library.js";
import { createLogger } from "./lib/logger.js";
import { openSyncNoFollow } from "./lib/platform.js";
import { openPrivateDb } from "./lib/private-db.js";
import { resolveSecretFiles } from "./lib/secret-files.js";
import { UsageLedger } from "./lib/usage.js";

/** How stale the cached pack manifests (secret labels, help links) may get. */
const PACK_INFO_MAX_AGE_MS = 5000;
/** Longest one shutdown step may take, and the whole shutdown. */
const SHUTDOWN_STEP_MS = 5000;
/** After start, when provider probes run once to fill their caches. */
const WARM_DELAY_MS = 3000;
const SHUTDOWN_TOTAL_MS = 15_000;
/** Lock file inside $PLUGHIVE_HOME that prevents two daemons sharing one home. */
export const DAEMON_LOCK_FILE = ".daemon.lock";
/** Empty lock file older than this is treated as an abandoned partial write. */
const EMPTY_LOCK_STALE_MS = 5_000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface DaemonLockInfo {
  content: string;
  ino: number;
  dev: number;
  mtimeMs: number;
}

function readDaemonLock(path: string): DaemonLockInfo | null {
  let fd: number;
  try {
    fd = openSyncNoFollow(path, fsConstants.O_RDONLY);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    return {
      content: readFileSync(fd, "utf8"),
      ino: st.ino,
      dev: st.dev,
      mtimeMs: st.mtimeMs,
    };
  } finally {
    closeSync(fd);
  }
}

export interface DaemonLock {
  readonly path: string;
  release(): void;
}

/**
 * Acquire an exclusive lockfile in `home` before opening any SQLite DB,
 * running crash recovery, starting triggers or connecting mounts. Recovers
 * locks left behind by dead PIDs and refuses duplicate live launches.
 */
export function acquireDaemonLock(home: string): DaemonLock {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lockPath = join(home, DAEMON_LOCK_FILE);
  const token = `${process.pid} ${Date.now()} ${randomBytes(8).toString("hex")}\n`;
  let held: { ino: number; dev: number } | null = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number | undefined;
    try {
      fd = openSyncNoFollow(
        lockPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600,
      );
      writeFileSync(fd, token, "utf8");
      const st = fstatSync(fd);
      held = { ino: st.ino, dev: st.dev };
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw new Error(
          `plughive could not acquire daemon lock in ${home}: ${code ?? (err instanceof Error ? err.message : String(err))}`,
        );
      }
      // Check if an existing lock belongs to a dead process (stale crash leftover).
      let isPlain = false;
      try {
        isPlain = lstatSync(lockPath).isFile();
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      }
      if (!isPlain) {
        throw new Error(`plughive daemon lock at ${lockPath} is not a regular file`);
      }
      const existing = readDaemonLock(lockPath);
      if (!existing) continue;
      const trimmed = existing.content.trim();
      const pidText = trimmed.split(" ")[0];
      const pid = Number(pidText);
      const stale =
        trimmed === "" ? Date.now() - existing.mtimeMs > EMPTY_LOCK_STALE_MS : !isProcessAlive(pid);
      if (!stale) {
        const owner = Number.isInteger(pid) && pid > 0 ? ` (pid ${pid})` : "";
        throw new Error(
          `another plughive daemon is already running for ${home}${owner}; stop it before starting a second instance`,
        );
      }
      // Verify identity before unlinking the stale lock, then retry.
      const verify = readDaemonLock(lockPath);
      if (
        verify &&
        verify.ino === existing.ino &&
        verify.dev === existing.dev &&
        verify.content === existing.content
      ) {
        try {
          unlinkSync(lockPath);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  if (!held) {
    throw new Error(`another plughive daemon is already running for ${home}`);
  }
  const acquired = held;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    process.off("exit", release);
    try {
      const current = readDaemonLock(lockPath);
      if (
        current &&
        current.content === token &&
        current.ino === acquired.ino &&
        current.dev === acquired.dev
      ) {
        unlinkSync(lockPath);
      }
    } catch {
      // already gone
    }
  };
  process.once("exit", release);
  return { path: lockPath, release };
}

export interface StartDaemonOptions {
  /**
   * Print the endpoint, and on a TTY the dashboard sign-in link, to stdout.
   * Never through the logger. Default true.
   */
  banner?: boolean;
}

export interface RunningDaemon {
  /** The origin clients use (PLUGHIVE_PUBLIC_URL, else the bind address). */
  baseUrl: string;
  host: string;
  port: number;
  /** The dashboard sign-in link. It carries the admin token: never log it. */
  dashboardLink(): string;
  /** Idempotent graceful shutdown. */
  shutdown(): Promise<void>;
}

/**
 * Boot the daemon with the settings in process.env and resolve once it
 * listens. Rejects when it cannot start (bad configuration, port taken).
 * Used by `node dist/src/server.js`, `pnpm dev` and the `plughive` CLI.
 */
export async function startDaemon(opts: StartDaemonOptions = {}): Promise<RunningDaemon> {
  const banner = opts.banner ?? true;
  // Load PLUGHIVE_*_FILE secrets into a local boot env copy so raw credential
  // values are never promoted permanently into process.env.
  const bootEnv = resolveSecretFiles(process.env);
  const cfg = loadConfig({ env: bootEnv });
  const home = cfg.root;
  // Provider keys are not daemon configuration: packs declare the names they
  // need and read them through this store (which falls back to the
  // environment for declared names only).
  const store = createSecretStore({
    home,
    env: process.env,
    ...(bootEnv.PLUGHIVE_SECRETS_PASSPHRASE
      ? { passphrase: bootEnv.PLUGHIVE_SECRETS_PASSPHRASE }
      : {}),
  });
  if (cfg.accessKey) store.redactor.register(cfg.accessKey);
  if (bootEnv.PLUGHIVE_SECRETS_PASSPHRASE) {
    store.redactor.register(bootEnv.PLUGHIVE_SECRETS_PASSPHRASE);
  }
  assertNoMultiKeyConfig(bootEnv);
  assertSafeBind(cfg.bindHost, cfg.accessKey);
  assertEncryptedSecretsOnNetwork(cfg.bindHost, bootEnv, store.storage());
  // The credential of /api. Distinct from the access key: what an agent holds
  // must not administer the daemon. Registered with the redactor; it is never
  // passed to the logger.
  const admin = loadOrCreateAdminToken(home, bootEnv);
  if (cfg.accessKey && cfg.accessKey === admin.token) {
    throw new Error("PLUGHIVE_ADMIN_TOKEN must differ from PLUGHIVE_ACCESS_KEY");
  }
  store.redactor.register(admin.token);

  // Exclusive daemon-home lock MUST be acquired before opening jobs.db,
  // running recoverStaleJobs(), loading packs/mounts, or starting triggers.
  const daemonLock = acquireDaemonLock(home);
  let logger: ReturnType<typeof createLogger>;
  try {
    logger = createLogger(cfg.root, { redact: store.redactor });
  } catch (err) {
    daemonLock.release();
    throw err;
  }
  const scrubPaths = createPathScrubber({ home: homedir(), dataDir: cfg.root });
  const scrub = (text: string) => scrubPaths(store.redactor.redact(text));
  /** An error as it may be logged: secrets redacted, private directories hidden. */
  const safeError = (err: unknown): string => {
    const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return scrub(text).slice(0, 2000);
  };

  /** One shutdown step: a failure or a hang is logged and the next step runs. */
  const step = async (name: string, fn: () => unknown): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("timed out")), SHUTDOWN_STEP_MS);
          timer.unref();
        }),
      ]);
    } catch (e) {
      logger.warn({ step: name, err: safeError(e) }, "shutdown step did not finish");
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  // Resources created progressively during boot; cleanup() releases everything
  // that was opened so mid-boot failures (e.g. EADDRINUSE) never leak handles.
  let library: Library | undefined;
  let jobsDb: ReturnType<typeof openPrivateDb> | undefined;
  let jobs: JobQueue | undefined;
  let usage: UsageLedger | undefined;
  let telegram: TelegramApprover | undefined;
  let runtime: PackRuntime | undefined;
  let created: CreatedApp | undefined;
  let server: ReturnType<typeof createHttpServer> | undefined;
  let warm: NodeJS.Timeout | undefined;
  let flush: (() => Promise<void>) | null = null;

  const onUncaughtException = createCrashHandler({
    log: (err) => logger.error({ err: safeError(err) }, "uncaught exception; shutting down"),
    flush: () => flush?.(),
    exit: (code) => process.exit(code),
    timeoutMs: SHUTDOWN_TOTAL_MS,
  });
  const onUnhandledRejection = (reason: unknown) => {
    logger.error({ err: safeError(reason) }, "unhandled rejection");
  };
  let signalHandler: (() => void) | null = null;
  let signalNames: NodeJS.Signals[] = [];

  const detachProcessListeners = () => {
    process.off("uncaughtException", onUncaughtException);
    process.off("unhandledRejection", onUnhandledRejection);
    if (signalHandler) {
      for (const sig of signalNames) process.off(sig, signalHandler);
      signalHandler = null;
      signalNames = [];
    }
  };

  let stopping: Promise<void> | null = null;
  /** Idempotent graceful shutdown: stops ingress first, drains jobs/triggers, then closes DBs and lock. */
  const shutdown = (): Promise<void> => {
    if (warm) clearTimeout(warm);
    runtime?.smartMounts.stop();
    stopping ??= (async () => {
      try {
        // 1. Stop HTTP/MCP/Telegram ingress first so no new work is queued during teardown.
        if (server?.listening) {
          server.close();
          server.closeIdleConnections();
        }
        if (created) await step("mcp", () => created?.mcp.close());
        if (telegram) await step("telegram", () => telegram?.stop());
        // 2. Drain/abort active background jobs while packs, mounts and DBs are still open.
        if (jobs) await step("jobs", () => jobs?.stopWorker());
        // 3. Stop app timers/streams and await in-flight trigger callbacks before closing packs/DBs.
        if (created) await step("app", () => created?.close());
        // 4. Close packs and mounts.
        if (runtime) {
          await step("packs", () => runtime?.loader.close());
          // After the packs: nothing calls a mounted tool any more.
          await step("mounts", () => runtime?.packMounts.stop());
        }
        server?.closeAllConnections();
        // 5. Close SQLite databases.
        if (usage) await step("usage", () => usage?.close());
        if (library) await step("library", () => library?.close());
        if (jobsDb) await step("jobs-db", () => jobsDb?.close());
      } finally {
        detachProcessListeners();
        daemonLock.release();
      }
    })();
    return stopping;
  };
  flush = shutdown;

  // After an uncaught exception the process state is unknown (a job marked
  // started and never finished, a half-applied loader change): log it, flush
  // what is in flight and exit non-zero so a supervisor starts a clean
  // daemon. A rejected promise nobody awaited is a contained fault: it is
  // logged (redacted) and serving goes on.
  process.on("uncaughtException", onUncaughtException);
  process.on("unhandledRejection", onUnhandledRejection);

  try {
    // PLUGHIVE_PUBLIC_URL when set, else the bind address. Never a request's Host.
    const baseUrl = daemonOrigin(cfg);
    library = new Library({ root: cfg.root, baseUrl });
    jobsDb = openPrivateDb(join(cfg.root, "jobs.db"));
    jobsDb.pragma("journal_mode = WAL");
    jobs = new JobQueue({
      db: jobsDb,
      concurrency: cfg.jobConcurrency,
      maxQueued: cfg.jobMaxQueued,
      redactor: store.redactor,
    });
    // Spend is recorded under the profile the call ran for (profile caps).
    usage = new UsageLedger({ root: cfg.root, profileOf: () => currentScope()?.profileId });
    // Spend caps and approvals: requests live next to the jobs that may wait for them.
    const policy = new PolicyGate({
      home,
      approvals: new ApprovalStore({ db: jobsDb, redact: (s) => store.redactor.redact(s) }),
      spend: usage,
      baseUrl,
      vendorOf,
      logger,
    });
    // Opt-in approvals over Telegram: idle (one policy read every 30 s) unless
    // policy.json turns it on for some chats.
    telegram = new TelegramApprover({
      gate: policy,
      token: () => store.get(TELEGRAM_TOKEN_SECRET),
      logger,
    });
    // One signer for the links tools hand out and the route that checks them.
    const artifactSigner = createArtifactSigner();

    runtime = await createPackRuntime({
      config: cfg,
      logger,
      library,
      jobs,
      usage,
      store,
      home,
      policy,
      // A browser cannot send the access key: when one is required, the links
      // packs hand out carry a short-lived signature instead.
      artifactUrl: (id) =>
        cfg.accessKey ? artifactSigner.url(baseUrl, id) : `${baseUrl}/artifacts/${id}`,
    });
    const loader = runtime.loader;
    runtime.registry.setPathScrubber(scrubPaths);
    // Smart mount: in "auto" mode an hourly sweep parks idle mounts.
    runtime.smartMounts.start();

    // What each pack's manifest says about its secrets: the only source of the
    // label and help link shown when a key is missing. Refreshed in the
    // background so a reloaded pack is picked up.
    type SecretInfo = { label?: string; helpUrl?: string };
    let packSecrets = new Map<string, Map<string, SecretInfo>>();
    let packSecretsAt = 0;
    let refreshing = false;
    const refreshPackSecrets = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const packsNow = await loader.listPacks();
        const next = new Map<string, Map<string, SecretInfo>>();
        for (const p of packsNow) {
          next.set(
            p.id,
            new Map(
              p.secrets.map((s) => [
                s.name,
                {
                  ...(s.label ? { label: s.label } : {}),
                  ...(s.helpUrl ? { helpUrl: s.helpUrl } : {}),
                },
              ]),
            ),
          );
        }
        packSecrets = next;
        packSecretsAt = Date.now();
        return packsNow;
      } finally {
        refreshing = false;
      }
    };
    for (const p of (await refreshPackSecrets()) ?? []) {
      if (p.state === "failed" || p.state === "invalid")
        logger.warn({ pack: p.id, err: p.error }, "pack not loaded");
    }

    const onSignal = () => {
      // Whatever hangs, the process is gone after SHUTDOWN_TOTAL_MS.
      setTimeout(() => process.exit(1), SHUTDOWN_TOTAL_MS).unref();
      void shutdown().then(() => process.exit(0));
    };

    created = createApp({
      config: cfg,
      logger,
      library,
      usage,
      jobs,
      registry: runtime.registry,
      loader,
      mounts: runtime.mounts,
      mountOAuth: runtime.mountOAuth,
      smartMounts: runtime.smartMounts,
      capabilities: runtime.capabilities,
      installer: runtime.installer,
      advisor: runtime.advisor,
      store,
      home,
      profiles: new ProfileStore({ home, logger }),
      artifactSigner,
      adminToken: admin.token,
      ...(cfg.triggers ? { triggers: { db: jobsDb, hookRatePerMinute: cfg.hookRateLimit } } : {}),
      onShutdown: () => onSignal(),
      policy,
      scrub,
      hasSecret: (name) => store.has(name),
      secretInfo: (pack, secret) => {
        if (Date.now() - packSecretsAt > PACK_INFO_MAX_AGE_MS) {
          void refreshPackSecrets().catch(() => undefined);
        }
        return packSecrets.get(pack)?.get(secret);
      },
    });
    const { app } = created;

    // Only now: the tool-call job handler is registered, so no job left over
    // from a previous run is claimed by a worker that cannot run it.
    jobs.startWorker({ intervalMs: 500 });

    server = createHttpServer(app);
    const httpServer = server;
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", (err) => {
        // Cannot listen (port taken, address not available): nothing to serve.
        reject(
          new Error(`plughive could not listen on ${cfg.bindHost}:${cfg.port}: ${safeError(err)}`),
        );
      });
      httpServer.listen(cfg.port, cfg.bindHost, () => resolve());
    });

    signalHandler = onSignal;
    signalNames = ["SIGINT", "SIGTERM"];
    // Ctrl+Break in a Windows console; a closed terminal elsewhere (ignored when
    // running as a detached background daemon).
    if (process.platform === "win32") signalNames.push("SIGBREAK");
    else if (process.env.PLUGHIVE_DAEMON !== "1") signalNames.push("SIGHUP");
    for (const sig of signalNames) process.on(sig, onSignal);

    // Ask every provider and program once, soon after start, so the first
    // dashboard visit finds the probe caches warm instead of waiting on spawns.
    const activeRuntime = runtime;
    warm = setTimeout(() => {
      void activeRuntime.capabilities.list().catch(() => undefined);
      void activeRuntime.installer?.status().catch(() => undefined);
    }, WARM_DELAY_MS);
    warm.unref();

    telegram.start();
    void runtime.mounts
      .listMounts()
      .then((mounts) => {
        logger.info(
          {
            port: cfg.port,
            bind: cfg.bindHost,
            public_url: cfg.publicUrl,
            tools: activeRuntime.registry.list().length,
            packs: loader.summary(),
            mounts: mounts.filter((m) => m.connected).length,
            secrets: store.backendKind,
            auth: !!cfg.accessKey,
          },
          "plughive listening",
        );
      })
      .catch(() => undefined);
    if (!isLoopbackHost(cfg.bindHost) && !cfg.publicUrl) {
      // Behind a TLS proxy the daemon cannot tell it is reached over https.
      logger.warn(
        { bind: cfg.bindHost },
        "network bind without PLUGHIVE_PUBLIC_URL: every Host name is accepted and the dashboard cookie is not marked Secure; put a TLS proxy in front and set PLUGHIVE_PUBLIC_URL=https://<name>",
      );
    }
    if (banner) {
      console.log(`plughive on ${baseUrl}`);
      if (cfg.accessKey) console.log("Access key required for /mcp, /p and /artifacts");
      if (process.stdout.isTTY) {
        // Straight to the terminal, never through the logger: the link carries
        // the admin token (in the fragment, which no server or Referer sees).
        process.stdout.write(`Dashboard: ${dashboardUrl(baseUrl, admin.token)}\n`);
      } else if (admin.path) {
        logger.info({ path: admin.path }, `admin token is in ${admin.path}`);
      } else {
        logger.info({}, "admin token is taken from PLUGHIVE_ADMIN_TOKEN");
      }
    }
    return {
      baseUrl,
      host: cfg.bindHost,
      port: cfg.port,
      dashboardLink: () => dashboardUrl(baseUrl, admin.token),
      shutdown,
    };
  } catch (err) {
    await shutdown();
    throw err;
  }
}

/** True when this file is the process entry point (node, tsx), not an import. */
function isEntryPoint(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  // PLUGHIVE_NO_DOTENV=1 skips .env (tests, temp-root boots).
  if (!process.env.PLUGHIVE_NO_DOTENV) loadEnv();
  startDaemon().catch((e) => {
    // Startup failures are configuration errors written for the user; the name
    // and message are enough, a stack adds only paths.
    console.error(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    process.exit(1);
  });
}
