import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import type { CliIo } from "../../src/cli/args.js";
import {
  type LifecycleDeps,
  isNpxInvocation,
  runLogs,
  runRestart,
  runStop,
  runUp,
} from "../../src/cli/lifecycle.js";
import type { ServiceState } from "../../src/cli/service.js";
import { loadOrCreateAdminToken } from "../../src/lib/admin-token.js";

interface Captured extends CliIo {
  stdout: string[];
  stderr: string[];
}

function capture(
  env: NodeJS.ProcessEnv = {},
  opts: { isTTY?: boolean; answers?: string[] } = {},
): Captured {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const answers = [...(opts.answers ?? [])];
  return {
    stdout,
    stderr,
    out: (line) => stdout.push(line),
    err: (line) => stderr.push(line),
    isTTY: opts.isTTY ?? false,
    env,
    ...(opts.answers
      ? {
          prompt: async () => answers.shift() ?? "",
        }
      : {}),
  };
}

function fakeService(overrides: Partial<ServiceState> = {}): ServiceState {
  return {
    plan: {
      file: "/tmp/fake.plist",
      content: "",
      start: [],
      stop: [],
      query: ["true", []],
    },
    spec: {
      node: "/usr/bin/node",
      script: "/opt/plughive/dist/src/cli.js",
      logs: "/tmp/logs",
      env: {},
    },
    installed: false,
    running: false,
    canInstall: true,
    kindLabel: "launchd service",
    ...overrides,
  };
}

let home: string;
let clientHome: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "plughive-life-"));
  clientHome = mkdtempSync(join(tmpdir(), "plughive-clients-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(clientHome, { recursive: true, force: true });
});

