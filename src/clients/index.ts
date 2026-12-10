// src/clients/index.ts
//
// "Connect a client": writes the MCP server entry for plughive into the
// config file of a local MCP client (Claude Desktop, Claude Code, Cursor,
// Codex CLI, Hermes Agent, VS Code, Windsurf, Zed, OpenCode, Gemini CLI,
// Antigravity), and removes it again.
//
// - Only the one entry is touched; the rest of the file stays byte for byte
//   (JSON/JSONC comments, other keys and their order, TOML/YAML other tables
//   and comments).
// - A file that does not parse is refused, never overwritten.
// - Writes are atomic (temp file + rename, same mode; new files 0600), and
//   one timestamped backup is made before the first change to a file.
// - Connecting twice with the same options changes nothing.
// - Symlinks are followed only while they stay inside the home directory.
// - The access key goes in a header field (or an env var the client turns
//   into a header), never in the URL.
// - Every path derives from the injected home and env, so tests never touch
//   the real home.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isTransientCliPath } from "../cli/service.js";
import { ClientConfigError, ConfigParseError } from "./errors.js";
import { backupOnce, readIfExists, resolveTarget, restrictMode, writeAtomic } from "./fs-safe.js";

/**
 * Fallback bridge for Claude Desktop when plughive is run from an ephemeral
 * cache (such as `npx plughive`) rather than a permanent install. Pinned so
 * npx never silently fetches an unreviewed release.
 */
export const MCP_REMOTE_VERSION = "0.16.7";
export const MCP_REMOTE_PACKAGE = `mcp-remote@${MCP_REMOTE_VERSION}`;
import {
  assertJsonObject,
  getJsonEntry,
  getJsonSection,
  removeJsonEntry,
  setJsonEntry,
} from "./json-edit.js";
import {
  getTomlEntry,
  getTomlSection,
  parseToml,
  removeTomlEntry,
  setTomlEntry,
} from "./toml-edit.js";
import { getYamlSection, hasYamlEntry, removeYamlEntry, setYamlEntry } from "./yaml-edit.js";

export { ClientConfigError, ConfigParseError } from "./errors.js";

export type ClientId =
  | "claude-desktop"
  | "claude-code"
  | "cursor"
  | "codex"
  | "hermes"
  | "vscode"
  | "windsurf"
  | "zed"
  | "opencode"
  | "gemini-cli"
  | "antigravity";

export const CLIENT_IDS: readonly ClientId[] = [
  "claude-desktop",
  "claude-code",
  "cursor",
  "codex",
  "hermes",
  "vscode",
  "windsurf",
  "zed",
  "opencode",
  "gemini-cli",
  "antigravity",
];

export interface BridgeCommand {
  command: string;
  args: string[];
}

/** Where to look. Everything defaults to the real environment; tests pass a temp home. */
export interface ClientEnv {
  home?: string;
  /** Environment variables consulted (CLAUDE_CONFIG_DIR, CODEX_HOME, HERMES_HOME, GEMINI_CLI_HOME, XDG_CONFIG_HOME, APPDATA). */
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  /** Folders searched for installed .app bundles (macOS). Defaults to /Applications and ~/Applications. */
  applicationsDirs?: string[];
  /**
   * Override the stdio bridge command used for stdio-only clients (Claude Desktop).
   * Omit to prefer built-in `plughive bridge` on stable installs and fall back to
   * pinned `npx mcp-remote` on ephemeral caches or unbuilt source trees.
   */
  bridge?: BridgeCommand | "mcp-remote";
}

export interface ClientInfo {
  id: ClientId;
  name: string;
  configPath: string;
  installed: boolean;
  connected: boolean;
  /** The URL the existing entry points at, when connected and readable. */
  url?: string;
  /** What the user does after a change so the client picks it up. */
  restartHint: string;
  /** Set when the config file exists but could not be read or parsed. */
  error?: string;
}

export interface ConnectOptions extends ClientEnv {
  /** The daemon's MCP endpoint, e.g. http://127.0.0.1:7777/mcp. */
  url: string;
  /** Server name in the client config. Default "plughive". */
  name?: string;
  /** Sent as `Authorization: Bearer <key>` when the daemon requires one. */
  accessKey?: string;
  /**
   * Name of an environment variable holding the access key (e.g.
   * `PLUGHIVE_ACCESS_KEY`). Writes a client-native env reference instead of a
   * plaintext secret in the config file.
   */
  accessKeyEnv?: string;
}

