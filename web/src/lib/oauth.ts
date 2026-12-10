// Shared OAuth mount sign-in helper used by both MountsPage and inline GoalPlan.
import { useEffect, useRef, useState } from "react";
import { useToast } from "../components/Toast";
import { t } from "../i18n";
import { api, errorMessage } from "./api";
import type { MountInfo } from "./types";

/** How often the page asks whether a sign-in in the other tab has finished. */
const SIGN_IN_POLL_MS = 2000;
/** The daemon forgets a sign-in after ten minutes; stop asking a little later. */
const SIGN_IN_POLL_LIMIT_MS = 11 * 60_000;

interface OAuthStatus {
  signed_in: boolean;
  pending: boolean;
  connected: boolean;
  error: string | null;
}

/** True when running inside the Tauri desktop webview (where on_navigation opens external browser). */
export function isTauriWebview(
  win: Record<string, unknown> | undefined = typeof window !== "undefined"
    ? (window as unknown as Record<string, unknown>)
    : undefined,
  ua: string = typeof navigator !== "undefined" ? navigator.userAgent : "",
): boolean {
  if (!win) return false;
  return (
    "__TAURI_INTERNALS__" in win || "__TAURI__" in win || "isTauri" in win || /\bTauri\b/i.test(ua)
  );
}

/** Only allow http(s) URLs from OAuth start responses. */
export function safeOAuthUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:" || u.protocol === "http:") return u.href;
  } catch {
    return null;
  }
  return null;
}

/**
 * Sign in to an OAuth mount: opens the vendor's page in a new tab (or external
 * browser inside Tauri), falls back to an inline link if a browser popup
 * blocker blocks window.open, and polls until sign-in completes.
 */
export function useMountOAuthSignIn(mount: Pick<MountInfo, "id" | "name">, onDone: () => void) {
  const toast = useToast();
  const [busy, setBusy] = useState<"start" | "signout" | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [blockedUrl, setBlockedUrl] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  const stop = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    setWaiting(false);
    setBlockedUrl(null);
  };

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const poll = (until: number) => {
    timer.current = window.setTimeout(async () => {
      try {
        const s = await api.get<OAuthStatus>(`/api/mounts/${mount.id}/oauth`);
        if (s.signed_in) {
          stop();
          toast.ok(t("mounts.signIn.signedInTo", { name: mount.name }));
          onDone();
          return;
        }
        if (!s.pending) {
          stop();
          onDone();
          return;
        }
      } catch {
        // The daemon may be restarting: keep asking until the time is up.
      }
      if (Date.now() < until) poll(until);
      else stop();
    }, SIGN_IN_POLL_MS);
  };

  const signIn = async () => {
    // Open the tab inside the click, so no popup blocker stops it; the address follows.
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    setBusy("start");
    setBlockedUrl(null);
    try {
      const r = await api.post<{ authorization_url: string }>(
        `/api/mounts/${mount.id}/oauth/start`,
        {},
      );
      const href = safeOAuthUrl(r.authorization_url);
      if (!href) {
        tab?.close();
        toast.error(t("mounts.signIn.badLink"));
        return;
      }
      if (tab) {
        tab.location.href = href;
      } else if (isTauriWebview()) {
        // Desktop app intercepts cross-origin navigation and hands it to the system browser.
        window.location.assign(href);
      } else {
        // Browser popup blocker blocked window.open: keep this tab and show an inline link.
        setBlockedUrl(href);
      }
      setWaiting(true);
      onDone();
      if (timer.current !== null) window.clearTimeout(timer.current);
      poll(Date.now() + SIGN_IN_POLL_LIMIT_MS);
    } catch (e) {
      tab?.close();
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const signOut = async () => {
    setBusy("signout");
    stop();
    try {
      await api.del(`/api/mounts/${mount.id}/oauth`);
      toast.ok(t("mounts.signIn.signedOutOf", { name: mount.name }));
      onDone();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return { busy, waiting, blockedUrl, signIn, signOut };
}
