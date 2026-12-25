import { detectLocale, LOCALES, RTL, type Locale } from "./locales";
import { keyLabel, settings } from "./settings.svelte";

/** Plural forms are picked by Intl.PluralRules categories; "other" is required. */
type Plural = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };
type Dict = Record<string, string | Plural>;
export type Params = Record<string, string | number>;

// locales/<lang>/<section>.json: section files merge into one dictionary per language.
// English (fallback) is bundled; other languages load when selected. Each language's index.ts merges
// its sections: one chunk and one request per language (i18n.test.ts catches a new language missing index.ts).
const enFiles = import.meta.glob<Dict>("../locales/en/*.json", { eager: true, import: "default" });
const lazyFiles = import.meta.glob<Dict>(["../locales/*/index.ts", "!../locales/en/index.ts"], { import: "default" });
const langOf = (path: string) => path.split("/").at(-2) as Locale;
let dicts = $state.raw<Partial<Record<Locale, Dict>>>({ en: Object.assign({}, ...Object.values(enFiles)) });
const loading = new Map<Locale, Promise<void>>();

/** Loads a language dictionary; resolves at once if loaded or if there is no dictionary. Stays English on error. */
export function loadLocale(lang: Locale): Promise<void> {
  if (dicts[lang]) return Promise.resolve();
  let p = loading.get(lang);
  if (!p) {
    const load = Object.entries(lazyFiles).find(([path]) => langOf(path) === lang)?.[1];
    p = Promise.resolve(load?.()).then(
      (d) => {
        if (d) dicts = { ...dicts, [lang]: d };
      },
      (e) => {
        loading.delete(lang); // retry on the next selection
        console.error("failed to load locale:", lang, e);
      },
    );
    loading.set(lang, p);
  }
  return p;
}

/** Languages with a dictionary (the settings picker shows only these) */
export const AVAILABLE = LOCALES.filter(
  (l) => l.code === "en" || Object.keys(lazyFiles).some((p) => langOf(p) === l.code),
);

const systemLocale = (): Locale =>
  detectLocale(
    navigator.languages,
    AVAILABLE.map((l) => l.code),
  );

const state = $state({ system: systemLocale() });
let shown: Locale = "en";

/** Active language: the setting's choice, or the OS language if "system"; until it is loaded, the one shown before */
export function locale(): Locale {
  const l = wanted();
  if (dicts[l]) shown = l;
  return shown;
}

/** Requested language (may not be loaded yet) */
function wanted(): Locale {
  return settings.language !== "system" ? settings.language : state.system;
}

/** Startup: awaited before the first render so text doesn't jump from English to the language (main.ts) */
export const ready: Promise<void> = loadLocale(wanted());

export const isRtl = (): boolean => RTL.includes(locale());

function lookup(key: string): string | Plural | undefined {
  return dicts[locale()]?.[key] ?? dicts.en?.[key];
}

const pluralCache = new Map<Locale, Intl.PluralRules>();
const numFmtCache = new Map<string, Intl.NumberFormat>();
const dateFmtCache = new Map<string, Intl.DateTimeFormat>();

function getPluralRules(loc: Locale): Intl.PluralRules {
  let pr = pluralCache.get(loc);
  if (!pr) {
    pr = new Intl.PluralRules(loc);
    pluralCache.set(loc, pr);
  }
  return pr;
}

/** Whether the key is in the dictionary (active language or English) */
export const has = (key: string): boolean => lookup(key) !== undefined;

function template(key: string, params?: Params): string | undefined {
  const v = lookup(key);
  const text = typeof v !== "object" ? v : (v[getPluralRules(locale()).select(Number(params?.count ?? 0))] ?? v.other);
  // {key:Ctrl+D}: a fixed shortcut, written the way this system does (⌘D). Shortcuts the user can change go through keyHint.
  return text?.replace(/\{key:([^}]+)\}/g, (_, combo: string) => keyLabel(combo));
}

function interpolate(text: string, params: Params): string {
  return text.replace(/\{(\w+)\}/g, (m, name: string) => (Object.hasOwn(params, name) ? String(params[name]) : m));
}

export function t(key: string, params?: Params): string {
  const text = template(key, params);
  if (text === undefined) return key;
  return params ? interpolate(text, params) : text;
}

export interface Segment {
  text: string;
  /** Formatted part: <b>…</b> or <code>…</code>; null for plain text */
  tag: "b" | "code" | null;
}

/**
 * Rich translation: <b>…</b> and <code>…</code> in the value are split into parts; not interpreted as HTML
 * (params stay unescaped text). The sentence is not split, since word order varies by language.
 */
export function rich(key: string, params?: Params): Segment[] {
  const out: Segment[] = [];
  const pattern = template(key, params);
  const s = pattern ?? key;
  const re = /<(b|code)>(.*?)<\/\1>/gs;
  let last = 0;
  for (let m; (m = re.exec(s)); last = re.lastIndex) {
    if (m.index > last) out.push({ text: s.slice(last, m.index), tag: null });
    out.push({ text: m[2], tag: m[1] as "b" | "code" });
  }
  if (last < s.length) out.push({ text: s.slice(last), tag: null });
  // Tags are interpreted only in the translation template. File paths and other values are plain text.
  if (pattern !== undefined && params) {
    for (const segment of out) segment.text = interpolate(segment.text, params);
  }
  return out;
}

export function fmtNumber(n: number, opts?: Intl.NumberFormatOptions): string {
  const loc = locale();
  const key = opts ? `${loc}|${JSON.stringify(opts)}` : loc;
  let fmt = numFmtCache.get(key);
  if (!fmt) {
    if (numFmtCache.size >= 64) numFmtCache.clear();
    fmt = new Intl.NumberFormat(loc, opts);
    numFmtCache.set(key, fmt);
  }
  return fmt.format(n);
}

export function fmtDate(d: Date | number, opts?: Intl.DateTimeFormatOptions): string {
  const loc = locale();
  const key = opts ? `${loc}|${JSON.stringify(opts)}` : loc;
  let fmt = dateFmtCache.get(key);
  if (!fmt) {
    if (dateFmtCache.size >= 64) dateFmtCache.clear();
    fmt = new Intl.DateTimeFormat(loc, opts);
    dateFmtCache.set(key, fmt);
  }
  return fmt.format(d);
}

/**
 * Rust command errors: "err.key" or "err.key|{json params}". Text not in the dictionary or not
 * in this form (e.g. an OS error) is shown as is.
 */
export function translateError(msg: string): string {
  const m = /^(err\.[\w.]+)(?:\|(\{.*\}))?$/s.exec(msg);
  if (!m || !has(m[1])) return msg;
  let params: Params | undefined;
  try {
    params = m[2] ? JSON.parse(m[2]) : undefined;
  } catch {
    return msg;
  }
  if (params) for (const [k, v] of Object.entries(params)) if (typeof v === "string") params[k] = translateError(v);
  return t(m[1], params);
}

addEventListener("languagechange", () => (state.system = systemLocale()));

$effect.root(() => {
  $effect(() => {
    void loadLocale(wanted());
  });
  $effect(() => {
    document.documentElement.lang = locale();
    document.documentElement.dir = isRtl() ? "rtl" : "ltr";
  });
});
