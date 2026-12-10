// "Connect your agent" snippets. The access key is never filled in: the
// placeholder stays for the user to replace.
import { t } from "../i18n";

export const KEY_PLACEHOLDER = "<your access key>";

/**
 * The exact mcp-remote release the Claude Desktop snippet runs: a copy of
 * MCP_REMOTE_PACKAGE in src/clients/index.ts (that module uses node:fs and
 * cannot be bundled into the dashboard). Bump both together.
 */
export const MCP_REMOTE_PACKAGE = "mcp-remote@0.16.7";

export interface Snippet {
  id: string;
  label: string;
  where: string;
  language: string;
  code: string;
  note?: string;
  /** Optional 1-click install deeplink (cursor:// or vscode:). */
  deeplink?: string;
}

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function quoteKey(key: string): string {
  return BARE_KEY.test(key) ? key : JSON.stringify(key);
}

function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Cursor 1-click MCP install deeplink (never embeds a plaintext access key). */
export function cursorInstallUrl(url: string, withKey: boolean, name = "plughive"): string {
  const cfg = withKey
    ? { url, headers: { Authorization: "Bearer ${env:PLUGHIVE_ACCESS_KEY}" } }
    : { url };
  const params = new URLSearchParams({
    name,
    config: toBase64Utf8(JSON.stringify(cfg)),
  });
  return `cursor://anysphere.cursor-deeplink/mcp/install?${params.toString()}`;
}

/** VS Code 1-click MCP install URI (never embeds a plaintext access key). */
export function vscodeInstallUrl(url: string, withKey: boolean, name = "plughive"): string {
  const cfg = {
    name,
    type: "http",
    url,
    ...(withKey ? { headers: { Authorization: "Bearer ${env:PLUGHIVE_ACCESS_KEY}" } } : {}),
  };
  return `vscode:mcp/install?${encodeURIComponent(JSON.stringify(cfg))}`;
}

export function connectSnippets(url: string, withKey: boolean, name = "plughive"): Snippet[] {
  const auth = `Bearer ${KEY_PLACEHOLDER}`;
  const json = (v: unknown) => JSON.stringify(v, null, 2);
  // The same entry `plughive connect claude-desktop` writes (src/clients/index.ts):
  // the key travels in an env var the bridge turns into a header, never as a
  // command-line argument (visible in ps), and the transport is pinned.
  let loopback = false;
  try {
    const host = new URL(url).hostname;
    loopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  } catch {
    loopback = false;
  }
  const desktopArgs = [
    "-y",
    MCP_REMOTE_PACKAGE,
    url,
    "--transport",
    "http-only",
    ...(url.startsWith("http:") && !loopback ? ["--allow-http"] : []),
    ...(withKey ? ["--header", "Authorization:${AUTH_HEADER}"] : []),
  ];
  const shellName = shellQuote(name);
  const shellUrl = shellQuote(url);
  const configKey = quoteKey(name);
  const headers = withKey ? { headers: { Authorization: auth } } : {};

  return [
    {
      id: "claude-code",
      label: "Claude Code",
      where: t("connect.snippets.claudeCode.where"),
      language: "shell",
      code: withKey
        ? `claude mcp add --transport http ${shellName} ${shellUrl} \\\n  --header "Authorization: ${auth}"`
        : `claude mcp add --transport http ${shellName} ${shellUrl}`,
    },
    {
      id: "claude-desktop",
      label: "Claude Desktop",
      where: t("connect.snippets.claudeDesktop.where", { file: "claude_desktop_config.json" }),
      language: "json",
      code: json({
        mcpServers: {
          [name]: {
            command: "npx",
            args: desktopArgs,
            // Claude Desktop mangles spaces inside args on some platforms, so
            // the header value sits in an env var (mcp-remote's documented
            // workaround), exactly like the entry the CLI writes.
            ...(withKey ? { env: { AUTH_HEADER: auth } } : {}),
          },
        },
      }),
      note: t("connect.snippets.claudeDesktop.note"),
    },
    {
      id: "cursor",
      label: "Cursor",
      where: "~/.cursor/mcp.json",
      language: "json",
      code: json({
        mcpServers: { [name]: { url, ...headers } },
      }),
      deeplink: cursorInstallUrl(url, withKey, name),
    },
    {
      id: "vscode",
      label: "VS Code",
      where: ".vscode/mcp.json",
      language: "json",
      code: json({
        servers: { [name]: { type: "http", url, ...headers } },
      }),
      deeplink: vscodeInstallUrl(url, withKey, name),
    },
    {
      id: "windsurf",
      label: "Windsurf",
      where: "~/.codeium/windsurf/mcp_config.json",
      language: "json",
      code: json({
        mcpServers: { [name]: { serverUrl: url, ...headers } },
      }),
    },
    {
      id: "zed",
      label: "Zed",
      where: "~/.config/zed/settings.json",
      language: "json",
      code: json({
        context_servers: { [name]: { source: "custom", url, ...headers } },
      }),
    },
    {
      id: "codex",
      label: "Codex",
      where: "~/.codex/config.toml",
      language: "toml",
      code: [
        `[mcp_servers.${configKey}]`,
        `url = ${JSON.stringify(url)}`,
        ...(withKey ? [`http_headers = { "Authorization" = ${JSON.stringify(auth)} }`] : []),
      ].join("\n"),
    },
    {
      id: "opencode",
      label: "OpenCode",
      where: "~/.config/opencode/opencode.json",
      language: "json",
      code: json({
        mcp: { [name]: { type: "remote", url, ...headers } },
      }),
    },
    {
      id: "gemini-cli",
      label: "Gemini CLI",
      where: "~/.gemini/settings.json",
      language: "json",
      code: json({
        mcpServers: { [name]: { httpUrl: url, ...headers } },
      }),
    },
    {
      id: "antigravity",
      label: "Antigravity",
      where: "~/.gemini/antigravity/mcp_config.json",
      language: "json",
      code: json({
        mcpServers: { [name]: { serverUrl: url, ...headers } },
      }),
    },
    {
      id: "hermes",
      label: "Hermes",
      where: "~/.hermes/config.yaml",
      language: "yaml",
      code: [
        "mcp_servers:",
        `  ${configKey}:`,
        `    url: ${JSON.stringify(url)}`,
        ...(withKey ? ["    headers:", `      Authorization: ${JSON.stringify(auth)}`] : []),
      ].join("\n"),
    },
    {
      id: "other",
      label: t("connect.snippets.other.label"),
      where: t("connect.snippets.other.where"),
      language: "text",
      code: [
        `URL: ${url}`,
        "Transport: Streamable HTTP",
        ...(withKey ? [`Header: Authorization: ${auth}`] : []),
      ].join("\n"),
    },
  ];
}
