// One secret: present or not, where it comes from, set / replace / remove / test.
// The value is sent once on save and never shown again.
import { type FormEvent, useId, useState } from "react";
import { t } from "../i18n";
import { ApiError, api, errorMessage } from "../lib/api";
import type { SecretRow, SecretTestResponse } from "../lib/types";
import { Dialog } from "./Dialog";
import { useToast } from "./Toast";
import { Badge, Button, ExternalLink, PasswordInput } from "./ui";

/** The source value ("keychain", "file", ...) -> its message key. */
const SOURCE_KEY: Record<string, string> = {
  keychain: "packs.secret.source.keychain",
  file: "packs.secret.source.file",
  memory: "packs.secret.source.memory",
  env: "packs.secret.source.env",
};

export function sourceLabel(source: string | null): string {
  if (!source) return "";
  const key = SOURCE_KEY[source];
  return key ? t(key) : source;
}

export async function saveSecret(pack: string, name: string, value: string): Promise<void> {
  await api.put(`/api/secrets/${encodeURIComponent(pack)}/${encodeURIComponent(name)}`, { value });
}

export async function testSecret(
  pack: string,
  name: string,
  value?: string,
): Promise<SecretTestResponse | null> {
  try {
    return await api.post<SecretTestResponse>(
      `/api/secrets/${encodeURIComponent(pack)}/${encodeURIComponent(name)}/test`,
      value !== undefined ? { value } : {},
    );
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
      return null; // Older daemon without /test endpoint.
    }
    throw err;
  }
}

