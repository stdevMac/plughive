import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ARTIFACT_KINDS,
  CAPABILITY_NAMES,
  CAPABILITY_SCHEMAS,
  FETCH_DEFAULT_TIMEOUT_MS,
  PackPermissionError,
  UnsafePathError,
  openInside,
  packApi,
  readFileCapped,
  resolveInside,
} from "../../../src/core/pack-api.js";
import { type PackHost, createPackContext } from "../../../src/core/packs/context.js";
import { PackLoader } from "../../../src/core/packs/loader.js";
import { isBundledOnlySecretName, parseManifest } from "../../../src/core/packs/manifest.js";
import { PackMounts } from "../../../src/core/packs/mounts.js";
import { createTestContext } from "../../../src/core/packs/testing.js";
import { createSecretStore } from "../../../src/core/secrets/index.js";
import { ToolRegistry } from "../../../src/core/tools/registry.js";

const tempDirs: string[] = [];
function makeTmp(prefix = "plughive-sdk-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("Pack SDK & manifest fixes", () => {
  it("exposes full parity surface on frozen packApi", () => {
    expect(Object.isFrozen(packApi)).toBe(true);
    expect(packApi.openInside).toBe(openInside);
    expect(packApi.readFileCapped).toBe(readFileCapped);
    expect(packApi.resolveInside).toBe(resolveInside);
    expect(packApi.UnsafePathError).toBe(UnsafePathError);
    expect(packApi.PackPermissionError).toBe(PackPermissionError);
    expect(packApi.ARTIFACT_KINDS).toBe(ARTIFACT_KINDS);
    expect(packApi.CAPABILITY_NAMES).toBe(CAPABILITY_NAMES);
    expect(packApi.CAPABILITY_SCHEMAS).toBe(CAPABILITY_SCHEMAS);
    expect(packApi.FETCH_DEFAULT_TIMEOUT_MS).toBe(FETCH_DEFAULT_TIMEOUT_MS);
  });

  it("dynamically protects bundled pack secrets against user-pack squatting", () => {
    for (const secret of [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "X402_PRIVATE_KEY",
      "TELEGRAM_BOT_TOKEN",
      "RESEND_API_KEY",
      "SHARE_S3_SECRET_ACCESS_KEY",
      "E2B_API_KEY",
      "FIRECRAWL_API_KEY",
      "EXA_API_KEY",
    ]) {
      expect(isBundledOnlySecretName(secret)).toBe(true);
    }
    expect(isBundledOnlySecretName("MY_CUSTOM_USER_PACK_KEY")).toBe(false);
  });

  it("createTestContext seeds options.secrets into the memory store so user packs can read them", async () => {
    const t = createTestContext({
      source: "user",
      grants: ["CUSTOM_API_KEY"],
      secrets: { CUSTOM_API_KEY: "super-secret-user-key-999" },
      manifest: {
        apiVersion: 1,
        id: "user-demo",
        name: "User Demo",
        version: "1.0.0",
        secrets: [
          { name: "CUSTOM_API_KEY", required: true },
          { name: "OPTIONAL_KEY", required: false },
        ],
        permissions: {},
      },
    });
    try {
      expect(await t.ctx.secrets.get("CUSTOM_API_KEY")).toBe("super-secret-user-key-999");
      expect(await t.ctx.secrets.getOptional("CUSTOM_API_KEY")).toBe("super-secret-user-key-999");
      // Ungranted optional secret returns null from getOptional, instead of throwing.
      expect(await t.ctx.secrets.getOptional("OPTIONAL_KEY")).toBeNull();
      // Undeclared secret still throws PackPermissionError.
      await expect(t.ctx.secrets.getOptional("UNDECLARED_KEY")).rejects.toBeInstanceOf(
        PackPermissionError,
      );
      // Seeded secret is registered with the redactor.
      t.ctx.logger.info("leaked super-secret-user-key-999");
      expect(t.logs[0]?.msg).toBe("leaked [redacted]");
    } finally {
      await t.dispose();
    }
  });
});

describe("PackContext fixes", () => {
  it("does not double-record usage when ctx.llm.chat routes via chat capability", async () => {
    const home = makeTmp();
    const store = createSecretStore({ home, env: {}, backend: "memory" });
    const records: unknown[] = [];
    const host: PackHost = {
      store,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      usage: { record: (r) => records.push(r) },
      capabilities: {
        has: (cap) => cap === "chat",
        run: async () => ({ text: "routed answer", model: "gpt-4o-mini", cost_usd: 0.05 }),
        list: async () => [],
      },
      llm: async () => ({ text: "fallback answer", model: "legacy", costUsd: 0.1 }),
    };
    const manifest = parseManifest({
      apiVersion: 1,
      id: "demo",
      name: "Demo",
      version: "1.0.0",
      permissions: { llm: true },
    });
    const scoped = createPackContext({ manifest, dataDir: join(home, "data"), settings: {}, host });
    const routedRes = await scoped.base.llm.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(routedRes).toEqual({ text: "routed answer", model: "gpt-4o-mini", costUsd: 0.05 });
    // Routed capability already records in CapabilityRouter: context.ts must NOT double-record.
    expect(records).toHaveLength(0);

    // Fallback when capability is absent: host.llm records once.
    host.capabilities = { has: () => false, run: async () => ({}), list: async () => [] };
    const fallbackRes = await scoped.base.llm.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(fallbackRes.text).toBe("fallback answer");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ tool: "llm.chat", costUsd: 0.1, status: "ok" });
    await scoped.dispose();
  });

  it("ctx.fetch supports ignoreAbort for bounded cleanup requests after call abort", async () => {
    const seenSignals: AbortSignal[] = [];
    const t = createTestContext({
      manifest: {
        apiVersion: 1,
        id: "cleanup-demo",
        name: "Cleanup Demo",
        version: "1.0.0",
        permissions: { network: ["api.example.com"] },
      },
      fetch: async (_input, init) => {
        if (init?.signal) seenSignals.push(init.signal);
        if (init?.signal?.aborted) throw new Error("aborted");
        return new Response("cancelled", { status: 200 });
      },
    });
    try {
      const controller = new AbortController();
      const toolCtx = t.forTool("run_job", { signal: controller.signal });
      controller.abort();

      // Normal fetch fails when call signal is aborted.
      await expect(toolCtx.fetch("https://api.example.com/cancel")).rejects.toThrow(/aborted/);
      // Cleanup fetch with ignoreAbort succeeds even though call signal is aborted.
      const res = await toolCtx.fetch("https://api.example.com/cancel", {
        method: "DELETE",
        ignoreAbort: true,
        timeoutMs: 5000,
      });
      expect(res.status).toBe(200);
      expect(seenSignals[1]?.aborted).toBe(false);
    } finally {
      await t.dispose();
    }
  });
});