export interface DisconnectOptions extends ClientEnv {
  name?: string;
}

export interface ConnectPlan {
  path: string;
  before: string | null;
  after: string;
  note?: string;
}

export interface ConnectResult {
  path: string;
  backupPath?: string;
  changed: boolean;
}

type Format = "json" | "toml" | "yaml";

interface EntryCtx {
  url: string;
  accessKey?: string;
  accessKeyEnv?: string;
  platform: NodeJS.Platform;
  bridge: BridgeCommand | null;
}

interface ClientDef {
  id: ClientId;
  name: string;
  format: Format;
  /** Top-level key (JSON/YAML) or table (TOML) holding the servers. */
  section: string;
  /** Whether the client supports referencing the access key from an env var. */
  supportsAccessKeyEnv: boolean;
  configPath(c: Ctx): string;
  installed(c: Ctx): boolean;
  entry(ec: EntryCtx): Record<string, unknown>;
  /** The URL an existing entry points at. */
  entryUrl(entry: unknown): string | undefined;
  restartHint: string;
  note?(ec: EntryCtx): string | undefined;
}

interface Ctx {
  home: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  applicationsDirs: string[];
  bridge?: BridgeCommand | "mcp-remote";
}

const DEFAULT_NAME = "plughive";
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * Names that are property names of Object.prototype: a server under one of
 * them would not be stored as a plain key of the client's config object.
 */
const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);

function ctx(e: ClientEnv = {}): Ctx {
  const home = e.home ?? homedir();
  return {
    home,
    env: e.env ?? process.env,
    platform: e.platform ?? process.platform,
    applicationsDirs: e.applicationsDirs ?? ["/Applications", join(home, "Applications")],
    ...(e.bridge !== undefined ? { bridge: e.bridge } : {}),
  };
}

/**
 * Resolves the built-in `plughive bridge` command when running from a stable
 * compiled installation (not TS source and not an ephemeral npx/dlx cache).
 */
export function resolveStableBridge(
  here: string = fileURLToPath(import.meta.url),
  execPath: string = process.execPath,
): BridgeCommand | null {
  if (!here.endsWith(".js")) return null;
  const cliPath = resolve(dirname(here), "..", "cli.js");
  if (!existsSync(cliPath)) return null;
  if (isTransientCliPath(cliPath)) return null;
  return { command: execPath, args: [cliPath, "bridge"] };
}

function bridgeFor(c: Ctx): BridgeCommand | null {
  if (c.bridge === "mcp-remote") return null;
  if (c.bridge) return c.bridge;
  return resolveStableBridge();
}

function hasApp(c: Ctx, bundle: string): boolean {
  return c.platform === "darwin" && c.applicationsDirs.some((d) => existsSync(join(d, bundle)));
}

function bearer(key: string | undefined): Record<string, string> | undefined {
  return key ? { Authorization: `Bearer ${key}` } : undefined;
}

function field(entry: unknown, key: string): unknown {
  return entry && typeof entry === "object" && !Array.isArray(entry)
    ? (entry as Record<string, unknown>)[key]
    : undefined;
}

function urlField(entry: unknown, ...keys: string[]): string | undefined {
  for (const k of keys.length ? keys : ["url"]) {
    const u = field(entry, k);
    if (typeof u === "string") return u;
  }
  return undefined;
}