describe("plughive up / init", () => {
  const clientEnv = () => ({
    home: clientHome,
    env: {},
    platform: "darwin" as const,
    applicationsDirs: [],
  });

  it("sets up detected clients, installs service, and opens the signed-in dashboard with --yes", async () => {
    // Pretend Cursor is installed on this machine.
    mkdirSync(join(clientHome, ".cursor"), { recursive: true });
    writeFileSync(join(clientHome, ".cursor", "mcp.json"), "{}");

    const opened: string[] = [];
    let installedService = false;
    const deps: LifecycleDeps = {
      clientEnv: clientEnv(),
      checkUp: async () => false,
      inspectSvc: () => fakeService({ installed: false, canInstall: true }),
      installSvc: async () => {
        installedService = true;
        return { file: "/tmp/fake.plist", logs: join(home, "logs"), kindLabel: "launchd service" };
      },
      waitForUp: async () => true,
      openBrowser: async (url) => {
        opened.push(url);
        return true;
      },
    };

    const io = capture({ PLUGHIVE_HOME: home, PLUGHIVE_PORT: "7791", PLUGHIVE_NO_DOTENV: "1" });
    expect(await runUp(["--yes"], io, { deps })).toBe(0);
    expect(installedService).toBe(true);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/^http:\/\/127\.0\.0\.1:7791\/#token=/);
    const cursorCfg = JSON.parse(readFileSync(join(clientHome, ".cursor", "mcp.json"), "utf8"));
    expect(cursorCfg.mcpServers.plughive.url).toBe("http://127.0.0.1:7791/mcp");
    expect(io.stdout.join("\n")).toContain("Running in the background (launchd service)");
    expect(io.stdout.join("\n")).toContain("Opened dashboard in your browser");
  });

  it("falls back to detached background daemon when login service installation fails", async () => {
    let spawned = false;
    const deps: LifecycleDeps = {
      clientEnv: clientEnv(),
      checkUp: async () => false,
      inspectSvc: () => fakeService({ installed: false, canInstall: true }),
      installSvc: async () => {
        throw new Error("no systemd user session");
      },
      spawnDetached: async () => {
        spawned = true;
        return { pid: 43210, logPath: join(home, "logs", "daemon.log") };
      },
      openBrowser: async () => true,
    };

    const io = capture({ PLUGHIVE_HOME: home, PLUGHIVE_PORT: "7792", PLUGHIVE_NO_DOTENV: "1" });
    expect(await runUp(["--yes", "--no-connect"], io, { deps })).toBe(0);
    expect(spawned).toBe(true);
    expect(io.stdout.join("\n")).toContain("background PID 43210");
    expect(io.stderr.join("\n")).toContain("starting in the background directly");
  });

  it("opens the dashboard right away when the daemon is already running", async () => {
    const opened: string[] = [];
    let spawned = false;
    const deps: LifecycleDeps = {
      clientEnv: clientEnv(),
      checkUp: async () => true,
      spawnDetached: async () => {
        spawned = true;
        return { pid: 1, logPath: "" };
      },
      openBrowser: async (url) => {
        opened.push(url);
        return true;
      },
    };

    const io = capture({ PLUGHIVE_HOME: home, PLUGHIVE_PORT: "7793", PLUGHIVE_NO_DOTENV: "1" });
    expect(await runUp([], io, { deps })).toBe(0);
    expect(spawned).toBe(false);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/^http:\/\/127\.0\.0\.1:7793\/#token=/);
    expect(io.stdout.join("\n")).toContain("Running on http://127.0.0.1:7793");
  });

  it("prompts interactively once on first run and remembers preferences", async () => {
    mkdirSync(join(clientHome, ".cursor"), { recursive: true });
    writeFileSync(join(clientHome, ".cursor", "mcp.json"), "{}");

    let spawned = false;
    const deps: LifecycleDeps = {
      clientEnv: clientEnv(),
      checkUp: async () => false,
      inspectSvc: () => fakeService({ installed: false, canInstall: true }),
      spawnDetached: async () => {
        spawned = true;
        return { pid: 9999, logPath: join(home, "logs", "daemon.log") };
      },
      openBrowser: async () => true,
    };

    // Answer Enter (default yes) to connect Cursor, "n" to login service.
    const io = capture(
      { PLUGHIVE_HOME: home, PLUGHIVE_PORT: "7794", PLUGHIVE_NO_DOTENV: "1" },
      { isTTY: true, answers: ["", "n"] },
    );
    expect(await runUp([], io, { deps })).toBe(0);
    expect(spawned).toBe(true);
    expect(existsSync(join(home, "cli-prefs.json"))).toBe(true);
    const prefs = JSON.parse(readFileSync(join(home, "cli-prefs.json"), "utf8"));
    expect(prefs).toEqual({ clientsPrompted: true, servicePrompted: true });
    const cursorCfg = JSON.parse(readFileSync(join(clientHome, ".cursor", "mcp.json"), "utf8"));
    expect(cursorCfg.mcpServers.plughive.url).toBe("http://127.0.0.1:7794/mcp");
  });

  it("refuses an unsafe non-loopback host without PLUGHIVE_ACCESS_KEY", async () => {
    const io = capture({ PLUGHIVE_HOME: home });
    expect(await runCli(["up", "--host", "0.0.0.0"], io)).toBe(1);
    expect(io.stderr.join("\n")).toMatch(/PLUGHIVE_ACCESS_KEY/);
  });

  it("prints npx hints, starter prompt, and auto-start tip when invoked via npx", async () => {
    expect(isNpxInvocation({ npm_command: "exec" }, "/opt/plughive/dist/src/cli.js")).toBe(true);
    expect(
      isNpxInvocation({}, "/Users/a/.npm/_npx/1234/node_modules/plughive/dist/src/cli.js"),
    ).toBe(true);
    expect(
      isNpxInvocation(
        {},
        "/opt/homebrew/lib/node_modules/plughive/dist/src/cli.js",
        "/opt/bin/plughive",
      ),
    ).toBe(false);

    const deps: LifecycleDeps = {
      clientEnv: clientEnv(),
      checkUp: async () => false,
      inspectSvc: () => fakeService({ installed: false, canInstall: false, transientPath: true }),
      spawnDetached: async () => ({ pid: 12345, logPath: join(home, "logs", "daemon.log") }),
      openBrowser: async () => true,
    };
    const io = capture({
      PLUGHIVE_HOME: home,
      PLUGHIVE_PORT: "7795",
      PLUGHIVE_NO_DOTENV: "1",
      npm_command: "exec",
    });
    expect(await runUp(["--yes", "--no-connect"], io, { deps })).toBe(0);
    const out = io.stdout.join("\n");
    expect(out).toContain("npx plughive status");
    expect(out).toContain("npm i -g plughive");
    expect(out).toContain("Try asking:");
  });

  it("does not print 'Installed' in init when service installation falls back to detached PID", async () => {
    let checks = 0;
    const deps: LifecycleDeps = {
      clientEnv: clientEnv(),
      // First checkUp says daemon is already running; when stopDaemonForEnv
      // probes next, pretend it stopped cleanly so init proceeds to installSvc.
      checkUp: async () => checks++ === 0,
      inspectSvc: () => fakeService({ installed: false, canInstall: true }),
      installSvc: async () => {
        throw new Error("launchctl denied");
      },
      spawnDetached: async () => ({ pid: 77777, logPath: join(home, "logs", "daemon.log") }),
      openBrowser: async () => true,
    };
    const io = capture({ PLUGHIVE_HOME: home, PLUGHIVE_PORT: "7796", PLUGHIVE_NO_DOTENV: "1" });
    expect(await runUp(["--yes", "--no-connect"], io, { init: true, deps })).toBe(0);
    const out = io.stdout.join("\n");
    expect(out).not.toContain("Installed background PID");
    expect(out).toContain("Running in the background (background PID 77777)");
  });

  it("warns and skips connecting clients instead of dropping accessKey over non-loopback http://", async () => {
    mkdirSync(join(clientHome, ".cursor"), { recursive: true });
    writeFileSync(join(clientHome, ".cursor", "mcp.json"), "{}");
    const deps: LifecycleDeps = {
      clientEnv: clientEnv(),
      checkUp: async () => true,
      openBrowser: async () => true,
    };
    const io = capture({
      PLUGHIVE_HOME: home,
      PLUGHIVE_PORT: "7797",
      PLUGHIVE_PUBLIC_URL: "http://203.0.113.10:7797",
      PLUGHIVE_ACCESS_KEY: "0123456789abcdef0123456789abcdef",
      PLUGHIVE_NO_DOTENV: "1",
    });
    expect(await runUp(["--yes", "--no-open"], io, { deps })).toBe(0);
    expect(io.stderr.join("\n")).toMatch(/Skipped connecting clients.*plain HTTP/);
    expect(readFileSync(join(clientHome, ".cursor", "mcp.json"), "utf8")).toBe("{}");
  });
});

