// src/core/http/data-api.ts
//
// Read side of the management API: usage, jobs and artifacts.
//
//   GET  /api/usage                 totals + calls and cost by provider and day
//                                   ?since=<ISO date> &limit=<1..2000 rows>
//   GET  /api/usage/events          individual call log rows (?since, ?profile, ?tool, ?status, ?limit)
//   GET  /api/jobs                  background jobs, newest first, + counts by status
//                                   ?status=<job status | active> &limit=<1..200> &offset=<n>
//   GET  /api/jobs/:id              one job (status, progress, result, error)
//   POST /api/jobs/:id/cancel       cancel a job that has not finished
//   GET  /api/artifacts             the artifact library, newest first
//                                   ?kind=<artifact kind> &limit=<1..200> &offset=<n>
//   DELETE /api/artifacts/:id       delete one artifact: its row and its file
//
// All of it sits behind the admin token (app.use("/api")), the Origin guard
// and, for the writes, the CSRF rule. This API is the user's own view: it
// sees every job, whichever exposure profile started it. A job's stored
// arguments are never returned.
import type { Express } from "express";
import { z } from "zod";
import { ARTIFACT_ID_PATTERN } from "../../lib/library.js";
import type { UsageByProviderDay, UsageEvent, UsageStatus, UsageSummary } from "../../lib/usage.js";
import type { Artifact, ArtifactKind, JobStatus } from "../../types.js";
import { ARTIFACT_KINDS } from "../pack-api.js";
import { JOB_ID_PATTERN, type JobRow, artifactView, jobView } from "../tools/builtin/index.js";
import {
  type ApiLogger,
  apiRouter,
  fail,
  intQuery,
  isoQuery,
  mountApi,
  parse,
  route,
} from "./api-common.js";
import type { OriginPolicy } from "./origin.js";

export type UsageEventRow = UsageEvent & { profile?: string | null };

export interface DataApiDeps {
  origin: OriginPolicy;
  logger?: ApiLogger;
  usage: {
    summarize(opts: { since?: string }): UsageSummary & { by_profile?: unknown };
    byProviderAndDay(opts: { since?: string; limit?: number }): UsageByProviderDay[];
    list?(opts: {
      since?: string;
      tool?: string;
      profile?: string;
      status?: UsageStatus;
      limit?: number;
    }): UsageEventRow[];
  };
  jobs: {
    list(opts: { status?: JobStatus; limit?: number; offset?: number }): JobRow[];
    get(id: string): JobRow | null;
    counts(): Record<string, number>;
    cancel(id: string): boolean;
  };
  library: {
    get?(id: string): Artifact | null;
    list(filter: { kind?: ArtifactKind }, limit?: number, offset?: number): Artifact[];
    count(kind?: ArtifactKind): number;
    /** Delete one artifact (row and file); null for an unknown id. */
    remove(id: string): { fileRemoved: boolean } | null;
  };
  /** Download URL of an artifact (signed when an access key is required). */
  artifactUrl(id: string): string;
  /** Applied to job results: signs the artifact links inside them. */
  decorate?(value: unknown): unknown;
}

const JOB_STATUSES = [
  "queued",
  "running",
  "staging",
  "submitting",
  "submitted",
  "polling",
  "downloading",
  "awaiting_approval",
  "submission_unknown",
  "succeeded",
  "failed",
  "cancelled",
  "expired",
] as const satisfies readonly JobStatus[];

const ACTIVE_JOB_STATUSES = [
  "queued",
  "running",
  "staging",
  "submitting",
  "submitted",
  "polling",
  "downloading",
  "awaiting_approval",
] as const satisfies readonly JobStatus[];

const ACTIVE_STATUS_SET: ReadonlySet<JobStatus> = new Set(ACTIVE_JOB_STATUSES);

