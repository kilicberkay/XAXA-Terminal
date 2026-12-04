/** Desteklenen diller. Ad her zaman kendi dilinde gösterilir. */
export const LOCALES = [
  { code: "en", name: "English" },
  { code: "tr", name: "Türkçe" },
  { code: "es", name: "Español" },
  { code: "de", name: "Deutsch" },
  { code: "fr", name: "Français" },
  { code: "pt-BR", name: "Português (Brasil)" },
  { code: "ru", name: "Русский" },
  { code: "zh-CN", name: "简体中文" },
  { code: "id", name: "Bahasa Indonesia" },
  { code: "ar", name: "العربية" },
] as const;

export type Locale = (typeof LOCALES)[number]["code"];
export type Language = Locale | "system";

/** Sağdan sola yazılan diller */
export const RTL: readonly Locale[] = ["ar"];

export const isLocale = (v: unknown): v is Locale => LOCALES.some((l) => l.code === v);

/** Tarayıcı dil listesinden ilk kullanılabilir dil: tam eşleşme (pt-BR), sonra ana dil (pt → pt-BR); yoksa İngilizce. */
export function detectLocale(langs: readonly string[], available: readonly Locale[] = LOCALES.map((l) => l.code)): Locale {
  for (const lang of langs) {
    const exact = available.find((c) => c.toLowerCase() === lang.toLowerCase());
    if (exact) return exact;
    const base = lang.split("-")[0].toLowerCase();
    const byBase = available.find((c) => c.split("-")[0].toLowerCase() === base);
    if (byBase) return byBase;
  }
  return "en";
}
