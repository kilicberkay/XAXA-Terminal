import { tick, untrack } from "svelte";
import { isLocale, type Language } from "./locales";
import { reveal } from "./theme-reveal";

export type Theme = "light" | "dark" | "system";
export type CursorStyle = "block" | "bar" | "underline";
export type TerminalScheme = "default" | "dracula" | "nord" | "catppuccin" | "onedark" | "gruvbox";
export const TERMINAL_SCHEMES: TerminalScheme[] = ["default", "dracula", "nord", "catppuccin", "onedark", "gruvbox"];
export type Osc52Mode = "off" | "write" | "readwrite";
export const OSC52_MODES: Osc52Mode[] = ["off", "write", "readwrite"];
export type BellStyle = "none" | "visual" | "sound";
export const BELL_STYLES: BellStyle[] = ["none", "visual", "sound"];
/** Hedefte aynı adlı öğe varsa: sor, üzerine yaz, kaynak daha yeniyse yaz, kaldığı yerden sürdür, yeni adla yaz, atla */
export type OverwritePolicy = "ask" | "overwrite" | "newer" | "resume" | "rename" | "skip";
export const OVERWRITE_POLICIES: OverwritePolicy[] = ["ask", "overwrite", "newer", "resume", "rename", "skip"];
export const MAX_LIMIT_KBPS = 1_000_000;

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
  /** Pencere kapatıldığında uygulamayı sistem tepsisinde çalışır bırakır */
  closeToTray: boolean;
  /** Kasa açılınca son açık sekmeleri (yerel kabuklar, SSH profilleri, bölmeler) geri yükle */
  restoreTabs: boolean;
  /** Beklenmedik kopmada SSH bağlantısını kendiliğinden yeniden kur (yalnızca sorusuz bağlanabilenler) */
  autoReconnect: boolean;
  /** Açılışta GitHub'dan imzalı güncelleme denetle; null = kullanıcı henüz seçmedi (kurulumda sorulur) */
  checkUpdates: boolean | null;
  /** Arayüz dili; "system" = işletim sistemi dili */
  language: Language;
  /** Aynı anda çalışan aktarım sayısı (1–10) */
  transferParallel: number;
  /** İndirme / yükleme hız sınırı (KiB/s); 0 = sınırsız */
  limitDownKBps: number;
  limitUpKBps: number;
  /** Hedefte aynı adlı öğe varsa varsayılan davranış */
  overwritePolicy: OverwritePolicy;
  /** Aktarım düğmeleri ve sürükle-bırak işlemlerinden önce onay penceresi göster */
  confirmTransfer: boolean;
  /** Terminalde sağ tık: true = PuTTY gibi yapıştır, false = menü */
  rightClickPaste: boolean;
  /** Özel terminal yazı tipi ailesi (boşsa varsayılan Geist Mono) */
  fontFamily: string;
  /** Terminal renk şeması */
  terminalScheme: TerminalScheme;
  /** Çok satırlı metin yapıştırırken onay iste */
  confirmMultilinePaste: boolean;
  /** OSC 52 pano erişimi (uzak tmux/vim kopyalama): kapalı / yalnızca yaz / oku+yaz */
  osc52Clipboard: Osc52Mode;
  /** Yeni yerel terminalin kabuk kimliği (ShellInfo.id); boşsa arka ucun ilk kabuğu */
  defaultShell: string;
  /** Otomatik başlatmada pencereyi gizli / sistem tepsisinde başlat */
  startMinimized: boolean;
  /** Güncelleme bulunduğunda arka planda sessizce indir */
  autoDownloadUpdates: boolean;
  /** Pencere arka plandayken terminal zili / aktarım bitişi / kopma için OS bildirimleri */
  notifyBell: boolean;
  notifyTransfer: boolean;
  notifyDisconnect: boolean;
  /** Canlı terminal/SSH sekmesini kapatmadan önce onay iste */
  confirmCloseTab: boolean;
  /** macOS'ta Option tuşunu Meta (Alt) olarak kullan */
  macOptionIsMeta: boolean;
  /** Terminal satır yüksekliği (1.0–2.0) */
  lineHeight: number;
  /** xterm.js ekran okuyucu modu */
  screenReaderMode: boolean;
  /** Terminal zil bildirimi: kapalı / görsel / sesli */
  bellStyle: BellStyle;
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
  closeToTray: true,
  restoreTabs: true,
  autoReconnect: true,
  checkUpdates: null,
  language: "system",
  transferParallel: 2,
  limitDownKBps: 0,
  limitUpKBps: 0,
  overwritePolicy: "ask",
  confirmTransfer: true,
  rightClickPaste: false,
  fontFamily: "",
  terminalScheme: "default",
  confirmMultilinePaste: true,
  osc52Clipboard: "off",
  defaultShell: "",
  startMinimized: false,
  autoDownloadUpdates: false,
  notifyBell: false,
  notifyTransfer: true,
  notifyDisconnect: true,
  confirmCloseTab: false,
  macOptionIsMeta: false,
  lineHeight: 1.2,
  screenReaderMode: false,
  bellStyle: "none",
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
    closeToTray: typeof raw.closeToTray === "boolean" ? raw.closeToTray : DEFAULTS.closeToTray,
    restoreTabs: typeof raw.restoreTabs === "boolean" ? raw.restoreTabs : DEFAULTS.restoreTabs,
    autoReconnect: typeof raw.autoReconnect === "boolean" ? raw.autoReconnect : DEFAULTS.autoReconnect,
    checkUpdates: typeof raw.checkUpdates === "boolean" ? raw.checkUpdates : null,
    language: isLocale(raw.language) ? raw.language : "system",
    transferParallel: clamp(raw.transferParallel, 1, 10, DEFAULTS.transferParallel),
    limitDownKBps: clamp(raw.limitDownKBps, 0, MAX_LIMIT_KBPS, 0),
    limitUpKBps: clamp(raw.limitUpKBps, 0, MAX_LIMIT_KBPS, 0),
    overwritePolicy: OVERWRITE_POLICIES.includes(raw.overwritePolicy as OverwritePolicy)
      ? (raw.overwritePolicy as OverwritePolicy)
      : "ask",
    confirmTransfer: typeof raw.confirmTransfer === "boolean" ? raw.confirmTransfer : DEFAULTS.confirmTransfer,
    rightClickPaste: raw.rightClickPaste === true,
    fontFamily: typeof raw.fontFamily === "string" ? raw.fontFamily.trim().slice(0, 120) : "",
    terminalScheme: TERMINAL_SCHEMES.includes(raw.terminalScheme as TerminalScheme)
      ? (raw.terminalScheme as TerminalScheme)
      : "default",
    confirmMultilinePaste:
      typeof raw.confirmMultilinePaste === "boolean" ? raw.confirmMultilinePaste : DEFAULTS.confirmMultilinePaste,
    osc52Clipboard: OSC52_MODES.includes(raw.osc52Clipboard as Osc52Mode)
      ? (raw.osc52Clipboard as Osc52Mode)
      : "off",
    // Yalnızca seçim anahtarı: arka uç kimliği algılanan listede arar, burada yol çalıştırılmaz
    defaultShell: typeof raw.defaultShell === "string" ? raw.defaultShell.slice(0, 1024) : "",
    startMinimized: raw.startMinimized === true,
    autoDownloadUpdates: raw.autoDownloadUpdates === true,
    notifyBell: raw.notifyBell === true,
    notifyTransfer: typeof raw.notifyTransfer === "boolean" ? raw.notifyTransfer : DEFAULTS.notifyTransfer,
    notifyDisconnect: typeof raw.notifyDisconnect === "boolean" ? raw.notifyDisconnect : DEFAULTS.notifyDisconnect,
    confirmCloseTab: raw.confirmCloseTab === true,
    macOptionIsMeta: raw.macOptionIsMeta === true,
    lineHeight:
      typeof raw.lineHeight === "number" && Number.isFinite(raw.lineHeight)
        ? Math.min(2, Math.max(1, Math.round(raw.lineHeight * 10) / 10))
        : DEFAULTS.lineHeight,
    screenReaderMode: raw.screenReaderMode === true,
    bellStyle: BELL_STYLES.includes(raw.bellStyle as BellStyle) ? (raw.bellStyle as BellStyle) : "none",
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
    try {
      localStorage.setItem(KEY, JSON.stringify(settings));
    } catch {
      // depolama dolu veya kısıtlı
    }
  });
  $effect(() => {
    void settings.theme;
    untrack(() => applyTheme());
  });
});

applyTheme();

/** origin: tıklanan düğme; yeni tema oradan dalgayla yayılır */
export function setTheme(theme: Theme, origin?: Element | null): void {
  // Tema değişmezse effect çalışmaz: köken temizlenmeden DOM öğesi bellekte kalmasın
  revealOrigin = theme === settings.theme ? null : (origin ?? null);
  settings.theme = theme;
}

export function toggleTheme(origin?: Element | null): void {
  setTheme(ui.dark ? "light" : "dark", origin);
}