function isLoopback(url: string): boolean {
  const host = new URL(url).hostname;
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

function xdgConfig(c: Ctx): string {
  return c.env.XDG_CONFIG_HOME || join(c.home, ".config");
}

function appDataConfig(c: Ctx, darwinDir: string, winDir: string, linuxDir: string): string {
  if (c.platform === "win32") {
    return join(c.env.APPDATA ?? join(c.home, "AppData", "Roaming"), winDir);
  }
  if (c.platform === "darwin") {
    return join(c.home, "Library", "Application Support", darwinDir);
  }
  return join(xdgConfig(c), linuxDir);
}

const CLIENTS: Record<ClientId, ClientDef> = {
  "claude-desktop": {
    id: "claude-desktop",
    name: "Claude Desktop",
    format: "json",
    section: "mcpServers",
    supportsAccessKeyEnv: true,
    configPath(c) {
      return join(appDataConfig(c, "Claude", "Claude", "Claude"), "claude_desktop_config.json");
    },
    installed(c) {
      return existsSync(join(this.configPath(c), "..")) || hasApp(c, "Claude.app");
    },
    // Claude Desktop's config file takes local (stdio) servers only. Prefer
    // the built-in `plughive bridge` when installed on a stable path; fall
    // back to pinned `npx mcp-remote` when running from an ephemeral cache.
    entry({ url, accessKey: key, accessKeyEnv, platform, bridge }) {
      const nonLocalHttp = url.startsWith("http:") && !isLoopback(url);
      if (bridge) {
        const args = [...bridge.args, url];
        if (accessKeyEnv) args.push("--access-key-env", accessKeyEnv);
        if (nonLocalHttp && (key || accessKeyEnv)) args.push("--allow-http");
        const base = { command: bridge.command, args };
        return key && !accessKeyEnv ? { ...base, env: { PLUGHIVE_ACCESS_KEY: key } } : base;
      }
      const args = ["-y", MCP_REMOTE_PACKAGE, url, "--transport", "http-only"];
      if (nonLocalHttp) args.push("--allow-http");
      if (accessKeyEnv) {
        args.push("--header", `Authorization:Bearer \${${accessKeyEnv}}`);
      } else if (key) {
        args.push("--header", "Authorization:${AUTH_HEADER}");
      }
      // On Windows npx is npx.cmd, which Claude Desktop can only start through
      // cmd, and cmd re-parses its arguments: refuse a URL it would interpret.
      // (The key travels in the env var, never on the command line.)
      if (platform === "win32" && /[&|<>^%"!();,\s]/.test(url))
        throw new ClientConfigError(
          'on Windows the MCP URL for Claude Desktop must not contain & | < > ^ % " ! ( ) ; , or spaces',
        );
      const launch =
        platform === "win32"
          ? { command: "cmd", args: ["/c", "npx", ...args] }
          : { command: "npx", args };
      return key && !accessKeyEnv ? { ...launch, env: { AUTH_HEADER: `Bearer ${key}` } } : launch;
    },
    entryUrl(entry) {
      const args = field(entry, "args");
      if (!Array.isArray(args)) return urlField(entry);
      // Built-in `plughive bridge <url>` entry.
      const bi = args.indexOf("bridge");
      if (bi >= 0 && typeof args[bi + 1] === "string" && /^https?:\/\//.test(args[bi + 1])) {
        return args[bi + 1] as string;
      }
      // Pinned mcp-remote form, any other pin, or the unpinned entry older versions wrote.
      const i = args.findIndex(
        (a) => typeof a === "string" && (a === "mcp-remote" || a.startsWith("mcp-remote@")),
      );
      const u = i >= 0 ? args[i + 1] : undefined;
      return typeof u === "string" ? u : undefined;
    },
    restartHint: "Quit Claude Desktop completely and open it again.",
    note({ bridge }) {
      if (bridge) {
        return "Claude Desktop only starts local servers from this file, so the entry uses plughive's built-in stdio bridge (no external npm packages required).";
      }
      return `Claude Desktop only starts local servers from this file, so the entry runs the mcp-remote bridge (npx ${MCP_REMOTE_PACKAGE}, pinned), which forwards to the URL. Install globally ("npm i -g plughive") to use plughive's built-in bridge instead.`;
    },
  },
  "claude-code": {
    id: "claude-code",
    name: "Claude Code",
    format: "json",
    section: "mcpServers",
    supportsAccessKeyEnv: true,
    configPath(c) {
      const dir = c.env.CLAUDE_CONFIG_DIR;
      return dir ? join(dir, ".claude.json") : join(c.home, ".claude.json");
    },
    installed(c) {
      const dir = c.env.CLAUDE_CONFIG_DIR;
      if (dir) return existsSync(this.configPath(c)) || existsSync(dir);
      return existsSync(this.configPath(c)) || existsSync(join(c.home, ".claude"));
    },
    entry({ url, accessKey: key, accessKeyEnv }) {
      const headers = accessKeyEnv ? { Authorization: `Bearer \${${accessKeyEnv}}` } : bearer(key);
      return headers ? { type: "http", url, headers } : { type: "http", url };
    },
    entryUrl: (e) => urlField(e),
    restartHint: "Start a new Claude Code session (or run /mcp in an open one).",
    note() {
      return "Added at user scope, so every project sees it. A running Claude Code session may rewrite this file; reconnect with /mcp.";
    },
  },
  cursor: {
    id: "cursor",
    name: "Cursor",
    format: "json",
    section: "mcpServers",
    supportsAccessKeyEnv: true,
    configPath(c) {
      return join(c.home, ".cursor", "mcp.json");
    },
    installed(c) {
      return existsSync(join(c.home, ".cursor")) || hasApp(c, "Cursor.app");
    },
    entry({ url, accessKey: key, accessKeyEnv }) {
      const headers = accessKeyEnv
        ? { Authorization: `Bearer \${env:${accessKeyEnv}}` }
        : bearer(key);
      return headers ? { url, headers } : { url };
    },
    entryUrl: (e) => urlField(e),
    restartHint: "Restart Cursor, or turn the server off and on in Cursor Settings > MCP.",
  },
  codex: {
    id: "codex",
    name: "Codex CLI",
    format: "toml",
    section: "mcp_servers",
    supportsAccessKeyEnv: true,
    configPath(c) {
      return join(c.env.CODEX_HOME ?? join(c.home, ".codex"), "config.toml");
    },
    installed(c) {
      return existsSync(c.env.CODEX_HOME ?? join(c.home, ".codex"));
    },
    entry({ url, accessKey: key, accessKeyEnv }) {
      if (accessKeyEnv) return { url, bearer_token_env_var: accessKeyEnv };
      const headers = bearer(key);
      return headers ? { url, http_headers: headers } : { url };
    },
    entryUrl: (e) => urlField(e),
    restartHint: "Start a new Codex session.",
  },
  hermes: {
    id: "hermes",
    name: "Hermes Agent",
    format: "yaml",
    section: "mcp_servers",
    supportsAccessKeyEnv: false,
    configPath(c) {
      return join(c.env.HERMES_HOME ?? join(c.home, ".hermes"), "config.yaml");
    },
    installed(c) {
      return existsSync(c.env.HERMES_HOME ?? join(c.home, ".hermes"));
    },
    entry({ url, accessKey: key }) {
      const headers = bearer(key);
      return headers ? { url, headers } : { url };
    },
    entryUrl: (e) => urlField(e),
    restartHint: "Run /reload-mcp in Hermes, or restart it.",
  },
  vscode: {
    id: "vscode",
    name: "VS Code",
    format: "json",
    section: "servers",
    supportsAccessKeyEnv: true,
    configPath(c) {
      return join(appDataConfig(c, "Code", "Code", "Code"), "User", "mcp.json");
    },
    installed(c) {
      return existsSync(dirname(this.configPath(c))) || hasApp(c, "Visual Studio Code.app");
    },
    entry({ url, accessKey: key, accessKeyEnv }) {
      const headers = accessKeyEnv
        ? { Authorization: `Bearer \${env:${accessKeyEnv}}` }
        : bearer(key);
      return headers ? { type: "http", url, headers } : { type: "http", url };
    },
    entryUrl: (e) => urlField(e),
    restartHint:
      "Reload VS Code (Cmd/Ctrl+Shift+P > Developer: Reload Window) or start the server from MCP: List Servers.",
  },
  windsurf: {
    id: "windsurf",
    name: "Windsurf",
    format: "json",
    section: "mcpServers",
    supportsAccessKeyEnv: true,
    configPath(c) {
      return join(c.home, ".codeium", "windsurf", "mcp_config.json");
    },
    installed(c) {
      return existsSync(join(c.home, ".codeium", "windsurf")) || hasApp(c, "Windsurf.app");
    },
    entry({ url, accessKey: key, accessKeyEnv }) {
      const headers = accessKeyEnv
        ? { Authorization: `Bearer \${env:${accessKeyEnv}}` }
        : bearer(key);
      return headers ? { serverUrl: url, headers } : { serverUrl: url };
    },
    entryUrl: (e) => urlField(e, "serverUrl", "url"),
    restartHint: "Refresh MCP servers in Windsurf Settings > Cascade > MCP, or restart Windsurf.",
  },
  zed: {
    id: "zed",
    name: "Zed",
    format: "json",
    section: "context_servers",
    supportsAccessKeyEnv: false,
    configPath(c) {
      if (c.platform === "win32") {
        return join(c.env.APPDATA ?? join(c.home, "AppData", "Roaming"), "Zed", "settings.json");
      }
      return join(xdgConfig(c), "zed", "settings.json");
    },
    installed(c) {
      return existsSync(dirname(this.configPath(c))) || hasApp(c, "Zed.app");
    },
    entry({ url, accessKey: key }) {
      const headers = bearer(key);
      return headers ? { url, headers } : { url };
    },
    entryUrl: (e) => urlField(e),
    restartHint: "Open the Agent Panel in Zed (or restart Zed) to pick up the updated server.",
  },
  opencode: {
    id: "opencode",
    name: "OpenCode",
    format: "json",
    section: "mcp",
    supportsAccessKeyEnv: true,
    configPath(c) {
      return join(c.env.OPENCODE_CONFIG_DIR ?? join(xdgConfig(c), "opencode"), "opencode.json");
    },
    installed(c) {
      return existsSync(dirname(this.configPath(c)));
    },
    entry({ url, accessKey: key, accessKeyEnv }) {
      const headers = accessKeyEnv
        ? { Authorization: `Bearer {env:${accessKeyEnv}}` }
        : bearer(key);
      return headers
        ? { type: "remote", url, enabled: true, headers }
        : { type: "remote", url, enabled: true };
    },
    entryUrl: (e) => urlField(e),
    restartHint: "Start a new OpenCode session so it reloads opencode.json.",
  },
  "gemini-cli": {
    id: "gemini-cli",
    name: "Gemini CLI",
    format: "json",
    section: "mcpServers",
    supportsAccessKeyEnv: true,
    configPath(c) {
      return join(c.env.GEMINI_CLI_HOME ?? join(c.home, ".gemini"), "settings.json");
    },
    installed(c) {
      return existsSync(c.env.GEMINI_CLI_HOME ?? join(c.home, ".gemini"));
    },
    entry({ url, accessKey: key, accessKeyEnv }) {
      const headers = accessKeyEnv ? { Authorization: `Bearer \${${accessKeyEnv}}` } : bearer(key);
      return headers ? { httpUrl: url, headers } : { httpUrl: url };
    },
    entryUrl: (e) => urlField(e, "httpUrl", "url"),
    restartHint: "Start a new Gemini CLI session (or run /mcp refresh).",
  },
  antigravity: {
    id: "antigravity",
    name: "Antigravity",
    format: "json",
    section: "mcpServers",
    supportsAccessKeyEnv: true,
    configPath(c) {
      return join(c.home, ".gemini", "antigravity", "mcp_config.json");
    },
    installed(c) {
      return existsSync(join(c.home, ".gemini", "antigravity")) || hasApp(c, "Antigravity.app");
    },
    entry({ url, accessKey: key, accessKeyEnv }) {
      const headers = accessKeyEnv
        ? { Authorization: `Bearer \${env:${accessKeyEnv}}` }
        : bearer(key);
      return headers ? { serverUrl: url, headers } : { serverUrl: url };
    },
    entryUrl: (e) => urlField(e, "serverUrl", "url"),
    restartHint: "Refresh MCP servers in Antigravity, or restart the app.",
  },
};

function def(id: string): ClientDef {
  const d = (CLIENTS as Record<string, ClientDef | undefined>)[id];
  if (!d)
    throw new ClientConfigError(
      `unknown client "${id}" (expected one of ${CLIENT_IDS.join(", ")})`,
    );
  return d;
}

function checkName(name: string): string {
  if (RESERVED_NAMES.has(name.toLowerCase()))
    throw new ClientConfigError(
      `invalid server name "${name}" (that name is reserved; choose another one)`,
    );
  if (!NAME_RE.test(name))
    throw new ClientConfigError(`invalid server name "${name}" (letters, digits, _ and - only)`);
  return name;
}

function checkUrl(url: string): string {
  // new URL() trims and drops tabs and newlines; the raw string is what is
  // written into the client's file and argv, so it must not carry any.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects
  if (/[\s\x00-\x1f\x7f]/.test(url))
    throw new ClientConfigError("the MCP URL must not contain spaces or control characters");
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ClientConfigError("the MCP URL is not a valid URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:")
    throw new ClientConfigError("the MCP URL must be http or https");
  if (u.username || u.password)
    throw new ClientConfigError("the MCP URL must not carry credentials");
  return url;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((x, i) => deepEqual(x, bb[i]));
  }
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return (
    ka.length === kb.length &&
    ka.every(
      (k) =>
        Object.hasOwn(b as object, k) &&
        deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    )
  );
}

/** Parse-check the whole file; throws ConfigParseError when it is not valid. */
function validate(format: Format, text: string): void {
  if (format === "json") assertJsonObject(text);
  else if (format === "toml") parseToml(text);
  else getYamlSection(text, "\u0000"); // structural check of the whole document
}

function readEntry(d: ClientDef, text: string, name: string): { present: boolean; value: unknown } {
  if (d.format === "json") {
    const v = getJsonEntry(text, d.section, name);
    return { present: v !== undefined, value: v };
  }
  if (d.format === "toml") {
    const v = getTomlEntry(text, d.section, name);
    return { present: v !== undefined, value: v };
  }
  return {
    present: hasYamlEntry(text, d.section, name),
    value: getYamlSection(text, d.section)[name],
  };
}

function writeEntry(
  d: ClientDef,
  text: string,
  name: string,
  entry: Record<string, unknown>,
): string {
  if (d.format === "json") return setJsonEntry(text, d.section, name, entry);
  if (d.format === "toml")
    return setTomlEntry(text, d.section, name, entry as Parameters<typeof setTomlEntry>[3]);
  return setYamlEntry(text, d.section, name, entry);
}

function dropEntry(d: ClientDef, text: string, name: string): string {
  if (d.format === "json") return removeJsonEntry(text, d.section, name);
  if (d.format === "toml") return removeTomlEntry(text, d.section, name);
  return removeYamlEntry(text, d.section, name);
}

/** Every supported client, with whether it looks installed and already has the entry. */
export function listClients(e: ClientEnv & { name?: string } = {}): ClientInfo[] {
  const c = ctx(e);
  const name = checkName(e.name ?? DEFAULT_NAME);
  return CLIENT_IDS.map((id) => {
    const d = CLIENTS[id];
    const configPath = d.configPath(c);
    const info: ClientInfo = {
      id,
      name: d.name,
      configPath,
      installed: d.installed(c),
      connected: false,
      restartHint: d.restartHint,
    };
    try {
      const target = resolveTarget(configPath, c.home);
      const text = readIfExists(target);
      if (text !== null) {
        validate(d.format, text);
        const { present, value } = readEntry(d, text, name);
        info.connected = present;
        const url = present ? d.entryUrl(value) : undefined;
        if (url) info.url = url;
      }
    } catch (err) {
      info.error = (err as Error).message;
    }
    return info;
  });
}

function checkEnvVar(name: string): string {
  if (!ENV_NAME_RE.test(name)) {
    throw new ClientConfigError(
      `invalid environment variable name "${name}" (expected letters, digits and _, starting with a letter or _)`,
    );
  }
  return name;
}

/** True when this client supports referencing the access key from an environment variable. */
export function supportsAccessKeyEnv(id: ClientId): boolean {
  return def(id).supportsAccessKeyEnv;
}

/** Build a 1-click install deeplink for clients that support one (`cursor`, `vscode`), else null. */
export function clientDeeplink(
  id: ClientId,
  url: string,
  opts: { name?: string; accessKeyEnv?: string } = {},
): string | null {
  const checkedUrl = checkUrl(url);
  const name = checkName(opts.name ?? DEFAULT_NAME);
  const envVar = opts.accessKeyEnv ? checkEnvVar(opts.accessKeyEnv) : undefined;
  if (id === "cursor") {
    const config = envVar
      ? { url: checkedUrl, headers: { Authorization: `Bearer \${env:${envVar}}` } }
      : { url: checkedUrl };
    const encoded = Buffer.from(JSON.stringify(config), "utf8").toString("base64");
    const query = new URLSearchParams({ name, config: encoded });
    return `cursor://anysphere.cursor-deeplink/mcp/install?${query.toString()}`;
  }
  if (id === "vscode") {
    const config = envVar
      ? {
          name,
          type: "http",
          url: checkedUrl,
          headers: { Authorization: `Bearer \${env:${envVar}}` },
        }
      : { name, type: "http", url: checkedUrl };
    return `vscode:mcp/install?${encodeURIComponent(JSON.stringify(config))}`;
  }
  return null;
}

/** What connecting would write. Pure: reads the file, writes nothing. */
export function planConnect(
  id: ClientId,
  opts: ConnectOptions,
): ConnectPlan & { changed: boolean; target: string } {
  const d = def(id);
  const c = ctx(opts);
  const name = checkName(opts.name ?? DEFAULT_NAME);
  const url = checkUrl(opts.url);
  const accessKeyEnv = opts.accessKeyEnv ? checkEnvVar(opts.accessKeyEnv) : undefined;
  if (accessKeyEnv && !d.supportsAccessKeyEnv) {
    throw new ClientConfigError(
      `${d.name} (${d.id}) does not support environment-variable auth references in its config file`,
    );
  }
  const path = d.configPath(c);
  const target = resolveTarget(path, c.home);
  const before = readIfExists(target);
  const text = before ?? "";
  validate(d.format, text);
  const ec: EntryCtx = {
    url,
    ...(opts.accessKey ? { accessKey: opts.accessKey } : {}),
    ...(accessKeyEnv ? { accessKeyEnv } : {}),
    platform: c.platform,
    bridge: bridgeFor(c),
  };
  const entry = d.entry(ec);
  const current = readEntry(d, text, name);
  const same = current.present && deepEqual(current.value, entry);
  const after = same ? text : writeEntry(d, text, name, entry);
  // The result must still parse; a bug here must never reach the user's file.
  validate(d.format, after);
  const note = d.note?.(ec);
  return {
    path,
    before,
    after,
    ...(note ? { note } : {}),
    changed: before === null || after !== before,
    target,
  };
}

/** Write the entry. Idempotent: an identical entry leaves the file alone. */
export function connectClient(id: ClientId, opts: ConnectOptions): ConnectResult {
  const plan = planConnect(id, opts);
  // The entry carries the access key: the file must be owner-only (M4), even
  // when the entry is already there and nothing else changes.
  const secret = Boolean(opts.accessKey && !opts.accessKeyEnv);
  if (plan.before !== null && plan.after === plan.before) {
    if (secret) restrictMode(plan.target);
    return { path: plan.path, changed: false };
  }
  const backupPath = backupOnce(plan.target);
  writeAtomic(plan.target, plan.after, { secret });
  return { path: plan.path, ...(backupPath ? { backupPath } : {}), changed: true };
}

/** Remove the entry. A missing file or entry is not an error. */
export function disconnectClient(id: ClientId, opts: DisconnectOptions = {}): ConnectResult {
  const d = def(id);
  const c = ctx(opts);
  const name = checkName(opts.name ?? DEFAULT_NAME);
  const path = d.configPath(c);
  const target = resolveTarget(path, c.home);
  const before = readIfExists(target);
  if (before === null) return { path, changed: false };
  validate(d.format, before);
  if (!readEntry(d, before, name).present) return { path, changed: false };
  const after = dropEntry(d, before, name);
  validate(d.format, after);
  if (after === before) return { path, changed: false };
  const backupPath = backupOnce(target);
  writeAtomic(target, after);
  return { path, ...(backupPath ? { backupPath } : {}), changed: true };
}

/** Alias for disconnectClient (convenience export for callers). */
export const removeClient = disconnectClient;

/** The restart hint for one client. */
export function restartHint(id: ClientId): string {
  return def(id).restartHint;
}

// Kept for callers that want the raw section (e.g. to list every server).
export function readServers(id: ClientId, e: ClientEnv = {}): Record<string, unknown> {
  const d = def(id);
  const c = ctx(e);
  const text = readIfExists(resolveTarget(d.configPath(c), c.home));
  if (text === null) return {};
  if (d.format === "json") return getJsonSection(text, d.section);
  if (d.format === "toml") return getTomlSection(text, d.section);
  return getYamlSection(text, d.section);
}
