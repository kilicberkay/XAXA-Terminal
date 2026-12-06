import { detectLocale, LOCALES, RTL, type Locale } from "./locales";
import { settings } from "./settings.svelte";

/** Çoğul biçimler Intl.PluralRules kategorileriyle seçilir; "other" zorunlu. */
type Plural = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };
type Dict = Record<string, string | Plural>;
export type Params = Record<string, string | number>;

// locales/<dil>/<bölüm>.json: bölüm dosyaları dil başına tek sözlükte birleşir.
// İngilizce (yedek) pakete gömülür; diğer diller seçilince yüklenir. Her dilin index.ts'i bölümlerini
// birleştirir: dil başına tek parça ve tek istek (yeni dilde index.ts eksikse i18n.test.ts yakalar).
const enFiles = import.meta.glob<Dict>("../locales/en/*.json", { eager: true, import: "default" });
const lazyFiles = import.meta.glob<Dict>(["../locales/*/index.ts", "!../locales/en/index.ts"], { import: "default" });
const langOf = (path: string) => path.split("/").at(-2) as Locale;
let dicts = $state.raw<Partial<Record<Locale, Dict>>>({ en: Object.assign({}, ...Object.values(enFiles)) });
const loading = new Map<Locale, Promise<void>>();

/** Dil sözlüğünü yükler; yüklüyse ya da sözlüğü yoksa hemen biter. Hata olursa İngilizce kalır. */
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
        loading.delete(lang); // sonraki seçimde yeniden denensin
        console.error("dil yüklenemedi:", lang, e);
      },
    );
    loading.set(lang, p);
  }
  return p;
}

/** Sözlüğü olan diller (ayarlardaki seçici yalnızca bunları gösterir) */
export const AVAILABLE = LOCALES.filter(
  (l) => l.code === "en" || Object.keys(lazyFiles).some((p) => langOf(p) === l.code),
);

const systemLocale = (): Locale =>
  detectLocale(
    navigator.languages,
    AVAILABLE.map((l) => l.code),
  );

const state = $state({ system: systemLocale() });

/** Etkin dil: ayardaki seçim, "system" ise işletim sistemi dili */
export function locale(): Locale {
  const l = settings.language;
  if (l !== "system" && dicts[l]) return l;
  return dicts[state.system] ? state.system : "en";
}

/** İstenen dil (henüz yüklenmemiş olabilir) */
const wanted = (): Locale => (settings.language !== "system" ? settings.language : state.system);

/** Açılış: ilk çizimden önce beklenir ki metinler İngilizceden sonra dile atlamasın (main.ts) */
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

/** Anahtar sözlükte var mı (etkin dil ya da İngilizce) */
export const has = (key: string): boolean => lookup(key) !== undefined;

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
    void loadLocale(wanted());
  });
  $effect(() => {
    document.documentElement.lang = locale();
    document.documentElement.dir = isRtl() ? "rtl" : "ltr";
  });
});