const UsageQuery = z.object({ since: isoQuery, limit: intQuery(1, 2000) }).strict();
const UsageEventsQuery = z
  .object({
    since: isoQuery,
    profile: z.string().min(1).max(64).optional(),
    tool: z.string().min(1).max(128).optional(),
    status: z.enum(["ok", "error", "fallback"]).optional(),
    limit: intQuery(1, 500),
  })
  .strict();
const JobsQuery = z
  .object({
    status: z.enum([...JOB_STATUSES, "active"]).optional(),
    limit: intQuery(1, 200),
    offset: intQuery(0, 1_000_000),
  })
  .strict();
const ArtifactsQuery = z
  .object({
    kind: z.enum(ARTIFACT_KINDS as [ArtifactKind, ...ArtifactKind[]]).optional(),
    limit: intQuery(1, 200),
    offset: intQuery(0, 1_000_000),
  })
  .strict();

export function mountDataApi(app: Express, deps: DataApiDeps): void {
  const decorate = deps.decorate ?? ((v: unknown) => v);
  const view = (job: JobRow) => {
    const v = jobView(job);
    return { ...v, result: decorate(v.result) };
  };

  const usage = apiRouter(deps.origin);
  usage.get(
    "/",
    route((req, res) => {
      const q = parse(UsageQuery, req.query, res);
      if (!q) return;
      const since = q.since ? { since: q.since } : {};
      const summary = deps.usage.summarize(since);
      res.json({
        ok: true,
        since: q.since ?? null,
        summary,
        ...(summary.by_profile !== undefined ? { by_profile: summary.by_profile } : {}),
        by_provider_day: deps.usage.byProviderAndDay({ ...since, limit: q.limit ?? 500 }),
      });
    }),
  );
  usage.get(
    "/events",
    route((req, res) => {
      const q = parse(UsageEventsQuery, req.query, res);
      if (!q) return;
      const limit = q.limit ?? 100;
      if (!deps.usage.list) {
        res.json({ ok: true, events: [], limit });
        return;
      }
      const needsExtra = Boolean(q.profile || q.status);
      const fetchLimit = needsExtra ? Math.min(2000, limit * 5) : limit;
      const raw = deps.usage.list({
        ...(q.since ? { since: q.since } : {}),
        ...(q.tool ? { tool: q.tool } : {}),
        ...(q.profile ? { profile: q.profile } : {}),
        ...(q.status ? { status: q.status } : {}),
        limit: fetchLimit,
      });
      const events = raw
        .filter((e) => {
          if (q.tool && e.tool !== q.tool) return false;
          if (q.status && e.status !== q.status) return false;
          if (q.profile) {
            const p = e.profile ?? "default";
            if (p !== q.profile) return false;
          }
          return true;
        })
        .slice(0, limit)
        .map((e) => ({
          id: e.id,
          at: e.createdAt,
          created_at: e.createdAt,
          tool: e.tool,
          capability: e.capability,
          vendor: e.vendor,
          provider: e.provider,
          profile: e.profile ?? "default",
          status: e.status,
          ok: e.status !== "error",
          duration_ms: e.latencyMs,
          cost_usd: e.costUsd,
          cached: Boolean(e.meta?.cached),
          fallback: e.status === "fallback",
          error: e.error,
        }));
      res.json({ ok: true, events, limit });
    }),
  );
  mountApi(app, "/api/usage", usage, deps.logger);

  const listJobsByStatuses = (
    statuses: readonly JobStatus[],
    limit: number,
    offset: number,
  ): JobRow[] => {
    const allowed = new Set<JobStatus>(statuses);
    const byId = new Map<string, JobRow>();
    const fetchLimit = Math.min(2000, offset + limit);
    for (const status of statuses) {
      for (const row of deps.jobs.list({ status, limit: fetchLimit, offset: 0 })) {
        if (allowed.has(row.status) && !byId.has(row.id)) byId.set(row.id, row);
      }
    }
    return [...byId.values()]
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
      .slice(offset, offset + limit);
  };

  const jobs = apiRouter(deps.origin);
  jobs.get(
    "/",
    route((req, res) => {
      const q = parse(JobsQuery, req.query, res);
      if (!q) return;
      const limit = q.limit ?? 50;
      const offset = q.offset ?? 0;
      let rows: JobRow[];
      if (q.status === "active") {
        rows = listJobsByStatuses([...ACTIVE_STATUS_SET], limit, offset);
      } else if (q.status === "failed") {
        // Match the Jobs badge count: failed includes expired rows.
        rows = listJobsByStatuses(["failed", "expired"], limit, offset);
      } else {
        rows = deps.jobs.list({ ...(q.status ? { status: q.status } : {}), limit, offset });
      }
      res.json({ ok: true, jobs: rows.map(view), counts: deps.jobs.counts(), limit, offset });
    }),
  );
  const jobOr404 = (id: string | undefined) =>
    id !== undefined && JOB_ID_PATTERN.test(id) ? deps.jobs.get(id) : null;
  jobs.get(
    "/:id",
    route((req, res) => {
      const job = jobOr404(req.params.id);
      if (!job) return fail(res, 404, "UNKNOWN_JOB", "no such job");
      res.json({ ok: true, job: view(job) });
    }),
  );
  jobs.post(
    "/:id/cancel",
    route((req, res) => {
      const job = jobOr404(req.params.id);
      if (!job) return fail(res, 404, "UNKNOWN_JOB", "no such job");
      const cancelled = deps.jobs.cancel(job.id);
      const now = deps.jobs.get(job.id) ?? job;
      if (!cancelled) {
        return fail(res, 409, "JOB_FINISHED", `the job already ended (${now.status})`);
      }
      res.json({ ok: true, job: view(now) });
    }),
  );
  mountApi(app, "/api/jobs", jobs, deps.logger);

  const artifacts = apiRouter(deps.origin);
  artifacts.get(
    "/",
    route((req, res) => {
      const q = parse(ArtifactsQuery, req.query, res);
      if (!q) return;
      const limit = q.limit ?? 50;
      const offset = q.offset ?? 0;
      const rows = deps.library.list(q.kind ? { kind: q.kind } : {}, limit, offset);
      res.json({
        ok: true,
        artifacts: rows.map((a) => artifactView(a, deps.artifactUrl)),
        total: deps.library.count(q.kind),
        limit,
        offset,
      });
    }),
  );
  artifacts.get(
    "/:id",
    route((req, res) => {
      const id = req.params.id;
      if (id === undefined || !ARTIFACT_ID_PATTERN.test(id)) {
        return fail(res, 400, "INVALID_ARTIFACT_ID", "not an artifact id");
      }
      const row = deps.library.get?.(id) ?? null;
      if (!row) return fail(res, 404, "UNKNOWN_ARTIFACT", "no such artifact");
      res.json({ ok: true, artifact: artifactView(row, deps.artifactUrl) });
    }),
  );
  // The user's own delete. Never an MCP tool: agents must not remove the
  // user's files. The id must be one this library could have issued; the file
  // path comes from the stored row only (Library.remove checks it lies inside
  // the artifacts folder).
  artifacts.delete(
    "/:id",
    route((req, res) => {
      const id = req.params.id;
      if (id === undefined || !ARTIFACT_ID_PATTERN.test(id)) {
        return fail(res, 400, "INVALID_ARTIFACT_ID", "not an artifact id");
      }
      const removed = deps.library.remove(id);
      if (!removed) return fail(res, 404, "UNKNOWN_ARTIFACT", "no such artifact");
      deps.logger?.info({ artifact: id, file_removed: removed.fileRemoved }, "artifact deleted");
      res.json({ ok: true, id, file_removed: removed.fileRemoved });
    }),
  );
  mountApi(app, "/api/artifacts", artifacts, deps.logger);
}
