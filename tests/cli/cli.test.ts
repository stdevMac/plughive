import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import type { CliIo } from "../../src/cli/args.js";
import { clean, homeEnv, subHelp } from "../../src/cli/common.js";
import { runConnect } from "../../src/cli/connect.js";
import { cursorDeeplink, cursorServerConfig } from "../../src/cli/cursor-link.js";
import { checkHome, checkNode, checkPort } from "../../src/cli/doctor.js";
import { sinceOf } from "../../src/cli/jobs.js";
import { browserCommand } from "../../src/cli/open.js";
import { isGitUrl } from "../../src/cli/pack.js";
import { sseFrames } from "../../src/cli/raw.js";
import { applyStartFlags } from "../../src/cli/start.js";
import { loadOrCreateAdminToken } from "../../src/lib/admin-token.js";

interface Captured extends CliIo {
  stdout: string[];
  stderr: string[];
}

function capture(env: NodeJS.ProcessEnv = {}): Captured {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    out: (line) => stdout.push(line),
    err: (line) => stderr.push(line),
    isTTY: false,
    env,
  };
}

/** A port nothing listens on: bind, read it, close. */
async function unusedPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((done) => srv.listen(0, "127.0.0.1", done));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((done) => srv.close(() => done()));
  return port;
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "plughive-cli-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("plughive CLI: commands and exit codes", () => {
  it("prints the main help with --help and help", async () => {
    for (const argv of [["--help"], ["help"], ["-h"]]) {
      const io = capture();
      expect(await runCli(argv, io)).toBe(0);
      expect(io.stdout.join("\n")).toContain("Usage: plughive [command]");
    }
  });

  it("every command has --help and exits 0 on it", async () => {
    for (const cmd of [
      "up",
      "init",
      "start",
      "stop",
      "restart",
      "logs",
      "dashboard",
      "doctor",
      "status",
      "pack",
      "cursor-link",
      "connect",
      "clients",
      "tools",
      "jobs",
      "artifacts",
      "usage",
      "approvals",
      "policy",
      "secrets",
      "capabilities",
      "mounts",
      "triggers",
      "software",
      "setup",
      "profiles",
      "prefs",
      "watch",
      "api",
    ]) {
      const io = capture();
      expect(await runCli([cmd, "--help"], io), cmd).toBe(0);
      expect(io.stdout.join("\n"), cmd).toMatch(/Usage: plughive/);
    }
  });

  it("rejects an unknown command with exit code 2", async () => {
    const io = capture();
    expect(await runCli(["frobnicate"], io)).toBe(2);
    expect(io.stderr.join("\n")).toContain('unknown command "frobnicate"');
  });

  it("rejects an unknown flag with exit code 2 and points at --help", async () => {
    const io = capture();
    expect(await runCli(["status", "--nope"], io)).toBe(2);
    expect(io.stderr.join("\n")).toContain("plughive status --help");
  });

  it("prints the package version", async () => {
    const io = capture();
    expect(await runCli(["version"], io)).toBe(0);
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect(io.stdout).toEqual([pkg.version]);
  });
});

describe("start flags", () => {
  it("applies --port, --host and --home to the environment", () => {
    const env: NodeJS.ProcessEnv = {};
    applyStartFlags(["--port", "9123", "--host", "127.0.0.1", "--home", home], env);
    expect(env.PLUGHIVE_PORT).toBe("9123");
    expect(env.PLUGHIVE_BIND_HOST).toBe("127.0.0.1");
    expect(env.PLUGHIVE_HOME).toBe(home);
    expect(env.PLUGHIVE_ROOT).toBe(home);
  });

  it("rejects a bad port with exit code 2", async () => {
    for (const port of ["0", "70000", "abc", "12.5"]) {
      const io = capture({ PLUGHIVE_HOME: home });
      expect(await runCli(["start", "--port", port], io), port).toBe(2);
      expect(io.stderr.join("\n")).toContain("--port must be a port number");
    }
  });

  it("refuses a non-loopback host without an access key, before booting", async () => {
    const io = capture({ PLUGHIVE_HOME: home });
    expect(await runCli(["start", "--host", "0.0.0.0", "--port", "9124"], io)).toBe(1);
    expect(io.stderr.join("\n")).toMatch(/PLUGHIVE_ACCESS_KEY/);
    // Nothing was created: the daemon never started.
    expect(readdirSync(home)).toEqual([]);
  });

  it("accepts a non-loopback host when an access key is set", () => {
    const env: NodeJS.ProcessEnv = { PLUGHIVE_ACCESS_KEY: "k".repeat(32) };
    expect(() => applyStartFlags(["--host", "0.0.0.0"], env)).not.toThrow();
  });
});

