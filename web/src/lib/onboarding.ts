// First run on Home: a four-item checklist in the order of the first-minute path.
// 1. connect an agent, 2. say what you want to do (a goal: its setup plan),
// 3. add one key (or skip), 4. run a tool in the playground.
// Pure functions so the checklist logic is testable without a DOM; the small
// localStorage flags live here too so Home and Playground share them.
import { t } from "../i18n";
import type { MountInfo, PackStatus, SecretRow, SetupPlan, SoftwareView } from "./types";

export type StepId = "connect" | "goal" | "key" | "try";

export const STEPS: readonly StepId[] = ["connect", "goal", "key", "try"];

export type Progress = Record<StepId, boolean>;

const TRIED_KEY = "plughive.tried";
const SKIPPED_KEY = "plughive.keys-skipped";
const GOAL_KEY = "plughive.goal";
const GOAL_SKIPPED = "-";

/** The item to show expanded: the first one not done, or null when all are. */
export function firstOpen(p: Progress, after?: StepId): StepId | null {
  const from = after ? STEPS.indexOf(after) + 1 : 0;
  return STEPS.slice(from).find((s) => !p[s]) ?? STEPS.find((s) => !p[s]) ?? null;
}

export function doneCount(p: Progress): number {
  return STEPS.filter((s) => p[s]).length;
}

/** One provider form open at a time: clicking the open one closes it. */
export function toggleOpen(current: string | null, clicked: string): string | null {
  return current === clicked ? null : clicked;
}

/** Client names, each once, most recently seen first. */
export function agentNames(agents: ReadonlyArray<{ name: string }> | undefined): string[] {
  const out: string[] = [];
  for (const a of agents ?? []) if (!out.includes(a.name)) out.push(a.name);
  return out;
}

/** "Cursor is connected.", "Cursor and Codex are connected.", "A, B and 3 more are connected." */
export function agentSummary(names: readonly string[]): string {
  if (names.length === 0) return t("connect.agents.noAgent");
  if (names.length === 1) return t("connect.agents.oneAgent", { name: names[0] ?? "" });
  if (names.length === 2)
    return t("connect.agents.twoAgents", { first: names[0] ?? "", second: names[1] ?? "" });
  return t("connect.agents.manyAgents", {
    first: names[0] ?? "",
    second: names[1] ?? "",
    more: names.length - 2,
  });
}

/** One line for the goal item: the goal picked, skipped, or the prompt. */
export function goalSummary(goal: { title: string } | null, skipped: boolean): string {
  if (goal) return t("home.checklist.goalSummary.picked", { title: goal.title });
  if (skipped) return t("home.checklist.goalSummary.skipped");
  return t("home.checklist.goalSummary.prompt");
}

/** One line for the key item once it is done or skipped. */
export function keySummary(skipped: boolean, readyProviders: readonly string[]): string {
  if (readyProviders.length > 0)
    return t("home.checklist.keySummary.added", { providers: readyProviders.join(", ") });
  if (skipped) return t("home.checklist.keySummary.skipped");
  return t("home.checklist.keySummary.prompt");
}

/**
 * The tool the "Run a tool" item opens: an image tool from a pack the user
 * just gave a key, else any tool from it, else the free status check.
 */
const META_TOOL = /(_describe_model|_search_models|_get_result|_run|_status|_list[a-z_]*)$/;
const NOT_FIRST = /(video|edit|upscale|inpaint|remove|_to_)/;
const IMAGE_MAKER =
  /(generate_image|image_generate|text_to_image|flux|nano_banana|imagen|seedream|recraft)/;

/** The tool to try first: a text-to-image model from a pack with a key, else that pack's
 *  first plain tool, else the free status check. Video, edit and lookup tools come last. */
export function suggestTool(
  packs: ReadonlyArray<{ id: string; tools: string[] }>,
  readyIds: readonly string[],
): string {
  for (const id of readyIds) {
    const tools = (packs.find((p) => p.id === id)?.tools ?? []).filter((t) => !META_TOOL.test(t));
    const pick =
      tools.find((t) => IMAGE_MAKER.test(t) && !NOT_FIRST.test(t)) ??
      tools.find((t) => /image/.test(t) && !NOT_FIRST.test(t)) ??
      tools.find((t) => !NOT_FIRST.test(t)) ??
      tools[0];
    if (pick) return pick;
  }
  return "gateway_status";
}

/** Whether a suggested tool makes images (for the plain-words step text). */
export function makesImages(tool: string): boolean {
  return IMAGE_MAKER.test(tool) || /image/.test(tool);
}

/** Pack IDs that have at least one configured secret and are enabled + loaded. */
export function configuredPackIds(
  packs: ReadonlyArray<Pick<PackStatus, "id" | "enabled" | "state">>,
  secrets: ReadonlyArray<Pick<SecretRow, "pack" | "required" | "present">>,
): string[] {
  const out: string[] = [];
  for (const p of packs) {
    if (!p.enabled || p.state !== "loaded") continue;
    const rows = secrets.filter((s) => s.pack === p.id);
    const req = rows.filter((s) => s.required);
    const ready = req.length > 0 ? req.every((s) => s.present) : rows.some((s) => s.present);
    if (ready) out.push(p.id);
  }
  return out;
}

/** Names of OAuth mounts the user has signed in to. */
export function signedInMountNames(
  mounts: ReadonlyArray<Pick<MountInfo, "name" | "oauth">> | undefined,
): string[] {
  return (mounts ?? []).filter((m) => m.oauth?.signedIn).map((m) => m.name);
}

