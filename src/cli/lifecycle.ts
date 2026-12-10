// src/cli/lifecycle.ts
//
//   plughive [up] [options]          set up, start in the background, open the dashboard
//   plughive init [options]          re-run interactive client & login-service setup
//   plughive stop [options]          stop the background daemon
//   plughive restart [options]       restart the background daemon
//   plughive logs [options]          show recent daemon log lines
//
// The default command (`npx plughive` / `plughive`) is designed for first-run
// and daily use: it connects installed MCP clients, keeps the daemon running
// in the background (via the OS login service or a detached process), opens
// the signed-in dashboard in the browser, and hands the terminal right back.
// `plughive start` remains foreground for Docker, systemd, launchd and scripts.
import { spawn } from "node:child_process";
import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ClientEnv,
  type ClientInfo,
  connectClient,
  listClients,
  restartHint,
} from "../clients/index.js";
import {
  assertEncryptedSecretsOnNetwork,
  assertNoMultiKeyConfig,
  assertSafeBind,
  isLoopbackHost,
} from "../lib/access-key.js";
import { dashboardUrl, loadOrCreateAdminToken } from "../lib/admin-token.js";
import { loadConfig } from "../lib/config.js";
import { openSyncNoFollow, writeFileAtomicSync } from "../lib/platform.js";
import { applySecretFiles } from "../lib/secret-files.js";
import { packageVersion } from "../lib/version.js";
import { connect, daemonTarget, daemonUp, isThisMachine } from "./api.js";
import { CliError, type CliIo, EXIT_FAIL, EXIT_OK, EXIT_USAGE, parse, parsePort } from "./args.js";
import { sleep } from "./common.js";
import { openInBrowser } from "./open.js";
import {
  type ServiceState,
  builtCliPath,
  inspectService,
  installService,
  isTransientCliPath,
  startInstalledService,
} from "./service.js";
import { runStart } from "./start.js";

export const UP_HELP = `Usage: plughive [up] [options]

Set up plughive, start the daemon in the background, and open the dashboard.
This is the default command when you run "plughive" or "npx plughive".

If the daemon is already running, it opens the dashboard right away.

Options:
  --port N        port to listen on (PLUGHIVE_PORT, default 7777)
  --host H        address to bind (PLUGHIVE_BIND_HOST, default 127.0.0.1)
  --home DIR      data directory (PLUGHIVE_HOME, default ~/.plughive)
  -f, --foreground  run the daemon in the foreground instead of the background
  -y, --yes       accept setup defaults without asking (connect clients, login service)
  --no-open       do not open the dashboard in the browser
  --no-connect    skip detecting and connecting MCP clients
  --no-service    do not install the OS login service (still runs in background)
  -h, --help      show this help`;

export const INIT_HELP = `Usage: plughive init [options]

Run the setup flow: connect installed MCP clients, set up background startup
at login, start the daemon, and open the dashboard.

Options:
  --port N        port to listen on (PLUGHIVE_PORT, default 7777)
  --host H        address to bind (PLUGHIVE_BIND_HOST, default 127.0.0.1)
  --home DIR      data directory (PLUGHIVE_HOME, default ~/.plughive)
  -y, --yes       accept setup defaults without asking
  --no-open       do not open the dashboard in the browser
  --no-connect    skip connecting MCP clients
  --no-service    do not install the OS login service
  -h, --help      show this help`;

export const STOP_HELP = `Usage: plughive stop [options]

Stop the running plughive daemon.

Options:
  --port N      port of the daemon (PLUGHIVE_PORT, default 7777)
  --home DIR    data directory of the daemon (PLUGHIVE_HOME)
  -h, --help    show this help`;

export const RESTART_HELP = `Usage: plughive restart [options]

Restart the plughive daemon in the background.

Options:
  --port N      port of the daemon (PLUGHIVE_PORT, default 7777)
  --home DIR    data directory of the daemon (PLUGHIVE_HOME)
  --open        open the dashboard in the browser once it answers
  -h, --help    show this help`;

