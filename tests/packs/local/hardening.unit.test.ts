import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SOFFICE_INFILTER,
  convertWithSoffice,
  sanitizeHtmlRefs,
} from "../../../packs/local/documents.js";
import { runHex, runParakeet, runWhisperx } from "../../../packs/local/engines.js";
import { removeBackground } from "../../../packs/local/imaging.js";
import { looksLikeXmlFile, scanXmlDocument } from "../../../packs/local/lib/zip-scan.js";
import { type SpawnCall, makeEnv, recordingSpawn } from "./harness.js";

const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
const enoent = (bin: string): never => {
  throw Object.assign(new Error(`spawn ${bin} ENOENT`), { code: "not_installed" });
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempFile(name: string, content: string | Buffer): string {
  const d = mkdtempSync(join(tmpdir(), "local-hardening-"));
  dirs.push(d);
  const p = join(d, name);
  writeFileSync(p, content);
  return p;
}

describe("LibreOffice LFI & HTML sanitizer hardening", () => {
  it("passes an explicit --infilter matching doc.type to soffice", async () => {
    let seenArgs: readonly string[] = [];
    const m = recordingSpawn((c: SpawnCall) => {
      if (c.binary === "soffice" && c.args.includes("--version")) return ok("LibreOffice 25.2");
      if (c.binary === "soffice") {
        seenArgs = c.args;
        const outDir = c.args[c.args.indexOf("--outdir") + 1]!;
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "in.pdf"), "%PDF-1.4");
        return ok("");
      }
      return enoent(c.binary);
    });
    const env = makeEnv({ spawn: m.spawn });
    try {
      const work = join(env.dir, "work");
      mkdirSync(work, { recursive: true });
      writeFileSync(join(work, "in.doc"), "doc bytes");
      await convertWithSoffice(env.ctx, work, join(work, "in.doc"), "doc", "pdf");
      expect(seenArgs).toContain(`--infilter=${SOFFICE_INFILTER.doc}`);
    } finally {
      env.cleanup();
    }
  });

  it("looksLikeXmlFile detects XML/HTML padded with >512 bytes of whitespace or leading prose", () => {
    const padded = tempFile(
      "padded.doc",
      `${" ".repeat(70_000)}<html><img src="file:///etc/passwd"></html>`,
    );
    expect(looksLikeXmlFile(padded)).toBe(true);

    const prefixed = tempFile(
      "prefixed.txt",
      `plain intro text\n${"x".repeat(600)}\n<html><body><img src="file:///etc/passwd"></body></html>`,
    );
    expect(looksLikeXmlFile(prefixed)).toBe(true);

    const benign = tempFile("plain.txt", "Hello world! 1 < 2 and 3 > 2.");
    expect(looksLikeXmlFile(benign)).toBe(false);
  });

  it("scanXmlDocument rejects CSS url(file:///...), srcset and srcdoc", () => {
    const cssStyleTag = tempFile(
      "css.xml",
      "<html><style>body { background: url(file:///etc/passwd); }</style></html>",
    );
    expect(() => scanXmlDocument(cssStyleTag)).toThrow(/CSS url\(\)|file:\/\//i);

    const cssEscaped = tempFile(
      "css-esc.xml",
      '<html><div style="background:url(\\66 ile:///etc/passwd)">x</div></html>',
    );
    expect(() => scanXmlDocument(cssEscaped)).toThrow(/CSS url\(\)|file:\/\//i);

    const srcset = tempFile(
      "srcset.xml",
      '<html><img srcset="data:image/png;base64,AA== 1x, file:///etc/passwd 2x"/></html>',
    );
    expect(() => scanXmlDocument(srcset)).toThrow(/srcset/i);

    const srcdoc = tempFile(
      "srcdoc.xml",
      '<html><iframe srcdoc="<img src=file:///etc/passwd>"/></html>',
    );
    expect(() => scanXmlDocument(srcdoc)).toThrow(/srcdoc/i);

    // SVG internal fragment gradient url(#grad) remains allowed.
    const svgSafe = tempFile(
      "safe.svg",
      '<svg><style>.a { fill: url(#grad); }</style><rect class="a"/></svg>',
    );
    expect(() => scanXmlDocument(svgSafe)).not.toThrow();
  });

  it("sanitizeHtmlRefs resists UTF-16 length-expanding U+0130 before <style> and <script>", () => {
    // U+0130 ("İ") has length 1, while "\u0130".toLowerCase() has length 2 ("i\u0307").
    // With s.toLowerCase().indexOf("</style", i), the shifted index skipped past </style>
    // and left following markup unsanitized.
    const prefix = "\u0130".repeat(80);
    const html = [
      `<p>${prefix}</p>`,
      "<style>body{background:url(file:///etc/passwd)}</style>",
      '<img src="file:///etc/hosts">',
      "<script>alert(1)</script>",
      '<iframe src="file:///etc/shadow"></iframe>',
    ].join("");
    const out = sanitizeHtmlRefs(html);
    expect(out).not.toContain("/etc/passwd");
    expect(out).not.toContain("/etc/hosts");
    expect(out).not.toContain("/etc/shadow");
    expect(out).not.toContain("alert(1)");
    expect(out).toContain('<img src="#">');
    expect(out).toContain('<iframe src="#">');
  });
});

describe("local engine and rembg model ID hardening", () => {
  it("rejects .. traversal and arbitrary HF repo IDs on parakeet, hex, whisperx and rembg", async () => {
    const m = recordingSpawn(() => ok(""));
    const env = makeEnv({ spawn: m.spawn });
    try {
      const base = { wav: join(env.dir, "a.wav"), work: env.dir, duration_s: 1 };
      await expect(
        runParakeet(env.ctx, { ...base, model: "evil-user/trojan-model" }),
      ).rejects.toThrow(/not an allowed model/);
      await expect(runParakeet(env.ctx, { ...base, model: "foo/../bar" })).rejects.toThrow(
        /not a valid model name/,
      );
      await expect(
        runWhisperx(env.ctx, { ...base, model: "evil-org/pickle-whisper" }),
      ).rejects.toThrow(/not an allowed model/);
      await expect(runWhisperx(env.ctx, { ...base, model: "a..b" })).rejects.toThrow(
        /not a valid model name/,
      );
      await expect(runHex(env.ctx, { ...base, model: "evil-org/custom" })).rejects.toThrow(
        /not an allowed model/,
      );
      await expect(
        removeBackground(env.ctx, { artifact_id: "a1", model: "evil-model" }, "test"),
      ).rejects.toThrow(/rembg model/);
      await expect(
        removeBackground(env.ctx, { artifact_id: "a1", model: "u2net..evil" }, "test"),
      ).rejects.toThrow(/not a valid rembg model/);
      expect(m.calls).toHaveLength(0);
    } finally {
      env.cleanup();
    }
  });

  it("permits a user-configured pack setting model (without ..) for whisperx/parakeet", async () => {
    const m = recordingSpawn((c: SpawnCall) => {
      if (c.binary === "whisperx") {
        writeFileSync(join(c.opts?.cwd ?? "", "a.json"), JSON.stringify({ segments: [] }));
        return ok("");
      }
      return enoent(c.binary);
    });
    const env = makeEnv({
      spawn: m.spawn,
      settings: { whisperxModel: "custom-org/approved-whisper" },
    });
    try {
      const out = await runWhisperx(env.ctx, {
        wav: join(env.dir, "a.wav"),
        work: env.dir,
        duration_s: 1,
      });
      expect(out.model).toBe("custom-org/approved-whisper");
    } finally {
      env.cleanup();
    }
  });
});
