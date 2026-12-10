// src/cli/bridge.ts
//
//   plughive bridge [url] [--access-key-env VAR] [--allow-http] [--profile ID]
//
// Minimal stdio <-> Streamable HTTP MCP bridge. Clients that only speak local
// stdio MCP (such as Claude Desktop) can spawn `plughive bridge <url>` instead
// of downloading third-party `npx mcp-remote`.
//
// Protocol rules:
// - stdout carries ONLY newline-delimited JSON-RPC messages (never logs).
// - stderr carries diagnostics and errors.
// - Access keys come from the environment (default PLUGHIVE_ACCESS_KEY), never
//   from CLI arguments or the URL.
import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { daemonTarget, isThisMachine } from "./api.js";
import { CliError, type CliIo, EXIT_OK, EXIT_USAGE, parse, parsePort } from "./args.js";

export const BRIDGE_HELP = `Usage: plughive bridge [url] [options]

Forward MCP JSON-RPC messages between stdio and a Streamable HTTP endpoint.
Used by stdio-only MCP clients (such as Claude Desktop) to talk to plughive
without third-party packages.

Options:
  --access-key-env VAR  env var holding the bearer access key
                        (default PLUGHIVE_ACCESS_KEY)
  --profile ID          connect to a profile endpoint (/p/<ID>/mcp) when
                        no URL is given
  --port N              daemon port when no URL is given (PLUGHIVE_PORT)
  --home DIR            daemon data directory (PLUGHIVE_HOME)
  --allow-http          allow sending the access key over plain http:// to
                        a non-local host
  -h, --help            show this help

If [url] is omitted, uses the local daemon's MCP endpoint (default
http://127.0.0.1:7777/mcp).`;

export const DEFAULT_BRIDGE_KEY_ENV = "PLUGHIVE_ACCESS_KEY";
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface BridgeSessionOptions {
  url: string;
  accessKey?: string;
  stdin: Readable;
  stdout: Writable;
  stderr: (line: string) => void;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

interface JsonRpcLike {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: { protocolVersion?: unknown };
}

function validateBridgeUrl(raw: string): URL {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject whitespace and control characters in URL
  if (/[\s\x00-\x1f\x7f]/.test(raw)) {
    throw new CliError("the bridge URL must not contain spaces or control characters", EXIT_USAGE);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CliError(`invalid bridge URL: ${raw}`, EXIT_USAGE);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliError("the bridge URL must start with http:// or https://", EXIT_USAGE);
  }
  if (parsed.username || parsed.password) {
    throw new CliError("the bridge URL must not carry credentials", EXIT_USAGE);
  }
  return parsed;
}

function writeJsonLine(stdout: Writable, payload: unknown): void {
  stdout.write(`${JSON.stringify(payload)}\n`);
}

function writeRawJsonLine(stdout: Writable, raw: string): void {
  const trimmed = raw.trim();
  if (!trimmed) return;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) writeJsonLine(stdout, item);
    } else {
      writeJsonLine(stdout, parsed);
    }
  } catch {
    // Emit single-line compact fallback only if it looks like a JSON object.
    if (trimmed.startsWith("{")) stdout.write(`${trimmed.replace(/\r?\n/g, " ")}\n`);
  }
}

/** Parse an SSE stream and emit each `data:` event as a JSON-RPC line on stdout. */
async function pumpSse(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let dataLines: string[] = [];

  const flush = () => {
    if (dataLines.length === 0) return;
    const joined = dataLines.join("\n").trim();
    dataLines = [];
    if (joined) onData(joined);
  };

  try {
    for (;;) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx = buf.indexOf("\n");
      while (idx >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (line === "") {
          flush();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
        }
        idx = buf.indexOf("\n");
      }
    }
    buf += decoder.decode();
    if (buf) {
      const line = buf.replace(/\r$/, "");
      if (line.startsWith("data:")) {
        dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
      }
    }
    flush();
  } finally {
    reader.releaseLock();
  }
}

/**
 * Runs the stdio <-> Streamable HTTP bridge until stdin closes or `signal` aborts.
 * Exported for unit and integration tests.
 */