export const LOGS_HELP = `Usage: plughive logs [options]

Show recent lines from the daemon log.

Options:
  -n, --lines N   number of lines to print (default 50, max 2000)
  --json          read the structured server.jsonl log
  --path          print only the path of the log file
  --home DIR      data directory of the daemon (PLUGHIVE_HOME)
  -h, --help      show this help`;

const PID_FILE = "daemon.pid";
const PREFS_FILE = "cli-prefs.json";
const HEALTH_WAIT_MS = 25_000;
const HEALTH_POLL_MS = 150;
const STOP_WAIT_MS = 8_000;
const MAX_LOG_READ_BYTES = 512 * 1024;

interface CliPrefs {
  clientsPrompted?: boolean;
  servicePrompted?: boolean;
}

/** Test seam so unit tests can exercise lifecycle flows without touching the host OS. */
export interface LifecycleDeps {
  clientEnv?: ClientEnv;
  openBrowser?: (url: string) => Promise<boolean>;
  checkUp?: (url: string, timeoutMs?: number) => Promise<boolean>;
  inspectSvc?: (env: NodeJS.ProcessEnv) => ServiceState;
  installSvc?: (
    env: NodeJS.ProcessEnv,
    io: CliIo,
    opts?: { force?: boolean; quiet?: boolean },
  ) => Promise<{ file: string; logs: string; kindLabel: string }>;
  startSvc?: (env: NodeJS.ProcessEnv) => {
    ok: boolean;
    error?: string;
    kindLabel: string;
    logs: string;
  };
  spawnDetached?: (
    env: NodeJS.ProcessEnv,
    dataDir: string,
    localUrl: string,
  ) => Promise<{ pid: number | undefined; logPath: string }>;
  waitForUp?: (localUrl: string, timeoutMs?: number) => Promise<boolean>;
}

/** True when invoked via `npx` / `pnpm dlx` / `bunx` (no permanent `plughive` on PATH). */
export function isNpxInvocation(
  env: NodeJS.ProcessEnv = process.env,
  scriptPath: string = fileURLToPath(import.meta.url),
  argv1: string | undefined = process.argv[1],
): boolean {
  if (env.npm_command === "exec" || env.npm_lifecycle_event === "npx") return true;
  if (isTransientCliPath(scriptPath)) return true;
  if (argv1 && isTransientCliPath(argv1)) return true;
  return false;
}

function cliPrefix(env: NodeJS.ProcessEnv): string {
  return isNpxInvocation(env) ? "npx plughive" : "plughive";
}

function labelOf(c: Pick<ClientInfo, "id" | "name">): string {
  return c.name || c.id;
}

function readSmallFile(path: string, maxBytes = 64 * 1024): string | null {
  let fd: number;
  try {
    fd = openSyncNoFollow(path, constants.O_RDONLY);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0) return null;
    const size = Math.min(st.size, maxBytes);
    const offset = Math.max(0, st.size - size);
    const buf = Buffer.alloc(size);
    const n = readSync(fd, buf, 0, size, offset);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function readPrefs(dataDir: string): CliPrefs {
  const raw = readSmallFile(join(dataDir, PREFS_FILE), 8 * 1024);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as CliPrefs;
  } catch {
    return {};
  }
}

function writePrefs(dataDir: string, patch: Partial<CliPrefs>): void {
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const next = { ...readPrefs(dataDir), ...patch };
    writeFileAtomicSync(join(dataDir, PREFS_FILE), `${JSON.stringify(next, null, 2)}\n`, 0o600);
  } catch {
    // Non-fatal: setup still succeeds even if preferences could not be saved.
  }
}

