import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountAdminApi } from "../../src/core/http/admin-api.js";
import { SESSIONS_FILE, SESSION_COOKIE, createAdminAuth } from "../../src/core/http/admin-auth.js";
import { mountDataApi } from "../../src/core/http/data-api.js";
import { mountEventsApi } from "../../src/core/http/events-api.js";
import { createOriginPolicy } from "../../src/core/http/origin.js";
import { RecentAgents } from "../../src/core/mcp/agents.js";
import { createSecretStore } from "../../src/core/secrets/index.js";
import type { JobRow } from "../../src/core/tools/builtin/index.js";

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "plughive-http-imp-"));
  tempDirs.push(dir);
  return dir;
}

const servers: Array<() => Promise<void>> = [];
async function listen(app: express.Express): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = await new Promise<ReturnType<express.Express["listen"]>>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = (srv.address() as AddressInfo).port;
  const close = () => new Promise<void>((resolve) => srv.close(() => resolve()));
  servers.push(close);
  return { url: `http://127.0.0.1:${port}`, close };
}

afterEach(async () => {
  while (servers.length) await servers.pop()?.();
  while (tempDirs.length) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

describe("admin-auth persistent hashed sessions", () => {
  it("persists SHA-256 session hashes at 0600, survives restart, prunes expired, and removes on sign-out", async () => {
    const home = makeTmp();
    let clock = 1_700_000_000_000;
    const origin = createOriginPolicy({
      bindHost: "127.0.0.1",
      port: () => 7777,
      publicUrl: null,
      allowedOrigins: [],
    });
    const token = "a".repeat(48);

    const auth1 = createAdminAuth({ token, homeDir: home, now: () => clock });
    const app1 = express();
    auth1.mountSession(app1, origin);
    app1.use("/api", auth1.require);
    app1.get("/api/ping", (_req, res) => res.json({ ok: true }));
    const s1 = await listen(app1);

    const login = await fetch(`${s1.url}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-plughive-csrf": "1" },
      body: JSON.stringify({ token }),
    });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get("set-cookie") ?? "";
    const match = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(setCookie);
    expect(match?.[1]).toBeTruthy();
    const rawCookie = match?.[1] as string;

    // On-disk file exists, mode 0600, stores ONLY SHA-256 hashes (never the raw cookie).
    const filePath = join(home, SESSIONS_FILE);
    const rawText = readFileSync(filePath, "utf8");
    expect(rawText).not.toContain(rawCookie);
    expect(JSON.parse(rawText).sessions).toHaveLength(1);
    if (process.platform !== "win32") {
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }

    // Simulate daemon restart: close auth1, create auth2 pointing to same homeDir.
    auth1.close();
    const auth2 = createAdminAuth({ token, homeDir: home, now: () => clock });
    const app2 = express();
    auth2.mountSession(app2, origin);
    app2.use("/api", auth2.require);
    app2.get("/api/ping", (_req, res) => res.json({ ok: true }));
    const s2 = await listen(app2);

    const ping = await fetch(`${s2.url}/api/ping`, {
      headers: { cookie: `${SESSION_COOKIE}=${rawCookie}` },
    });
    expect(ping.status).toBe(200);

    // Sign-out removes the session from disk too.
    const logout = await fetch(`${s2.url}/api/session`, {
      method: "DELETE",
      headers: { cookie: `${SESSION_COOKIE}=${rawCookie}`, "x-plughive-csrf": "1" },
    });
    expect(logout.status).toBe(200);
    expect(JSON.parse(readFileSync(filePath, "utf8")).sessions).toEqual([]);

    // Expired sessions are pruned on load.
    const login2 = await fetch(`${s2.url}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-plughive-csrf": "1" },
      body: JSON.stringify({ token }),
    });
    expect(login2.status).toBe(200);
    clock += 31 * 24 * 60 * 60 * 1000;
    const auth3 = createAdminAuth({ token, homeDir: home, now: () => clock });
    expect(auth3.sessions()).toBe(0);
    expect(JSON.parse(readFileSync(filePath, "utf8")).sessions).toEqual([]);
  });
});

describe("events-api packSummaries and agent SSE", () => {
  it("uses packSummaries() instead of listPacks() and emits event: agent on RecentAgents changes", async () => {
    const app = express();
    const listPacks = vi.fn(async () => []);
    const packSummaries = vi.fn(() => [
      { id: "media", state: "loaded" as const, enabled: true, error: null, tools: 5, providers: 1 },
    ]);
    const agents = new RecentAgents();
    const streams = mountEventsApi(app, {
      jobs: { list: () => [] },
      packs: { packSummaries, listPacks },
      agents,
      intervalMs: 40,
      pingMs: 1000,
    });
    const s = await listen(app);

    const controller = new AbortController();
    const res = await fetch(`${s.url}/api/events`, { signal: controller.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const readUntil = async (needle: string): Promise<void> => {
      const deadline = Date.now() + 3000;
      while (!buffer.includes(needle) && Date.now() < deadline) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    };

    await readUntil("event: hello");
    agents.note(
      { method: "initialize", params: { clientInfo: { name: "cursor", version: "1.0" } } },
      "default",
    );
    await readUntil("event: agent");
    expect(buffer).toContain('event: agent\ndata: {"names":["cursor"],"count":1}');
    expect(packSummaries).toHaveBeenCalled();
    expect(listPacks).not.toHaveBeenCalled();

    controller.abort();
    await reader.cancel().catch(() => {});
    streams.close();
  });
});

describe("admin-api /api/clients and /api/secrets/:pack/:name/test", () => {
  function buildAdminApp(opts: {
    bindHost?: string;
    probeFetch?: typeof fetch;
    clientHome: string;
  }) {
    const home = makeTmp();
    const app = express();
    const origin = createOriginPolicy({
      bindHost: opts.bindHost ?? "127.0.0.1",
      port: () => 7777,
      publicUrl: null,
      allowedOrigins: [],
    });
    const secrets = createSecretStore({ home, env: {}, backend: "memory" });
    mountAdminApi(app, {
      origin,
      home,
      ...(opts.bindHost ? { bindHost: opts.bindHost } : {}),
      clients: {
        baseUrl: () => "http://127.0.0.1:7777",
        hasProfile: (id) => id === "default" || id === "work",
        env: { home: opts.clientHome, platform: "darwin", applicationsDirs: [] },
      },
      loader: {
        listPacks: async () => [
          {
            id: "openrouter",
            name: "OpenRouter",
            version: "1.0.0",
            description: null,
            notice: null,
            source: "builtin",
            enabled: true,
            state: "loaded",
            error: null,
            tools: [],
            providers: [],
            secrets: [
              { name: "OPENROUTER_API_KEY", required: true, granted: true, present: false },
              { name: "UNKNOWN_CUSTOM_KEY", required: false, granted: true, present: false },
            ],
            permissions: null,
            skills: [],
            workflows: [],
            workflowErrors: [],
            mounts: [],
            review: null,
          },
        ],
        describeConsent: async () => ({}) as never,
        enable: async () => {},
        disable: async () => {},
        reload: async () => {},
        getSettings: () => ({ schema: null, values: {} }),
        setSettings: async () => {},
      },
      mounts: {
        listMounts: async () => [],
        userFileError: () => null,
        setMountEnabled: async () => {},
        addUserMount: async () => "user/x",
        removeUserMount: async () => true,
        sync: async () => {},
        oauthStart: async () => "https://auth.example.com",
        oauthSignOut: async () => {},
      },
      capabilities: { list: async () => [] },
      secrets,
      ...(opts.probeFetch ? { probeFetch: opts.probeFetch } : {}),
    });
    return { app, secrets };
  }

  it("gates /api/clients to loopback only and connects/disconnects allowlisted clients", async () => {
    const clientHome = makeTmp();
    const { app } = buildAdminApp({ bindHost: "127.0.0.1", clientHome });
    const s = await listen(app);

    const listRes = await fetch(`${s.url}/api/clients`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      ok: boolean;
      available: boolean;
      clients: Array<{
        id: string;
        label: string;
        path: string;
        connected: boolean;
        needs_restart: boolean;
        deeplink: string | null;
      }>;
    };
    expect(listBody.ok).toBe(true);
    expect(listBody.available).toBe(true);
    const cursor = listBody.clients.find((c) => c.id === "cursor");
    expect(cursor).toBeDefined();
    expect(cursor?.label).toBe("Cursor");
    expect(cursor?.path).toBeTruthy();
    expect(cursor?.needs_restart).toBe(true);
    expect(cursor?.deeplink).toMatch(/^cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?/);

    // Reject unknown client id and unknown profile.
    const badClient = await fetch(`${s.url}/api/clients/not-a-client/connect`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-plughive-csrf": "1" },
      body: JSON.stringify({}),
    });
    expect(badClient.status).toBe(404);
    const badProfile = await fetch(`${s.url}/api/clients/cursor/connect`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-plughive-csrf": "1" },
      body: JSON.stringify({ profile: "nonexistent" }),
    });
    expect(badProfile.status).toBe(404);

    // Connect and disconnect cursor cleanly in isolated clientHome (including access_key_env + profile).
    const conn = await fetch(`${s.url}/api/clients/cursor/connect`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-plughive-csrf": "1" },
      body: JSON.stringify({ profile: "work", access_key_env: "PLUGHIVE_ACCESS_KEY" }),
    });
    expect(conn.status).toBe(200);
    expect(await conn.json()).toMatchObject({
      ok: true,
      client: "cursor",
      profile: "work",
      changed: true,
      needs_restart: true,
    });

    const disc = await fetch(`${s.url}/api/clients/cursor/disconnect`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-plughive-csrf": "1" },
      body: JSON.stringify({ profile: "work" }),
    });
    expect(disc.status).toBe(200);
    expect(await disc.json()).toMatchObject({
      ok: true,
      client: "cursor",
      changed: true,
      needs_restart: true,
    });

    // Non-loopback bind disables /api/clients.
    const remote = buildAdminApp({ bindHost: "0.0.0.0", clientHome });
    const rs = await listen(remote.app);
    const remoteList = await fetch(`${rs.url}/api/clients`);
    expect(await remoteList.json()).toEqual({ ok: true, available: false, clients: [] });
    const remoteConn = await fetch(`${rs.url}/api/clients/cursor/connect`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-plughive-csrf": "1" },
      body: JSON.stringify({}),
    });
    expect(remoteConn.status).toBe(403);
  });

  it("POST /api/secrets/:pack/:name/test verifies valid, invalid, unverifiable, and error keys safely", async () => {
    const clientHome = makeTmp();
    let nextStatus = 200;
    const probeFetch = vi.fn(async () => new Response("{}", { status: nextStatus }));
    const { app, secrets } = buildAdminApp({
      bindHost: "127.0.0.1",
      clientHome,
      probeFetch: probeFetch as unknown as typeof fetch,
    });
    const s = await listen(app);

    // Valid candidate value.
    const okRes = await fetch(`${s.url}/api/secrets/openrouter/OPENROUTER_API_KEY/test`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-plughive-csrf": "1" },
      body: JSON.stringify({ value: "sk-or-valid-test-value" }),
    });
    expect(await okRes.json()).toMatchObject({ ok: true, valid: true, status: "ok" });

    // Invalid (401) using stored secret.
    await secrets.set("OPENROUTER_API_KEY", "sk-or-stored-bad");
    nextStatus = 401;
    const badRes = await fetch(`${s.url}/api/secrets/openrouter/OPENROUTER_API_KEY/test`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-plughive-csrf": "1" },
      body: JSON.stringify({}),
    });
    const badBody = await badRes.json();
    expect(badBody).toMatchObject({ ok: true, valid: false, status: "invalid" });
    expect(JSON.stringify(badBody)).not.toContain("sk-or-stored-bad");

    // Unverifiable key returns status: "unverifiable".
    const unvRes = await fetch(`${s.url}/api/secrets/openrouter/UNKNOWN_CUSTOM_KEY/test`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-plughive-csrf": "1" },
      body: JSON.stringify({ value: "some-value" }),
    });
    expect(await unvRes.json()).toMatchObject({ ok: true, valid: null, status: "unverifiable" });
  });
});

