// The MCP clients the daemon has heard from (GET /api/info `agents` + live SSE
// `event: agent`). Subscribes to `agent` SSE events so connecting a 1st, 2nd, or
// 3rd client updates instantaneously, with a slow /api/info fallback poll while
// waiting for the first agent on older daemons.
import { useEffect, useState } from "react";
import { useApp } from "./app-context";
import { useEvent, useEventReconnect } from "./events";
import { agentNames } from "./onboarding";

export function useAgents(
  watch: boolean,
  opts: { profile?: string; everyMs?: number } = {},
): string[] {
  const { info, reloadInfo } = useApp();
  const [live, setLive] = useState<{ forInfo: typeof info; names: string[] } | null>(null);
  const all = info?.agents ?? [];
  const fromInfo = agentNames(opts.profile ? all.filter((a) => a.profile === opts.profile) : all);

  useEvent("agent", (ev) => {
    if (!opts.profile) {
      setLive({ forInfo: info, names: [...new Set(ev.names)] });
    }
    reloadInfo();
  });

  useEventReconnect(() => {
    if (watch) reloadInfo();
  });

  const names = !opts.profile && live && live.forInfo === info ? live.names : fromInfo;
  const waiting = watch && names.length === 0;
  const every = opts.everyMs ?? 3000;
  useEffect(() => {
    if (!waiting) return;
    const t = window.setInterval(() => {
      if (!document.hidden) reloadInfo();
    }, every);
    return () => window.clearInterval(t);
  }, [waiting, every, reloadInfo]);
  return names;
}
