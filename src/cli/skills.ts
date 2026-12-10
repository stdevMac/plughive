// src/cli/skills.ts
//
//   plughive skills [list|show|export] [options]
//
// Lists, displays and exports the SKILL.md guides bundled with plughive packs
// (and user packs under $PLUGHIVE_HOME/packs) so agents and editors that load
// local SKILL.md directories (Claude Code, Cursor, Codex, Antigravity, ...)
// can use them directly. Works offline without a running daemon.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { daemonTarget } from "./api.js";
import { CliError, type CliIo, EXIT_OK, EXIT_USAGE } from "./args.js";
import { COMMON_HELP, printTable, runGroup, sub, truncate } from "./common.js";
import { builtinPacksDir } from "./pack.js";

export const SKILLS_HELP = `Usage: plughive skills <command> [options]

List, inspect or export SKILL.md guides shipped with plughive packs.

Commands:
  list [--pack ID]              list available pack skills (default)
  show <pack/skill | skill>     print one skill's SKILL.md
  export <dir> [--pack ID]      write each SKILL.md into <dir>/plughive-<name>/SKILL.md
      --force                   overwrite existing SKILL.md files in <dir>

${COMMON_HELP}`;

export interface DiscoveredSkill {
  pack: string;
  name: string;
  source: "builtin" | "user";
  description: string;
  path: string;
  content: string;
}

function parseFrontmatter(content: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!m) return {};
  const out: { name?: string; description?: string } = {};
  for (const line of (m[1] ?? "").split(/\r?\n/)) {
    const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const key = kv[1];
    const val = (kv[2] ?? "").replace(/^["']|["']$/g, "").trim();
    if (key === "name" && val) out.name = val;
    if (key === "description" && val) out.description = val;
  }
  return out;
}

function scanPackDir(packsRoot: string, source: "builtin" | "user", out: DiscoveredSkill[]): void {
  if (!existsSync(packsRoot)) return;
  let packEntries: string[];
  try {
    packEntries = readdirSync(packsRoot).sort();
  } catch {
    return;
  }
  for (const packId of packEntries) {
    if (packId.startsWith(".")) continue;
    const skillsDir = join(packsRoot, packId, "skills");
    if (!existsSync(skillsDir)) continue;
    let skillDirs: string[];
    try {
      skillDirs = readdirSync(skillsDir).sort();
    } catch {
      continue;
    }
    for (const dirName of skillDirs) {
      if (dirName.startsWith(".")) continue;
      const skillFile = join(skillsDir, dirName, "SKILL.md");
      if (!existsSync(skillFile)) continue;
      try {
        if (!lstatSync(skillFile).isFile()) continue;
        const content = readFileSync(skillFile, "utf8");
        const fm = parseFrontmatter(content);
        out.push({
          pack: packId,
          name: fm.name ?? dirName,
          source,
          description: fm.description ?? "",
          path: skillFile,
          content,
        });
      } catch {
        // Ignore unreadable entries.
      }
    }
  }
}

/** Collect all pack SKILL.md files (bundled + user packs under PLUGHIVE_HOME). */
export function discoverSkills(env: NodeJS.ProcessEnv, packFilter?: string): DiscoveredSkill[] {
  const out: DiscoveredSkill[] = [];
  scanPackDir(builtinPacksDir(), "builtin", out);
  const { config } = daemonTarget(env);
  scanPackDir(join(config.root, "packs"), "user", out);
  if (packFilter) return out.filter((s) => s.pack === packFilter);
  return out;
}

export async function runSkills(argv: string[], io: CliIo): Promise<number> {
  return runGroup(
    "skills",
    SKILLS_HELP,
    argv,
    io,
    {
      list: async (args) => {
        const { values, ctx } = sub("skills list", args, io, {
          pack: { type: "string" },
        });
        const skills = discoverSkills(ctx.env, values.pack);
        if (ctx.json) {
          ctx.printJson(
            skills.map(({ pack, name, source, description, path }) => ({
              pack,
              name,
              source,
              description,
              path,
            })),
          );
          return EXIT_OK;
        }
        if (skills.length === 0) {
          io.out(values.pack ? `No skills found for pack "${values.pack}".` : "No skills found.");
          return EXIT_OK;
        }
        printTable(
          io,
          ["PACK", "SKILL", "SOURCE", "DESCRIPTION"],
          skills.map((s) => [s.pack, s.name, s.source, truncate(s.description, 72)]),
        );
        return EXIT_OK;
      },
      show: async (args) => {
        const { positionals, ctx } = sub(
          "skills show",
          args,
          io,
          {},
          { min: 1, max: 1, usage: "<pack/skill | skill>" },
        );
        const query = positionals[0] ?? "";
        const all = discoverSkills(ctx.env);
        const matches = query.includes("/")
          ? all.filter((s) => `${s.pack}/${s.name}` === query)
          : all.filter((s) => s.name === query || s.pack === query);
        if (matches.length === 0) {
          throw new CliError(`no skill matching "${query}"; run "plughive skills list"`);
        }
        if (matches.length > 1) {
          throw new CliError(
            `multiple skills match "${query}": ${matches.map((m) => `${m.pack}/${m.name}`).join(", ")}. Specify <pack>/<skill>.`,
            EXIT_USAGE,
          );
        }
        const skill = matches[0] as DiscoveredSkill;
        if (ctx.json) {
          ctx.printJson(skill);
          return EXIT_OK;
        }
        io.out(skill.content.trimEnd());
        return EXIT_OK;
      },
      export: async (args) => {
        const { values, positionals, ctx } = sub(
          "skills export",
          args,
          io,
          {
            pack: { type: "string" },
            force: { type: "boolean" },
          },
          { min: 1, max: 1, usage: "<dir> [--pack ID] [--force]" },
        );
        const targetDir = resolve(positionals[0] ?? "");
        const skills = discoverSkills(ctx.env, values.pack);
        if (skills.length === 0) {
          throw new CliError(
            values.pack ? `no skills found for pack "${values.pack}"` : "no skills found to export",
          );
        }
        mkdirSync(targetDir, { recursive: true });
        const exported: { pack: string; name: string; dest: string }[] = [];
        const skipped: { pack: string; name: string; dest: string }[] = [];
        for (const s of skills) {
          const slug = s.pack === s.name ? `plughive-${s.pack}` : `plughive-${s.pack}-${s.name}`;
          const safeSlug = slug.replace(/[^a-zA-Z0-9._-]/g, "-");
          const dir = join(targetDir, safeSlug);
          const dest = join(dir, "SKILL.md");
          if (existsSync(dest) && !values.force) {
            skipped.push({ pack: s.pack, name: s.name, dest });
            continue;
          }
          mkdirSync(dir, { recursive: true });
          writeFileSync(dest, s.content, "utf8");
          exported.push({ pack: s.pack, name: s.name, dest });
        }
        if (ctx.json) {
          ctx.printJson({ dir: targetDir, exported, skipped });
          return EXIT_OK;
        }
        io.out(
          `Exported ${exported.length} skill(s) to ${targetDir}${
            skipped.length ? ` (${skipped.length} existing skipped; pass --force to overwrite)` : ""
          }.`,
        );
        return EXIT_OK;
      },
    },
    "list",
  );
}