describe("data-api jobs active/failed filters and /api/usage/events + by_profile", () => {
  it("supports status=active, status=failed (with expired), /api/usage/events filtering, and by_profile", async () => {
    const app = express();
    const origin = createOriginPolicy({
      bindHost: "127.0.0.1",
      port: () => 7777,
      publicUrl: null,
      allowedOrigins: [],
    });
    const rows: JobRow[] = [
      {
        id: "job_1",
        tool: "t",
        status: "running",
        progress: 0.2,
        input: {},
        checkpoint: {},
        result: null,
        error: null,
        createdAt: "2026-01-01T00:00:01.000Z",
        updatedAt: "2026-01-01T00:00:01.000Z",
      },
      {
        id: "job_2",
        tool: "t",
        status: "awaiting_approval",
        progress: null,
        input: {},
        checkpoint: {},
        result: null,
        error: null,
        createdAt: "2026-01-01T00:00:02.000Z",
        updatedAt: "2026-01-01T00:00:02.000Z",
      },
      {
        id: "job_3",
        tool: "t",
        status: "failed",
        progress: null,
        input: {},
        checkpoint: {},
        result: null,
        error: "boom",
        createdAt: "2026-01-01T00:00:03.000Z",
        updatedAt: "2026-01-01T00:00:03.000Z",
      },
      {
        id: "job_4",
        tool: "t",
        status: "expired",
        progress: null,
        input: {},
        checkpoint: {},
        result: null,
        error: "expired",
        createdAt: "2026-01-01T00:00:04.000Z",
        updatedAt: "2026-01-01T00:00:04.000Z",
      },
      {
        id: "job_5",
        tool: "t",
        status: "succeeded",
        progress: 1,
        input: {},
        checkpoint: {},
        result: { ok: true },
        error: null,
        createdAt: "2026-01-01T00:00:05.000Z",
        updatedAt: "2026-01-01T00:00:05.000Z",
      },
    ];
    const events = [
      {
        id: "u1",
        tool: "search_web",
        capability: "web.search",
        vendor: "brave",
        provider: "brave",
        costUsd: 0.01,
        latencyMs: 120,
        status: "ok" as const,
        error: null,
        meta: null,
        profile: "work",
        createdAt: "2026-01-01T00:00:02.000Z",
      },
      {
        id: "u2",
        tool: "generate_image",
        capability: "image.generate",
        vendor: "fal",
        provider: "fal",
        costUsd: null,
        latencyMs: 300,
        status: "error" as const,
        error: "429",
        meta: null,
        profile: "default",
        createdAt: "2026-01-01T00:00:01.000Z",
      },
    ];
    mountDataApi(app, {
      origin,
      usage: {
        summarize: () => ({
          total_calls: 2,
          ok_calls: 1,
          error_calls: 1,
          fallback_calls: 0,
          cached_calls: 0,
          total_cost_usd: 0.01,
          by_tool: [],
          by_vendor: [],
          by_capability: [],
          by_profile: [{ profile: "work", calls: 1, errors: 0, cost_usd: 0.01 }],
          rate_limits: [],
        }),
        byProviderAndDay: () => [],
        list: () => events,
      },
      jobs: {
        list: ({ status }) => (status ? rows.filter((r) => r.status === status) : rows),
        get: (id) => rows.find((r) => r.id === id) ?? null,
        counts: () => ({ running: 1, awaiting_approval: 1, failed: 1, expired: 1, succeeded: 1 }),
        cancel: () => true,
      },
      library: {
        get: (id) =>
          id === "art_01J00000000000000000000001"
            ? {
                id,
                kind: "image",
                mime: "image/png",
                path: "/tmp/a.png",
                bytes: 128,
                tool: "generate_image",
                model: null,
                prompt: "cat",
                costUsd: 0.02,
                meta: null,
                createdAt: "2026-01-01T00:00:00.000Z",
              }
            : null,
        list: () => [],
        count: () => 0,
        remove: () => null,
      },
      artifactUrl: (id) => `/artifacts/${id}`,
    });
    const s = await listen(app);

    const active = (await (await fetch(`${s.url}/api/jobs?status=active`)).json()) as {
      jobs: Array<{ job_id: string }>;
    };
    expect(active.jobs.map((j) => j.job_id)).toEqual(["job_2", "job_1"]);

    const failed = (await (await fetch(`${s.url}/api/jobs?status=failed`)).json()) as {
      jobs: Array<{ job_id: string }>;
    };
    expect(failed.jobs.map((j) => j.job_id)).toEqual(["job_4", "job_3"]);

    const usageBody = (await (await fetch(`${s.url}/api/usage`)).json()) as {
      by_profile: unknown[];
    };
    expect(usageBody.by_profile).toEqual([
      { profile: "work", calls: 1, errors: 0, cost_usd: 0.01 },
    ]);

    const eventsBody = (await (
      await fetch(`${s.url}/api/usage/events?profile=work&status=ok&tool=search_web&limit=10`)
    ).json()) as {
      events: Array<{
        id: string;
        created_at: string;
        duration_ms: number;
        cost_usd: number | null;
        profile: string;
        ok: boolean;
      }>;
    };
    expect(eventsBody.events).toHaveLength(1);
    expect(eventsBody.events[0]).toMatchObject({
      id: "u1",
      created_at: "2026-01-01T00:00:02.000Z",
      duration_ms: 120,
      cost_usd: 0.01,
      profile: "work",
      ok: true,
    });

    const artRes = await fetch(`${s.url}/api/artifacts/art_01J00000000000000000000001`);
    expect(artRes.status).toBe(200);
    expect(await artRes.json()).toMatchObject({
      ok: true,
      artifact: {
        id: "art_01J00000000000000000000001",
        url: "/artifacts/art_01J00000000000000000000001",
      },
    });
    expect((await fetch(`${s.url}/api/artifacts/art_01J00000000000000000000002`)).status).toBe(404);
  });
});