export async function runBridgeSession(opts: BridgeSessionOptions): Promise<void> {
  const doFetch = opts.fetchImpl ?? fetch;
  let sessionId: string | undefined;
  let protocolVersion: string | undefined;
  const inflight = new Set<Promise<void>>();

  const captureProtocol = (msg: unknown) => {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    const res = (msg as JsonRpcLike).result;
    if (res && typeof res.protocolVersion === "string" && res.protocolVersion) {
      protocolVersion = res.protocolVersion;
    }
  };

  const handleLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: JsonRpcLike | JsonRpcLike[];
    try {
      parsed = JSON.parse(trimmed) as JsonRpcLike | JsonRpcLike[];
    } catch {
      opts.stderr("plughive bridge: ignoring invalid JSON on stdin");
      return;
    }

    const requestId =
      !Array.isArray(parsed) && parsed && typeof parsed === "object" && "id" in parsed
        ? parsed.id
        : undefined;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (opts.accessKey) headers.Authorization = `Bearer ${opts.accessKey}`;
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;
    if (protocolVersion) headers["MCP-Protocol-Version"] = protocolVersion;

    let res: Response;
    try {
      res = await doFetch(opts.url, {
        method: "POST",
        headers,
        body: trimmed,
        redirect: "error",
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (e) {
      if (opts.signal?.aborted) return;
      const msg = e instanceof Error ? e.message : String(e);
      opts.stderr(`plughive bridge: request failed: ${msg}`);
      if (requestId !== undefined) {
        writeJsonLine(opts.stdout, {
          jsonrpc: "2.0",
          id: requestId,
          error: {
            code: -32000,
            message: `Could not reach plughive at ${opts.url}: ${msg}`,
          },
        });
      }
      return;
    }

    const incomingSession = res.headers.get("mcp-session-id");
    if (incomingSession) sessionId = incomingSession;

    if (res.status === 404 && sessionId) {
      sessionId = undefined;
    }

    if (res.status === 202 || res.status === 204) {
      await res.body?.cancel().catch(() => {});
      return;
    }

    if (!res.ok) {
      const errText = (await res.text().catch(() => "")).slice(0, 500);
      opts.stderr(`plughive bridge: HTTP ${res.status}${errText ? `: ${errText}` : ""}`);
      if (requestId !== undefined) {
        writeJsonLine(opts.stdout, {
          jsonrpc: "2.0",
          id: requestId,
          error: {
            code: -32000,
            message: `HTTP ${res.status} from ${opts.url}${errText ? `: ${errText}` : ""}`,
          },
        });
      }
      return;
    }

    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (ct.includes("text/event-stream") && res.body) {
      await pumpSse(
        res.body,
        (data) => {
          try {
            captureProtocol(JSON.parse(data));
          } catch {
            // Ignored; writeRawJsonLine validates below.
          }
          writeRawJsonLine(opts.stdout, data);
        },
        opts.signal,
      );
      return;
    }

    const raw = await res.text();
    if (!raw.trim()) return;
    try {
      const reply = JSON.parse(raw) as unknown;
      if (Array.isArray(reply)) {
        for (const item of reply) {
          captureProtocol(item);
          writeJsonLine(opts.stdout, item);
        }
      } else {
        captureProtocol(reply);
        writeJsonLine(opts.stdout, reply);
      }
    } catch {
      opts.stderr("plughive bridge: server returned non-JSON response");
    }
  };

  let buffer = "";
  let bufferBytes = 0;

  await new Promise<void>((done) => {
    const onAbort = () => {
      opts.stdin.pause();
      done();
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        done();
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const dispatch = (line: string) => {
      const p = handleLine(line).finally(() => inflight.delete(p));
      inflight.add(p);
    };

    opts.stdin.setEncoding("utf8");
    opts.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      bufferBytes += Buffer.byteLength(chunk, "utf8");
      if (bufferBytes > MAX_LINE_BYTES && !buffer.includes("\n")) {
        opts.stderr("plughive bridge: incoming line exceeded maximum size; dropping buffer");
        buffer = "";
        bufferBytes = 0;
        return;
      }
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        bufferBytes = Buffer.byteLength(buffer, "utf8");
        dispatch(line);
        idx = buffer.indexOf("\n");
      }
    });
    opts.stdin.on("end", () => {
      if (buffer.trim()) dispatch(buffer);
      buffer = "";
      bufferBytes = 0;
      opts.signal?.removeEventListener("abort", onAbort);
      done();
    });
    opts.stdin.on("error", () => {
      opts.signal?.removeEventListener("abort", onAbort);
      done();
    });
  });

  // Wait for in-flight RPCs unless aborted.
  if (!opts.signal?.aborted && inflight.size > 0) {
    await Promise.allSettled([...inflight]);
  }

  // Best-effort session cleanup if the server minted one.
  if (sessionId) {
    const headers: Record<string, string> = { "Mcp-Session-Id": sessionId };
    if (opts.accessKey) headers.Authorization = `Bearer ${opts.accessKey}`;
    await doFetch(opts.url, {
      method: "DELETE",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    }).catch(() => {});
  }
}

