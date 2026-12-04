import { tick } from "svelte";
import { isLocale, type Language } from "./locales";
import { reveal } from "./theme-reveal";

export type Theme = "light" | "dark" | "system";
export type CursorStyle = "block" | "bar" | "underline";

export interface Settings {
  theme: Theme;
  fontSize: number;
  scrollback: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  copyOnSelect: boolean;
  /** SSH sekmesindeki dosya paneli genişliği (px) */
  sidePanelWidth: number;
  /** Uzak dosyaları açan yerel editör komutu/yolu; boşsa sistem varsayılanı */
  externalEditor: string;
  /** Hareketsizlikten sonra kasayı kilitle (dakika); 0 = hiçbir zaman */
  autoLockMinutes: number;
  /** Pencereyi ekran görüntüsü/kayıttan gizle (Windows, macOS) */
  contentProtection: boolean;
  /** Kasa açılınca son açık sekmeleri (yerel kabuklar, SSH profilleri, bölmeler) geri yükle */
  restoreTabs: boolean;
  /** Beklenmedik kopmada SSH bağlantısını kendiliğinden yeniden kur (yalnızca sorusuz bağlanabilenler) */
  autoReconnect: boolean;
  /** Açılışta GitHub'dan imzalı güncelleme denetle; null = kullanıcı henüz seçmedi (kurulumda sorulur) */
  checkUpdates: boolean | null;
  /** Arayüz dili; "system" = işletim sistemi dili */
  language: Language;
}

export const AUTO_LOCK_OPTIONS = [0, 5, 15, 30, 60];

const KEY = "xaxa.settings";
const DEFAULTS: Settings = {
  theme: "system",
  fontSize: 13,
  scrollback: 10000,
  cursorStyle: "block",
  cursorBlink: true,
  copyOnSelect: false,
  sidePanelWidth: 300,
  externalEditor: "",
  autoLockMinutes: 15,
  contentProtection: false,
  restoreTabs: true,
  autoReconnect: true,
  checkUpdates: null,
  language: "system",
};

export const MAX_EDITOR_LEN = 260;
export const cleanEditor = (v: unknown): string => (typeof v === "string" ? v.trim().slice(0, MAX_EDITOR_LEN) : "");

export const clamp = (v: unknown, min: number, max: number, def: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def;

function load(): Settings {
  let raw: Partial<Settings> = {};
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    // "null" kaydı raw.theme okumasında uygulamayı açılışta çökertirdi
    if (v && typeof v === "object") raw = v;
  } catch {
    // bozuk kayıt: varsayılanlarla devam
  }
  return {
    theme: raw.theme === "light" || raw.theme === "dark" ? raw.theme : "system",
    fontSize: clamp(raw.fontSize, 10, 24, DEFAULTS.fontSize),
    scrollback: clamp(raw.scrollback, 1000, 100000, DEFAULTS.scrollback),
    cursorStyle: raw.cursorStyle === "bar" || raw.cursorStyle === "underline" ? raw.cursorStyle : "block",
    cursorBlink: typeof raw.cursorBlink === "boolean" ? raw.cursorBlink : DEFAULTS.cursorBlink,
    copyOnSelect: raw.copyOnSelect === true,
    sidePanelWidth: clamp(raw.sidePanelWidth, 220, 4000, DEFAULTS.sidePanelWidth),
    externalEditor: cleanEditor(raw.externalEditor),
    autoLockMinutes: AUTO_LOCK_OPTIONS.includes(raw.autoLockMinutes as number)
      ? (raw.autoLockMinutes as number)
      : DEFAULTS.autoLockMinutes,
    contentProtection: raw.contentProtection === true,
    restoreTabs: typeof raw.restoreTabs === "boolean" ? raw.restoreTabs : DEFAULTS.restoreTabs,
    autoReconnect: typeof raw.autoReconnect === "boolean" ? raw.autoReconnect : DEFAULTS.autoReconnect,
    checkUpdates: typeof raw.checkUpdates === "boolean" ? raw.checkUpdates : null,
    language: isLocale(raw.language) ? raw.language : "system",
  };
}

export const settings = $state<Settings>(load());
/** Etkin tema (Sistem seçiliyse işletim sistemi tercihine göre) */
export const ui = $state({ dark: false });

const media = matchMedia("(prefers-color-scheme: dark)");

/** Bir sonraki tema değişikliğinde dalganın çıkacağı düğme */
let revealOrigin: Element | null = null;

function applyTheme(): void {
  const dark = settings.theme === "system" ? media.matches : settings.theme === "dark";
  const origin = revealOrigin;
  revealOrigin = null;
  if (dark === ui.dark && document.documentElement.classList.contains("dark") === dark) return;
  reveal(async () => {
    ui.dark = dark;
    document.documentElement.classList.toggle("dark", dark);
    // Yeni görünüm yakalanmadan önce ikonlar vb. güncellensin
    await tick();
  }, origin);
}

media.addEventListener("change", applyTheme);

$effect.root(() => {
  $effect(() => {
    localStorage.setItem(KEY, JSON.stringify(settings));
    applyTheme();
  });
});

applyTheme();

/** origin: tıklanan düğme; yeni tema oradan dalgayla yayılır */
export function setTheme(theme: Theme, origin?: Element | null): void {
  revealOrigin = origin ?? null;
  settings.theme = theme;
}

export function toggleTheme(origin?: Element | null): void {
  setTheme(ui.dark ? "light" : "dark", origin);
}