describe("connect and clients", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "plughive-cli-clients-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  const deps = () => ({
    clientEnv: { home, env: {}, platform: "darwin" as const, applicationsDirs: [] },
  });

  it("lists every client with its config path", () => {
    const io = capture();
    expect(runConnect("clients", [], io, deps())).toBe(0);
    const text = io.stdout.join("\n");
    for (const id of ["claude-desktop", "claude-code", "cursor", "codex", "hermes"]) {
      expect(text).toContain(id);
    }
    expect(text).toContain(home);
  });

  it("a dry run writes nothing and masks the access key", () => {
    const key = "k".repeat(32);
    const io = capture({ PLUGHIVE_ACCESS_KEY: key, PLUGHIVE_NO_DOTENV: "1" });
    expect(runConnect("connect", ["cursor", "--dry-run"], io, deps())).toBe(0);
    const text = io.stdout.join("\n");
    expect(text).toContain("/mcp");
    expect(text).not.toContain(key);
    expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);
  });

  it("connects, is idempotent, and removes", () => {
    const env = { PLUGHIVE_NO_DOTENV: "1", PLUGHIVE_PORT: "7791" };
    let io = capture(env);
    expect(runConnect("connect", ["cursor", "--profile", "images"], io, deps())).toBe(0);
    const file = join(home, ".cursor", "mcp.json");
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    expect(cfg.mcpServers.plughive.url).toBe("http://127.0.0.1:7791/p/images/mcp");
    io = capture(env);
    expect(runConnect("connect", ["cursor", "--profile", "images"], io, deps())).toBe(0);
    expect(io.stdout.join("\n")).toContain("Already connected");
    io = capture(env);
    expect(runConnect("connect", ["cursor", "--remove"], io, deps())).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).mcpServers?.plughive).toBeUndefined();
  });

  it("refuses a config file that does not parse and leaves it alone", () => {
    mkdirSync(join(home, ".cursor"), { recursive: true });
    const file = join(home, ".cursor", "mcp.json");
    writeFileSync(file, "{ not json");
    const io = capture({ PLUGHIVE_NO_DOTENV: "1" });
    expect(runConnect("connect", ["cursor"], io, deps())).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });

  it("rejects an unknown client, --url with credentials, and --url with --profile", async () => {
    expect(await runCli(["connect", "nope"], capture())).toBe(2);
    expect(
      await runCli(["connect", "cursor", "--url", "http://a:b@127.0.0.1/mcp"], capture()),
    ).toBe(2);
    expect(
      await runCli(
        ["connect", "cursor", "--url", "http://127.0.0.1/mcp", "--profile", "x"],
        capture(),
      ),
    ).toBe(2);
  });
});

describe("cursor-link", () => {
  function decode(link: string) {
    const url = new URL(link);
    expect(url.protocol).toBe("cursor:");
    expect(url.host).toBe("anysphere.cursor-deeplink");
    expect(url.pathname).toBe("/mcp/install");
    const config = url.searchParams.get("config");
    expect(config).toBeTruthy();
    return {
      name: url.searchParams.get("name"),
      config: JSON.parse(Buffer.from(config ?? "", "base64").toString("utf8")) as unknown,
    };
  }

  it("prints the default link, which decodes to the local endpoint", async () => {
    const io = capture();
    expect(await runCli(["cursor-link"], io)).toBe(0);
    expect(io.stdout).toHaveLength(1);
    expect(decode(io.stdout[0] ?? "")).toEqual({
      name: "plughive",
      config: { url: "http://127.0.0.1:7777/mcp" },
    });
  });

  it("matches the link in the README", () => {
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    expect(readme).toContain(
      cursorDeeplink("plughive", cursorServerConfig("http://127.0.0.1:7777/mcp")),
    );
  });

  it("names an environment variable for the access key, never a value", async () => {
    const io = capture({ PLUGHIVE_ACCESS_KEY: "secret-value-that-must-not-leak" });
    expect(
      await runCli(
        [
          "cursor-link",
          "--url",
          "http://127.0.0.1:9000/p/media/mcp",
          "--access-key-env",
          "PLUGHIVE_ACCESS_KEY",
        ],
        io,
      ),
    ).toBe(0);
    const out = io.stdout[0] ?? "";
    expect(out).not.toContain("secret-value");
    expect(decode(out).config).toEqual({
      url: "http://127.0.0.1:9000/p/media/mcp",
      headers: { Authorization: "Bearer ${env:PLUGHIVE_ACCESS_KEY}" },
    });
  });

  it("rejects a URL with credentials or a query", async () => {
    for (const url of [
      "http://u:p@127.0.0.1:7777/mcp",
      "http://127.0.0.1:7777/mcp?key=x",
      "ftp://x/mcp",
      "nope",
    ]) {
      const io = capture();
      expect(await runCli(["cursor-link", "--url", url], io), url).toBe(2);
    }
  });
});

describe("open", () => {
  it("uses the platform opener without a shell", () => {
    expect(browserCommand("http://x/#token=t", "darwin")).toEqual({
      file: "open",
      args: ["http://x/#token=t"],
    });
    expect(browserCommand("http://x/", "linux")).toEqual({ file: "xdg-open", args: ["http://x/"] });
    expect(browserCommand("http://x/?a=%41&b", "win32")).toEqual({
      file: "rundll32",
      args: ["url.dll,FileProtocolHandler", "http://x/?a=%41&b"],
    });
  });
});

