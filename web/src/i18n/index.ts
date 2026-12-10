// Dashboard translations.
//
// Every language is a folder of JSON files under ./locales/<code>/, one file
// per area of the dashboard (common.json, settings.json, ...). To add a
// language, copy locales/en to locales/<code> (a BCP 47 code such as "fr" or
// "pt-BR"), set "name" in its _meta.json, and translate the values. Nothing
// else needs to change: the folder is picked up at build time and the
// language appears in Settings. Keys missing from a translation fall back to
// English, so a partial translation still works.
//
// A key is "<file>.<path.inside.the.file>", e.g. t("settings.theme.label").
// Messages may hold {placeholders}: t("jobs.ran", { name: "x" }). Pass
// { count } to pick a plural form: the key's object holds "one", "other" and
// any other form the language needs (zero, two, few, many) as named by
// Intl.PluralRules, and {count} inside it shows the number formatted for the
// language.

type Messages = Record<string, string>;
type Tree = { [k: string]: string | Tree };

export interface LocaleInfo {
  code: string;
  /** The language's own name for itself: "English", "Español". */
  name: string;
}

const metaFiles = import.meta.glob("./locales/*/_meta.json", {
  eager: true,
  import: "default",
}) as Record<string, Record<string, unknown>>;

const localeFiles = import.meta.glob(["./locales/*/*.json", "!./locales/*/_meta.json"], {
  import: "default",
}) as Record<string, () => Promise<Tree>>;

const catalogs = new Map<string, Messages>();
const loading = new Map<string, Promise<void>>();
const meta = new Map<string, LocaleInfo>();
const filesByLocale = new Map<string, Array<{ file: string; load: () => Promise<Tree> }>>();

function flatten(tree: Tree, prefix: string, out: Messages): void {
  for (const [k, v] of Object.entries(tree)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") out[key] = v;
    else flatten(v, key, out);
  }
}

const META_PATH = /\.\/locales\/([^/]+)\/_meta\.json$/;
for (const [path, data] of Object.entries(metaFiles)) {
  const m = path.match(META_PATH);
  if (!m) continue;
  const code = m[1] as string;
  meta.set(code, { code, name: String(data?.name ?? code) });
}

const FILE_PATH = /\.\/locales\/([^/]+)\/([^/]+)\.json$/;
for (const [path, load] of Object.entries(localeFiles)) {
  const m = path.match(FILE_PATH);
  if (!m) continue;
  const code = m[1] as string;
  const file = m[2] as string;
  const list = filesByLocale.get(code) ?? [];
  list.push({ file, load });
  filesByLocale.set(code, list);
  if (!meta.has(code)) meta.set(code, { code, name: code });
}

export const DEFAULT_LOCALE = "en";
const STORAGE_KEY = "plughive.locale";

function hasLocale(code: string): boolean {
  return filesByLocale.has(code);
}

/** Load one locale's JSON bundle on demand (deduplicated). */
export async function loadLocale(code: string): Promise<void> {
  if (!hasLocale(code) || catalogs.has(code)) return;
  const pending = loading.get(code);
  if (pending) return pending;
  const entries = filesByLocale.get(code) ?? [];
  const task = Promise.all(
    entries.map(async ({ file, load }) => ({ file, tree: await load() })),
  ).then((loaded) => {
    const cat: Messages = {};
    for (const { file, tree } of loaded) flatten(tree, file, cat);
    catalogs.set(code, cat);
    loading.delete(code);
  });
  loading.set(code, task);
  return task;
}

/** Load the active locale (and English fallback when needed) before rendering. */
export async function ensureLocale(code: string = current): Promise<void> {
  const target = hasLocale(code) ? code : DEFAULT_LOCALE;
  if (target === DEFAULT_LOCALE) {
    await loadLocale(DEFAULT_LOCALE);
  } else {
    await Promise.all([loadLocale(DEFAULT_LOCALE), loadLocale(target)]);
  }
}

/** The languages there are translations for, English first, then by name. */
export function availableLocales(): LocaleInfo[] {
  return [...filesByLocale.keys()]
    .map((code) => meta.get(code) ?? { code, name: code })
    .sort((a, b) =>
      a.code === DEFAULT_LOCALE ? -1 : b.code === DEFAULT_LOCALE ? 1 : a.name.localeCompare(b.name),
    );
}