function readPid(dataDir: string): number | null {
  const raw = readSmallFile(join(dataDir, PID_FILE), 64)?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const pid = Number(raw);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

function removePid(dataDir: string): void {
  rmSync(join(dataDir, PID_FILE), { force: true });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Resolves the node args needed to launch `plughive start` in a detached child. */
export function resolveDaemonCommand(here = fileURLToPath(import.meta.url)): {
  execPath: string;
  args: string[];
} {
  try {
    const built = builtCliPath(here);
    return { execPath: process.execPath, args: [built, "start"] };
  } catch {
    // Running from TypeScript source (e.g. tsx): prefer a sibling built cli.js,
    // else re-invoke with the same execArgv (tsx loader) against src/cli.ts.
    const fallbackBuilt = resolve(join(dirname(here), "..", "..", "dist", "src", "cli.js"));
    if (existsSync(fallbackBuilt)) {
      return { execPath: process.execPath, args: [fallbackBuilt, "start"] };
    }
    const sourceCli = resolve(join(dirname(here), "..", "cli.ts"));
    return { execPath: process.execPath, args: [...process.execArgv, sourceCli, "start"] };
  }
}

async function waitForDaemonUp(
  localUrl: string,
  opts: {
    timeoutMs?: number;
    checkUp?: (url: string, timeoutMs?: number) => Promise<boolean>;
    childExited?: () => number | null;
  } = {},
): Promise<boolean> {
  const check = opts.checkUp ?? daemonUp;
  const deadline = Date.now() + (opts.timeoutMs ?? HEALTH_WAIT_MS);
  while (Date.now() < deadline) {
    if (opts.childExited && opts.childExited() !== null) return false;
    if (await check(localUrl, 1000)) return true;
    await sleep(HEALTH_POLL_MS);
  }
  return check(localUrl, 1000);
}

async function waitForDaemonDown(
  localUrl: string,
  checkUp: (url: string, timeoutMs?: number) => Promise<boolean> = daemonUp,
): Promise<boolean> {
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline) {
    if (!(await checkUp(localUrl, 500))) return true;
    await sleep(HEALTH_POLL_MS);
  }
  return !(await checkUp(localUrl, 500));
}

function logTail(logPath: string, lines = 15): string {
  const raw = readSmallFile(logPath, 64 * 1024);
  if (!raw) return "";
  return raw.trimEnd().split(/\r?\n/).slice(-lines).join("\n").trim();
}

/** Spawns `plughive start` detached in the background, waits for /health, and writes daemon.pid. */
export async function spawnDetachedDaemon(
  env: NodeJS.ProcessEnv,
  dataDir: string,
  localUrl: string,
  checkUp: (url: string, timeoutMs?: number) => Promise<boolean> = daemonUp,
): Promise<{ pid: number | undefined; logPath: string }> {
  const logsDir = join(dataDir, "logs");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  const logPath = join(logsDir, "daemon.log");
  const { execPath, args } = resolveDaemonCommand();
  const logFd = openSyncNoFollow(
    logPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
    0o600,
  );
  const state: { exitCode: number | null; spawnErr: Error | null } = {
    exitCode: null,
    spawnErr: null,
  };
  const child = spawn(execPath, args, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    windowsHide: true,
    env: { ...env, PLUGHIVE_DAEMON: "1" },
  });
  closeSync(logFd);
  child.once("error", (err) => {
    state.spawnErr = err;
    state.exitCode = 1;
  });
  child.once("exit", (code) => {
    state.exitCode = code ?? 1;
  });
  child.unref();

  if (child.pid) {
    try {
      writeFileAtomicSync(join(dataDir, PID_FILE), `${child.pid}\n`, 0o600);
    } catch {
      // Non-fatal: /api/admin/shutdown is the primary stop path.
    }
  }

  const up = await waitForDaemonUp(localUrl, {
    checkUp,
    childExited: () => state.exitCode,
  });
  if (!up) {
    removePid(dataDir);
    if (state.spawnErr) {
      throw new CliError(`could not start the daemon in the background: ${state.spawnErr.message}`);
    }
    const tail = logTail(logPath);
    throw new CliError(
      `the daemon did not start within ${Math.round(HEALTH_WAIT_MS / 1000)} s.${
        tail ? `\n\nRecent log (${logPath}):\n${tail}` : ` Check ${logPath}.`
      }`,
    );
  }
  return { pid: child.pid, logPath };
}

