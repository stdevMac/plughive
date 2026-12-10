// "What do you want to do?": pick a goal, see what this computer still needs
// for it (free and local options first), and execute steps inline (paste keys,
// sign in with OAuth, install software, or enable a pack) without leaving onboarding.
import { useId, useState } from "react";
import { t } from "../i18n";
import { ApiError, api, errorMessage } from "../lib/api";
import { useApp } from "../lib/app-context";
import { useEvent } from "../lib/events";
import { useResource } from "../lib/hooks";
import { isTerminal, jobErrorText } from "../lib/jobs";
import { useMountOAuthSignIn } from "../lib/oauth";
import { Link } from "../lib/router";
import {
  canInstallHere,
  optionAction,
  optionTarget,
  sizeLabel,
  visibleGoals,
} from "../lib/software";
import type {
  GoalInfo,
  InstallStart,
  JobView,
  MountInfo,
  PlanOption,
  SecretRow,
  SetupPlan,
  SoftwareView,
} from "../lib/types";
import { Icon } from "./Icon";
import { JobProgress } from "./JobProgress";
import { SecretEditor } from "./SecretEditor";
import { useToast } from "./Toast";
import { Badge, Button, ErrorState, ExternalLink, Loading } from "./ui";

export function GoalPicker({
  value,
  onPick,
}: { value: string | null; onPick: (goal: GoalInfo) => void }) {
  const goals = useResource(
    (signal) =>
      api.get<{ goals: GoalInfo[] }>("/api/advisor/goals", undefined, signal).then((r) => r.goals),
    [],
  );
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  if (goals.loading && !goals.data) return <Loading lines={2} />;
  if (goals.error && !goals.data) return <ErrorState error={goals.error} onRetry={goals.reload} />;
  const { shown, hidden } = visibleGoals(goals.data ?? [], value, expanded);
  return (
    <>
      <ul className="goal-list" id={listId} aria-label={t("home.plan.listLabel")}>
        {shown.map((g) => (
          <li key={g.id}>
            <button
              type="button"
              className={`goal-card${value === g.id ? " goal-on" : ""}`}
              aria-pressed={value === g.id}
              onClick={() => {
                // Fold the list back so the plan shows right under the cards;
                // the picked goal stays visible either way.
                setExpanded(false);
                onPick(g);
              }}
            >
              <span className="goal-title">{g.title}</span>
              <span className="small muted">{g.summary}</span>
            </button>
          </li>
        ))}
      </ul>
      {hidden > 0 || expanded ? (
        <Button
          size="sm"
          variant="ghost"
          icon={expanded ? "chevronUp" : "chevronDown"}
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? t("home.plan.fewer") : t("home.plan.more", { count: hidden })}
        </Button>
      ) : null}
    </>
  );
}

function OptionLink({ option, primary }: { option: PlanOption; primary?: boolean }) {
  const target = optionTarget(option);
  if (!target) return null;
  if ("to" in target)
    return (
      <Link className={`btn btn-sm ${primary ? "btn-primary" : "btn-secondary"}`} to={target.to}>
        {optionAction(option)}
      </Link>
    );
  return <ExternalLink href={target.href}>{t("home.plan.officialPage")}</ExternalLink>;
}

function InlineOAuthAction({
  mount,
  primary,
  onDone,
}: {
  mount: MountInfo;
  primary?: boolean;
  onDone: () => void;
}) {
  const signIn = useMountOAuthSignIn(mount, onDone);
  return (
    <span className="plan-inline-oauth">
      <Button
        size="sm"
        variant={primary ? "primary" : "secondary"}
        icon="link"
        busy={signIn.busy === "start"}
        disabled={signIn.busy !== null}
        onClick={() => void signIn.signIn()}
      >
        {signIn.waiting ? t("mounts.signIn.openAgain") : t("mounts.signIn.connect")}
      </Button>
      {signIn.blockedUrl ? (
        <ExternalLink href={signIn.blockedUrl}>{t("mounts.signIn.openPageFallback")}</ExternalLink>
      ) : null}
    </span>
  );
}

function InlineInstallAction({
  option,
  software,
  job,
  primary,
  onStarted,
}: {
  option: PlanOption;
  software: SoftwareView | undefined;
  job: JobView | undefined;
  primary?: boolean;
  onStarted: (id: string, start: InstallStart) => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const installing = !!job && !isTerminal(job.status);

  if (software && !canInstallHere(software)) {
    return <OptionLink option={option} primary={primary} />;
  }

  const install = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ result: InstallStart }>(
        `/api/software/${encodeURIComponent(option.id)}/install`,
        { approve: true },
      );
      onStarted(option.id, r.result);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  if (installing) {
    return (
      <Badge tone="accent" dot>
        {t("software.state.installing")}
      </Badge>
    );
  }

  return (
    <Button
      size="sm"
      variant={primary ? "primary" : "secondary"}
      icon="download"
      busy={busy}
      onClick={() => void install()}
    >
      {optionAction(option)}
    </Button>
  );
}