/** The best supported language for a list of preferred ones ("es-MX" -> "es"). */
export function matchLocale(preferred: readonly string[]): string {
  const codes = [...filesByLocale.keys()];
  const base = (c: string) => c.split("-")[0]?.toLowerCase();
  for (const p of preferred) {
    const exact = codes.find((c) => c.toLowerCase() === p.toLowerCase());
    if (exact) return exact;
    const near = codes.find((c) => base(c) === base(p));
    if (near) return near;
  }
  return DEFAULT_LOCALE;
}

/** The browser's preferred supported language, ignoring any saved override. */
export function browserLocale(preferred?: readonly string[]): string {
  if (preferred) return matchLocale(preferred);
  const nav = globalThis.navigator;
  return matchLocale(nav?.languages?.length ? nav.languages : nav?.language ? [nav.language] : []);
}

/** Show the first-run language prompt only when the browser prefers a non-English supported locale and none is saved. */
export function shouldShowLanguageWelcome(preferred?: readonly string[]): boolean {
  if (hasChosenLocale()) return false;
  return browserLocale(preferred) !== DEFAULT_LOCALE;
}

function initialLocale(): string {
  try {
    const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (saved && hasLocale(saved)) return saved;
  } catch {
    // Storage can be unavailable (private window).
  }
  return browserLocale();
}

let current = initialLocale();
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

function applyToDocument(): void {
  if (typeof document !== "undefined") document.documentElement.lang = current;
}
applyToDocument();

export function getLocale(): string {
  return current;
}

/** Switch language, remember the choice, and tell subscribers (the app re-renders). */
export function setLocale(code: string): void {
  if (!hasLocale(code)) return;
  const changed = code !== current;
  current = code;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, code);
  } catch {
    // The choice lasts for this page.
  }
  applyToDocument();
  if (catalogs.has(code)) {
    if (changed) notify();
  } else {
    void ensureLocale(code).then(() => {
      if (current === code) notify();
    });
  }
}

/** Whether someone picked a language here (vs. it being guessed from the browser). */
export function hasChosenLocale(): boolean {
  try {
    const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
    return !!saved && hasLocale(saved);
  } catch {
    return false;
  }
}

export function subscribeLocale(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Placeholder values; numbers are formatted for the language, null shows as nothing. */
export type Params = Record<string, string | number | null>;

const pluralRules = new Map<string, Intl.PluralRules>();
function pluralForm(locale: string, n: number): string {
  let pr = pluralRules.get(locale);
  if (!pr) {
    pr = new Intl.PluralRules(locale);
    pluralRules.set(locale, pr);
  }
  return pr.select(n);
}

function lookup(locale: string, key: string, count: number | undefined): string | undefined {
  const cat = catalogs.get(locale);
  if (!cat) return undefined;
  if (count !== undefined && cat[key] === undefined) {
    if (count === 0 && cat[`${key}.zero`] !== undefined) return cat[`${key}.zero`];
    return cat[`${key}.${pluralForm(locale, count)}`] ?? cat[`${key}.other`];
  }
  return cat[key];
}

function formatNumberFor(n: number): string {
  return new Intl.NumberFormat(current).format(n);
}

/** Translate a key into the current language. Unknown keys come back as the key. */
export function t(key: string, params?: Params): string {
  const count = typeof params?.count === "number" ? params.count : undefined;
  const msg = lookup(current, key, count) ?? lookup(DEFAULT_LOCALE, key, count);
  if (msg === undefined) {
    if (import.meta.env?.DEV) console.warn(`[i18n] missing key: ${key}`);
    return key;
  }
  if (!params) return msg;
  return msg.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const v = params[name];
    if (v === undefined) return whole;
    if (v === null) return "";
    return typeof v === "number" ? formatNumberFor(v) : v;
  });
}

/** Every flattened key of one language, for tests and tooling. */
export function catalog(code: string): Readonly<Messages> {
  return catalogs.get(code) ?? {};
}
