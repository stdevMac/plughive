# Getting started

This page takes you from nothing to an agent that calls a tool through
plughive.

## 1. Check the machine

You need Node.js 22 or later. Optional programs add tools when they are on
`PATH`: ffmpeg (media tools), pandoc (Markdown to PDF), whisper.cpp
(transcription), Ollama, ComfyUI and Kokoro (local models), Playwright
Chromium (`screenshot_url`).

```sh
plughive doctor
```

Each line is `ok`, `warn` or `fail`. A missing optional program is a warning
only: the daemon starts and the tools that need it say so when called.

From a source checkout, use `node dist/src/cli.js` in place of `plughive`
after `pnpm build`, or `pnpm dev` to run the daemon from source.

## 2. Set up and start the daemon

```sh
npx plughive
```

Running `plughive` (or `plughive up`) with no subcommand walks through first-run setup: it offers to connect installed MCP clients on your computer, starts the daemon in the background, opens the signed-in dashboard in your browser, and returns your terminal right away. If the daemon is already running, it opens the dashboard immediately.

For daily CLI use, automatic start-at-login (`plughive service install`), and the built-in Claude Desktop bridge, install globally:

```sh
npm i -g plughive
plughive
```

(When running via `npx plughive`, auto-start at login is skipped because the `npx` cache path is temporary; prefix follow-up commands with `npx plughive ...` or install globally.)

Useful options for `plughive` / `plughive up`:

| Option | What it does |
| --- | --- |
| `--port N` | Listen on another port (same as `PLUGHIVE_PORT`). |
| `--host H` | Bind another address. Anything but loopback needs `PLUGHIVE_ACCESS_KEY`. |
| `--home DIR` | Keep state in another folder (same as `PLUGHIVE_HOME`). |
| `-y, --yes` | Accept setup defaults without prompting (connect clients, login service). |
| `-f, --foreground` | Run the daemon in the foreground instead of the background. |
| `--no-open` | Skip opening the dashboard in the browser. |
| `--no-connect` | Skip detecting and connecting MCP clients. |
| `--no-service` | Skip installing the OS login service (still runs in background). |

Manage the background daemon with `plughive status`, `plughive dashboard`, `plughive stop`, `plughive restart`, `plughive logs`, and `plughive init` (to re-run setup).

To run in the foreground explicitly (for Docker, systemd, launchd or debugging):

```sh
plughive start
```

Pass `--background` (`-d`) to detach `plughive start`, or `--open` to open the dashboard once it listens. Stop a foreground daemon with Ctrl-C.

The CLI does not read a `.env` file. Export the variables, or run
`node --env-file=.env dist/src/cli.js start`. The daemon itself
(`pnpm dev`, `node dist/src/server.js`) loads `.env` from the current folder
unless `PLUGHIVE_NO_DOTENV=1` is set. See [configuration.md](configuration.md).

## 3. Check that it answers

```sh
plughive status
```

prints whether the daemon runs, with its pack and tool counts.
`plughive status --json` prints the same as JSON.

Then call a tool. `search_tools` needs no key:

```sh
curl -s http://127.0.0.1:7777/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H 'mcp-protocol-version: 2025-06-18' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_tools","arguments":{"query":"image"}}}'
```

The daemon is stateless, so no `initialize` call is needed first. The answer
is one SSE event:

```
event: message
data: {"result":{"content":[{"type":"text","text":"{\"ok\":true,\"result\":{\"tools\":[...
```

## 4. Open the dashboard and add a key

```sh
plughive dashboard
```

opens the dashboard in your browser, already signed in. On a machine without a
browser, `plughive dashboard --print` prints the link. The link carries the
admin token after `#token=`: treat it like a password.

Under **Packs & keys**, pick a pack and choose **Set key**. On macOS the key
goes to the Keychain; on Windows and desktop Linux to the OS keyring
(Credential Manager / Secret Service); on headless Linux and Docker to
`secrets.json` in the home folder (mode 0600, encrypted when
`PLUGHIVE_SECRETS_PASSPHRASE` is set). The pack's tools work at once; no restart.

Which key gives which tools: [packs.md](packs.md).

## 5. Connect your agent

Run `plughive clients` to see detected clients and `plughive connect <client>`
to connect any of the 11 supported clients (`claude-desktop`, `claude-code`,
`cursor`, `codex`, `hermes`, `vscode`, `windsurf`, `zed`, `opencode`,
`gemini-cli`, `antigravity`). Snippets and options are in
[Connect a client](../README.md#connect-a-client).

Once connected, a client sees 11 tools by default: `search_tools`,
`describe_tool`, `execute_tool`, six pinned tools (`generate_image`,
`generate_video`, `generate_speech`, `generate_music`, `list_artifacts`,
`get_job_status`) and the job tools `wait_for_job` and `cancel_job`. It finds
the other tools with `search_tools` and runs them with `execute_tool`. To
change this, see [profiles-and-exposure.md](profiles-and-exposure.md).

## 6. Results

Files that tools make (images, video, audio, PDFs) go to the artifact library
in the home folder. Tools return a link such as
`http://127.0.0.1:7777/artifacts/<id>`. The dashboard's **Library** page
shows them all; **Jobs** shows long-running calls; **Usage** shows calls and
estimated cost.

## Where things live

Everything is under the home folder, `~/.plughive` by default:

| Path | What |
| --- | --- |
| `admin-token` | The dashboard token (mode 0600). |
| `secrets-backend` | Records the chosen secrets backend (`keyring` or `file`) on Linux. |
| `secrets.json` | Saved keys when the file store is used (mode 0600). |
| `artifacts/`, `library.db` | The artifact library. |
| `jobs.db`, `usage.db` | Jobs and the usage ledger. |
| `logs/server.jsonl` | The log, as JSON lines. |
| `packs/`, `packs.json` | Packs you added and your pack choices. |
| `profiles.json`, `capabilities.json`, `mounts.json` | Profiles, provider order, your mounts. |

To start over, stop the daemon and remove the folder.

## Run it with Docker

The image runs the daemon on `0.0.0.0` inside the container, so it needs an
access key. In a checkout of the repository:

```sh
mkdir -p secrets && chmod 700 secrets
for f in access_key admin_token secrets_passphrase; do
  [ -e "secrets/$f" ] || (umask 077; openssl rand -hex 32 > "secrets/$f")
done
docker compose up -d --build
docker compose exec plughive plughive dashboard --print
```

The port is published on `127.0.0.1:7777` only. State is in the
`plughive-data` volume. Saved keys go to an encrypted `secrets.json` there.
Clients must send `Authorization: Bearer <access key>` (the value in
`secrets/access_key`). On Linux, make sure uid 1000 can read the secret files
(`sudo chown 1000 secrets/* && sudo chmod 400 secrets/*`).

To include Chromium for `screenshot_url`, build with
`docker build -t plughive --build-arg WITH_CHROMIUM=1 .` or set
`WITH_CHROMIUM: "1"` in `docker-compose.yml`.
