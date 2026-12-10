// src/core/mcp/meta.ts
//
// The core tools the protocol layer serves itself:
//   search_tools / describe_tool / execute_tool   the search surface of a profile
//   wait_for_job / cancel_job                     bounded wait on, and cancel of, a background job
// Their names are reserved in the ToolRegistry, so no pack or mount can shadow them.
import { z } from "zod";
import type { ToolDescriptor } from "../profiles.js";
import { type RegisteredTool, toolInputJsonSchema } from "../tools/registry.js";

export const SearchToolsInput = z.object({
  query: z.string().trim().min(1).max(200).describe("What you want to do, in a few words."),
  limit: z.number().int().min(1).max(50).default(8).describe("Maximum number of matches."),
});

export const DescribeToolInput = z.object({
  name: z
    .union([z.string().min(1).max(128), z.array(z.string().min(1).max(128)).min(1).max(20)])
    .describe("One tool name, or a list of up to 20."),
});

export const ExecuteToolInput = z.object({
  name: z.string().min(1).max(128).describe("Tool name, as returned by search_tools."),
  arguments: z
    .record(z.string(), z.unknown())
    .default({})
    .describe("Arguments matching the input schema from describe_tool."),
});

export const WAIT_MAX_SECONDS = 50;
export const WaitForJobInput = z.object({
  job_id: z.string().min(1).max(128),
  timeout_s: z
    .number()
    .min(0)
    .max(WAIT_MAX_SECONDS)
    .default(25)
    .describe("How long to wait for the job to finish before returning its current status."),
});

const readOnly = { readOnlyHint: true } as const;

export const SEARCH_TOOLS_TOOL: ToolDescriptor = {
  name: "search_tools",
  description:
    "Find tools by what they do. Returns ranked tool names with a one-line description. Next: describe_tool for the input schema, then execute_tool.",
  inputSchema: toolInputJsonSchema(SearchToolsInput),
  annotations: readOnly,
};

export const DESCRIBE_TOOL_TOOL: ToolDescriptor = {
  name: "describe_tool",
  description:
    "Return the full description and input JSON schema of one or more tools found with search_tools.",
  inputSchema: toolInputJsonSchema(DescribeToolInput),
  annotations: readOnly,
};

export const EXECUTE_TOOL_TOOL: ToolDescriptor = {
  name: "execute_tool",
  description:
    "Run a tool found with search_tools. Pass its name and the arguments described by describe_tool. The result is the tool's own result.",
  inputSchema: toolInputJsonSchema(ExecuteToolInput),
};

export const WAIT_FOR_JOB_TOOL: ToolDescriptor = {
  name: "wait_for_job",
  description:
    "Wait for a background job (a result that carries job_id) to finish, for at most timeout_s seconds. Returns the status, and the result once done. Call again while done is false.",
  inputSchema: toolInputJsonSchema(WaitForJobInput),
  annotations: readOnly,
};

export const CancelJobInput = z.object({
  job_id: z.string().min(1).max(128),
});

export const CANCEL_JOB_TOOL: ToolDescriptor = {
  name: "cancel_job",
  description:
    "Cancel a background job (a result that carries job_id) that has not finished. Returns whether it was cancelled and its status.",
  inputSchema: toolInputJsonSchema(CancelJobInput),
  annotations: { destructiveHint: true, idempotentHint: true },
};

/** The job tools the protocol layer serves when the daemon runs background jobs. */
export const JOB_TOOLS: readonly ToolDescriptor[] = [WAIT_FOR_JOB_TOOL, CANCEL_JOB_TOOL];

/** tools/list of a profile in search mode (before pinned tools). */
export const META_TOOLS: readonly ToolDescriptor[] = [
  SEARCH_TOOLS_TOOL,
  DESCRIBE_TOOL_TOOL,
  EXECUTE_TOOL_TOOL,
];

// ---------------------------------------------------------------------------
// Search: deterministic lexical ranking
// ---------------------------------------------------------------------------

export interface SearchHit {
  name: string;
  description: string;
  pack: string;
  score: number;
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

/** First sentence or line, capped. */
export function oneLine(description: string, max = 160): string {
  const first = description.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const sentence = first.match(/^(.+?[.!?])(\s|$)/)?.[1] ?? first;
  return sentence.length > max ? `${sentence.slice(0, max - 1)}…` : sentence;
}

/** What search ranks a tool on. */
export type SearchableTool = Pick<
  RegisteredTool,
  "name" | "description" | "tags" | "capability" | "packId"
> & {
  annotations?: RegisteredTool["annotations"];
};

export interface SearchToolsOptions {
  /** Active capability providers by capability name (e.g. "document.parse" -> ["mistral", "local"]). */
  capabilityProviders?: ReadonlyMap<string, readonly string[]>;
}

const STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "do",
  "for",
  "from",
  "how",
  "i",
  "in",
  "into",
  "is",
  "it",
  "me",
  "my",
  "of",
  "on",
  "or",
  "please",
  "that",
  "the",
  "this",
  "to",
  "with",
  "you",
  "your",
]);