/** Starts the daemon in the background (via installed login service, or detached). */
export async function startBackgroundDaemon(
  env: NodeJS.ProcessEnv,
  io: CliIo,
  opts: {
    allowServiceInstall?: boolean;
    installServiceNow?: boolean;
    deps?: LifecycleDeps;
  } = {},
): Promise<{ mode: string; logs: string; serviceInstalled: boolean }> {
  const deps = opts.deps ?? {};
  const target = daemonTarget(env);
  const dataDir = target.config.root;
  const logsDir = join(dataDir, "logs");
  const checkUp = deps.checkUp ?? daemonUp;
  const waitUp =
    deps.waitForUp ??
    ((url: string, ms?: number) => waitForDaemonUp(url, { timeoutMs: ms, checkUp }));
  const svc = (deps.inspectSvc ?? inspectService)(env);

  // 1. If a login service is already installed, use it so launchd/systemd stays in sync.
  if (svc.installed) {
    const started = (deps.startSvc ?? startInstalledService)(env);
    if (started.ok && (await waitUp(target.localUrl))) {
      return { mode: started.kindLabel, logs: started.logs, serviceInstalled: true };
    }
    io.err(
      `Note: could not start via ${started.kindLabel}${started.error ? ` (${started.error})` : ""}; starting in the background directly.`,
    );
  }

  // 2. Install the login service when requested and possible.
  if (opts.installServiceNow && !svc.installed && svc.canInstall) {
    try {
      const installed = await (deps.installSvc ?? installService)(env, io, { quiet: true });
      if (await waitUp(target.localUrl)) {
        return { mode: installed.kindLabel, logs: installed.logs, serviceInstalled: true };
      }
      io.err(
        `Note: ${installed.kindLabel} did not answer in time; starting in the background directly.`,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      io.err(
        `Note: could not install login service (${msg}); starting in the background directly.`,
      );
    }
  }

  // 3. Detached background process: works everywhere (npx, dev, WSL, headless).
  const spawned = await (deps.spawnDetached ?? spawnDetachedDaemon)(env, dataDir, target.localUrl);
  return {
    mode: spawned.pid ? `background PID ${spawned.pid}` : "background",
    logs: logsDir,
    serviceInstalled: false,
  };
}

/** Interactive prompt where Enter defaults to yes: "Question? [Y/n] ". */
async function promptDefaultYes(io: CliIo, question: string): Promise<boolean> {
  if (!io.prompt || !io.isTTY) return false;
  const raw = (await io.prompt(`${question} [Y/n] `)).trim().toLowerCase();
  return raw === "" || raw === "y" || raw === "yes";
}

function applyLifecycleEnv(
  values: { port?: string; host?: string; home?: string },
  env: NodeJS.ProcessEnv,
): void {
  if (values.port !== undefined) env.PLUGHIVE_PORT = String(parsePort(values.port));
  if (values.host !== undefined) {
    if (!values.host.trim()) throw new CliError("--host must not be empty", EXIT_USAGE);
    env.PLUGHIVE_BIND_HOST = values.host.trim();
  }
  if (values.home !== undefined) {
    if (!values.home.trim()) throw new CliError("--home must not be empty", EXIT_USAGE);
    const home = resolve(values.home);
    env.PLUGHIVE_HOME = home;
    env.PLUGHIVE_ROOT = home;
  }
  try {
    applySecretFiles(env);
    const cfg = loadConfig({ env });
    assertNoMultiKeyConfig(env);
    assertSafeBind(cfg.bindHost, cfg.accessKey);
    assertEncryptedSecretsOnNetwork(cfg.bindHost, env);
  } catch (e) {
    throw new CliError(e instanceof Error ? e.message : String(e));
  }
}

async function setupClients(
  io: CliIo,
  env: NodeJS.ProcessEnv,
  opts: {
    yes: boolean;
    forcePrompt: boolean;
    dataDir: string;
    prefs: CliPrefs;
    clientEnv?: ClientEnv;
  },
): Promise<{ connectedNow: ClientInfo[]; alreadyConnected: ClientInfo[]; hints: string[] }> {
  const clientEnv = opts.clientEnv ?? {};
  const clients = listClients(clientEnv);
  const alreadyConnected = clients.filter((c) => c.connected);
  const toConnect = clients.filter((c) => c.installed && !c.connected && !c.error);
  const connectedNow: ClientInfo[] = [];
  const hints: string[] = [];

  if (toConnect.length === 0) {
    return { connectedNow, alreadyConnected, hints };
  }

  const names = toConnect.map((c) => labelOf(c)).join(", ");
  const cliCmd = cliPrefix(env);
  let shouldConnect = false;
  if (opts.yes) {
    shouldConnect = true;
  } else if (io.isTTY && io.prompt && (opts.forcePrompt || !opts.prefs.clientsPrompted)) {
    shouldConnect = await promptDefaultYes(io, `Found ${names}. Connect to plughive?`);
    writePrefs(opts.dataDir, { clientsPrompted: true });
  } else {
    io.out(
      `  Unconnected clients: ${toConnect.map((c) => c.id).join(", ")} (run "${cliCmd} connect <client>" to add)`,
    );
    return { connectedNow, alreadyConnected, hints };
  }

  if (!shouldConnect) return { connectedNow, alreadyConnected, hints };

  const target = daemonTarget(env);
  const url = `${target.baseUrl.replace(/\/+$/, "")}/mcp`;
  const parsed = new URL(url);
  const hasKey = Boolean(target.config.accessKey);
  const safeForKey = parsed.protocol === "https:" || isThisMachine(parsed.hostname);
  if (hasKey && !safeForKey) {
    io.err(
      `  Skipped connecting clients: refusing to write PLUGHIVE_ACCESS_KEY over plain HTTP to ${parsed.host}. Use an https:// PLUGHIVE_PUBLIC_URL, or run "${cliCmd} connect <client> --allow-http" on a trusted network.`,
    );
    return { connectedNow, alreadyConnected, hints };
  }
  const accessKey = hasKey ? target.config.accessKey : undefined;

  for (const c of toConnect) {
    try {
      const res = connectClient(c.id, {
        ...clientEnv,
        url,
        ...(accessKey ? { accessKey } : {}),
      });
      if (res.changed) {
        connectedNow.push(c);
        hints.push(restartHint(c.id));
      }
    } catch (e) {
      io.err(`  Could not connect ${labelOf(c)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { connectedNow, alreadyConnected, hints };
}

async function openDashboardForEnv(
  io: CliIo,
  env: NodeJS.ProcessEnv,
  openFn: (url: string) => Promise<boolean>,
): Promise<boolean> {
  const target = daemonTarget(env);
  let token: string;
  try {
    token = loadOrCreateAdminToken(target.config.root, env).token;
  } catch (e) {
    io.err(
      `Could not prepare dashboard sign-in link: ${e instanceof Error ? e.message : String(e)}`,
    );
    return false;
  }
  const link = dashboardUrl(target.baseUrl, token);
  if (await openFn(link)) {
    io.out("✓ Opened dashboard in your browser");
    return true;
  }
  io.err(
    `Could not open a browser automatically. Run "${cliPrefix(env)} dashboard --print" for the sign-in link.`,
  );
  return false;
}

/**
 * Default entrypoint (`npx plughive`, `plughive`, `plughive up`) and `plughive init`.
 */
export async function runUp(
  argv: string[],
  io: CliIo,
  opts: { init?: boolean; deps?: LifecycleDeps } = {},
): Promise<number | null> {
  const isInit = opts.init === true;
  const cmdName = isInit ? "init" : "up";
  const { values } = parse(cmdName, argv, {
    port: { type: "string" },
    host: { type: "string" },
    home: { type: "string" },
    foreground: { type: "boolean", short: "f" },
    yes: { type: "boolean", short: "y" },
    open: { type: "boolean" },
    "no-open": { type: "boolean" },
    "no-connect": { type: "boolean" },
    "no-service": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  });
  if (values.help) {
    io.out(isInit ? INIT_HELP : UP_HELP);
    return EXIT_OK;
  }

  // Foreground escape hatch: behave identically to `plughive start`.
  if (!isInit && values.foreground) {
    const startArgv: string[] = [];
    if (values.port !== undefined) startArgv.push("--port", values.port);
    if (values.host !== undefined) startArgv.push("--host", values.host);
    if (values.home !== undefined) startArgv.push("--home", values.home);
    if (values.open && !values["no-open"]) startArgv.push("--open");
    return runStart(startArgv, io);
  }

  const env = { ...io.env };
  applyLifecycleEnv(values, env);

  const deps = opts.deps ?? {};
  const checkUp = deps.checkUp ?? daemonUp;
  const openFn = deps.openBrowser ?? openInBrowser;
  const target = daemonTarget(env);
  const dataDir = target.config.root;
  const prefs = readPrefs(dataDir);
  const yes = values.yes === true;
  const noOpen = values["no-open"] === true;
  const noConnect = values["no-connect"] === true;
  const noService = values["no-service"] === true;

  io.out(`plughive v${packageVersion()}`);

  const alreadyUp = await checkUp(target.localUrl);

  // Connect installed MCP clients on first run, `init`, or `--yes`.
  const clientRes = noConnect
    ? { connectedNow: [], alreadyConnected: [], hints: [] }
    : await setupClients(io, env, {
        yes,
        forcePrompt: isInit,
        dataDir,
        prefs,
        ...(deps.clientEnv ? { clientEnv: deps.clientEnv } : {}),
      });

  if (clientRes.connectedNow.length > 0) {
    io.out(`✓ Connected: ${clientRes.connectedNow.map((c) => labelOf(c)).join(", ")}`);
  } else if (clientRes.alreadyConnected.length > 0) {
    io.out(`✓ Connected: ${clientRes.alreadyConnected.map((c) => labelOf(c)).join(", ")}`);
  }

  let logsDir = join(dataDir, "logs");
  let transientServiceSkipped = false;
  if (alreadyUp) {
    io.out(`✓ Running on ${target.baseUrl}`);
    // In `plughive init`, still offer login service setup if not installed yet.
    if (isInit && !noService && isLoopbackHost(target.config.bindHost)) {
      const svc = (deps.inspectSvc ?? inspectService)(env);
      if (!svc.installed && svc.transientPath) {
        transientServiceSkipped = true;
      } else if (!svc.installed && svc.canInstall) {
        const wantSvc =
          yes ||
          (io.isTTY &&
            !!io.prompt &&
            (await promptDefaultYes(io, "Start plughive automatically at login?")));
        writePrefs(dataDir, { servicePrompted: true });
        if (wantSvc) {
          io.out("  Switching to background login service...");
          await stopDaemonForEnv(env, io, { quiet: true, checkUp });
          const started = await startBackgroundDaemon(env, io, {
            installServiceNow: true,
            deps,
          });
          logsDir = started.logs;
          io.out(
            started.serviceInstalled
              ? `✓ Installed ${started.mode}`
              : `✓ Running in the background (${started.mode})`,
          );
        }
      }
    }
  } else {
    const svc = (deps.inspectSvc ?? inspectService)(env);
    let installServiceNow = false;
    if (!svc.installed && !noService && isLoopbackHost(target.config.bindHost)) {
      if (svc.transientPath) {
        transientServiceSkipped = true;
      } else if (svc.canInstall) {
        if (yes) {
          installServiceNow = true;
        } else if (io.isTTY && io.prompt && (isInit || !prefs.servicePrompted)) {
          installServiceNow = await promptDefaultYes(
            io,
            "Start plughive automatically in the background at login?",
          );
          writePrefs(dataDir, { servicePrompted: true });
        }
      }
    }

    io.out("Starting plughive in the background...");
    const started = await startBackgroundDaemon(env, io, {
      installServiceNow,
      deps,
    });
    logsDir = started.logs;
    io.out(`✓ Running in the background (${started.mode}) on ${target.baseUrl}`);
  }

  if (!noOpen) {
    await openDashboardForEnv(io, env, openFn);
  }

  const cliCmd = cliPrefix(env);
  io.out("");
  io.out(`  MCP endpoint:  ${target.baseUrl}/mcp`);
  io.out(`  Logs:          ${logsDir}`);
  for (const h of clientRes.hints) io.out(`  Next:          ${h}`);
  if (transientServiceSkipped) {
    io.out(
      '  Auto-start:    Skipped (running from a temporary npx/dlx cache). Run "npm i -g plughive" or use the Desktop App to start at login.',
    );
  }
  io.out(
    '  Try asking:    "What tools do you have in plughive? Run setup_plan for what I want to build."',
  );
  io.out(
    `  Commands:      ${cliCmd} status | ${cliCmd} dashboard | ${cliCmd} stop | ${cliCmd} logs`,
  );
  return EXIT_OK;
}

async function stopDaemonForEnv(
  env: NodeJS.ProcessEnv,
  io: CliIo,
  opts: {
    quiet?: boolean;
    checkUp?: (url: string, timeoutMs?: number) => Promise<boolean>;
  } = {},
): Promise<boolean> {
  const checkUp = opts.checkUp ?? daemonUp;
  const target = daemonTarget(env);
  const dataDir = target.config.root;
  const up = await checkUp(target.localUrl);
  let stopped = false;

  if (up) {
    try {
      const { api } = connect(env);
      await api.post("/api/admin/shutdown");
      stopped = await waitForDaemonDown(target.localUrl, checkUp);
    } catch (e) {
      // Fall through to PID fallback if API shutdown failed (e.g. token mismatch).
      if (!readPid(dataDir)) {
        throw e instanceof CliError ? e : new CliError(e instanceof Error ? e.message : String(e));
      }
    }
  }

  if (!stopped) {
    const pid = readPid(dataDir);
    if (pid && isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already exited.
      }
      stopped = await waitForDaemonDown(target.localUrl, checkUp);
    }
  }

  removePid(dataDir);

  if (!up && !stopped) {
    if (!opts.quiet) io.out(`plughive is not running on ${target.baseUrl}`);
    return false;
  }
  if (!stopped) {
    throw new CliError(
      `plughive on ${target.baseUrl} did not stop within ${STOP_WAIT_MS / 1000} s.`,
    );
  }
  if (!opts.quiet) io.out(`Stopped plughive on ${target.baseUrl}`);
  return true;
}

export async function runStop(
  argv: string[],
  io: CliIo,
  deps: LifecycleDeps = {},
): Promise<number> {
  const { values } = parse("stop", argv, {
    port: { type: "string" },
    home: { type: "string" },
    help: { type: "boolean", short: "h" },
  });
  if (values.help) {
    io.out(STOP_HELP);
    return EXIT_OK;
  }
  const env = { ...io.env };
  if (values.port !== undefined) env.PLUGHIVE_PORT = String(parsePort(values.port));
  if (values.home !== undefined) {
    if (!values.home.trim()) throw new CliError("--home must not be empty", EXIT_USAGE);
    env.PLUGHIVE_HOME = resolve(values.home);
    env.PLUGHIVE_ROOT = env.PLUGHIVE_HOME;
  }

  const wasRunning = await stopDaemonForEnv(env, io, {
    ...(deps.checkUp ? { checkUp: deps.checkUp } : {}),
  });
  if (wasRunning) {
    const svc = (deps.inspectSvc ?? inspectService)(env);
    if (svc.installed) {
      io.out(
        `  Note: the login service is still installed (it will start on next login). Run "${cliPrefix(env)} service uninstall" to remove it.`,
      );
    }
  }
  return EXIT_OK;
}

export async function runRestart(
  argv: string[],
  io: CliIo,
  deps: LifecycleDeps = {},
): Promise<number> {
  const { values } = parse("restart", argv, {
    port: { type: "string" },
    home: { type: "string" },
    open: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  });
  if (values.help) {
    io.out(RESTART_HELP);
    return EXIT_OK;
  }
  const env = { ...io.env };
  if (values.port !== undefined) env.PLUGHIVE_PORT = String(parsePort(values.port));
  if (values.home !== undefined) {
    if (!values.home.trim()) throw new CliError("--home must not be empty", EXIT_USAGE);
    env.PLUGHIVE_HOME = resolve(values.home);
    env.PLUGHIVE_ROOT = env.PLUGHIVE_HOME;
  }
  const target = daemonTarget(env);
  await stopDaemonForEnv(env, io, {
    quiet: true,
    ...(deps.checkUp ? { checkUp: deps.checkUp } : {}),
  });
  const started = await startBackgroundDaemon(env, io, { deps });
  io.out(`Restarted plughive (${started.mode}) on ${target.baseUrl}`);
  if (values.open) {
    await openDashboardForEnv(io, env, deps.openBrowser ?? openInBrowser);
  }
  return EXIT_OK;
}

export async function runLogs(argv: string[], io: CliIo): Promise<number> {
  const { values } = parse("logs", argv, {
    lines: { type: "string", short: "n" },
    json: { type: "boolean" },
    path: { type: "boolean" },
    home: { type: "string" },
    help: { type: "boolean", short: "h" },
  });
  if (values.help) {
    io.out(LOGS_HELP);
    return EXIT_OK;
  }
  let lineCount = 50;
  if (values.lines !== undefined) {
    const n = Number(values.lines);
    if (!/^\d+$/.test(values.lines) || !Number.isInteger(n) || n < 1 || n > 2000) {
      throw new CliError("--lines must be an integer between 1 and 2000", EXIT_USAGE);
    }
    lineCount = n;
  }
  const env = { ...io.env };
  if (values.home !== undefined) {
    if (!values.home.trim()) throw new CliError("--home must not be empty", EXIT_USAGE);
    env.PLUGHIVE_HOME = resolve(values.home);
    env.PLUGHIVE_ROOT = env.PLUGHIVE_HOME;
  }
  const logsDir = join(daemonTarget(env).config.root, "logs");
  const candidates = values.json
    ? ["server.jsonl"]
    : ["daemon.log", "stderr.log", "stdout.log", "server.jsonl"];

  let chosen: string | null = null;
  let newestMtime = -1;
  for (const name of candidates) {
    const full = join(logsDir, name);
    try {
      const st = statSync(full);
      if (st.isFile() && st.size > 0 && st.mtimeMs > newestMtime) {
        newestMtime = st.mtimeMs;
        chosen = full;
      }
    } catch {
      // Skip missing files.
    }
  }

  if (!chosen) {
    io.out(`No logs found in ${logsDir} yet.`);
    return EXIT_FAIL;
  }
  if (values.path) {
    io.out(chosen);
    return EXIT_OK;
  }
  const text = readSmallFile(chosen, MAX_LOG_READ_BYTES);
  if (!text) {
    io.out(`Log file is empty: ${chosen}`);
    return EXIT_OK;
  }
  const lines = text.trimEnd().split(/\r?\n/).slice(-lineCount);
  for (const line of lines) io.out(line);
  return EXIT_OK;
}
