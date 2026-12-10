import { useEffect, useMemo, useState } from "react";
import { t } from "../i18n";
import { useAgents } from "../lib/agents";
import { ApiError, api, errorMessage } from "../lib/api";
import { endpointFor, useApp } from "../lib/app-context";
import { useResource } from "../lib/hooks";
import { agentSummary } from "../lib/onboarding";
import { connectSnippets, cursorInstallUrl, vscodeInstallUrl } from "../lib/snippets";
import type {
  ClientConnectResponse,
  ClientDisconnectResponse,
  ClientStatus,
  ClientsResponse,
} from "../lib/types";
import { Icon } from "./Icon";
import { useToast } from "./Toast";
import { Badge, Button, CodeBlock, CopyField, InlineAlert, Loading, Tabs } from "./ui";

const TROUBLESHOOT_AFTER_MS = 15_000;

export function ConnectAgent({ profile = "default" }: { profile?: string }) {
  const toast = useToast();
  const { info } = useApp();
  const url = endpointFor(info, profile);
  const keyed = info?.auth_required === true;
  const snippets = useMemo(() => connectSnippets(url, keyed), [url, keyed]);
  const [tab, setTab] = useState(snippets[0]?.id ?? "claude-code");
  const [busyClient, setBusyClient] = useState<string | null>(null);
  const [restartHint, setRestartHint] = useState<Record<string, boolean>>({});
  const [showOtherClients, setShowOtherClients] = useState(false);

  const clientsRes = useResource(
    async (signal) => {
      try {
        return await api.get<ClientsResponse>("/api/clients", undefined, signal);
      } catch (e) {
        if (e instanceof ApiError && (e.status === 404 || e.status === 405)) {
          return { available: false, clients: [] } satisfies ClientsResponse;
        }
        return { available: false, clients: [] } satisfies ClientsResponse;
      }
    },
    [profile],
  );

  const s = snippets.find((x) => x.id === tab) ?? snippets[0];
  const cursorLink = useMemo(() => cursorInstallUrl(url, keyed), [url, keyed]);
  const vscodeLink = useMemo(() => vscodeInstallUrl(url, keyed), [url, keyed]);
  const available =
    clientsRes.data?.available === true && (clientsRes.data?.clients.length ?? 0) > 0;
  const allClients = clientsRes.data?.clients ?? [];
  const detectedClients = useMemo(
    () => allClients.filter((c) => c.installed || c.connected),
    [allClients],
  );
  const otherClients = useMemo(
    () => allClients.filter((c) => !c.installed && !c.connected),
    [allClients],
  );
  const visibleClients =
    detectedClients.length > 0 && !showOtherClients ? detectedClients : allClients;

  const connectClient = async (c: ClientStatus) => {
    setBusyClient(c.id);
    try {
      const res = await api.post<ClientConnectResponse>(
        `/api/clients/${encodeURIComponent(c.id)}/connect`,
        {
          ...(profile !== "default" ? { profile } : {}),
          ...(keyed ? { access_key_env: "PLUGHIVE_ACCESS_KEY" } : {}),
        },
      );
      if (res.needs_restart) {
        setRestartHint((cur) => ({ ...cur, [c.id]: true }));
      }
      toast.ok(
        res.needs_restart
          ? t("connect.oneClick.connectedRestart", { label: c.label })
          : t("connect.oneClick.connected", { label: c.label }),
      );
      await clientsRes.reload();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusyClient(null);
    }
  };

  const disconnectClient = async (c: ClientStatus) => {
    setBusyClient(c.id);
    try {
      await api.post<ClientDisconnectResponse>(
        `/api/clients/${encodeURIComponent(c.id)}/disconnect`,
        profile !== "default" ? { profile } : {},
      );
      setRestartHint((cur) => {
        const { [c.id]: _gone, ...rest } = cur;
        return rest;
      });
      toast.ok(t("connect.oneClick.disconnected", { label: c.label }));
      await clientsRes.reload();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusyClient(null);
    }
  };

  const manualBody = (
    <div className="connect-manual-body">
      <div className="connect-url">
        <span className="field-label">{t("connect.endpointLabel")}</span>
        <CopyField value={url} label={t("connect.endpointUrl")} />
      </div>
      <Tabs
        items={snippets.map((x) => ({ id: x.id, label: x.label }))}
        value={tab}
        onChange={setTab}
        label={t("connect.tabsLabel")}
        idPrefix="connect"
      />
      {s ? (
        <div
          role="tabpanel"
          id="connect-panel"
          aria-labelledby={`connect-tab-${s.id}`}
          className="connect-panel"
        >
          <div className="connect-panel-head">
            <p className="muted small">{s.where}</p>
            {s.deeplink ? (
              <a className="btn btn-sm btn-secondary" href={s.deeplink}>
                <Icon name="external" size={14} />{" "}
                {t("connect.deeplink.openIn", { label: s.label })}
              </a>
            ) : null}
          </div>
          <CodeBlock
            code={s.code}
            label={t("connect.codeLabel", { label: s.label })}
            language={s.language}
          />
          {s.note ? <p className="muted small">{s.note}</p> : null}
          {keyed ? (
            <p className="muted small">
              {t("connect.keyHint.before")}
              <code>&lt;your access key&gt;</code>
              {t("connect.keyHint.after")}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  return (
    <div className="connect">
      <AgentStatus profile={profile} endpointUrl={url} keyed={keyed} />
      {clientsRes.loading && !clientsRes.data ? (
        <Loading lines={3} />
      ) : available ? (
        <div className="connect-clients">
          <ul className="client-list" aria-label={t("connect.oneClick.listLabel")}>
            {visibleClients.map((c) => {
              const needsRestart = restartHint[c.id] || (c.connected && c.needs_restart);
              const deeplink =
                c.deeplink ??
                (c.id === "cursor" ? cursorLink : c.id === "vscode" ? vscodeLink : null);
              return (
                <li key={c.id} className="client-row">
                  <div className="client-info">
                    <div className="client-title">
                      <span className="client-name">{c.label}</span>
                      {c.connected ? (
                        <Badge tone="ok" dot>
                          {t("connect.oneClick.statusConnected")}
                        </Badge>
                      ) : c.installed ? (
                        <Badge>{t("connect.oneClick.statusDetected")}</Badge>
                      ) : null}
                    </div>
                    {c.path ? <span className="small muted mono truncate">{c.path}</span> : null}
                    {needsRestart ? (
                      <span className="small warn-text">
                        {t("connect.oneClick.restartHint", { label: c.label })}
                      </span>
                    ) : null}
                  </div>
                  <div className="client-actions">
                    {deeplink && !c.connected ? (
                      <a className="btn btn-sm btn-ghost" href={deeplink}>
                        <Icon name="external" size={14} /> {t("connect.deeplink.install")}
                      </a>
                    ) : null}
                    {c.connected ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        busy={busyClient === c.id}
                        disabled={busyClient !== null}
                        onClick={() => void disconnectClient(c)}
                      >
                        {t("connect.oneClick.disconnect")}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="primary"
                        icon="plug"
                        busy={busyClient === c.id}
                        disabled={busyClient !== null}
                        onClick={() => void connectClient(c)}
                      >
                        {t("connect.oneClick.connect")}
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {detectedClients.length > 0 && otherClients.length > 0 ? (
            <Button
              size="sm"
              variant="ghost"
              icon={showOtherClients ? "chevronUp" : "chevronDown"}
              onClick={() => setShowOtherClients((v) => !v)}
            >
              {showOtherClients
                ? t("connect.oneClick.hideOther")
                : t("connect.oneClick.showOther", { count: otherClients.length })}
            </Button>
          ) : null}
          {keyed ? (
            <InlineAlert tone="info">
              {t("connect.oneClick.keyEnvHint", { envVar: "PLUGHIVE_ACCESS_KEY" })}
            </InlineAlert>
          ) : null}
          <details className="connect-manual">
            <summary>
              <Icon name="chevronRight" className="details-chevron" />
              {t("connect.manualSetup")}
            </summary>
            {manualBody}
          </details>
        </div>
      ) : (
        <>
          <div className="connect-deeplinks">
            <a className="btn btn-sm btn-secondary" href={cursorLink}>
              <Icon name="external" size={14} /> {t("connect.deeplink.openIn", { label: "Cursor" })}
            </a>
            <a className="btn btn-sm btn-secondary" href={vscodeLink}>
              <Icon name="external" size={14} />{" "}
              {t("connect.deeplink.openIn", { label: "VS Code" })}
            </a>
          </div>
          {profile === "default" ? (
            <p className="small muted connect-tray">
              <Icon name="info" /> {t("connect.tray.before")}
              <strong>{t("connect.tray.strong")}</strong>
              {t("connect.tray.after")}
            </p>
          ) : null}
          {manualBody}
        </>
      )}
    </div>
  );
}

/** A live line: waiting for the first agent, then who connected, plus 15s troubleshooting accordion. */
export function AgentStatus({
  profile,
  waiting = t("connect.statusWaiting"),
  endpointUrl,
  keyed = false,
}: {
  profile?: string;
  waiting?: string;
  endpointUrl?: string;
  keyed?: boolean;
}) {
  const names = useAgents(true, profile ? { profile } : {});
  const on = names.length > 0;
  const [timedOut, setTimedOut] = useState(false);

  useEffect(() => {
    if (on) {
      setTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => setTimedOut(true), TROUBLESHOOT_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [on]);

  return (
    <div className="agent-status-wrap">
      <p
        // biome-ignore lint/a11y/useSemanticElements: live status line; output is for form results
        className={on ? "agent-status agent-status-on" : "agent-status"}
        role="status"
        aria-live="polite"
      >
        {on ? <Icon name="check" size={14} /> : <span className="live-dot" aria-hidden="true" />}
        <span>
          <strong>{t("connect.connectedCount", { count: names.length })}</strong>
          <span className="agent-status-text">{on ? agentSummary(names) : waiting}</span>
        </span>
      </p>
      {!on && timedOut ? (
        <details className="connect-troubleshoot" open>
          <summary>
            <Icon name="chevronRight" className="details-chevron" />
            {t("connect.troubleshoot.summary")}
          </summary>
          <ul className="small muted connect-troubleshoot-list">
            <li>{t("connect.troubleshoot.restart")}</li>
            <li>
              {endpointUrl
                ? t("connect.troubleshoot.endpointWithUrl", { url: endpointUrl })
                : t("connect.troubleshoot.endpoint")}
            </li>
            {keyed ? <li>{t("connect.troubleshoot.accessKey")}</li> : null}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
