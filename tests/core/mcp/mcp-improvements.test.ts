import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { RecentAgents } from "../../../src/core/mcp/agents.js";
import { searchTools } from "../../../src/core/mcp/meta.js";
import {
  getPrompt,
  listPrompts,
  listSkillResources,
  parseSkillUri,
  readSkillResource,
  skillUriOf,
} from "../../../src/core/mcp/resources.js";
import { createScopeBuilder } from "../../../src/core/mcp/scope-for.js";
import { buildMcpServer, missingSecretHelp } from "../../../src/core/mcp/server.js";
import { taskState } from "../../../src/core/mcp/tasks.js";
import { CapabilityError, PackPermissionError, SpawnError } from "../../../src/core/pack-api.js";
import {
  DEFAULT_PINNED_TOOLS,
  ProfileSchema,
  defaultProfile,
  resolveExposure,
} from "../../../src/core/profiles.js";
import {
  type RegisteredTool,
  ToolRegistry,
  toolInputJsonSchema,
} from "../../../src/core/tools/registry.js";
import type { Job } from "../../../src/types.js";

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "plughive-mcp-imp-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function tool(name: string, extra: Partial<RegisteredTool> = {}): RegisteredTool {
  const input = z.object({});
  return {
    name,
    packId: extra.packId ?? "demo",
    origin: extra.origin ?? "native",
    description: extra.description ?? `${name} tool`,
    inputSchema: extra.inputSchema ?? toolInputJsonSchema(input),
    tags: extra.tags ?? [],
    requiresSecrets: extra.requiresSecrets ?? [],
    longRunning: extra.longRunning ?? false,
    input,
    run: extra.run ?? (async () => ({ ok: true })),
    ...(extra.capability ? { capability: extra.capability } : {}),
    ...(extra.annotations ? { annotations: extra.annotations } : {}),
  };
}