export async function runBridge(
  argv: string[],
  io: CliIo,
  deps: { stdin?: Readable; stdout?: Writable; fetchImpl?: typeof fetch } = {},
): Promise<number> {
  const { values, positionals } = parse(
    "bridge",
    argv,
    {
      "access-key-env": { type: "string" },
      profile: { type: "string" },
      port: { type: "string" },
      home: { type: "string" },
      "allow-http": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    true,
  );
  if (values.help) {
    io.out(BRIDGE_HELP);
    return EXIT_OK;
  }
  if (positionals.length > 1) {
    throw new CliError('too many arguments; run "plughive bridge --help" for usage', EXIT_USAGE);
  }
  const env = { ...io.env };
  if (values.port !== undefined) env.PLUGHIVE_PORT = String(parsePort(values.port));
  if (values.home !== undefined) {
    if (!values.home.trim()) throw new CliError("--home must not be empty", EXIT_USAGE);
    env.PLUGHIVE_HOME = resolve(values.home);
    env.PLUGHIVE_ROOT = env.PLUGHIVE_HOME;
  }

  let urlStr: string;
  if (positionals[0]) {
    if (values.profile !== undefined) {
      throw new CliError("use either a URL or --profile, not both", EXIT_USAGE);
    }
    urlStr = validateBridgeUrl(positionals[0]).toString();
  } else {
    const base = daemonTarget(env).baseUrl.replace(/\/+$/, "");
    if (values.profile !== undefined) {
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(values.profile)) {
        throw new CliError(`--profile is not a profile id: ${values.profile}`, EXIT_USAGE);
      }
      urlStr = `${base}/p/${values.profile}/mcp`;
    } else {
      urlStr = `${base}/mcp`;
    }
  }

  const keyEnv = values["access-key-env"] ?? DEFAULT_BRIDGE_KEY_ENV;
  if (!ENV_NAME_RE.test(keyEnv)) {
    throw new CliError("--access-key-env must be a valid environment variable name", EXIT_USAGE);
  }
  const accessKey = env[keyEnv]?.trim() || undefined;
  if (accessKey && !values["allow-http"]) {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "https:" && !isThisMachine(parsed.hostname)) {
      throw new CliError(
        `refusing to send ${keyEnv} over plain HTTP to ${parsed.host}. Use an https:// URL or pass --allow-http on a trusted network.`,
        EXIT_USAGE,
      );
    }
  }

  const controller = new AbortController();
  const onSig = () => controller.abort();
  process.once("SIGINT", onSig);
  process.once("SIGTERM", onSig);
  try {
    await runBridgeSession({
      url: urlStr,
      ...(accessKey ? { accessKey } : {}),
      stdin: deps.stdin ?? process.stdin,
      stdout: deps.stdout ?? process.stdout,
      stderr: (line) => io.err(line),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      signal: controller.signal,
    });
  } finally {
    process.removeListener("SIGINT", onSig);
    process.removeListener("SIGTERM", onSig);
  }
  return EXIT_OK;
}