describe("plughive stop and restart", () => {
  let server: Server | null = null;
  let port: number;
  let shutdownCalled = false;
  let alive = false;

  beforeEach(async () => {
    shutdownCalled = false;
    alive = true;
    const token = loadOrCreateAdminToken(home, {}).token;
    server = createServer((req, res) => {
      if (!alive) {
        res.writeHead(503);
        res.end();
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/admin/shutdown") {
        if (req.headers.authorization !== `Bearer ${token}`) {
          res.writeHead(401);
          res.end();
          return;
        }
        shutdownCalled = true;
        alive = false;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((done) => server?.close(() => done()));
      server = null;
    }
  });

  it("stops a running daemon cleanly via /api/admin/shutdown", async () => {
    const io = capture({
      PLUGHIVE_HOME: home,
      PLUGHIVE_PORT: String(port),
      PLUGHIVE_NO_DOTENV: "1",
    });
    expect(await runStop([], io, { inspectSvc: () => fakeService({ installed: false }) })).toBe(0);
    expect(shutdownCalled).toBe(true);
    expect(io.stdout.join("\n")).toContain(`Stopped plughive on http://127.0.0.1:${port}`);
  });

  it("is idempotent when no daemon is running", async () => {
    alive = false;
    const io = capture({
      PLUGHIVE_HOME: home,
      PLUGHIVE_PORT: String(port),
      PLUGHIVE_NO_DOTENV: "1",
    });
    expect(await runStop([], io, { inspectSvc: () => fakeService({ installed: false }) })).toBe(0);
    expect(io.stdout.join("\n")).toContain("not running");
  });

  it("restarts the daemon and opens the dashboard with --open", async () => {
    let spawned = false;
    const opened: string[] = [];
    const io = capture({
      PLUGHIVE_HOME: home,
      PLUGHIVE_PORT: String(port),
      PLUGHIVE_NO_DOTENV: "1",
    });
    expect(
      await runRestart(["--open"], io, {
        inspectSvc: () => fakeService({ installed: false }),
        spawnDetached: async () => {
          spawned = true;
          return { pid: 55555, logPath: join(home, "logs", "daemon.log") };
        },
        openBrowser: async (u) => {
          opened.push(u);
          return true;
        },
      }),
    ).toBe(0);
    expect(shutdownCalled).toBe(true);
    expect(spawned).toBe(true);
    expect(opened).toHaveLength(1);
    expect(io.stdout.join("\n")).toContain("Restarted plughive");
  });
});

describe("plughive logs", () => {
  it("prints the last N lines of the newest log file and strips control chars", async () => {
    const logsDir = join(home, "logs");
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, "daemon.log"), "line 1\nline 2\nline 3\nline 4\x1b[31m red\n");
    const io = capture({ PLUGHIVE_HOME: home });
    expect(await runLogs(["-n", "2"], io)).toBe(0);
    expect(io.stdout).toEqual(["line 3", "line 4\x1b[31m red"]);
    // Through runCli (which wraps safeIo), escape sequences are stripped.
    const safe = capture({ PLUGHIVE_HOME: home });
    expect(await runCli(["logs", "-n", "2"], safe)).toBe(0);
    expect(safe.stdout).toEqual(["line 3", "line 4[31m red"]);
  });

  it("prints the log path with --path and exits 1 when no logs exist", async () => {
    const empty = capture({ PLUGHIVE_HOME: home });
    expect(await runLogs([], empty)).toBe(1);

    const logsDir = join(home, "logs");
    mkdirSync(logsDir, { recursive: true });
    const file = join(logsDir, "daemon.log");
    writeFileSync(file, "hello\n");
    const io = capture({ PLUGHIVE_HOME: home });
    expect(await runLogs(["--path"], io)).toBe(0);
    expect(io.stdout).toEqual([file]);
  });
});