describe("doctor checks", () => {
  it("requires Node 22", () => {
    expect(checkNode("20.11.0").level).toBe("fail");
    expect(checkNode("22.0.0").level).toBe("ok");
  });

  it("checks the home directory", () => {
    expect(checkHome(join(home, "missing")).level).toBe("ok");
    expect(checkHome(home).level).toBe("ok");
    writeFileSync(join(home, "file"), "x");
    expect(checkHome(join(home, "file")).level).toBe("fail");
  });

  it("reports a free port", async () => {
    const port = await unusedPort();
    expect((await checkPort({ bindHost: "127.0.0.1", port, publicUrl: null })).level).toBe("ok");
  });

  it("runs and never prints the passphrase or keys", async () => {
    const port = await unusedPort();
    const io = capture({
      PLUGHIVE_HOME: home,
      PLUGHIVE_PORT: String(port),
      PLUGHIVE_SECRETS: "file",
      PLUGHIVE_SECRETS_PASSPHRASE: "do-not-print-this-passphrase",
      PLUGHIVE_ACCESS_KEY: "do-not-print-this-access-key",
    });
    const code = await runCli(["doctor"], io);
    const text = [...io.stdout, ...io.stderr].join("\n");
    expect(text).toContain("plughive doctor");
    expect(text).toMatch(/node: v/);
    expect(text).not.toContain("do-not-print");
    expect([0, 1]).toContain(code);
  });
});

describe("pack add and remove (no daemon running)", () => {
  function writePack(dir: string, manifest: Record<string, unknown>) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pack.json"), JSON.stringify(manifest));
    writeFileSync(
      join(dir, "index.js"),
      "export default (api) => api.definePack({ tools: [] });\n",
    );
  }

  it("recognises git URLs", () => {
    expect(isGitUrl("https://github.com/x/y.git")).toBe(true);
    expect(isGitUrl("git@github.com:x/y.git")).toBe(true);
    expect(isGitUrl("./local")).toBe(false);
    expect(isGitUrl("--upload-pack=x")).toBe(false);
  });

  it("copies a valid pack into the home, disabled, and tells the user to review it", async () => {
    const port = await unusedPort();
    const src = join(home, "src-pack");
    writePack(src, {
      id: "demo-pack",
      name: "Demo",
      version: "1.0.0",
      apiVersion: 1,
      entry: "index.js",
    });
    mkdirSync(join(src, "node_modules", "junk"), { recursive: true });
    const io = capture({ PLUGHIVE_HOME: join(home, "data"), PLUGHIVE_PORT: String(port) });
    expect(await runCli(["pack", "add", src], io)).toBe(0);
    const dest = join(home, "data", "packs", "demo-pack");
    expect(existsSync(join(dest, "pack.json"))).toBe(true);
    expect(existsSync(join(dest, "node_modules"))).toBe(false);
    const text = io.stdout.join("\n");
    expect(text).toContain("Review it before you enable it");
    expect(text).toContain("No daemon is running");

    // A second add of the same id is refused.
    const again = capture({ PLUGHIVE_HOME: join(home, "data"), PLUGHIVE_PORT: String(port) });
    expect(await runCli(["pack", "add", src], again)).toBe(1);
    expect(again.stderr.join("\n")).toContain("already installed");

    // remove moves it aside instead of deleting it.
    const rm = capture({ PLUGHIVE_HOME: join(home, "data"), PLUGHIVE_PORT: String(port) });
    expect(await runCli(["pack", "remove", "demo-pack"], rm)).toBe(0);
    expect(existsSync(dest)).toBe(false);
    const removed = readdirSync(join(home, "data", "packs", ".removed"));
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatch(/^demo-pack-/);
  });

  it("refuses an invalid manifest, a bundled pack id and a missing folder", async () => {
    const port = await unusedPort();
    const env = { PLUGHIVE_HOME: join(home, "data"), PLUGHIVE_PORT: String(port) };
    const bad = join(home, "bad");
    writePack(bad, { id: "Bad Id", version: "1" });
    let io = capture(env);
    expect(await runCli(["pack", "add", bad], io)).toBe(1);
    expect(io.stderr.join("\n")).toContain("Invalid pack manifest");

    const clash = join(home, "clash");
    writePack(clash, {
      id: "media",
      name: "Mine",
      version: "1.0.0",
      apiVersion: 1,
      entry: "index.js",
    });
    io = capture(env);
    expect(await runCli(["pack", "add", clash], io)).toBe(1);
    expect(io.stderr.join("\n")).toMatch(/bundled pack|reserved/);

    io = capture(env);
    expect(await runCli(["pack", "add", join(home, "nope")], io)).toBe(2);

    io = capture(env);
    expect(await runCli(["pack", "remove", "media"], io)).toBe(1);
    expect(io.stderr.join("\n")).toContain("bundled pack");
  });
});