export function SecretEditor({
  row,
  onChanged,
  compact,
  autoOpen,
  focusOnOpen,
}: {
  row: SecretRow;
  onChanged: (row: SecretRow, action: "set" | "removed") => void;
  compact?: boolean;
  autoOpen?: boolean;
  /** Focus the key field when it opens on its own (autoOpen). */
  focusOnOpen?: boolean;
}) {
  const toast = useToast();
  const id = useId();
  const [editing, setEditing] = useState(!!autoOpen && !row.present);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState<"save" | "saveTest" | "test" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [probe, setProbe] = useState<SecretTestResponse | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const label = row.label ?? row.name;
  const fromEnv = row.source === "env";

  const commitSave = async (v: string, verify: boolean) => {
    setBusy(verify ? "saveTest" : "save");
    setError(null);
    setProbe(null);
    try {
      let result: SecretTestResponse | null = null;
      if (verify) {
        result = await testSecret(row.pack, row.name, v);
        if (result && result.status === "invalid") {
          setProbe(result);
          setError(result.message || t("packs.secret.testInvalid"));
          return;
        }
        if (result && result.status === "error") {
          setProbe(result);
          setError(result.message || t("packs.secret.testError"));
          return;
        }
      }
      await saveSecret(row.pack, row.name, v);
      setValue("");
      setEditing(false);
      if (result?.status === "ok") {
        setProbe(result);
        toast.ok(t("packs.secret.savedVerified", { label }));
      } else if (result?.status === "unverifiable") {
        setProbe(result);
        toast.ok(t("packs.secret.savedUnverifiable", { label }));
      } else {
        toast.ok(t("packs.secret.saved", { label }));
      }
      onChanged(
        { ...row, present: true, source: row.source && row.source !== "env" ? row.source : null },
        "set",
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const v = value.trim();
    if (!v) {
      setError(t("packs.secret.errorPasteFirst"));
      return;
    }
    await commitSave(v, false);
  };

  const saveAndTest = async () => {
    const v = value.trim();
    if (!v) {
      setError(t("packs.secret.errorPasteFirst"));
      return;
    }
    await commitSave(v, true);
  };

  const runProbe = async () => {
    setBusy("test");
    setError(null);
    try {
      const result = await testSecret(row.pack, row.name);
      if (!result) {
        toast.show({ tone: "info", text: t("packs.secret.testUnsupported") });
        return;
      }
      setProbe(result);
      if (result.status === "ok") toast.ok(result.message || t("packs.secret.testOk"));
      else if (result.status === "invalid")
        toast.error(result.message || t("packs.secret.testInvalid"));
      else toast.show({ tone: "info", text: result.message || t("packs.secret.testUnverifiable") });
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    setBusy("remove");
    try {
      await api.del(`/api/secrets/${encodeURIComponent(row.pack)}/${encodeURIComponent(row.name)}`);
      toast.ok(t("packs.secret.removed", { label }));
      setConfirmDelete(false);
      setProbe(null);
      onChanged({ ...row, present: false, source: null }, "removed");
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={`secret ${compact ? "secret-compact" : ""}`}>
      <div className="secret-head">
        <div className="secret-name">
          <span className="secret-label">{label}</span>
          <code className="muted small">{row.name}</code>
        </div>
        <div className="secret-status">
          {row.present ? (
            <Badge tone="ok" dot>
              {t("packs.secret.set")}
              {row.source ? t("packs.secret.setIn", { source: sourceLabel(row.source) }) : ""}
            </Badge>
          ) : compact ? null : row.required ? (
            <Badge tone="warn" dot>
              {t("packs.secret.notSet")}
            </Badge>
          ) : (
            <Badge dot>{t("packs.secret.notSetOptional")}</Badge>
          )}
          {!row.granted ? <Badge tone="warn">{t("packs.secret.notGranted")}</Badge> : null}
          {probe && !editing ? (
            <Badge
              tone={
                probe.status === "ok"
                  ? "ok"
                  : probe.status === "invalid"
                    ? "danger"
                    : probe.status === "error"
                      ? "warn"
                      : "neutral"
              }
            >
              {probe.status === "ok"
                ? t("packs.secret.verified")
                : probe.status === "invalid"
                  ? t("packs.secret.invalidBadge")
                  : t("packs.secret.unverifiableBadge")}
            </Badge>
          ) : null}
        </div>
      </div>
      {editing ? (
        <form className="secret-form" onSubmit={submit} noValidate>
          <label htmlFor={id} className="visually-hidden">
            {label}
          </label>
          <PasswordInput
            id={id}
            label={label}
            value={value}
            onChange={(v) => {
              setValue(v);
              setError(null);
              setProbe(null);
            }}
            placeholder={
              row.present ? t("packs.secret.placeholderNew") : t("packs.secret.placeholderFirst")
            }
            autoComplete="new-password"
            autoFocus={!autoOpen || focusOnOpen}
            invalid={!!error}
            describedBy={error ? `${id}-error` : undefined}
          />
          <Button
            type="button"
            variant="primary"
            busy={busy === "saveTest"}
            disabled={busy !== null}
            onClick={() => void saveAndTest()}
          >
            {t("packs.secret.saveAndTest")}
          </Button>
          <Button type="submit" variant="secondary" busy={busy === "save"} disabled={busy !== null}>
            {t("packs.secret.save")}
          </Button>
          {row.present || !autoOpen ? (
            <Button
              variant="ghost"
              disabled={busy !== null}
              onClick={() => {
                setEditing(false);
                setValue("");
                setError(null);
              }}
            >
              {t("packs.secret.cancel")}
            </Button>
          ) : null}
          {row.help_url ? (
            <span className="secret-help">
              <ExternalLink href={row.help_url}>{t("packs.secret.getKey")}</ExternalLink>
            </span>
          ) : null}
          {error ? (
            <p className="field-error secret-error" id={`${id}-error`} role="alert">
              {error}
            </p>
          ) : null}
        </form>
      ) : (
        <div className="secret-actions">
          <Button
            size="sm"
            variant={row.present ? "secondary" : "primary"}
            icon="key"
            onClick={() => setEditing(true)}
            aria-label={
              row.present
                ? t("packs.secret.replaceAria", { label })
                : t("packs.secret.setAria", { label })
            }
          >
            {row.present ? t("packs.secret.replace") : t("packs.secret.setKey")}
          </Button>
          {row.present ? (
            <Button
              size="sm"
              variant="ghost"
              icon="check"
              busy={busy === "test"}
              disabled={busy !== null}
              onClick={() => void runProbe()}
              aria-label={t("packs.secret.testAria", { label })}
            >
              {t("packs.secret.test")}
            </Button>
          ) : null}
          {row.present && !fromEnv ? (
            <Button
              size="sm"
              variant="ghost"
              icon="trash"
              onClick={() => setConfirmDelete(true)}
              aria-label={t("packs.secret.removeAria", { label })}
            >
              {t("packs.secret.remove")}
            </Button>
          ) : null}
          {row.help_url ? (
            <ExternalLink href={row.help_url}>{t("packs.secret.getKey")}</ExternalLink>
          ) : null}
        </div>
      )}
      {probe && !editing && probe.message ? (
        <p className={`small ${probe.status === "invalid" ? "danger-text" : "muted"}`}>
          {probe.message}
        </p>
      ) : null}
      {fromEnv ? <p className="muted small">{t("packs.secret.envNote")}</p> : null}
      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={t("packs.secret.removeTitle", { label })}
        size="sm"
        role="alertdialog"
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmDelete(false)} data-autofocus>
              {t("packs.secret.keepIt")}
            </Button>
            <Button variant="danger" busy={busy === "remove"} onClick={remove}>
              {t("packs.secret.removeKey")}
            </Button>
          </>
        }
      >
        <p>{t("packs.secret.removeBody")}</p>
      </Dialog>
    </div>
  );
}