/** Lightweight domain synonyms expanded with reduced weight so direct matches still win. */
const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  tts: ["speech", "voice", "audio", "generate_speech"],
  stt: ["transcribe", "transcription", "speech", "whisper"],
  ocr: ["parse_document", "document", "parse", "pdf", "extract"],
  twitter: ["social", "ayrshare", "post", "tweet"],
  tweet: ["social", "ayrshare", "post", "twitter"],
  tweets: ["social", "ayrshare", "post", "twitter"],
  x: ["twitter", "social", "ayrshare"],
  finance: ["quote", "market", "equity", "alphavantage", "polygon", "ticker"],
  ticker: ["finance", "quote", "market", "alphavantage", "polygon"],
  stocks: ["finance", "quote", "market", "alphavantage", "polygon"],
  quote: ["finance", "market", "alphavantage", "polygon", "price"],
  price: ["finance", "quote", "market", "alphavantage", "polygon"],
  earnings: ["finance", "alphavantage", "polygon", "market"],
  scrape: ["fetch", "web", "firecrawl", "extract"],
  crawl: ["web", "firecrawl", "fetch", "search"],
  translate: ["translation", "language", "deepl"],
  translation: ["translate", "language", "deepl"],
  embedding: ["embed", "vector"],
  embeddings: ["embed", "vector"],
  youtube: ["transcript", "media", "video", "supadata"],
  subtitles: ["transcript", "captions", "transcribe"],
  captions: ["transcript", "subtitles", "transcribe"],
  mail: ["email", "resend", "agentmail"],
  llm: ["chat", "model"],
};

function expandTerms(terms: readonly string[]): {
  direct: string[];
  synonyms: string[];
} {
  const direct = [...terms];
  const directSet = new Set(direct);
  const synSet = new Set<string>();
  for (const term of direct) {
    const mapped = SYNONYMS[term];
    if (!mapped) continue;
    for (const s of mapped) {
      if (!directSet.has(s)) synSet.add(s);
    }
  }
  return { direct, synonyms: [...synSet] };
}

function scoreTool(
  t: SearchableTool,
  query: string,
  directTerms: readonly string[],
  synonymTerms: readonly string[],
  capabilityProviders?: ReadonlyMap<string, readonly string[]>,
): number {
  const name = t.name.toLowerCase();
  const nameWords = new Set(words(t.name));
  const descWords = new Set(words(t.description));
  const tagWords = new Set(t.tags.flatMap(words));
  const capWords = new Set(words(t.capability ?? ""));
  const packWords = new Set(words(t.packId));
  const providerList = t.capability ? (capabilityProviders?.get(t.capability) ?? []) : [];
  const providerWords = new Set(providerList.flatMap(words));

  let score = name === query ? 100 : 0;
  let matchedDirect = 0;
  for (const term of directTerms) {
    let termScore = 0;
    if (nameWords.has(term)) termScore += 10;
    else if (term.length >= 3 && name.includes(term)) termScore += 4;
    if (providerWords.has(term)) termScore += 8;
    if (capWords.has(term)) termScore += 5;
    if (tagWords.has(term)) termScore += 4;
    if (packWords.has(term)) termScore += 3;
    if (descWords.has(term)) termScore += 2;
    if (termScore > 0) {
      matchedDirect++;
      score += termScore;
    }
  }
  if (matchedDirect > 1) {
    score += matchedDirect * 4;
  }
  for (const syn of synonymTerms) {
    if (name === syn || nameWords.has(syn)) score += 5;
    if (providerWords.has(syn)) score += 4;
    if (capWords.has(syn)) score += 4;
    if (tagWords.has(syn)) score += 3;
    if (packWords.has(syn)) score += 2;
    if (descWords.has(syn)) score += 1;
  }
  if (score > 0 && name !== query && t.tags.includes("deprecated")) {
    score = Math.max(1, Math.floor(score * 0.25));
  }
  return score;
}

/**
 * Rank `tools` for `query`: score descending, then non-deprecated before
 * deprecated, non-destructive before destructive, then name. Tools that match
 * nothing are dropped.
 */
export function searchTools(
  tools: readonly SearchableTool[],
  query: string,
  limit: number,
  opts?: SearchToolsOptions,
): { hits: SearchHit[]; total: number } {
  const q = query.trim().toLowerCase();
  const rawTerms = [...new Set(words(q))];
  const filtered = rawTerms.filter((w) => !STOPWORDS.has(w));
  const activeTerms = filtered.length > 0 ? filtered : rawTerms;
  const { direct, synonyms } = expandTerms(activeTerms);
  const isDeprecated = (t: SearchableTool): number => (t.tags.includes("deprecated") ? 1 : 0);
  const isDestructive = (t: SearchableTool): number =>
    t.annotations?.destructiveHint === true ? 1 : 0;

  const scored = tools
    .map((t) => ({ t, score: scoreTool(t, q, direct, synonyms, opts?.capabilityProviders) }))
    .filter((x) => x.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        isDeprecated(a.t) - isDeprecated(b.t) ||
        isDestructive(a.t) - isDestructive(b.t) ||
        (a.t.name < b.t.name ? -1 : a.t.name > b.t.name ? 1 : 0),
    );
  return {
    total: scored.length,
    hits: scored.slice(0, limit).map(({ t, score }) => ({
      name: t.name,
      description: oneLine(t.description),
      pack: t.packId,
      score,
    })),
  };
}
