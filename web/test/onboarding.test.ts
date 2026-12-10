import { describe, expect, it } from "vitest";
import {
  agentNames,
  agentSummary,
  configuredPackIds,
  doneCount,
  firstOpen,
  goalSummary,
  hasAnyConfiguredProvider,
  keySummary,
  makesImages,
  providersForGoal,
  signedInMountNames,
  starterPrompts,
  suggestTool,
  toggleOpen,
} from "../src/lib/onboarding";

const none = { connect: false, goal: false, key: false, try: false };

describe("first-run checklist", () => {
  it("opens the first item not done, in path order", () => {
    expect(firstOpen(none)).toBe("connect");
    expect(firstOpen({ ...none, connect: true })).toBe("goal");
    expect(firstOpen({ ...none, connect: true, goal: true })).toBe("key");
    expect(firstOpen({ connect: true, goal: true, key: true, try: false })).toBe("try");
    expect(firstOpen({ connect: true, goal: true, key: true, try: true })).toBeNull();
  });

  it("moves past a step put off for later, wrapping to an earlier one", () => {
    expect(firstOpen(none, "connect")).toBe("goal");
    expect(firstOpen(none, "goal")).toBe("key");
    expect(firstOpen({ ...none, goal: true, key: true }, "connect")).toBe("try");
    expect(firstOpen({ connect: false, goal: true, key: true, try: true }, "connect")).toBe(
      "connect",
    );
  });

  it("counts done items", () => {
    expect(doneCount(none)).toBe(0);
    expect(doneCount({ connect: true, goal: false, key: false, try: true })).toBe(2);
  });

  it("names connected agents once each", () => {
    const names = agentNames([{ name: "cursor" }, { name: "claude-code" }, { name: "cursor" }]);
    expect(names).toEqual(["cursor", "claude-code"]);
    expect(agentSummary([])).toMatch(/No agent/);
    expect(agentSummary(["cursor"])).toBe("cursor is connected.");
    expect(agentSummary(["a", "b"])).toBe("a and b are connected.");
    expect(agentSummary(["a", "b", "c", "d"])).toBe("a, b and 2 more are connected.");
  });

  it("summarises the goal item", () => {
    expect(goalSummary({ title: "Edit images" }, false)).toMatch(/^Edit images\./);
    expect(goalSummary(null, true)).toMatch(/setup_plan/);
    expect(goalSummary(null, false)).toMatch(/Pick what you want/);
  });

  it("summarises the key item", () => {
    expect(keySummary(false, ["fal"])).toBe("Key added for fal.");
    expect(keySummary(true, [])).toMatch(/Skipped/);
    expect(keySummary(false, [])).toMatch(/One key/);
  });

  it("suggests an image tool from a keyed pack, else the free check", () => {
    const packs = [
      { id: "fal", tools: ["fal_video_generate", "fal_image_generate"] },
      { id: "gemini", tools: ["gemini_transcribe"] },
    ];
    expect(suggestTool(packs, ["fal"])).toBe("fal_image_generate");
    expect(suggestTool(packs, ["gemini"])).toBe("gemini_transcribe");
    const fal = [
      {
        id: "fal",
        tools: [
          "fal_run",
          "fal_search_models",
          "fal_kling_video_v3_pro_image_to_video",
          "fal_nano_banana_pro_edit",
          "fal_flux_dev",
        ],
      },
    ];
    expect(suggestTool(fal, ["fal"])).toBe("fal_flux_dev");
    expect(makesImages("fal_flux_dev")).toBe(true);
    expect(makesImages("gateway_status")).toBe(false);
    expect(suggestTool(packs, [])).toBe("gateway_status");
  });

  it("keeps one provider form open at a time", () => {
    expect(toggleOpen(null, "fal")).toBe("fal");
    expect(toggleOpen("fal", "fal")).toBeNull();
    expect(toggleOpen("fal", "gemini")).toBe("gemini");
  });

  it("counts any pack secret or signed-in OAuth mount as configured (not just legacy media packs)", () => {
    expect(hasAnyConfiguredProvider([], [])).toBe(false);
    expect(hasAnyConfiguredProvider([{ present: true }], [])).toBe(true);
    expect(hasAnyConfiguredProvider([], [{ oauth: { signedIn: true, pending: false } }])).toBe(
      true,
    );
    expect(
      signedInMountNames([
        { name: "Linear", oauth: { signedIn: true, pending: false } },
        { name: "GitHub", oauth: { signedIn: false, pending: false } },
      ]),
    ).toEqual(["Linear"]);
    expect(
      configuredPackIds(
        [
          { id: "web", enabled: true, state: "loaded" },
          { id: "resend", enabled: true, state: "loaded" },
          { id: "disabled-pack", enabled: false, state: "disabled" },
        ],
        [
          { pack: "web", required: false, present: true },
          { pack: "resend", required: true, present: true },
          { pack: "disabled-pack", required: true, present: true },
        ],
      ),
    ).toEqual(["web", "resend"]);
  });

  it("derives Step 3 providers dynamically from the chosen goal plan", () => {
    const fallback = [
      { id: "openrouter", blurb: "fallback" },
      { id: "local", blurb: "local tools" },
    ];
    expect(providersForGoal(null, fallback)).toEqual(fallback);
    const derived = providersForGoal(
      {
        goal: "research",
        title: "Research the web",
        summary: "Search",
        ready: false,
        next: [],
        steps: [
          {
            need: "Search the web",
            optional: false,
            done: false,
            done_by: null,
            options: [
              {
                needs: "key",
                id: "FIRECRAWL_API_KEY",
                pack: "web",
                name: "Firecrawl",
                why: "Scrape and search pages",
                cost_hint: "free tier",
                local: false,
                how: { text: "" },
                step: "Search",
              },
            ],
          },
        ],
      },
      fallback,
    );
    expect(derived.map((p) => p.id)).toEqual(["web", "local"]);
    expect(derived[0]?.blurb).toBe("Scrape and search pages");
  });

  it("builds tailored copyable starter prompts including zero-key options", () => {
    const prompts = starterPrompts({
      goalId: "research",
      goalTitle: "Research the web",
      readyPackIds: ["web"],
      mounts: [{ id: "mounts:deepwiki", mountId: "deepwiki", name: "DeepWiki", enabled: true }],
      software: [{ id: "ffmpeg", name: "FFmpeg", installed: true }],
    });
    expect(prompts.length).toBeGreaterThanOrEqual(3);
    expect(prompts.some((p) => p.id === "goal")).toBe(true);
    expect(prompts.some((p) => p.id === "deepwiki")).toBe(true);
  });
});
