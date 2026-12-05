import { detectLocale, LOCALES, RTL, type Locale } from "./locales";
import { settings } from "./settings.svelte";

/** Çoğul biçimler Intl.PluralRules kategorileriyle seçilir; "other" zorunlu. */
type Plural = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };
type Dict = Record<string, string | Plural>;
export type Params = Record<string, string | number>;

// locales/<dil>/<bölüm>.json: bölüm dosyaları dil başına tek sözlükte birleşir
const files = import.meta.glob<Dict>("../locales/*/*.json", { eager: true, import: "default" });
const dicts: Partial<Record<Locale, Dict>> = {};
for (const [path, dict] of Object.entries(files)) {
  const lang = path.split("/").at(-2) as Locale;
  dicts[lang] = { ...dicts[lang], ...dict };
}

/** Sözlüğü olan diller (ayarlardaki seçici yalnızca bunları gösterir) */
export const AVAILABLE = LOCALES.filter((l) => dicts[l.code]);

const systemLocale = (): Locale =>
  detectLocale(
    navigator.languages,
    AVAILABLE.map((l) => l.code),
  );

const state = $state({ system: systemLocale() });

/** Etkin dil: ayardaki seçim, "system" ise işletim sistemi dili */
export function locale(): Locale {
  const l = settings.language;
  return l !== "system" && dicts[l] ? l : state.system;
}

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

/** Anahtar sözlükte var mı (etkin dil ya da İngilizce) */
export const has = (key: string): boolean => lookup(key) !== undefined;

/** Çeviri yoksa güvenli yedek metin döner. */
export const tFallback = (key: string, fallback: string, params?: Params): string =>
  has(key) ? t(key, params) : fallback;

/**
 * Çeviri: `{ad}` yer tutucuları params ile doldurulur. Değer çoğul nesnesiyse params.count ile biçim seçilir.
 * Bilinmeyen anahtar olduğu gibi döner (eksik çeviri ekranda görünür, test yakalar).
 */
export function t(key: string, params?: Params): string {
  let v = lookup(key);
  if (v === undefined) return key;
  if (typeof v !== "string") {
    const n = Number(params?.count ?? 0);
    v = v[getPluralRules(locale()).select(n)] ?? v.other;
  }
  return params ? v.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m)) : v;
}

export interface Segment {
  text: string;
  /** Biçimli parça: <b>…</b> ya da <code>…</code>; düz metin için null */
  tag: "b" | "code" | null;
}

/**
 * Biçimli çeviri: değerdeki <b>…</b> ve <code>…</code> parçalara ayrılır; HTML olarak yorumlanmaz
 * (parametreler kaçışsız metin olarak kalır). Kelime sırası dile göre değişebildiği için cümle bölünmez.
 */
export function rich(key: string, params?: Params): Segment[] {
  const out: Segment[] = [];
  const s = t(key, params);
  const re = /<(b|code)>(.*?)<\/\1>/gs;
  let last = 0;
  for (let m; (m = re.exec(s)); last = re.lastIndex) {
    if (m.index > last) out.push({ text: s.slice(last, m.index), tag: null });
    out.push({ text: m[2], tag: m[1] as "b" | "code" });
  }
  if (last < s.length) out.push({ text: s.slice(last), tag: null });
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
 * Rust komut hataları: "err.anahtar" ya da "err.anahtar|{json parametreler}". Sözlükte olmayan ya da
 * bu biçimde olmayan metin (ör. işletim sistemi hatası) olduğu gibi gösterilir.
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
    document.documentElement.lang = locale();
    document.documentElement.dir = isRtl() ? "rtl" : "ltr";
  });
});
