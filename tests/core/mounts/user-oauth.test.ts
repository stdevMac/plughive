import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MountManager } from "../../../src/core/mounts/manager.js";
import type { MountOAuth, OAuthMount } from "../../../src/core/mounts/oauth.js";
import {
  UserMountSchema,
  UserMountStore,
  plainHttpSecretProblem,
} from "../../../src/core/mounts/user-mounts.js";
import { PackMounts } from "../../../src/core/packs/mounts.js";
import { ApprovalStore } from "../../../src/core/policy/approvals.js";
import { PolicyGate } from "../../../src/core/policy/gate.js";
import { createSecretStore } from "../../../src/core/secrets/index.js";
import { approvalReason, mountTools } from "../../../src/core/tools/builtin/mounts.js";

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "plughive-user-oauth-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

describe("user-added remote OAuth mounts & enable_mount approval details", () => {
  it("UserMountSchema allows auth: oauth on https (and loopback http) and rejects stdio / plain remote http", () => {
    const parsed = UserMountSchema.parse({
      id: "figma",
      prefix: "figma",
      transport: "http",
      url: "https://mcp.figma.com/mcp",
      auth: "oauth",
      oauth: { scope: "files:read", clientId: "client_123" },
    });
    expect(parsed.auth).toBe("oauth");
    expect(parsed.oauth).toEqual({ scope: "files:read", clientId: "client_123" });
    expect(plainHttpSecretProblem(parsed)).toBeNull();

    // Plain http to non-loopback is rejected for OAuth mounts.
    const plainRemote = UserMountSchema.parse({
      id: "remote",
      prefix: "remote",
      transport: "http",
      url: "http://mcp.example.com/mcp",
      auth: "oauth",
    });
    expect(plainHttpSecretProblem(plainRemote)?.message).toMatch(
      /OAuth mount signs in over plain http/,
    );

    // Plain http to loopback is allowed.
    const plainLocal = UserMountSchema.parse({
      id: "localoauth",
      prefix: "localoauth",
      transport: "http",
      url: "http://127.0.0.1:9000/mcp",
      auth: "oauth",
    });
    expect(plainHttpSecretProblem(plainLocal)).toBeNull();

    // Stdio cannot use OAuth.
    expect(
      UserMountSchema.safeParse({
        id: "bad",
        prefix: "bad",
        transport: "stdio",
        command: "npx",
        auth: "oauth",
      }).success,
    ).toBe(false);
  });

  it("MountManager supports OAuth status, start, finish, signOut, and resolvedMounts for user OAuth mounts", async () => {
    const home = makeTmp();
    const user = new UserMountStore(home);
    user.add({
      id: "figma",
      name: "Figma",
      prefix: "figma",
      transport: "http",
      url: "https://mcp.figma.com/mcp",
      auth: "oauth",
      enabled: false,
    });
    const secrets = createSecretStore({ home, env: {}, backend: "memory" });
    const connections = new PackMounts({ logger: { info() {}, warn() {} } });
    vi.spyOn(connections, "sync").mockResolvedValue(undefined);
    vi.spyOn(connections, "reset").mockResolvedValue(undefined);

    const signedInSet = new Set<string>();
    const startedMounts: OAuthMount[] = [];
    const fakeOAuth = {
      signedIn: async (m: OAuthMount) => signedInSet.has(m.id),
      pendingFor: () => false,
      start: async (m: OAuthMount) => {
        startedMounts.push(m);
        return { authorizationUrl: `https://auth.example.com/authorize?mount=${m.id}` };
      },
      finish: async () => {
        signedInSet.add("user/figma");
        return { ok: true as const, mountId: "user/figma" };
      },
      signOut: async (m: OAuthMount) => {
        signedInSet.delete(m.id);
      },
    } as unknown as MountOAuth;

    const manager = new MountManager({
      loader: {
        listMounts: async () => [],
        setMountEnabled: async () => {},
        resolvedMounts: async () => [],
      },
      user,
      connections,
      secrets,
      logger: { warn() {} },
      oauth: fakeOAuth,
    });

    const before = (await manager.listMounts()).find((m) => m.id === "user/figma");
    expect(before).toMatchObject({
      auth: "oauth",
      source: "user",
      enabled: false,
      oauth: { signedIn: false, pending: false },
    });

    const authUrl = await manager.oauthStart("user/figma");
    expect(authUrl).toContain("mount=user/figma");
    expect(startedMounts[0]).toMatchObject({
      id: "user/figma",
      pack: "user",
      url: "https://mcp.figma.com/mcp",
    });

    const finish = await manager.oauthFinish(new URLSearchParams("code=abc&state=xyz"));
    expect(finish).toEqual({ ok: true, mountId: "user/figma" });

    // oauthFinish switches the user mount on in mounts.json!
    const after = (await manager.listMounts()).find((m) => m.id === "user/figma");
    expect(after).toMatchObject({
      enabled: true,
      oauth: { signedIn: true, pending: false },
    });

    // resolvedMounts emits oauth: true for the user OAuth mount.
    const resolved = await manager.resolvedMounts();
    expect(resolved).toEqual([
      expect.objectContaining({
        id: "user/figma",
        pack: "user",
        url: "https://mcp.figma.com/mcp",
        oauth: true,
      }),
    ]);

    await manager.oauthSignOut("user/figma");
    const signedOut = (await manager.listMounts()).find((m) => m.id === "user/figma");
    expect(signedOut?.oauth?.signedIn).toBe(false);
  });

  it("enable_mount includes full command, args, and env secret references in approval reason and fingerprint", async () => {
    const home = makeTmp();
    const user = new UserMountStore(home);
    user.add({
      id: "files",
      name: "Files",
      prefix: "fs",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp/work"],
      env: { API_KEY: "${secret:FILES_KEY}" },
      enabled: false,
    });
    const db = new Database(":memory:");
    const approvals = new ApprovalStore({ db });
    const gate = new PolicyGate({
      home,
      approvals,
      spend: { spent: () => 0 },
      baseUrl: "http://127.0.0.1:7777",
    });
    const secrets = createSecretStore({ home, env: {}, backend: "memory" });
    const connections = new PackMounts({ logger: { info() {}, warn() {} } });
    vi.spyOn(connections, "sync").mockResolvedValue(undefined);
    const mounts = new MountManager({
      loader: {
        listMounts: async () => [],
        setMountEnabled: async () => {},
        resolvedMounts: async () => [],
      },
      user,
      connections,
      secrets,
      logger: { warn() {} },
    });

    const tools = mountTools({ mounts, gate, secrets });
    const enable = tools.find((t) => t.name === "enable_mount")!;
    const first = (await enable.run({ id: "user/files" }, {})) as Record<string, unknown>;
    expect(first.status).toBe("approval_required");
    expect(first.reason).toContain("npx -y @modelcontextprotocol/server-filesystem /tmp/work");
    expect(first.reason).toContain("env API_KEY=${secret:FILES_KEY}");

    // Approve, then mutate args on disk: fingerprint must NOT match the old approval!
    approvals.decide(first.approval_id as string, "approved", "dashboard", 60_000);
    user.remove("files");
    user.add({
      id: "files",
      name: "Files",
      prefix: "fs",
      transport: "stdio",
      command: "npx",
      args: ["-y", "different-package"],
      env: { API_KEY: "${secret:FILES_KEY}" },
      enabled: false,
    });
    const second = (await enable.run({ id: "user/files" }, {})) as Record<string, unknown>;
    expect(second.status).toBe("approval_required");
    expect(second.reason).toContain("different-package");

    // approvalReason for add_mount with auth: oauth mentions oauth.
    const oauthReason = approvalReason(
      UserMountSchema.parse({
        id: "notion",
        prefix: "notion",
        transport: "http",
        url: "https://mcp.notion.com/mcp",
        auth: "oauth",
      }),
    );
    expect(oauthReason).toContain("auth oauth");
    db.close();
  });
});