describe("MCP protocol, discovery, skills & onboarding fixes", () => {
  it("missingSecretHelp deep-links directly to /packs?pack=<id>&key=1", () => {
    const help = missingSecretHelp(
      {
        code: "MISSING_SECRET",
        message: "missing",
        retryable: false,
        pack: "openrouter",
        secret: "OPENROUTER_API_KEY",
      },
      "http://127.0.0.1:7777",
    );
    expect(help).toContain("http://127.0.0.1:7777/packs?pack=openrouter&key=1");
  });

  it("taskState maps awaiting_approval to input_required with its progress message", () => {
    const job: Job = {
      id: "job_1",
      tool: "core.tool_call",
      status: "awaiting_approval",
      progress: 0.5,
      input: {},
      checkpoint: { progress_message: "waiting for spend approval" },
      result: null,
      error: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:05.000Z",
    };
    const state = taskState(job);
    expect(state.status).toBe("input_required");
    expect(state.statusMessage).toBe("50% waiting for spend approval");
  });

  it("searchTools filters stopwords, indexes providers, expands synonyms, demotes deprecated, and prefers non-destructive on ties", () => {
    const catalog = [
      tool("md_to_pdf", { packId: "pdf", description: "Convert markdown to PDF." }),
      tool("generate_speech", {
        packId: "media",
        capability: "audio.speech",
        description: "Convert text to spoken speech audio.",
        tags: ["audio"],
      }),
      tool("parse_document", {
        packId: "media",
        capability: "document.parse",
        description: "Parse and extract text from a PDF or image document.",
        tags: ["document"],
      }),
      tool("generate_image", {
        packId: "media",
        capability: "image.generate",
        description: "Generate an image from a text prompt.",
      }),
      tool("get_media_transcript", {
        packId: "media",
        capability: "media.transcript",
        description: "Fetch transcript for a video or podcast URL.",
      }),
      tool("search_web", {
        packId: "media",
        capability: "web.search",
        description: "Search the web.",
      }),
      tool("ayrshare_delete_post", {
        packId: "social",
        description: "Delete a social post.",
        annotations: { destructiveHint: true },
      }),
      tool("ayrshare_post", {
        packId: "social",
        description: "Publish a social post.",
        annotations: { destructiveHint: false },
      }),
      tool("apollo_search_people", {
        packId: "growth",
        description: "Search people in Apollo.",
        tags: ["deprecated"],
      }),
      tool("find_people", {
        packId: "growth",
        description: "Search people in Apollo and enrichment providers.",
      }),
      tool("recall", { packId: "memory", description: "Recall saved memories." }),
      tool("vapi_create_call", { packId: "phone", description: "Place an outbound phone call." }),
      tool("pexels_search", { packId: "stock", description: "Search stock photos." }),
      tool("alphavantage_quote", {
        packId: "finance-data",
        description: "Get live stock market price quote.",
      }),
    ];
    const capabilityProviders = new Map<string, readonly string[]>([
      ["document.parse", ["mistral", "local"]],
      ["media.transcript", ["supadata"]],
      ["web.search", ["brave", "exa", "tavily"]],
    ]);

    // Stopword "to" does not let md_to_pdf beat generate_speech.
    expect(searchTools(catalog, "text to speech", 3).hits[0]?.name).toBe("generate_speech");
    // Synonym "tts" finds generate_speech.
    expect(searchTools(catalog, "audio tts", 3).hits[0]?.name).toBe("generate_speech");
    // Synonym "ocr" ranks parse_document above image generators.
    expect(searchTools(catalog, "ocr image", 3).hits[0]?.name).toBe("parse_document");
    // Provider names indexed onto capability router tools.
    expect(searchTools(catalog, "mistral", 3, { capabilityProviders }).hits[0]?.name).toBe(
      "parse_document",
    );
    expect(searchTools(catalog, "supadata", 3, { capabilityProviders }).hits[0]?.name).toBe(
      "get_media_transcript",
    );
    expect(searchTools(catalog, "brave", 3, { capabilityProviders }).hits[0]?.name).toBe(
      "search_web",
    );
    // Synonym "twitter" + non-destructive tie-break puts ayrshare_post ahead of ayrshare_delete_post.
    expect(searchTools(catalog, "post tweet", 3).hits[0]?.name).toBe("ayrshare_post");
    expect(searchTools(catalog, "twitter", 3).hits[0]?.name).toBe("ayrshare_post");
    // Deprecated alias demoted below active tool.
    expect(searchTools(catalog, "apollo search people", 3).hits[0]?.name).toBe("find_people");
    // Stopword "a" does not pollute phone call query; vapi_create_call ranks #1.
    expect(searchTools(catalog, "make a phone call", 3).hits[0]?.name).toBe("vapi_create_call");
    // Finance synonym boosts alphavantage_quote over stock photos.
    expect(searchTools(catalog, "stock price", 3).hits[0]?.name).toBe("alphavantage_quote");
  });

  it("exposes active pack SKILL.md guides as MCP resources and links them in describe_tool", async () => {
    const dir = makeTmp();
    const skillPath = join(dir, "SKILL.md");
    writeFileSync(skillPath, "# Media Skill\nUse generate_image with clean prompts.");
    const skills = [{ pack: "media", name: "media", path: skillPath }];
    expect(parseSkillUri(skillUriOf("media", "media"))).toEqual({ pack: "media", name: "media" });
    expect(parseSkillUri("skill://../etc/passwd")).toBeNull();
    expect(listSkillResources(skills)).toHaveLength(1);
    const read = await readSkillResource(skills, "skill://media/media");
    expect(read.contents[0]?.text).toContain("Use generate_image");

    const registry = new ToolRegistry();
    registry.registerPack("media", [tool("generate_image", { packId: "media" })]);
    registry.registerPack("system", [tool("setup_plan", { packId: "system" })]);
    const server = buildMcpServer(
      {
        registry,
        skills: () => skills,
      },
      "modern",
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const listed = await client.listResources();
      expect(listed.resources.some((r) => r.uri === "skill://media/media")).toBe(true);
      const templates = await client.listResourceTemplates();
      expect(
        templates.resourceTemplates.some((t) => t.uriTemplate === "skill://{pack}/{name}"),
      ).toBe(true);
      const content = await client.readResource({ uri: "skill://media/media" });
      expect((content.contents[0] as { text?: string }).text).toContain("# Media Skill");

      const desc = await client.callTool({
        name: "describe_tool",
        arguments: { name: "generate_image" },
      });
      const parsed = JSON.parse((desc.content[0] as { text: string }).text);
      expect(parsed.result.tools[0].skills).toEqual([
        { name: "media", uri: "skill://media/media" },
      ]);

      // Built-in onboarding prompts are listed and return actionable setup_plan instructions.
      const prompts = await client.listPrompts();
      expect(prompts.prompts.map((p) => p.name)).toContain("get_started");
      expect(prompts.prompts.map((p) => p.name)).toContain("setup_goal");
      const started = await client.getPrompt({ name: "get_started", arguments: {} });
      expect((started.messages[0]?.content as { text: string }).text).toContain("setup_plan");
      const goalPrompt = await client.getPrompt({
        name: "setup_goal",
        arguments: { goal: "transcribe podcasts" },
      });
      expect((goalPrompt.messages[0]?.content as { text: string }).text).toContain(
        "transcribe podcasts",
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("get_started and setup_goal prompts validate arguments and follow profile exposure", () => {
    const withSetup = { exposed: [tool("setup_plan", { packId: "system" })] };
    expect(listPrompts(withSetup).prompts.map((p) => p.name)).toEqual([
      "get_started",
      "setup_goal",
    ]);
    expect(() => getPrompt(withSetup, "setup_goal", {})).toThrow(/goal/);
    expect(() => getPrompt(withSetup, "get_started", { bogus: "1" })).toThrow(/unknown argument/);

    const withoutSetup = { exposed: [tool("echo")] };
    expect(listPrompts(withoutSetup).prompts).toEqual([]);
    expect(() => getPrompt(withoutSetup, "get_started", {})).toThrow(/unknown prompt/);
  });

  it("ToolRegistry preserves CapabilityError, SpawnError, and PackPermissionError and caches mounted schemas", async () => {
    const registry = new ToolRegistry();
    registry.registerPack("p", [
      tool("rate_limited", {
        run: async () => {
          throw new CapabilityError("slow down", {
            code: "RATE_LIMITED",
            retryable: true,
            retryAfterMs: 3000,
          });
        },
      }),
      tool("may_charge", {
        run: async () => {
          throw new CapabilityError("timeout after post", {
            code: "UPSTREAM_TIMEOUT",
            mayHaveCharged: true,
          });
        },
      }),
      tool("missing_bin", {
        run: async () => {
          throw new SpawnError("not_installed", "ffmpeg is not installed");
        },
      }),
      tool("denied_perm", {
        run: async () => {
          throw new PackPermissionError("p", "network not declared", "not_declared");
        },
      }),
    ]);

    expect(await registry.call("rate_limited", {})).toEqual({
      ok: false,
      error: {
        code: "RATE_LIMITED",
        message: "slow down",
        retryable: true,
        retryAfterMs: 3000,
      },
    });
    expect(await registry.call("may_charge", {})).toEqual({
      ok: false,
      error: {
        code: "UPSTREAM_TIMEOUT",
        message: "timeout after post",
        retryable: false,
        mayHaveCharged: true,
      },
    });
    expect(await registry.call("missing_bin", {})).toEqual({
      ok: false,
      error: {
        code: "SPAWN_NOT_INSTALLED",
        spawnCode: "not_installed",
        message: "ffmpeg is not installed",
        retryable: false,
      },
    });
    expect(await registry.call("denied_perm", {})).toEqual({
      ok: false,
      error: {
        code: "PACK_PERMISSION_DENIED",
        pack: "p",
        reason: "not_declared",
        message: 'Pack "p": network not declared',
        retryable: false,
      },
    });

    // Mounted schema is sanitized once and cached by tool reference.
    const mountedObj = {
      qualifiedName: "up__search",
      mountId: "user/up",
      prefix: "up",
      upstreamName: "search",
      description: "Search",
      inputSchema: { type: "object", properties: { q: { type: "string" } }, "x-vendor": "drop" },
    };
    registry.attachMounts({
      list: () => [mountedObj],
      call: async () => ({}),
      version: () => 1,
    });
    const first = registry.get("up__search")?.inputSchema;
    const second = registry.get("up__search")?.inputSchema;
    expect(first).toBe(second);
    expect(first).not.toHaveProperty("x-vendor");
  });

  it("profiles: setup_plan is pinned by default, dynamic pinning prefers ready tools, resolveExposure memoizes, and scope-for avoids JSON.stringify", () => {
    expect(DEFAULT_PINNED_TOOLS).toContain("setup_plan");

    const registry = new ToolRegistry();
    registry.registerPack("core", [
      tool("setup_plan", { packId: "system" }),
      tool("search_web", { packId: "media" }),
      tool("generate_video", { packId: "media", requiresSecrets: ["FAL_KEY"] }),
      tool("list_artifacts", { packId: "core" }),
      tool("get_job_status", { packId: "core" }),
    ]);

    const profile = ProfileSchema.parse({ ...defaultProfile(), mode: "search" });
    // Memoized by (profileRef, registry.version(), jobs).
    const e1 = resolveExposure(profile, registry, { jobs: false });
    const e2 = resolveExposure(profile, registry, { jobs: false });
    expect(e1).toBe(e2);
    // Different jobs flag returns distinct exposure.
    const eJobs = resolveExposure(profile, registry, { jobs: true });
    expect(eJobs).not.toBe(e1);
    // Mutating registry invalidates memoization.
    registry.registerPack("extra", [tool("remember", { packId: "memory" })]);
    const e3 = resolveExposure(profile, registry, { jobs: false });
    expect(e3).not.toBe(e1);

    // Dynamic pinning prefers ready everyday tools over unconfigured ones.
    const dynamic = resolveExposure(profile, registry, {
      isToolReady: (t) =>
        t.name === "setup_plan" || t.name === "search_web" || t.name === "remember",
    });
    const listedNames = dynamic.tools.map((t) => t.name);
    expect(listedNames.indexOf("search_web")).toBeLessThan(listedNames.indexOf("generate_video"));
    expect(listedNames).toContain("setup_plan");

    // Lightweight scope-for allows() does not run JSON.stringify.
    const stringifySpy = vi.spyOn(JSON, "stringify");
    const scopeFor = createScopeBuilder({ registry, profile: () => profile });
    const scope = scopeFor("default");
    expect(scope.allows?.("search_web")).toBe(true);
    expect(scope.allows?.("nonexistent")).toBe(false);
    expect(stringifySpy).not.toHaveBeenCalled();
    stringifySpy.mockRestore();
  });

  it("RecentAgents emits onChange for new, updated, and re-initialized agents", () => {
    const agents = new RecentAgents(() => 1000);
    const events: string[][] = [];
    const off = agents.onChange((list) => events.push(list.map((a) => `${a.name}@${a.version}`)));

    agents.note(
      { method: "initialize", params: { clientInfo: { name: "cursor", version: "1.0" } } },
      "default",
    );
    // Repeated tool call with same version should not spam onChange.
    agents.note(
      {
        method: "tools/call",
        params: {
          _meta: { "io.modelcontextprotocol/clientInfo": { name: "cursor", version: "1.0" } },
        },
      },
      "default",
    );
    // New client triggers onChange.
    agents.note(
      { method: "initialize", params: { clientInfo: { name: "claude-code", version: "2.1" } } },
      "default",
    );
    expect(events).toEqual([["cursor@1.0"], ["claude-code@2.1", "cursor@1.0"]]);
    off();
    agents.note(
      { method: "initialize", params: { clientInfo: { name: "zed", version: "0.5" } } },
      "default",
    );
    expect(events).toHaveLength(2);
  });
});