function InlineEnablePackAction({
  option,
  primary,
  onDone,
}: {
  option: PlanOption;
  primary?: boolean;
  onDone: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [needsReview, setNeedsReview] = useState(false);

  if (needsReview) {
    return <OptionLink option={option} primary={primary} />;
  }

  const enable = async () => {
    setBusy(true);
    try {
      await api.post(`/api/packs/${encodeURIComponent(option.pack ?? option.id)}/enable`, {});
      toast.ok(t("packs.detail.turnedOn", { name: option.name }));
      onDone();
    } catch (e) {
      if (e instanceof ApiError && e.code === "CONSENT_REQUIRED") {
        setNeedsReview(true);
      } else {
        toast.error(errorMessage(e));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button
      size="sm"
      variant={primary ? "primary" : "secondary"}
      busy={busy}
      onClick={() => void enable()}
    >
      {optionAction(option)}
    </Button>
  );
}

/** The plan for one goal: a row per step, the cheapest, most local option first, executable inline. */
export function GoalPlan({
  goal,
  version = 0,
  onChanged,
}: {
  goal: string;
  version?: number;
  onChanged?: () => void;
}) {
  const toast = useToast();
  const { catalogChanged } = useApp();
  const [localVersion, setLocalVersion] = useState(0);
  const [openKeyStep, setOpenKeyStep] = useState<string | null>(null);
  const [jobs, setJobs] = useState<Record<string, JobView>>({});

  const plan = useResource(
    (signal) =>
      api.get<{ plan: SetupPlan }>("/api/advisor/plan", { goal }, signal).then((r) => r.plan),
    [goal, version, localVersion],
  );
  const extras = useResource(
    async (signal) => {
      const [secrets, mounts, software] = await Promise.all([
        api
          .get<{ secrets: SecretRow[] }>("/api/secrets", undefined, signal)
          .then((r) => r.secrets)
          .catch(() => [] as SecretRow[]),
        api
          .get<{ mounts: MountInfo[] }>("/api/mounts", undefined, signal)
          .then((r) => r.mounts)
          .catch(() => [] as MountInfo[]),
        api
          .get<{ items: SoftwareView[] }>("/api/software", undefined, signal)
          .then((r) => r.items)
          .catch(() => [] as SoftwareView[]),
      ]);
      return { secrets, mounts, software };
    },
    [goal, version, localVersion],
  );

  const refresh = () => {
    setLocalVersion((v) => v + 1);
    catalogChanged();
    onChanged?.();
  };

  useEvent("job", (job) => {
    const entry = Object.entries(jobs).find(([, j]) => j.job_id === job.job_id);
    if (!entry) return;
    const [id, before] = entry;
    setJobs((cur) => ({ ...cur, [id]: job }));
    if (!isTerminal(before.status) && isTerminal(job.status)) {
      const name = extras.data?.software.find((s) => s.id === id)?.name ?? id;
      if (job.status === "succeeded") toast.ok(t("software.installedToast", { name }));
      else toast.error(t("software.notInstalledToast", { name }));
      refresh();
    }
  });

  if (plan.loading && !plan.data) return <Loading lines={3} />;
  if (plan.error && !plan.data) return <ErrorState error={plan.error} onRetry={plan.reload} />;
  const p = plan.data;
  if (!p) return null;

  const secrets = extras.data?.secrets ?? [];
  const mounts = extras.data?.mounts ?? [];
  const softwareList = extras.data?.software ?? [];

  const findSecret = (opt: PlanOption): SecretRow | null => {
    if (opt.needs !== "key") return null;
    const found = secrets.find((s) => s.name === opt.id && (!opt.pack || s.pack === opt.pack));
    if (found) return found;
    if (!opt.pack) return null;
    return {
      pack: opt.pack,
      name: opt.id,
      label: opt.name,
      help_url: opt.how.url ?? null,
      required: true,
      granted: true,
      present: false,
      source: null,
    };
  };

  const findMount = (opt: PlanOption): MountInfo | undefined =>
    mounts.find(
      (m) =>
        m.id === opt.id ||
        m.mountId === opt.id ||
        m.id.endsWith(`:${opt.id}`) ||
        (opt.pack && m.pack === opt.pack && m.mountId === opt.id),
    );

  const handleInstallStarted = (id: string, start: InstallStart) => {
    if (start.status === "started") {
      const now = new Date().toISOString();
      setJobs((cur) => ({
        ...cur,
        [id]: {
          job_id: start.job_id,
          tool: "install_software",
          status: "queued",
          progress: null,
          message: null,
          result: null,
          error: null,
          created_at: now,
          updated_at: now,
        },
      }));
      toast.ok(t("software.installingToast"));
    } else if (start.status === "already_installed") {
      toast.ok(t("software.alreadyToast"));
      refresh();
    } else {
      toast.show({ tone: "info", text: start.message });
    }
  };

  return (
    <div className="plan">
      <output className="small muted plan-summary">
        {p.ready
          ? t("home.plan.ready", { title: p.title.toLowerCase() })
          : t("home.plan.stepsLeft", {
              count: p.steps.filter((s) => !s.done && !s.optional).length,
            })}
      </output>
      <ol className="plan-steps">
        {p.steps.map((s) => {
          const first = s.options[0];
          const secretRow = first ? findSecret(first) : null;
          const mount = first?.needs === "login" ? findMount(first) : undefined;
          const sw =
            first?.needs === "install" ? softwareList.find((x) => x.id === first.id) : undefined;
          const job = first?.needs === "install" ? jobs[first.id] : undefined;
          const keyOpen = openKeyStep === s.need;

          return (
            <li key={s.need} className={`plan-step${s.done ? " plan-done" : ""}`}>
              <span className="plan-mark" aria-hidden="true">
                {s.done ? (
                  <Icon name="check" size={14} />
                ) : (
                  <Icon name={s.optional ? "plus" : "alert"} size={14} />
                )}
              </span>
              <span className="plan-text">
                <span className="plan-need">
                  {s.need}
                  {s.optional ? <Badge>{t("home.plan.optional")}</Badge> : null}
                  <span className="visually-hidden">
                    {s.done ? t("home.check.done") : t("home.check.todo")}
                  </span>
                </span>
                {s.done ? (
                  <span className="small muted">
                    {t("home.plan.doneWith", { name: s.done_by })}
                  </span>
                ) : first ? (
                  <span className="small muted">
                    <strong>{first.name}</strong>
                    {t("home.plan.optionWhy", { why: first.why })}{" "}
                    <span className="plan-cost">{first.cost_hint}</span>
                    {first.size_mb
                      ? t("home.plan.sizeSep", { size: sizeLabel(first.size_mb) })
                      : ""}
                    {s.options.length > 1
                      ? t("home.plan.orAlternatives", {
                          names: s.options
                            .slice(1, 3)
                            .map((o) => o.name)
                            .join(", "),
                        })
                      : ""}
                    {s.options.length > 3 ? "…" : ""}
                  </span>
                ) : (
                  <span className="small muted">{t("home.plan.noOptions")}</span>
                )}
                {job && !isTerminal(job.status) ? <JobProgress job={job} small /> : null}
                {job?.status === "failed" ? (
                  <span className="small danger-text">
                    {jobErrorText(job.error) ?? t("software.installFailed")}
                  </span>
                ) : null}
                {!s.done && keyOpen && secretRow ? (
                  <div className="plan-inline-editor">
                    <SecretEditor
                      row={secretRow}
                      compact
                      autoOpen
                      focusOnOpen
                      onChanged={() => {
                        setOpenKeyStep(null);
                        refresh();
                      }}
                    />
                  </div>
                ) : null}
              </span>
              {!s.done && first ? (
                <span className="plan-action">
                  {first.needs === "key" && secretRow ? (
                    <Button
                      size="sm"
                      variant={keyOpen ? "ghost" : !s.optional ? "primary" : "secondary"}
                      icon={keyOpen ? "chevronUp" : "key"}
                      aria-expanded={keyOpen}
                      onClick={() => setOpenKeyStep((cur) => (cur === s.need ? null : s.need))}
                    >
                      {keyOpen ? t("home.provider.close") : optionAction(first)}
                    </Button>
                  ) : first.needs === "login" && mount?.oauth ? (
                    <InlineOAuthAction mount={mount} primary={!s.optional} onDone={refresh} />
                  ) : first.needs === "install" ? (
                    <InlineInstallAction
                      option={first}
                      software={sw}
                      job={job}
                      primary={!s.optional}
                      onStarted={handleInstallStarted}
                    />
                  ) : first.needs === "enable_pack" ? (
                    <InlineEnablePackAction option={first} primary={!s.optional} onDone={refresh} />
                  ) : (
                    <OptionLink option={first} primary={!s.optional} />
                  )}
                </span>
              ) : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
