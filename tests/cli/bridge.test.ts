import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import type { CliIo } from "../../src/cli/args.js";
import { runBridge, runBridgeSession } from "../../src/cli/bridge.js";

function capture(env: NodeJS.ProcessEnv = {}): CliIo & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    out: (l) => stdout.push(l),
    err: (l) => stderr.push(l),
    env,
    isTTY: false,
  };
}

let server: Server | null = null;
afterEach(async () => {
  if (server) {
    await new Promise<void>((done) => server?.close(() => done()));
    server = null;
  }
});

describe("plughive bridge", () => {
  it("forwards JSON and SSE responses, auth headers, session IDs, and sends DELETE on close", async () => {
    const received: Array<{
      method: string;
      auth?: string;
      session?: string;
      protocol?: string;
      body?: unknown;
    }> = [];

    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        const parsed = raw ? (JSON.parse(raw) as { id?: number; method?: string }) : undefined;
        received.push({
          method: req.method ?? "",
          ...(req.headers.authorization ? { auth: String(req.headers.authorization) } : {}),
          ...(req.headers["mcp-session-id"]
            ? { session: String(req.headers["mcp-session-id"]) }
            : {}),
          ...(req.headers["mcp-protocol-version"]
            ? { protocol: String(req.headers["mcp-protocol-version"]) }
            : {}),
          ...(parsed ? { body: parsed } : {}),
        });
        if (req.method === "DELETE") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (parsed?.method === "initialize") {
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "sess-42",
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: { protocolVersion: "2025-06-18", serverInfo: { name: "plughive" } },
            }),
          );
          return;
        }
        if (parsed?.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (parsed?.method === "tools/list") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: { tools: [{ name: "search_tools" }] },
            })}\n\n`,
          );
          res.end();
          return;
        }
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("boom");
      });
    });
    await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/mcp`;

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let outText = "";
    let resolveInit!: () => void;
    const initDone = new Promise<void>((r) => {
      resolveInit = r;
    });
    stdout.setEncoding("utf8");
    stdout.on("data", (c) => {
      outText += c;
      if (outText.includes('"id":1')) resolveInit();
    });
    const stderr: string[] = [];

    const runPromise = runBridgeSession({
      url,
      accessKey: "secret-bridge-key",
      stdin,
      stdout,
      stderr: (l) => stderr.push(l),
    });

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    // Real MCP clients wait for the initialize response before sending follow-up requests.
    await initDone;
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
    );
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "fail/now", params: {} })}\n`);
    stdin.end();
    await runPromise;

    const lines = outText
      .trim()
      .split("\n")
      .map(
        (l) =>
          JSON.parse(l) as {
            id?: number;
            result?: unknown;
            error?: { code: number; message: string };
          },
      );
    const byId = new Map(lines.map((l) => [l.id, l]));
    expect(byId.get(1)?.result).toEqual({
      protocolVersion: "2025-06-18",
      serverInfo: { name: "plughive" },
    });
    expect(byId.get(2)?.result).toEqual({ tools: [{ name: "search_tools" }] });
    expect(byId.get(3)?.error?.code).toBe(-32000);
    expect(byId.get(3)?.error?.message).toContain("HTTP 500");

    // Verify auth, session ID, protocol version, and DELETE cleanup.
    expect(received[0]?.auth).toBe("Bearer secret-bridge-key");
    const toolsReq = received.find(
      (r) => (r.body as { method?: string } | undefined)?.method === "tools/list",
    );
    expect(toolsReq?.session).toBe("sess-42");
    expect(toolsReq?.protocol).toBe("2025-06-18");
    expect(received.at(-1)?.method).toBe("DELETE");
    expect(received.at(-1)?.session).toBe("sess-42");
  });

  it("supports --access-key-env and refuses non-local plain HTTP with a key unless --allow-http", async () => {
    const helpIo = capture();
    expect(await runCli(["bridge", "--help"], helpIo)).toBe(0);
    expect(helpIo.stdout.join("\n")).toContain("Usage: plughive bridge");

    const unsafeIo = capture({ CUSTOM_KEY: "super-secret" });
    await expect(
      runBridge(["http://203.0.113.5:7777/mcp", "--access-key-env", "CUSTOM_KEY"], unsafeIo),
    ).rejects.toThrow(/plain HTTP/);

    const badEnvIo = capture();
    await expect(
      runBridge(["http://127.0.0.1:7777/mcp", "--access-key-env", "BAD-VAR"], badEnvIo),
    ).rejects.toThrow(/environment variable name/);
  });
});