describe("status against a daemon", () => {
  let server: Server;
  let port: number;
  let seenAuth: (string | undefined)[];

  beforeEach(async () => {
    seenAuth = [];
    const token = loadOrCreateAdminToken(home, {}).token;
    server = createServer((req, res) => {
      seenAuth.push(req.headers.authorization);
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.url === "/health") return json(200, { ok: true, version: "9.9.9" });
      if (req.headers.authorization !== `Bearer ${token}`) return json(401, { ok: false });
      if (req.url === "/api/info")
        return json(200, {
          ok: true,
          version: "9.9.9",
          mcp_url: `http://127.0.0.1:${port}/mcp`,
          auth_required: false,
          secrets_backend: "memory",
        });
      if (req.url === "/api/packs") {
        return json(200, {
          ok: true,
          packs: [
            {
              id: "media",
              version: "0.1.0",
              source: "builtin",
              enabled: true,
              state: "loaded",
              tools: ["a", "b"],
            },
            {
              id: "mine",
              version: "1.0.0",
              source: "user",
              enabled: false,
              state: "needs-review",
              tools: [],
            },
          ],
        });
      }
      if (req.url === "/api/tools") return json(200, { ok: true, tools: [{}, {}, {}] });
      json(404, { ok: false });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  it("reports version, packs and tools with the admin token", async () => {
    const io = capture({ PLUGHIVE_HOME: home, PLUGHIVE_PORT: String(port) });
    expect(await runCli(["status", "--json"], io)).toBe(0);
    const body = JSON.parse(io.stdout.join("\n")) as Record<string, unknown>;
    expect(body).toMatchObject({
      up: true,
      version: "9.9.9",
      tools: 3,
      packs: { total: 2, enabled: 1, loaded: 1, needs_review: ["mine"], failed: [] },
    });
    expect(seenAuth.filter(Boolean).length).toBeGreaterThan(0);
  });

  it("exits 1 when no daemon answers", async () => {
    const free = await unusedPort();
    const io = capture({ PLUGHIVE_HOME: home, PLUGHIVE_PORT: String(free) });
    expect(await runCli(["status"], io)).toBe(1);
    expect(io.stdout.join("\n")).toContain("not running");
  });

  it("pack list prints a table", async () => {
    const io = capture({ PLUGHIVE_HOME: home, PLUGHIVE_PORT: String(port) });
    expect(await runCli(["pack", "list"], io)).toBe(0);
    expect(io.stdout[0]).toMatch(/^ID\s+VERSION\s+SOURCE\s+STATE\s+TOOLS$/);
    expect(io.stdout.join("\n")).toContain("needs-review");
  });
});

describe("plughive service on a fresh home", () => {
  it("status needs no admin token: a first-time user gets an answer, not an error", async () => {
    const port = await unusedPort();
    const io = capture({ PLUGHIVE_HOME: home, PLUGHIVE_PORT: String(port) });
    const code = await runCli(["service", "status"], io);
    const text = [...io.stdout, ...io.stderr].join("\n");
    expect(text).not.toContain("no admin token");
    expect(text).toMatch(/daemon:\s+not answering/);
    expect([0, 1]).toContain(code);
  });
});

describe("dashboard commands against a daemon", () => {
  let server: Server;
  let port: number;
  let seen: { method: string; url: string; csrf: string | undefined; body: string }[];

  beforeEach(async () => {
    seen = [];
    const token = loadOrCreateAdminToken(home, {}).token;
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        const json = (status: number, b: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(b));
        };
        if (req.headers.authorization !== `Bearer ${token}`) return json(401, { ok: false });
        const csrf = req.headers["x-plughive-csrf"];
        seen.push({
          method: req.method ?? "",
          url: req.url ?? "",
          csrf: typeof csrf === "string" ? csrf : undefined,
          body,
        });
        const url = req.url ?? "";
        if (req.method === "GET" && url.startsWith("/api/jobs"))
          return json(200, {
            ok: true,
            counts: { succeeded: 1 },
            jobs: [
              {
                job_id: "job_1",
                tool: "generate_image",
                status: "succeeded",
                created_at: new Date().toISOString(),
              },
            ],
          });
        if (req.method === "GET" && url === "/api/approvals/apr_1")
          return json(200, {
            ok: true,
            approval: {
              id: "apr_1",
              kind: "spend",
              tool: "generate_video",
              provider: "fal",
              args_summary: "prompt: a cat",
              estimate_usd: 0.5,
              estimate_basis: null,
              reason: "over the daily cap",
              profile: null,
              job_id: null,
              status: "pending",
              created_at: new Date().toISOString(),
              expires_at: null,
              decided_at: null,
              decided_by: null,
              url: "http://x/approvals/apr_1",
            },
          });
        if (req.method === "POST" && url === "/api/approvals/apr_1/approve")
          return json(200, {
            ok: true,
            approval: {
              id: "apr_1",
              tool: "generate_video",
              estimate_usd: 0.5,
              status: "approved",
            },
          });
        if (req.method === "POST" && url === "/api/tools/generate_video/call")
          return json(403, {
            ok: false,
            error: {
              code: "APPROVAL_REQUIRED",
              message: "This call is over the daily cap.",
              approval_id: "apr_01HZZZZZZZZZZZZZZZZZZZZZZZ",
            },
          });
        if (req.method === "GET" && url === "/api/profiles")
          return json(200, {
            ok: true,
            profiles: [
              {
                id: "images",
                name: "Images",
                mode: "list",
                include: ["capability:image"],
                exclude: [],
                pinned: [],
                autoThresholdTokens: 0,
                autoThresholdTools: 0,
              },
            ],
          });
        if (req.method === "PUT" && url === "/api/preferences")
          return json(200, { ok: true, preferences: JSON.parse(body) });
        const trigger = {
          id: "trg_1",
          name: "Nightly",
          enabled: true,
          kind: "cron",
          workflow: "wf",
          args: { prompt: "a cat", size: { w: 512, h: 512 } },
          schedule: "0 3 * * *",
          timezone: "UTC",
          catch_up: false,
          webhook_url: null,
          use_body: false,
          profile: null,
          callback: null,
        };
        if (req.method === "GET" && url === "/api/triggers/trg_1")
          return json(200, { ok: true, trigger, runs: [] });
        if (req.method === "PATCH" && url === "/api/triggers/trg_1")
          return json(200, { ok: true, trigger: { ...trigger, ...JSON.parse(body) } });
        if (req.method === "GET" && url === "/api/packs/p1/consent")
          return json(200, {
            ok: true,
            consent: {
              id: "p1",
              name: "P1",
              version: "1.0.0",
              source: "user",
              items: [],
              highRisk: false,
              runsCode: false,
              secrets: [
                { name: "OLD_KEY", required: false, granted: true, grantable: true, stored: true },
                { name: "NEW_KEY", required: false, granted: false, grantable: true, stored: true },
                { name: "MUST", required: true, granted: false, grantable: true, stored: true },
              ],
              manifestHash: "m",
              entryHash: "e",
              review: null,
            },
          });
        if (req.method === "POST" && url === "/api/packs/p1/enable")
          return json(200, { ok: true, pack: { id: "p1", state: "ready", tools: [] } });
        if (req.method === "POST" && url === "/api/mounts/smart/park")
          return json(200, { ok: true, parked: [], skipped: JSON.parse(body).ids ?? [] });
        if (req.method === "POST" && url === "/api/tools/bad/call")
          return json(400, {
            ok: false,
            error: {
              code: "INVALID_ARGUMENTS",
              message: "bad arguments",
              issues: [{ path: ["size", "w"], message: "Expected number" }],
            },
          });
        if (req.method === "GET" && url === "/api/text")
          return res.writeHead(502, { "content-type": "text/plain" }), res.end("bad gateway");
        json(404, { ok: false, error: { code: "NOT_FOUND", message: "no such route" } });
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  const io = () => capture({ PLUGHIVE_HOME: home, PLUGHIVE_PORT: String(port) });

  it("jobs list prints the jobs", async () => {
    const c = io();
    expect(await runCli(["jobs", "list"], c)).toBe(0);
    expect(c.stdout.join("\n")).toContain("job_1");
    expect(c.stdout.join("\n")).toContain("generate_image");
  });

  it("approvals approve shows the request and refuses without a terminal or -y", async () => {
    const c = io();
    expect(await runCli(["approvals", "approve", "apr_1"], c)).toBe(2);
    expect(c.stdout.join("\n")).toContain("prompt: a cat");
    expect(seen.some((r) => r.url === "/api/approvals/apr_1/approve")).toBe(false);
  });

  it("approvals approve -y posts with the csrf header", async () => {
    const c = io();
    expect(await runCli(["approvals", "approve", "apr_1", "-y"], c)).toBe(0);
    const hit = seen.find((r) => r.url === "/api/approvals/apr_1/approve");
    expect(hit?.method).toBe("POST");
    expect(hit?.csrf).toBe("1");
    expect(c.stdout.join("\n")).toContain("Approved apr_1");
  });

  it("tools call explains how to approve a capped call", async () => {
    const c = io();
    expect(await runCli(["tools", "call", "generate_video", "prompt=a cat"], c)).toBe(1);
    const sent = seen.find((r) => r.url === "/api/tools/generate_video/call");
    expect(JSON.parse(sent?.body ?? "{}")).toMatchObject({ arguments: { prompt: "a cat" } });
    expect(c.stderr.join("\n")).toContain(
      "plughive approvals approve apr_01HZZZZZZZZZZZZZZZZZZZZZZZ",
    );
  });

  it("profiles list prints a table", async () => {
    const c = io();
    expect(await runCli(["profiles"], c)).toBe(0);
    expect(c.stdout.join("\n")).toMatch(/images\s+Images\s+list\s+capability:image/);
  });

  it("prefs set sends the locale and clears it when empty", async () => {
    expect(await runCli(["prefs", "set", "locale=fr"], io())).toBe(0);
    expect(await runCli(["prefs", "set", "locale="], io())).toBe(0);
    const puts = seen.filter((r) => r.url === "/api/preferences").map((r) => JSON.parse(r.body));
    expect(puts).toEqual([{ locale: "fr" }, { locale: null }]);
  });

  it("api adds the /api prefix and exits 1 on a 404", async () => {
    const ok = io();
    expect(await runCli(["api", "GET", "jobs"], ok)).toBe(0);
    expect(seen.at(-1)?.url).toBe("/api/jobs");
    const missing = io();
    expect(await runCli(["api", "GET", "/api/nope"], missing)).toBe(1);
    expect(missing.stderr.join("\n")).toContain("NOT_FOUND");
  });

  it("api rejects an unknown method with exit code 2", async () => {
    expect(await runCli(["api", "FETCH", "/api/jobs"], io())).toBe(2);
  });

  it("triggers update merges k=v into the stored arguments", async () => {
    expect(await runCli(["triggers", "update", "trg_1", "size.w:=1024"], io())).toBe(0);
    const sent = JSON.parse(seen.find((r) => r.method === "PATCH")?.body ?? "{}");
    expect(sent.args).toEqual({ prompt: "a cat", size: { w: 1024, h: 512 } });
  });

  it("triggers update --replace-args drops the stored arguments", async () => {
    expect(
      await runCli(["triggers", "update", "trg_1", "--replace-args", "prompt=a dog"], io()),
    ).toBe(0);
    const sent = JSON.parse(seen.find((r) => r.method === "PATCH")?.body ?? "{}");
    expect(sent.args).toEqual({ prompt: "a dog" });
  });

  it("triggers rotate-secret refuses a cron trigger", async () => {
    const c = io();
    expect(await runCli(["triggers", "rotate-secret", "trg_1", "-y"], c)).toBe(1);
    expect(c.stderr.join("\n")).toContain("only webhooks have a secret");
    expect(seen.some((r) => r.url.endsWith("/rotate-secret"))).toBe(false);
  });

  it("pack enable keeps granted and required secrets, adds --grant, drops --revoke", async () => {
    expect(await runCli(["pack", "enable", "p1", "--grant", "NEW_KEY", "-y"], io())).toBe(0);
    expect(await runCli(["pack", "enable", "p1", "--revoke", "OLD_KEY", "-y"], io())).toBe(0);
    const grants = seen
      .filter((r) => r.url === "/api/packs/p1/enable")
      .map((r) => JSON.parse(r.body).grants.sort());
    expect(grants).toEqual([["MUST", "NEW_KEY", "OLD_KEY"], ["MUST"]]);
  });

  it("mounts smart park exits 1 and names what it could not park", async () => {
    const c = io();
    expect(await runCli(["mounts", "smart", "park", "user/x"], c)).toBe(1);
    expect(c.stderr.join("\n")).toContain("user/x");
  });

  it("destructive commands ask first and refuse without a terminal or -y", async () => {
    expect(await runCli(["secrets", "unset", "user", "KEY"], io())).not.toBe(0);
    expect(await runCli(["mounts", "remove", "x"], io())).not.toBe(0);
    expect(seen.some((r) => r.method === "DELETE")).toBe(false);
  });

  it("tools call shows a nested issue path", async () => {
    const c = io();
    expect(await runCli(["tools", "call", "bad", "size.w=x"], c)).toBe(2);
    expect(c.stderr.join("\n")).toContain("size.w: Expected number");
  });

  it("api takes a lone path as a GET and prints a text error", async () => {
    expect(await runCli(["api", "jobs"], io())).toBe(0);
    expect(seen.at(-1)).toMatchObject({ method: "GET", url: "/api/jobs" });
    const c = io();
    expect(await runCli(["api", "/api/text"], c)).toBe(1);
    expect(c.stderr.join("\n")).toContain("bad gateway");
    expect(await runCli(["api", "DELETE", "/api/jobs/x", "--data", "{}"], io())).toBe(2);
  });

  it("-h after a sub-command shows only that command", async () => {
    const c = io();
    expect(await runCli(["jobs", "wait", "-h"], c)).toBe(0);
    const text = c.stdout.join("\n");
    expect(text).toContain("wait <job-id>");
    expect(text).toContain("--timeout SEC");
    expect(text).not.toContain("cancel <job-id>");
  });

  it("usage refuses --since with --days and takes a time ago", async () => {
    expect(await runCli(["usage", "--since", "7d", "--days", "2"], io())).toBe(2);
    expect(await runCli(["usage", "--since", "soon"], io())).toBe(2);
  });

  it("never prints the admin token", async () => {
    const token = loadOrCreateAdminToken(home, {}).token;
    const c = io();
    await runCli(["api", "GET", "/api/nope", "--include"], c);
    await runCli(["jobs", "list", "--json"], c);
    expect([...c.stdout, ...c.stderr].join("\n")).not.toContain(token);
  });
});

describe("usage --since", () => {
  it("turns a time ago into a timestamp and keeps dates", () => {
    const now = Date.parse("2026-11-25T12:00:00Z");
    expect(sinceOf("24h", now)).toBe("2026-11-24T12:00:00.000Z");
    expect(sinceOf("7d", now)).toBe("2026-11-18T12:00:00.000Z");
    expect(sinceOf("2026-01-31", now)).toBe("2026-01-31T00:00:00.000Z");
  });
});

describe("subHelp", () => {
  it("falls back to the whole help for an unknown command", () => {
    const help = "Usage: x\n\nCommands:\n  a    one\n      --f   flag\n  b    two\n\nend";
    expect(subHelp("x", help, "a")).toContain("--f   flag");
    expect(subHelp("x", help, "a")).not.toContain("two");
    expect(subHelp("x", help, "zzz")).toBe(help);
  });
});

describe("sseFrames", () => {
  it("splits events, joins data lines and skips comments and bad JSON", async () => {
    const text =
      ': keep-alive\n\nevent: hello\ndata: {"v":1}\n\nevent: job\r\ndata: {"job_id":\r\ndata: "j1"}\r\n\ndata: not json\n\nevent: pack\ndata: {"id":"media"}\n\n';
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        // Two chunks that cut a frame in half.
        c.enqueue(bytes.slice(0, 40));
        c.enqueue(bytes.slice(40));
        c.close();
      },
    });
    const frames = [];
    for await (const f of sseFrames(stream)) frames.push(f);
    expect(frames).toEqual([
      { event: "hello", data: { v: 1 } },
      { event: "job", data: { job_id: "j1" } },
      { event: "pack", data: { id: "media" } },
    ]);
  });
});

describe("clean", () => {
  it("drops escape sequences' control characters but keeps newlines and tabs", () => {
    expect(clean("ok\u001b[2K\u001b[1Arewritten\u009b\u0007\tend\n")).toBe(
      "ok[2K[1Arewritten\tend\n",
    );
  });
});

describe("CLI consistency and dead-end fixes", () => {
  it("COMMON_OPTIONS supports --port and rejects empty --home", async () => {
    const env = homeEnv(capture(), "/tmp/ph-home", "7891");
    expect(env.PLUGHIVE_PORT).toBe("7891");
    expect(() => homeEnv(capture(), "")).toThrow(/--home must not be empty/);
    expect(await runCli(["pack", "list", "--home", ""], capture())).toBe(2);
    expect(await runCli(["triggers", "list", "--port", "99999"], capture())).toBe(2);
  });

  it("dashboard refuses to open a dead browser URL when daemon is down, while --print still prints", async () => {
    const port = await unusedPort();
    const env = { PLUGHIVE_HOME: home, PLUGHIVE_PORT: String(port) };
    const noPrint = capture(env);
    expect(await runCli(["dashboard"], noPrint)).toBe(1);
    expect(noPrint.stderr.join("\n")).toContain("plughive up");

    const withPrint = capture(env);
    expect(await runCli(["dashboard", "--print"], withPrint)).toBe(0);
    expect(withPrint.stdout.join("\n")).toMatch(
      new RegExp(`http://127\\.0\\.0\\.1:${port}/#token=`),
    );
  });

  it("doctor enforces assertEncryptedSecretsOnNetwork on non-loopback bind", async () => {
    const port = await unusedPort();
    const io = capture({
      PLUGHIVE_HOME: home,
      PLUGHIVE_PORT: String(port),
      PLUGHIVE_BIND_HOST: "0.0.0.0",
      PLUGHIVE_ACCESS_KEY: "0123456789abcdef0123456789abcdef",
      PLUGHIVE_SECRETS: "file",
    });
    const code = await runCli(["doctor"], io);
    expect(code).toBe(1);
    expect(io.stdout.join("\n")).toMatch(/FAIL auth:.*PLUGHIVE_SECRETS_PASSPHRASE/);
  });

  it("clients validates flags and honors --name; connect supports --access-key-env", async () => {
    expect(await runCli(["clients", "--bogus-flag"], capture())).toBe(2);
    expect(await runCli(["clients", "extra-arg"], capture())).toBe(2);
    const cHome = mkdtempSync(join(tmpdir(), "plughive-cli-envref-"));
    try {
      const deps = {
        clientEnv: { home: cHome, env: {}, platform: "darwin" as const, applicationsDirs: [] },
      };
      const c = capture({ PLUGHIVE_ACCESS_KEY: "0123456789abcdef0123456789abcdef" });
      expect(
        runConnect(
          "connect",
          ["cursor", "--name", "custom", "--access-key-env", "PLUGHIVE_ACCESS_KEY"],
          c,
          deps,
        ),
      ).toBe(0);
      const written = readFileSync(join(cHome, ".cursor", "mcp.json"), "utf8");
      expect(written).toContain("${env:PLUGHIVE_ACCESS_KEY}");
      expect(written).not.toContain("0123456789abcdef");

      const listIo = capture();
      expect(runConnect("clients", ["--name", "custom"], listIo, deps)).toBe(0);
      expect(listIo.stdout.join("\n")).toContain("connected");
    } finally {
      rmSync(cHome, { recursive: true, force: true });
    }
  });

  it("pack add --json and pack remove --json emit valid JSON", async () => {
    const src = join(home, "src-pack");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "pack.json"),
      JSON.stringify({
        id: "json-demo",
        name: "JSON Demo",
        version: "1.0.0",
        apiVersion: 1,
        entry: "index.js",
      }),
    );
    writeFileSync(
      join(src, "index.js"),
      "export default (api) => api.definePack({ tools: [] });\n",
    );

    const addIo = capture({ PLUGHIVE_HOME: home, PLUGHIVE_PORT: String(await unusedPort()) });
    expect(await runCli(["pack", "add", src, "--json"], addIo)).toBe(0);
    const added = JSON.parse(addIo.stdout.join("\n")) as { id: string; version: string };
    expect(added.id).toBe("json-demo");
    expect(added.version).toBe("1.0.0");

    const rmIo = capture({ PLUGHIVE_HOME: home, PLUGHIVE_PORT: String(await unusedPort()) });
    expect(await runCli(["pack", "remove", "json-demo", "--json"], rmIo)).toBe(0);
    const removed = JSON.parse(rmIo.stdout.join("\n")) as { id: string; removed: boolean };
    expect(removed).toMatchObject({ id: "json-demo", removed: true });
  });

  it("triggers update rejects contradictory flags and reads --args - from stdin once", async () => {
    const io = capture({ PLUGHIVE_HOME: home });
    expect(await runCli(["triggers", "update", "t1", "--catch-up", "--no-catch-up"], io)).toBe(2);
    expect(await runCli(["triggers", "update", "t1", "--use-body", "--no-use-body"], io)).toBe(2);

    // Real stdin pipe test for `triggers update t1 --args - b=2 --profile ops`.
    const token = loadOrCreateAdminToken(home, {}).token;
    let patchedBody: Record<string, unknown> | null = null;
    const srv = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === "GET" && req.url === "/api/triggers/t1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            trigger: {
              id: "t1",
              name: "Daily",
              kind: "cron",
              workflow: "wf_demo",
              args: { existing: 1 },
              schedule: "0 9 * * *",
              timezone: "UTC",
              catch_up: false,
              use_body: false,
              enabled: true,
              profile: null,
              callback: null,
              webhook_url: null,
              next_run_at: null,
              last_run: null,
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
            },
            runs: [],
          }),
        );
        return;
      }
      if (req.method === "PATCH" && req.url === "/api/triggers/t1") {
        let raw = "";
        req.on("data", (c) => {
          raw += c;
        });
        req.on("end", () => {
          patchedBody = JSON.parse(raw) as Record<string, unknown>;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              trigger: {
                id: "t1",
                name: "Daily",
                kind: "cron",
                workflow: "wf_demo",
                args: patchedBody.args ?? {},
                schedule: "0 9 * * *",
                timezone: "UTC",
                catch_up: false,
                use_body: false,
                enabled: true,
                profile: patchedBody.profile ?? null,
                callback: null,
                webhook_url: null,
                next_run_at: null,
                last_run: null,
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-01T00:00:00Z",
              },
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((done) => srv.listen(0, "127.0.0.1", done));
    const port = (srv.address() as AddressInfo).port;
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const tsxCli = join(root, "node_modules", "tsx", "dist", "cli.mjs");
    const cliEntry = join(root, "src", "cli.ts");
    try {
      const res = await new Promise<{ code: number | null; out: string }>(
        (resolveChild, reject) => {
          const child = spawn(
            process.execPath,
            [
              tsxCli,
              cliEntry,
              "triggers",
              "update",
              "t1",
              "--port",
              String(port),
              "--home",
              home,
              "--profile",
              "ops",
              "--args",
              "-",
              "b=two",
              "--json",
            ],
            { env: { ...process.env, PLUGHIVE_NO_DOTENV: "1" }, stdio: ["pipe", "pipe", "pipe"] },
          );
          let out = "";
          child.stdout.on("data", (c) => {
            out += c;
          });
          child.stderr.on("data", (c) => {
            out += c;
          });
          child.on("error", reject);
          child.on("close", (code) => resolveChild({ code, out }));
          child.stdin.end(JSON.stringify({ fromStdin: true }));
        },
      );
      expect(res.code, res.out).toBe(0);
      expect(patchedBody).toEqual({
        profile: "ops",
        args: { existing: 1, fromStdin: true, b: "two" },
      });
    } finally {
      await new Promise<void>((done) => srv.close(() => done()));
    }
  }, 30_000);

  it("skills list, show, and export work offline", async () => {
    const listIo = capture({ PLUGHIVE_HOME: home });
    expect(await runCli(["skills", "list", "--json"], listIo)).toBe(0);
    const skills = JSON.parse(listIo.stdout.join("\n")) as Array<{ pack: string; name: string }>;
    expect(skills.length).toBeGreaterThan(10);
    expect(skills.some((s) => s.pack === "web")).toBe(true);

    const showIo = capture({ PLUGHIVE_HOME: home });
    expect(await runCli(["skills", "show", "web/web"], showIo)).toBe(0);
    expect(showIo.stdout.join("\n")).toContain("# Web");

    const exportDir = join(home, "exported-skills");
    const expIo = capture({ PLUGHIVE_HOME: home });
    expect(await runCli(["skills", "export", exportDir, "--pack", "web", "--json"], expIo)).toBe(0);
    const exported = JSON.parse(expIo.stdout.join("\n")) as { exported: Array<{ dest: string }> };
    expect(exported.exported.length).toBeGreaterThan(0);
    expect(readFileSync(exported.exported[0]?.dest ?? "", "utf8")).toContain("# Web");
  });
});