describe("PackLoader fixes", () => {
  function writeTinyPack(dir: string, id: string, delayMs = 0): void {
    const p = join(dir, id);
    mkdirSync(p, { recursive: true });
    writeFileSync(
      join(p, "pack.json"),
      JSON.stringify({
        apiVersion: 1,
        id,
        name: id,
        version: "1.0.0",
        entry: "index.mjs",
        secrets: [{ name: `${id.toUpperCase()}_KEY`, required: false }],
        permissions: {},
      }),
    );
    writeFileSync(
      join(p, "index.mjs"),
      `export default (api) => api.definePack({
        async setup() {
          ${delayMs > 0 ? `await new Promise((r) => setTimeout(r, ${delayMs}));` : ""}
          return {};
        },
        tools: [
          api.defineTool({
            name: "${id}_tool",
            description: "Tool for ${id}",
            input: api.z.object({}),
            run: async () => "${id}",
          }),
        ],
      });`,
    );
  }

  it("packSummaries() is sync and does not call secret store; enable/disable/reload invoke onMountsChanged", async () => {
    const home = makeTmp();
    const builtinDir = join(home, "builtin");
    mkdirSync(builtinDir, { recursive: true });
    writeTinyPack(builtinDir, "alpha");
    writeTinyPack(builtinDir, "beta");

    const store = createSecretStore({ home, env: {}, backend: "memory" });
    const hasSpy = vi.spyOn(store, "has");
    const onMountsChanged = vi.fn();
    const registry = new ToolRegistry();
    const loader = new PackLoader({
      home,
      builtinDir,
      registry,
      onMountsChanged,
      host: {
        store,
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      },
    });
    await loader.loadAll();
    hasSpy.mockClear();

    const summaries = loader.packSummaries();
    expect(summaries).toEqual([
      { id: "alpha", state: "loaded", enabled: true, error: null, tools: 1, providers: 0 },
      { id: "beta", state: "loaded", enabled: true, error: null, tools: 1, providers: 0 },
    ]);
    // Zero secret store probes!
    expect(hasSpy).not.toHaveBeenCalled();

    await loader.disable("alpha");
    await loader.enable("alpha");
    await loader.reload("alpha");
    expect(onMountsChanged).toHaveBeenCalledTimes(3);
    await loader.close();
  });

  it("prepares packs concurrently during loadAll while registering in deterministic sorted order", async () => {
    const home = makeTmp();
    const builtinDir = join(home, "builtin");
    mkdirSync(builtinDir, { recursive: true });
    // First alphabetically takes longer than later ones; registration order must still be a, b, c.
    writeTinyPack(builtinDir, "packa", 80);
    writeTinyPack(builtinDir, "packb", 10);
    writeTinyPack(builtinDir, "packc", 10);

    const store = createSecretStore({ home, env: {}, backend: "memory" });
    const registry = new ToolRegistry();
    const loader = new PackLoader({
      home,
      builtinDir,
      registry,
      host: {
        store,
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      },
    });
    await loader.loadAll();
    expect(registry.list().map((t) => t.name)).toEqual(["packa_tool", "packb_tool", "packc_tool"]);
    await loader.close();
  });
});

describe("PackMounts signal forwarding", () => {
  it("forwards AbortSignal through ToolRegistry to MountedToolSource.call", async () => {
    const registry = new ToolRegistry();
    const receivedSignals: (AbortSignal | undefined)[] = [];
    registry.attachMounts({
      list: () => [
        {
          qualifiedName: "up__ping",
          mountId: "user/up",
          prefix: "up",
          upstreamName: "ping",
          description: "Ping",
        },
      ],
      call: async (_mountId, _name, _args, opts) => {
        receivedSignals.push(opts?.signal);
        return { pong: true };
      },
    });
    const controller = new AbortController();
    const res = await registry.call("up__ping", {}, { signal: controller.signal });
    expect(res).toEqual({ ok: true, result: { pong: true } });
    expect(receivedSignals).toEqual([controller.signal]);
  });

  it("PackMounts exposes a monotonic version counter", () => {
    const mounts = new PackMounts({ logger: { info() {}, warn() {} } });
    expect(typeof mounts.version()).toBe("number");
    expect(mounts.version()).toBe(0);
  });
});
