// tests/server-lifecycle.test.ts
//
// Daemon startup/shutdown hardening tests:
//   - exclusive daemon-home lockfile (contention, stale dead-PID recovery, symlink refusal, release)
//   - jobs.db WAL mode
//   - duplicate startDaemon() refusal before touching jobs.db / recoverStaleJobs()
//   - mid-boot failure cleanup (EADDRINUSE releases lock, closes DBs, detaches listeners)
//   - PLUGHIVE_*_FILE secrets loaded into local boot env without remaining in process.env
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { DAEMON_LOCK_FILE, acquireDaemonLock, startDaemon } from "../src/server.js";

const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "plughive-server-lifecycle-"));
  dirs.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("acquireDaemonLock", () => {
  it("prevents a second live daemon from acquiring the same home and releases cleanly", () => {
    const home = tempHome();
    const first = acquireDaemonLock(home);
    expect(existsSync(join(home, DAEMON_LOCK_FILE))).toBe(true);
    expect(() => acquireDaemonLock(home)).toThrow(/already running/);
    first.release();
    expect(existsSync(join(home, DAEMON_LOCK_FILE))).toBe(false);
    // Idempotent release and re-acquire after release.
    first.release();
    const second = acquireDaemonLock(home);
    second.release();
  });

  it("recovers a stale lock left behind by a dead PID", () => {
    const home = tempHome();
    const lockPath = join(home, DAEMON_LOCK_FILE);
    // PID 99999999 does not exist on POSIX/Windows.
    writeFileSync(lockPath, "99999999 1000 stale\n", { mode: 0o600 });
    const lock = acquireDaemonLock(home);
    expect(existsSync(lockPath)).toBe(true);
    lock.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("refuses a symlink planted at the lock path", () => {
    const home = tempHome();
    const target = join(home, "victim");
    writeFileSync(target, "keep");
    symlinkSync(target, join(home, DAEMON_LOCK_FILE));
    expect(() => acquireDaemonLock(home)).toThrow(/not a regular file/);
  });
});

describe("startDaemon lifecycle hardening", () => {
  function withEnv(vars: Record<string, string | undefined>): void {
    const saved = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries(vars)) {
      saved.set(k, process.env[k]);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    cleanups.push(() => {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
  }

  it("enables WAL on jobs.db, rejects duplicate launch without clobbering jobs, and keeps _FILE secrets out of process.env", async () => {
    const home = tempHome();
    const port = await freePort();
    const keyFile = join(home, "access-key.secret");
    const adminFile = join(home, "admin-token.secret");
    const accessKey = "ak-test-secret-file-value-123456";
    const adminToken = "adm-test-secret-file-value-123456";
    writeFileSync(keyFile, `${accessKey}\n`, { mode: 0o600 });
    writeFileSync(adminFile, `${adminToken}\n`, { mode: 0o600 });

    // Disable all packs via packs.json or empty config? Keeping default boot is fast enough with memory secrets.
    withEnv({
      PLUGHIVE_HOME: home,
      PLUGHIVE_ROOT: undefined,
      PLUGHIVE_PORT: String(port),
      PLUGHIVE_BIND_HOST: "127.0.0.1",
      PLUGHIVE_SECRETS: "memory",
      PLUGHIVE_TRIGGERS: "0",
      PLUGHIVE_ACCESS_KEY: undefined,
      PLUGHIVE_ADMIN_TOKEN: undefined,
      PLUGHIVE_ACCESS_KEY_FILE: keyFile,
      PLUGHIVE_ADMIN_TOKEN_FILE: adminFile,
    });

    const running = await startDaemon({ banner: false });
    cleanups.push(() => running.shutdown());

    // _FILE secret values must NOT be left in process.env (nor their _FILE pointers).
    expect(process.env.PLUGHIVE_ACCESS_KEY).toBeUndefined();
    expect(process.env.PLUGHIVE_ADMIN_TOKEN).toBeUndefined();
    expect(process.env.PLUGHIVE_ACCESS_KEY_FILE).toBeUndefined();
    expect(process.env.PLUGHIVE_ADMIN_TOKEN_FILE).toBeUndefined();

    // Admin token from _FILE works on /health.
    const healthRes = await fetch(`${running.baseUrl}/health`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean; auth_required?: boolean };
    expect(health.ok).toBe(true);
    expect(health.auth_required).toBe(true);

    // jobs.db is configured in WAL mode.
    const inspectDb = new Database(join(home, "jobs.db"), { readonly: true });
    try {
      const mode = inspectDb.pragma("journal_mode", { simple: true });
      expect(String(mode).toLowerCase()).toBe("wal");
    } finally {
      inspectDb.close();
    }

    // Plant a running job row, then attempt a duplicate startDaemon() on the same home.
    const writerDb = new Database(join(home, "jobs.db"));
    try {
      const now = new Date().toISOString();
      writerDb
        .prepare(
          `INSERT INTO jobs(id,tool,status,input_json,checkpoint_json,created_at,updated_at)
           VALUES ('job_live_1','demo','running','{}','{}',?,?)`,
        )
        .run(now, now);
    } finally {
      writerDb.close();
    }

    // Duplicate launch must fail on the exclusive lock BEFORE recoverStaleJobs() touches jobs.db.
    const otherPort = await freePort();
    withEnv({ PLUGHIVE_PORT: String(otherPort) });
    await expect(startDaemon({ banner: false })).rejects.toThrow(/already running/);

    const verifyDb = new Database(join(home, "jobs.db"), { readonly: true });
    try {
      const row = verifyDb
        .prepare("SELECT status, interrupted FROM jobs WHERE id = 'job_live_1'")
        .get() as { status: string; interrupted: number };
      expect(row).toEqual({ status: "running", interrupted: 0 });
    } finally {
      verifyDb.close();
    }

    await running.shutdown();
    expect(existsSync(join(home, DAEMON_LOCK_FILE))).toBe(false);
  }, 30_000);

  it("cleans up lock, DBs, and process listeners when server.listen fails with EADDRINUSE", async () => {
    const home = tempHome();
    // Occupy a port with a raw TCP server so startDaemon() fails mid-boot at server.listen().
    const blocker = createServer();
    const busyPort = await new Promise<number>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", () => {
        const addr = blocker.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });
    cleanups.push(() => new Promise<void>((r) => blocker.close(() => r())));

    withEnv({
      PLUGHIVE_HOME: home,
      PLUGHIVE_ROOT: undefined,
      PLUGHIVE_PORT: String(busyPort),
      PLUGHIVE_BIND_HOST: "127.0.0.1",
      PLUGHIVE_SECRETS: "memory",
      PLUGHIVE_TRIGGERS: "0",
      PLUGHIVE_ACCESS_KEY: undefined,
      PLUGHIVE_ADMIN_TOKEN: undefined,
    });

    const beforeSigint = process.listenerCount("SIGINT");
    const beforeUncaught = process.listenerCount("uncaughtException");

    await expect(startDaemon({ banner: false })).rejects.toThrow(/could not listen/);

    // Lock released and process listeners detached after mid-boot failure.
    expect(existsSync(join(home, DAEMON_LOCK_FILE))).toBe(false);
    expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
    expect(process.listenerCount("uncaughtException")).toBe(beforeUncaught);

    // Subsequent start on a free port succeeds cleanly.
    const nextPort = await freePort();
    withEnv({ PLUGHIVE_PORT: String(nextPort) });
    const recovered = await startDaemon({ banner: false });
    cleanups.push(() => recovered.shutdown());
    expect(recovered.port).toBe(nextPort);
    await recovered.shutdown();
    expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
    expect(process.listenerCount("uncaughtException")).toBe(beforeUncaught);
  }, 30_000);
});
