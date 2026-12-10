// Archive extraction: symlinks, hard links and special files are rejected BEFORE
// extraction so nothing is written into dest; plain regular archives extract cleanly
// even when dest itself is reached through a symlink.
import { execFileSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExtractError, extractArchive } from "../../../src/core/installer/extract.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tarOf(files: (src: string) => void): { tgz: string; base: string } {
  const base = mkdtempSync(join(tmpdir(), "mcp-extract-"));
  dirs.push(base);
  const src = join(base, "src");
  mkdirSync(src);
  files(src);
  const tgz = join(base, "a.tar.gz");
  execFileSync("tar", ["-czf", tgz, "-C", src, "."]);
  return { tgz, base };
}

describe.skipIf(process.platform === "win32")("extractArchive", () => {
  it("extracts regular files cleanly when dest is reached through a symlink", async () => {
    const { tgz, base } = tarOf((src) => {
      writeFileSync(join(src, "tool"), "bin");
    });
    mkdirSync(join(base, "real"));
    symlinkSync(join(base, "real"), join(base, "via"));
    const dest = join(base, "via", "out");
    mkdirSync(dest);
    await extractArchive(tgz, "tar.gz", dest);
    expect(readFileSync(join(dest, "tool"), "utf8")).toBe("bin");
  });

  it("refuses an archive containing a symlink before extraction (leaving dest empty)", async () => {
    const { tgz, base } = tarOf((src) => {
      writeFileSync(join(src, "tool"), "bin");
      symlinkSync("tool", join(src, "tool-latest"));
    });
    const dest = join(base, "out");
    mkdirSync(dest);
    await expect(extractArchive(tgz, "tar.gz", dest)).rejects.toThrow(ExtractError);
    await expect(extractArchive(tgz, "tar.gz", dest)).rejects.toThrow(/symbolic link/);
    expect(readdirSync(dest)).toEqual([]);
  });

  it("refuses a link that points outside the folder before extraction", async () => {
    const { tgz, base } = tarOf((src) => {
      symlinkSync("../../etc/passwd", join(src, "escape"));
    });
    const dest = join(base, "out");
    mkdirSync(dest);
    await expect(extractArchive(tgz, "tar.gz", dest)).rejects.toBeInstanceOf(ExtractError);
    expect(readdirSync(dest)).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("extractArchive hard links", () => {
  it("refuses an archive whose entries are hard links before extraction", async () => {
    const { tgz, base } = tarOf((src) => {
      writeFileSync(join(src, "tool"), "bin");
      linkSync(join(src, "tool"), join(src, "tool-copy"));
    });
    const dest = join(base, "out");
    mkdirSync(dest);
    await expect(extractArchive(tgz, "tar.gz", dest)).rejects.toThrow(/hard link/);
    expect(readdirSync(dest)).toEqual([]);
  });

  it("still extracts a plain archive of regular files", async () => {
    const { tgz, base } = tarOf((src) => {
      writeFileSync(join(src, "tool"), "bin");
      mkdirSync(join(src, "sub"));
      writeFileSync(join(src, "sub", "data.txt"), "data");
    });
    const dest = join(base, "out");
    mkdirSync(dest);
    await extractArchive(tgz, "tar.gz", dest);
    expect(readFileSync(join(dest, "tool"), "utf8")).toBe("bin");
    expect(readFileSync(join(dest, "sub", "data.txt"), "utf8")).toBe("data");
  });
});