/** True when ANY pack has a stored secret OR ANY OAuth mount is signed in. */
export function hasAnyConfiguredProvider(
  secrets: ReadonlyArray<Pick<SecretRow, "present">> | undefined,
  mounts?: ReadonlyArray<Pick<MountInfo, "oauth">>,
): boolean {
  if ((secrets ?? []).some((s) => s.present)) return true;
  if ((mounts ?? []).some((m) => m.oauth?.signedIn)) return true;
  return false;
}

export interface ProviderChoice {
  id: string;
  blurb: string;
}

/**
 * Derive Step 3's provider list from Step 2's chosen goal plan when available,
 * falling back to the default curated provider list if the goal has no key options.
 */
export function providersForGoal(
  plan: SetupPlan | null | undefined,
  fallback: readonly ProviderChoice[],
): ProviderChoice[] {
  if (!plan) return [...fallback];
  const seen = new Set<string>();
  const picked: ProviderChoice[] = [];
  for (const step of plan.steps) {
    for (const opt of step.options) {
      if (opt.needs !== "key" || !opt.pack || seen.has(opt.pack)) continue;
      seen.add(opt.pack);
      picked.push({ id: opt.pack, blurb: opt.why || opt.name });
    }
  }
  if (picked.length === 0) return [...fallback];
  const localFallback = fallback.find((p) => p.id === "local");
  if (localFallback && !seen.has("local")) picked.push(localFallback);
  return picked;
}

export interface StarterPrompt {
  id: string;
  title: string;
  prompt: string;
  badge: string;
}

/** Tailored, copyable "Try this in your agent" starter prompts based on goal & ready tools. */
export function starterPrompts(opts: {
  goalId?: string | null;
  goalTitle?: string | null;
  readyPackIds?: readonly string[];
  mounts?: ReadonlyArray<Pick<MountInfo, "id" | "mountId" | "name" | "enabled" | "oauth">>;
  software?: ReadonlyArray<Pick<SoftwareView, "id" | "name" | "installed">>;
}): StarterPrompt[] {
  const prompts: StarterPrompt[] = [];
  const ready = new Set(opts.readyPackIds ?? []);
  const deepwiki = (opts.mounts ?? []).find(
    (m) => m.mountId === "deepwiki" || m.id.endsWith(":deepwiki") || m.id === "deepwiki",
  );
  const installedLocal = (opts.software ?? []).filter((s) => s.installed);

  if (opts.goalTitle) {
    prompts.push({
      id: "goal",
      title: opts.goalTitle,
      prompt: t("home.prompts.goalPrompt", { goal: opts.goalTitle }),
      badge: t("home.prompts.badgeGoal"),
    });
  }
  if (deepwiki?.enabled) {
    prompts.push({
      id: "deepwiki",
      title: t("home.prompts.deepwikiTitle"),
      prompt: t("home.prompts.deepwikiPrompt"),
      badge: t("home.prompts.badgeZeroKey"),
    });
  }
  if (ready.has("web") || ready.has("firecrawl") || ready.has("exa") || ready.has("brave")) {
    prompts.push({
      id: "research",
      title: t("home.prompts.researchTitle"),
      prompt: t("home.prompts.researchPrompt"),
      badge: t("home.prompts.badgeReady"),
    });
  }
  if (
    ready.has("fal") ||
    ready.has("replicate") ||
    ready.has("gemini") ||
    ready.has("openrouter")
  ) {
    prompts.push({
      id: "media",
      title: t("home.prompts.mediaTitle"),
      prompt: t("home.prompts.mediaPrompt"),
      badge: t("home.prompts.badgeReady"),
    });
  }
  if (installedLocal.length > 0) {
    prompts.push({
      id: "local",
      title: t("home.prompts.localTitle"),
      prompt: t("home.prompts.localPrompt", {
        tools: installedLocal
          .slice(0, 3)
          .map((s) => s.name)
          .join(", "),
      }),
      badge: t("home.prompts.badgeLocal"),
    });
  }
  prompts.push({
    id: "status",
    title: t("home.prompts.statusTitle"),
    prompt: t("home.prompts.statusPrompt"),
    badge: t("home.prompts.badgeZeroKey"),
  });
  return prompts.slice(0, 4);
}

function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeFlag(key: string, on: boolean) {
  try {
    if (on) window.localStorage.setItem(key, "1");
    else window.localStorage.removeItem(key);
  } catch {
    // Private windows: the checklist still works for this visit.
  }
}

/** Set by the playground after any successful run. */
export const triedFlag = {
  read: () => readFlag(TRIED_KEY),
  set: () => writeFlag(TRIED_KEY, true),
};

export const keysSkippedFlag = {
  read: () => readFlag(SKIPPED_KEY),
  set: (on: boolean) => writeFlag(SKIPPED_KEY, on),
};

/** The goal picked on Home: an id, "skipped", or null when not answered yet. */
export const goalFlag = {
  read(): { id: string } | "skipped" | null {
    try {
      const v = window.localStorage.getItem(GOAL_KEY);
      if (v === GOAL_SKIPPED) return "skipped";
      return v && /^[a-z0-9-]{1,40}$/.test(v) ? { id: v } : null;
    } catch {
      return null;
    }
  },
  set(v: string | "skipped" | null) {
    try {
      if (v === null) window.localStorage.removeItem(GOAL_KEY);
      else window.localStorage.setItem(GOAL_KEY, v === "skipped" ? GOAL_SKIPPED : v);
    } catch {
      // Private windows: the checklist still works for this visit.
    }
  },
};
