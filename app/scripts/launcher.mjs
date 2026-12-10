// Payload entry point used by the menu-bar app (copied to app/launcher.mjs).
//
// Orphan guard: the app spawns node with a stdin pipe it never writes to and
// never closes while it is alive. When the app goes away for ANY reason
// (normal quit, crash, SIGKILL, force quit) the kernel closes the write end,
// stdin reaches EOF and the daemon runs its graceful shutdown() directly
// (avoiding process.kill(pid, "SIGTERM"), which invokes TerminateProcess on
// Windows and skips cleanup). A ppid poll is a second, independent guard.
const parent = process.ppid;
let stopping = false;
let running = null;

function runShutdown() {
  if (!running) return;
  const target = running;
  running = null;
  void target
    .shutdown()
    .catch((err) => {
      console.error(
        `[launcher] shutdown error: ${err instanceof Error ? err.message : String(err)}`,
      );
    })
    .finally(() => process.exit(0));
}

function stop(why) {
  if (stopping) return;
  stopping = true;
  console.error(`[launcher] ${why}; shutting down`);
  setTimeout(() => process.exit(0), 5000).unref();
  runShutdown();
}
if (process.env.PLUGHIVE_PARENT_WATCH === "1") {
  process.stdin.on("end", () => stop("parent pipe closed"));
  process.stdin.on("error", () => stop("parent pipe error"));
  process.stdin.resume();
  setInterval(() => {
    if (process.ppid !== parent) stop(`parent ${parent} gone`);
  }, 2000).unref();
}
// Keep V8's compiled code on disk, in a private per-user directory, so every
// start after the first reads the daemon's modules from the cache instead of
// compiling them again (a few percent of startup CPU; docs/performance.md). It
// must be on before the daemon's modules load; compile-cache.js imports only
// node: built-ins. NODE_DISABLE_COMPILE_CACHE=1 turns it off.
try {
  (await import("../dist/src/lib/compile-cache.js")).enablePrivateCompileCache();
} catch {
  /* the cache only costs speed */
}
// server.js only boots itself when it is the process entry point, so the
// launcher starts it explicitly.
const { startDaemon } = await import("../dist/src/server.js");
try {
  running = await startDaemon();
  if (stopping) runShutdown();
} catch (e) {
  console.error(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
  process.exit(1);
}
