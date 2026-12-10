---
name: plughive
description: How to use the tools, workflows, mounts, software installer and approvals of a local plughive daemon (image, video, speech, music, media, web, SEO and more). Use when a task needs a tool outside your pinned list, when a capability or program is missing, when a call returns APPROVAL_REQUIRED or job_id, or when a result links to an artifact.
---

# Using plughive

plughive is one local MCP gateway that serves media, research, web and
automation tools from one endpoint. Most tools are not in your pinned list:
you find them with search, inspect their schema, then run them.

## Find, describe, run

1. `search_tools` with a few words about the task, for example
   `{"query": "convert video format"}`. It returns ranked tool names with a
   one-line description. It also finds tools on parked mounts (marked
   `parked`); calling one switches its mount back on automatically.
2. `describe_tool` with one name or a list of up to 20:
   `{"name": "local_media_convert"}`. It returns the input JSON schema.
3. `execute_tool` with the name and arguments that match the schema:
   `{"name": "...", "arguments": {...}}`.

Tools already in your list (for example `generate_image`) can be called
directly. Do not guess argument names: describe the tool first.

## Missing keys, programs or disabled packs

When a tool fails because a program is not installed, a key is not set or a
pack is switched off, call `setup_plan` with the user's goal (or
`list_installable` / `software_status` for one program) before suggesting
manual steps: it lists free and local options first and explains how to set
each up.

- `install_software` installs into plughive's own folder without admin rights.
  When it answers `approval_required`, ask the user to approve it on the
  dashboard, call `install_software` again once, then follow with
  `wait_for_job`.
- Keys are always typed on the dashboard, never in chat. Never ask the user
  to paste an API key into the conversation.

## Mounts (external MCP servers)

To connect an external MCP server the user asks for:

1. Check `list_mounts` first. Use `enable_mount` (for key-based catalog
   mounts) or `connect_mount` (for OAuth sign-in mounts).
2. Otherwise call `add_mount` to propose an HTTP or stdio server; it is added
   once the user approves it on the dashboard.
3. Use `optimize_mounts` to inspect unused, costly or failing mounts. Ask the
   user before parking (switching off) any mount.

## Workflows and batch runs

- Multi-step recipes appear as `wf_*` tools. Pass `"dry_run": true` first when
  you want to preview steps and estimated cost without running them.
- Use `batch_run` to run one tool over many inputs as a single tracked job.

## Results, spend approvals and long jobs

Each result is JSON in a text item (`ok: true` with `result`, or `ok: false`
with an `error`). Read errors before retrying and never retry paid calls in a
loop.

- **`APPROVAL_REQUIRED`**: the call went over a spend cap or approval rule.
  Ask the user to approve it on the dashboard (or via Telegram / in-chat
  elicitation if configured), then retry the exact call once.
- **Long jobs** return `job_id`:
  - `wait_for_job` with `{"job_id": "...", "timeout_s": 25}` waits up to 50
    seconds. Call it again while `done` is false.
  - `get_job_status` returns status immediately without waiting.
  - `cancel_job` stops an unfinished job.

## Artifacts

Generated files (images, video, audio, documents) are saved in the artifact
library with an `id` and a `url` under `/artifacts/` (also readable as
`artifact://<id>` MCP resources). `list_artifacts` lists them newest first
with filters for tool, kind, model, time and prompt text. Give the user the
URL rather than pasting raw file contents.

## Connection

The plugin connects to `${PLUGHIVE_URL}/mcp` (default
`http://127.0.0.1:7777/mcp`) and sends `PLUGHIVE_ACCESS_KEY` as a bearer
token when set. If the server does not answer, the daemon is not running:
the user can start it with `npx plughive` (or `plughive up` when installed
globally with `npm i -g plughive`).
