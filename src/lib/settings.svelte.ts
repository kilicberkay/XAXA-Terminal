import { untrack } from "svelte";
import { cleanRules, defaultRules, type HighlightRule } from "./keywordHighlight";
import { isLocale, type Language } from "./locales";

export type Theme = "light" | "dark" | "system";
export type CursorStyle = "block" | "bar" | "underline";
export type TerminalScheme = "default" | "dracula" | "nord" | "catppuccin" | "onedark" | "gruvbox";
export const TERMINAL_SCHEMES: TerminalScheme[] = ["default", "dracula", "nord", "catppuccin", "onedark", "gruvbox"];
export type Osc52Mode = "off" | "write" | "readwrite";
export const OSC52_MODES: Osc52Mode[] = ["off", "write", "readwrite"];
export type BellStyle = "none" | "visual" | "sound";
export const BELL_STYLES: BellStyle[] = ["none", "visual", "sound"];
export type DesktopIdleAction = "lock" | "disconnect";
export const DESKTOP_IDLE_OPTIONS = [0, 5, 10, 15, 30, 60];
/** Wheel and touchpad scroll speed in RDP/VNC (multiplier) */
export const DESKTOP_SCROLL_SPEEDS = [0.25, 0.5, 1, 1.5, 2, 3];
/**
 * If an item with the same name exists at the target: ask, overwrite, overwrite if the source is newer, if the sizes
 * differ, if the sizes differ or the source is newer, resume, write with a new name, skip
 */
export type OverwritePolicy = "ask" | "overwrite" | "newer" | "size" | "sizeOrNewer" | "resume" | "rename" | "skip";
export const OVERWRITE_POLICIES: OverwritePolicy[] = ["ask", "overwrite", "newer", "size", "sizeOrNewer", "resume", "rename", "skip"];
const cleanOverwrite = (v: unknown): OverwritePolicy => (OVERWRITE_POLICIES.includes(v as OverwritePolicy) ? (v as OverwritePolicy) : "ask");
/** What double-click / Enter on a remote file opens it with */
export type RemoteOpenWith = "internal" | "external" | "ask";
export const REMOTE_OPEN_WITH: RemoteOpenWith[] = ["internal", "external", "ask"];
export const MAX_LIMIT_KBPS = 1_000_000;
export const FONT_MIN = 10;
export const FONT_MAX = 36;
const FONT_DEFAULT = 13;

const isWindows = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
/** Evaluated per call (unlike isWindows) so tests can change the user agent */
export const onWindows = (): boolean => typeof navigator !== "undefined" && /Win/i.test(navigator.platform || navigator.userAgent);
/** Evaluated per call so tests can change the platform */
export const isMac = (): boolean =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

/** Same rules as the backend's X display check: empty, host:N[.S] (6000+N <= 65535) or /socket/path:N[.S] */
export function validX11Display(v: string): boolean {
  if (!v) return true;
  const m = /^(.*):(\d+)(?:\.\d+)?$/s.exec(v);
  if (!m) return false;
  const [, host, n] = m;
  if (host.startsWith("/")) return true;
  if (6000 + Number(n) > 65535) return false;
  return host === "" || host === "unix" || /^\[[^\]\s]+\]$/.test(host) || !/[\s,#*?![\]@/\\]/.test(host);
}

/** Defaults of app-wide shortcuts (App.svelte); in-terminal shortcuts are fixed */
export const SHORTCUTS = {
  newTab: "Ctrl+Shift+T",
  reopenTab: "Ctrl+Shift+Y",
  closeTab: "Ctrl+Shift+W",
  closePane: "Ctrl+Shift+X",
  renameTab: "Ctrl+Shift+F2",
  splitPane: "Ctrl+Shift+D",
  splitDown: "Ctrl+Shift+O",
  zoomPane: "Ctrl+Shift+Z",
  nextTab: "Ctrl+Tab",
  prevTab: "Ctrl+Shift+Tab",
  moveTabLeft: "Ctrl+Shift+PageUp",
  moveTabRight: "Ctrl+Shift+PageDown",
  // No default: Ctrl+Shift+E is the IBus emoji picker; one keystroke must not start typing into every pane
  toggleRecording: "",
  toggleBroadcast: "",
  toggleSidebar: "Ctrl+B",
  togglePanels: "Ctrl+Shift+B",
  palette: "Ctrl+Shift+P",
  settings: "Ctrl+,",
  lock: "Ctrl+Shift+L",
  fontBigger: "Ctrl+=",
  fontSmaller: "Ctrl+-",
  fontReset: "Ctrl+0",
  shortcutList: "Ctrl+Shift+H",
  // OSC 133 prompts; only shells with shell integration send the marks
  prevCommand: "Ctrl+Shift+ArrowUp",
  nextCommand: "Ctrl+Shift+ArrowDown",
  // Three modifiers: Ctrl+Shift+V is the terminal's paste and Ctrl+Alt+V may be taken by the desktop
  clipboardHistory: "Ctrl+Alt+Shift+V",
  // Agent status: Ctrl+Shift keeps them away from the shell and TUIs (plain Ctrl+A is readline/tmux, Ctrl+Backspace deletes a word)
  nextWaitingAgent: "Ctrl+Shift+A",
  agentJumpBack: "Ctrl+Shift+Backspace",
  showProjects: "",
} as const;
export type ShortcutId = keyof typeof SHORTCUTS;
/** Translation keys of the shortcut names */
export const SHORTCUT_LABELS: Record<ShortcutId, string> = {
  newTab: "settings.shortcutNewTab",
  reopenTab: "settings.shortcutReopenTab",
  closeTab: "settings.shortcutCloseTab",
  closePane: "settings.shortcutClosePane",
  renameTab: "settings.shortcutRenameTab",
  splitPane: "settings.shortcutSplitPane",
  splitDown: "settings.shortcutSplitDown",
  zoomPane: "settings.shortcutZoomPane",
  nextTab: "settings.shortcutNextTab",
  prevTab: "settings.shortcutPrevTab",
  moveTabLeft: "settings.shortcutMoveTabLeft",
  moveTabRight: "settings.shortcutMoveTabRight",
  toggleRecording: "settings.shortcutToggleRecording",
  toggleBroadcast: "settings.shortcutToggleBroadcast",
  toggleSidebar: "tabs.toggleSidebar",
  togglePanels: "settings.shortcutTogglePanels",
  palette: "settings.shortcutCommandPalette",
  settings: "settings.shortcutSettings",
  lock: "settings.shortcutLock",
  fontBigger: "settings.shortcutFontBigger",
  fontSmaller: "settings.shortcutFontSmaller",
  fontReset: "settings.shortcutFontReset",
  shortcutList: "settings.shortcutList",
  prevCommand: "terminal.prevCommand",
  nextCommand: "terminal.nextCommand",
  clipboardHistory: "settings.shortcutClipboardHistory",
  nextWaitingAgent: "settings.shortcutNextWaitingAgent",
  agentJumpBack: "settings.shortcutAgentJumpBack",
  showProjects: "settings.shortcutShowProjects",
};
export const SHORTCUT_IDS = Object.keys(SHORTCUTS) as ShortcutId[];
/** Fixed shortcuts by action (in-terminal, Ctrl+K, tab numbers, pane focus) */
export const FIXED_KEYS = {
  palette: ["Ctrl+K"],
  copyPaste: ["Ctrl+Shift+C", "Ctrl+Shift+V"],
  search: ["Ctrl+Shift+F"],
  switchTab: "123456789".split("").flatMap((d) => [`Ctrl+${d}`, `Ctrl+Alt+${d}`]),
  focusPane: ["Up", "Down", "Left", "Right"].map((d) => `Ctrl+Alt+Arrow${d}`),
  pinnedProject: "123456789".split("").map((d) => `Alt+${d}`),
};
/** Assigning one of these counts as a conflict */
export const FIXED_SHORTCUTS = Object.values(FIXED_KEYS).flat();

/** Display form of a combo: on macOS Ctrl (Cmd) and Alt (Option) show as ⌘ and ⌥ */
export const keyLabel = (combo: string): string =>
  isMac() ? combo.replace(/^Ctrl\+/, "⌘").replace(/(^|\+|⌘)Alt\+/, "$1⌥").replace("Shift+", "⇧") : combo;

/**
 * Tooltip text with its shortcut: "{keys}" in a translation is filled in, otherwise " (keys)" is appended.
 * A turned-off shortcut ("") leaves no empty "()".
 */
export function keyHint(text: string, combo: string): string {
  if (combo) return text.includes("{keys}") ? text.replace("{keys}", keyLabel(combo)) : `${text} (${keyLabel(combo)})`;
  return text.replace(/\s*[(（]\{keys\}[)）]/u, "").replace("{keys}", "");
}

const KEY_NAMES: Record<string, string> = {
  Tab: "Tab",
  Space: "Space",
  Enter: "Enter",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
};

/** Physical fallback for punctuation keys when a non-Latin layout (Russian, Arabic, Greek…) produces a letter */
const PHYSICAL_PUNCT: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
};

/**
 * Turns a key with Ctrl (Cmd on macOS) and/or Alt into the "Ctrl+Alt+Shift+T" form.
 * Letters, digits and named keys use the physical key (independent of keyboard layout); punctuation uses the
 * character the layout produces (e.key), so Ctrl+"-" is "-" on Turkish Q too, where "-" sits on the US "=" key,
 * and unshifted "," / "=" also work on AZERTY (KeyM). Digit keys stay digits (AZERTY Ctrl+6 is tab 6, not Ctrl+-).
 * When a non-Latin layout produces a letter on a
 * physical punctuation key (e.g. Russian/Arabic Comma), it falls back to the physical punctuation key.
 * Plain keys (no Ctrl/Cmd, no Alt) are not taken. AltGr (Ctrl+Alt on Windows) types characters, so it is not a combo.
 */
export function comboOf(e: KeyboardEvent): string | null {
  if (e.ctrlKey && e.metaKey) return null;
  const ctrl = e.ctrlKey || e.metaKey;
  if (!ctrl && !e.altKey) return null;
  if (e.altKey && e.getModifierState?.("AltGraph")) return null;
  const c = e.code || e.key; // code may be empty in synthetic events
  // shortcut: with Alt (macOS Option types symbols) punctuation uses the physical US key; a layout-aware map would be exact
  const produced = e.key.length === 1 && !/[\p{L}\p{N}\s]/u.test(e.key) ? e.key : undefined;
  const punct = e.altKey ? (PHYSICAL_PUNCT[c] ?? produced) : produced;
  let key: string | undefined;
  if (!e.shiftKey && (punct === "," || punct === "-" || punct === "=") && !/^Digit/.test(c)) {
    key = punct;
  } else if (/^Key[A-Z]$/.test(c)) {
    key = c.slice(3);
  } else if (/^(Digit|Numpad)[0-9]$/.test(c)) {
    key = c.slice(-1);
  } else if (/^(F([1-9]|1[0-2])|Arrow(Up|Down|Left|Right))$/.test(c)) {
    key = c;
  } else if (KEY_NAMES[c]) {
    key = KEY_NAMES[c];
  } else if (punct !== undefined) {
    key = punct === "+" || (punct === "*" && c !== "NumpadMultiply") ? "=" : punct;
  } else if (/^\p{L}$/u.test(e.key) && !/\p{Script=Latin}/u.test(e.key)) {
    // Latin letters on punctuation keys (Turkish/German "ö") are real letters, not shortcuts
    key = PHYSICAL_PUNCT[c];
  }
  if (!key) return null;
  // Ctrl++ (Shift+= on US) and Ctrl+* (the key next to "-" on Turkish Q) zoom in too: Shift is ignored on "="
  return `${ctrl ? "Ctrl+" : ""}${e.altKey ? "Alt+" : ""}${e.shiftKey && key !== "=" ? "Shift+" : ""}${key}`;
}

const validCombo = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 24 && /^(Ctrl\+(Alt\+)?|Alt\+)(Shift\+)?[^+]+$/.test(v);

/** "" = turned off */
export const shortcut = (id: ShortcutId): string => settings.shortcuts[id] ?? SHORTCUTS[id];

/**
 * Custom assignments ("" = off). A default (e.g. one added in an update) that equals another action's custom combo is
 * turned off: the user's binding wins.
 */
function cleanShortcuts(raw: unknown): Settings["shortcuts"] {
  const out: Settings["shortcuts"] = {};
  for (const id of SHORTCUT_IDS) {
    const v: unknown = raw && typeof raw === "object" ? (raw as Record<string, unknown>)[id] : undefined;
    if (v === "" || validCombo(v)) out[id] = v;
  }
  const custom = new Set(SHORTCUT_IDS.filter((id) => out[id] && out[id] !== SHORTCUTS[id]).map((id) => out[id]));
  for (const id of SHORTCUT_IDS) if (out[id] === undefined && custom.has(SHORTCUTS[id])) out[id] = "";
  return out;
}

/** Session zoom: an offset on top of the saved font size, never written to the settings */
export const zoom = $state({ offset: 0 });
/** Font size the terminals use: the saved size plus the session zoom */
export const termFontSize = (): number => clamp(settings.fontSize + zoom.offset, FONT_MIN, FONT_MAX, FONT_DEFAULT);

/** Zooms the terminals by delta points; 0 goes back to the saved font size */
export function zoomFont(delta: number): void {
  zoom.offset = delta ? clamp(termFontSize() + delta, FONT_MIN, FONT_MAX, FONT_DEFAULT) - settings.fontSize : 0;
}

export interface Settings {
  theme: Theme;
  fontSize: number;
  scrollback: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  copyOnSelect: boolean;
  /** Like Windows: Ctrl+C copies with a selection (otherwise sends ^C), Ctrl+V pastes */
  ctrlCopyPaste: boolean;
  /** App shortcuts assigned differently from the defaults */
  shortcuts: Partial<Record<ShortcutId, string>>;
  /** File panel width in the SSH tab (px) */
  sidePanelWidth: number;
  /** Local editor command/path that opens remote files; system default if empty */
  externalEditor: string;
  /** Double-click / Enter on a remote text file: built-in editor, external editor (where the protocol supports it) or ask */
  remoteOpenWith: RemoteOpenWith;
  /** Lock the vault after inactivity (minutes); 0 = never */
  autoLockMinutes: number;
  /** Hide the window from screenshots/recording (Windows, macOS) */
  contentProtection: boolean;
  /** Keeps the app running in the system tray when the window is closed */
  closeToTray: boolean;
  /** Restore the last open tabs (local shells, SSH profiles, panes) when the vault unlocks */
  restoreTabs: boolean;
  restoreScrollback: boolean;
  /** Reconnect SSH automatically after an unexpected disconnect (only those that connect without prompts) */
  autoReconnect: boolean;
  /** Animate agent status dots (pulse while waiting, spin while working) */
  animateStatus: boolean;
  /** OS notification when a background agent starts waiting for input */
  notifyAgent: boolean;
  /** OS notification when a background agent finishes or stops with an error */
  notifyAgentDone: boolean;
  /** Check GitHub for signed updates on startup; null = user hasn't chosen yet (asked during setup) */
  checkUpdates: boolean | null;
  /** UI language; "system" = OS language */
  language: Language;
  /** Number of concurrent transfers (1–10) */
  transferParallel: number;
  /** Download / upload speed limit (KiB/s); 0 = unlimited */
  limitDownKBps: number;
  limitUpKBps: number;
  preserveLinks: boolean;
  /** Default behavior if an item with the same name exists at a local target (downloads, copies in the local pane) */
  overwriteDownload: OverwritePolicy;
  /** Default behavior if an item with the same name exists at a remote target (uploads, copies on the server) */
  overwriteUpload: OverwritePolicy;
  /** Show a confirmation dialog before transfer buttons and drag-and-drop actions */
  confirmTransfer: boolean;
  /** Keep versions of remote files saved from the editors (off stops recording; kept versions stay) */
  keepFileVersions: boolean;
  /** Keep text copied or pasted in the app in the clipboard history (off stops recording; kept entries stay) */
  clipboardHistory: boolean;
  /** Right click in the terminal: true = paste like PuTTY, false = menu */
  rightClickPaste: boolean;
  /** Custom terminal font family (default Geist Mono if empty) */
  fontFamily: string;
  /** X server address for X11 forwarding when DISPLAY is not set; empty = 127.0.0.1:0.0 */
  x11Display: string;
  /** Terminal color scheme */
  terminalScheme: TerminalScheme;
  /** Ask for confirmation when pasting multi-line text */
  confirmMultilinePaste: boolean;
  /** A program's title (OSC 0/2) names the tab and pane instead of the profile/shell name; otherwise it is only a tooltip */
  programTabTitle: boolean;
  /** OSC 52 clipboard access (remote tmux/vim copy): off / write only / read+write */
  osc52Clipboard: Osc52Mode;
  /** Shell id of a new local terminal (ShellInfo.id); the backend's first shell if empty */
  defaultShell: string;
  /** Start the window hidden / in the system tray on autostart */
  startMinimized: boolean;
  /** Silently download in the background when an update is found */
  autoDownloadUpdates: boolean;
  /** OS notifications for terminal bell / transfer finished / disconnect while the window is in the background */
  notifyBell: boolean;
  /** Flash the taskbar button when a bell rings while the window is in the background */
  bellFlash: boolean;
  /** Notifications a program asks for with OSC 9 / OSC 777 (remote text, so off by default) */
  notifyOsc: boolean;
  notifyTransfer: boolean;
  notifyDisconnect: boolean;
  /** Ask for confirmation before closing a live terminal/SSH tab */
  confirmCloseTab: boolean;
  /** Use the Option key as Meta (Alt) on macOS */
  macOptionIsMeta: boolean;
  /** Terminal line height (1.0–2.0) */
  lineHeight: number;
  unicodeGraphemes: boolean;
  terminalImages: boolean;
  /** xterm.js screen reader mode */
  screenReaderMode: boolean;
  /** Terminal bell notification: off / visual / audible */
  bellStyle: BellStyle;
  /** Recolor terminal text that matches highlightRules (off by default) */
  keywordHighlight: boolean;
  /** Keyword highlight rules in priority order */
  highlightRules: HighlightRule[];
  /** Folder of automatic session logs (profiles with "Log sessions automatically"); empty = app data logs/sessions */
  autoLogDir: string;
  /** Folder for automatic RDP/VNC screenshots and video recordings; empty = OS Pictures / Videos folder */
  desktopCaptureDir: string;
  /** Lock or disconnect idle RDP/VNC sessions after inactivity (minutes); 0 = off */
  desktopIdleTimeoutMin: number;
  /** Action taken when an RDP/VNC session hits the idle timeout */
  desktopIdleAction: DesktopIdleAction;
  /** Wheel and touchpad scroll speed in RDP/VNC (one of DESKTOP_SCROLL_SPEEDS) */
  desktopScrollSpeed: number;
  /** Reverse the wheel and touchpad scroll direction sent to RDP/VNC */
  desktopInvertScroll: boolean;
  /** Experimental: decode RDP H.264 on the GPU (faster, may leave artifacts); off = FreeRDP's own composition */
  desktopGpuVideo: boolean;
  /** Automatic logs: ANSI sequences stripped (plain text) instead of raw output */
  autoLogPlain: boolean;
  /** Automatic plain logs: [YYYY-MM-DD HH:MM:SS] before each line */
  autoLogTimestamps: boolean;
  /** First-run checklist on Home: steps the user did and whether it was dismissed */
  checklist: { palette: boolean; theme: boolean; hidden: boolean };
}

export const AUTO_LOCK_OPTIONS = [0, 5, 15, 30, 60];

const KEY = "xaxa.settings";
const DEFAULTS: Settings = {
  theme: "system",
  fontSize: FONT_DEFAULT,
  scrollback: 10000,
  cursorStyle: "block",
  cursorBlink: true,
  copyOnSelect: false,
  ctrlCopyPaste: isWindows,
  shortcuts: {},
  sidePanelWidth: 300,
  externalEditor: "",
  remoteOpenWith: "internal",
  autoLockMinutes: 15,
  contentProtection: false,
  closeToTray: true,
  restoreTabs: true,
  restoreScrollback: false,
  autoReconnect: true,
  animateStatus: true,
  notifyAgent: true,
  notifyAgentDone: true,
  checkUpdates: null,
  language: "system",
  transferParallel: 2,
  limitDownKBps: 0,
  limitUpKBps: 0,
  preserveLinks: false,
  overwriteDownload: "ask",
  overwriteUpload: "ask",
  confirmTransfer: true,
  keepFileVersions: true,
  clipboardHistory: true,
  rightClickPaste: false,
  fontFamily: "",
  x11Display: "",
  terminalScheme: "default",
  confirmMultilinePaste: true,
  programTabTitle: false,
  osc52Clipboard: "off",
  defaultShell: "",
  startMinimized: false,
  autoDownloadUpdates: false,
  notifyBell: false,
  bellFlash: false,
  notifyOsc: false,
  notifyTransfer: true,
  notifyDisconnect: true,
  confirmCloseTab: false,
  macOptionIsMeta: false,
  lineHeight: 1.2,
  unicodeGraphemes: false,
  terminalImages: false,
  screenReaderMode: false,
  bellStyle: "none",
  keywordHighlight: false,
  highlightRules: defaultRules(),
  autoLogDir: "",
  desktopCaptureDir: "",
  desktopIdleTimeoutMin: 0,
  desktopIdleAction: "lock",
  desktopScrollSpeed: 1,
  desktopInvertScroll: false,
  desktopGpuVideo: false,
  autoLogPlain: true,
  autoLogTimestamps: true,
  checklist: { palette: false, theme: false, hidden: false },
};

export const MAX_EDITOR_LEN = 260;
export const cleanEditor = (v: unknown): string => (typeof v === "string" ? v.trim().slice(0, MAX_EDITOR_LEN) : "");

export const clamp = (v: unknown, min: number, max: number, def: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def;

function load(): Settings {
  let raw: Partial<Settings> = {};
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    // a "null" record used to crash the app on startup when reading raw.theme
    if (v && typeof v === "object") raw = v;
  } catch {
    // corrupt record: continue with defaults
  }
  return parseSettings(raw);
}

/** Fields read from records written by older versions */
type LegacySettings = Partial<Settings> & { overwritePolicy?: unknown };

/** Validates every field (stored record, imported file); anything missing or invalid gets its default */
export function parseSettings(raw: Partial<Settings>): Settings {
  const checklist: Partial<Settings["checklist"]> = raw.checklist && typeof raw.checklist === "object" ? raw.checklist : {};
  return {
    theme: raw.theme === "light" || raw.theme === "dark" ? raw.theme : "system",
    fontSize: clamp(raw.fontSize, FONT_MIN, FONT_MAX, DEFAULTS.fontSize),
    scrollback: clamp(raw.scrollback, 1000, 100000, DEFAULTS.scrollback),
    cursorStyle: raw.cursorStyle === "bar" || raw.cursorStyle === "underline" ? raw.cursorStyle : "block",
    cursorBlink: typeof raw.cursorBlink === "boolean" ? raw.cursorBlink : DEFAULTS.cursorBlink,
    copyOnSelect: raw.copyOnSelect === true,
    ctrlCopyPaste: typeof raw.ctrlCopyPaste === "boolean" ? raw.ctrlCopyPaste : DEFAULTS.ctrlCopyPaste,
    shortcuts: cleanShortcuts(raw.shortcuts),
    sidePanelWidth: clamp(raw.sidePanelWidth, 220, 4000, DEFAULTS.sidePanelWidth),
    externalEditor: cleanEditor(raw.externalEditor),
    remoteOpenWith: REMOTE_OPEN_WITH.includes(raw.remoteOpenWith as RemoteOpenWith) ? (raw.remoteOpenWith as RemoteOpenWith) : "internal",
    autoLockMinutes: AUTO_LOCK_OPTIONS.includes(raw.autoLockMinutes as number)
      ? (raw.autoLockMinutes as number)
      : DEFAULTS.autoLockMinutes,
    contentProtection: raw.contentProtection === true,
    closeToTray: typeof raw.closeToTray === "boolean" ? raw.closeToTray : DEFAULTS.closeToTray,
    restoreScrollback: raw.restoreScrollback === true,
    restoreTabs: typeof raw.restoreTabs === "boolean" ? raw.restoreTabs : DEFAULTS.restoreTabs,
    autoReconnect: typeof raw.autoReconnect === "boolean" ? raw.autoReconnect : DEFAULTS.autoReconnect,
    animateStatus: typeof raw.animateStatus === "boolean" ? raw.animateStatus : DEFAULTS.animateStatus,
    notifyAgent: typeof raw.notifyAgent === "boolean" ? raw.notifyAgent : DEFAULTS.notifyAgent,
    notifyAgentDone: typeof raw.notifyAgentDone === "boolean" ? raw.notifyAgentDone : DEFAULTS.notifyAgentDone,
    checkUpdates: typeof raw.checkUpdates === "boolean" ? raw.checkUpdates : null,
    language: isLocale(raw.language) ? raw.language : "system",
    transferParallel: clamp(raw.transferParallel, 1, 10, DEFAULTS.transferParallel),
    limitDownKBps: clamp(raw.limitDownKBps, 0, MAX_LIMIT_KBPS, 0),
    limitUpKBps: clamp(raw.limitUpKBps, 0, MAX_LIMIT_KBPS, 0),
    preserveLinks: raw.preserveLinks === true,
    // Older versions had one rule for both directions (overwritePolicy): it becomes the default of each
    overwriteDownload: cleanOverwrite(raw.overwriteDownload ?? (raw as LegacySettings).overwritePolicy),
    overwriteUpload: cleanOverwrite(raw.overwriteUpload ?? (raw as LegacySettings).overwritePolicy),
    confirmTransfer: typeof raw.confirmTransfer === "boolean" ? raw.confirmTransfer : DEFAULTS.confirmTransfer,
    keepFileVersions: typeof raw.keepFileVersions === "boolean" ? raw.keepFileVersions : DEFAULTS.keepFileVersions,
    clipboardHistory: typeof raw.clipboardHistory === "boolean" ? raw.clipboardHistory : DEFAULTS.clipboardHistory,
    rightClickPaste: raw.rightClickPaste === true,
    fontFamily: typeof raw.fontFamily === "string" ? raw.fontFamily.trim().slice(0, 120) : "",
    x11Display: typeof raw.x11Display === "string" ? raw.x11Display.trim().slice(0, 255) : "",
    terminalScheme: TERMINAL_SCHEMES.includes(raw.terminalScheme as TerminalScheme)
      ? (raw.terminalScheme as TerminalScheme)
      : "default",
    confirmMultilinePaste:
      typeof raw.confirmMultilinePaste === "boolean" ? raw.confirmMultilinePaste : DEFAULTS.confirmMultilinePaste,
    programTabTitle: raw.programTabTitle === true,
    osc52Clipboard: OSC52_MODES.includes(raw.osc52Clipboard as Osc52Mode)
      ? (raw.osc52Clipboard as Osc52Mode)
      : "off",
    // Selection key only: the backend looks the id up in the detected list, no path is executed here
    defaultShell: typeof raw.defaultShell === "string" ? raw.defaultShell.slice(0, 1024) : "",
    startMinimized: raw.startMinimized === true,
    autoDownloadUpdates: raw.autoDownloadUpdates === true,
    notifyBell: raw.notifyBell === true,
    // Settings from before this option: on for those who already wanted to hear about bells
    bellFlash: typeof raw.bellFlash === "boolean" ? raw.bellFlash : raw.notifyBell === true,
    notifyOsc: raw.notifyOsc === true,
    notifyTransfer: typeof raw.notifyTransfer === "boolean" ? raw.notifyTransfer : DEFAULTS.notifyTransfer,
    notifyDisconnect: typeof raw.notifyDisconnect === "boolean" ? raw.notifyDisconnect : DEFAULTS.notifyDisconnect,
    confirmCloseTab: raw.confirmCloseTab === true,
    macOptionIsMeta: raw.macOptionIsMeta === true,
    lineHeight:
      typeof raw.lineHeight === "number" && Number.isFinite(raw.lineHeight)
        ? Math.min(2, Math.max(1, Math.round(raw.lineHeight * 10) / 10))
        : DEFAULTS.lineHeight,
    unicodeGraphemes: raw.unicodeGraphemes === true,
    terminalImages: raw.terminalImages === true,
    screenReaderMode: raw.screenReaderMode === true,
    bellStyle: BELL_STYLES.includes(raw.bellStyle as BellStyle) ? (raw.bellStyle as BellStyle) : "none",
    keywordHighlight: raw.keywordHighlight === true,
    highlightRules: cleanRules(raw.highlightRules),
    autoLogDir: typeof raw.autoLogDir === "string" ? raw.autoLogDir.slice(0, 1024) : "",
    desktopCaptureDir: typeof raw.desktopCaptureDir === "string" ? raw.desktopCaptureDir.slice(0, 1024) : "",
    desktopIdleTimeoutMin: DESKTOP_IDLE_OPTIONS.includes(raw.desktopIdleTimeoutMin as number)
      ? (raw.desktopIdleTimeoutMin as number)
      : DEFAULTS.desktopIdleTimeoutMin,
    desktopIdleAction: raw.desktopIdleAction === "disconnect" ? "disconnect" : "lock",
    desktopScrollSpeed: DESKTOP_SCROLL_SPEEDS.includes(raw.desktopScrollSpeed as number)
      ? (raw.desktopScrollSpeed as number)
      : DEFAULTS.desktopScrollSpeed,
    desktopInvertScroll: raw.desktopInvertScroll === true,
    desktopGpuVideo: raw.desktopGpuVideo === true,
    autoLogPlain: typeof raw.autoLogPlain === "boolean" ? raw.autoLogPlain : DEFAULTS.autoLogPlain,
    autoLogTimestamps: typeof raw.autoLogTimestamps === "boolean" ? raw.autoLogTimestamps : DEFAULTS.autoLogTimestamps,
    checklist: {
      palette: checklist.palette === true,
      theme: checklist.theme === true,
      hidden: checklist.hidden === true,
    },
  };
}

const SETTINGS_FILE_FORMAT = "xaxa-terminal-settings";

/** Settings as the text of an export file */
export function exportSettings(): string {
  return JSON.stringify({ format: SETTINGS_FILE_FORMAT, version: 1, settings: $state.snapshot(settings) }, null, 2);
}

/** Applies an export file; values it lacks keep their current setting, invalid ones get the default. false: not a settings export */
export function importSettings(text: string): boolean {
  let file: { format?: unknown; settings?: unknown } | null;
  try {
    file = JSON.parse(text);
  } catch {
    return false;
  }
  if (!file || typeof file !== "object" || file.format !== SETTINGS_FILE_FORMAT || !file.settings || typeof file.settings !== "object") {
    return false;
  }
  applySettings(file.settings, true);
  return true;
}

/**
 * Tells History where the next settings change came from (read and cleared there): an import, or another window
 * (remote: that window already recorded it)
 */
export const settingsSource = { imported: false, remote: false };

/** Settings that run programs, write files, reach the clipboard or the network: a file never changes them */
const KEPT_ON_IMPORT = [
  "externalEditor",
  "defaultShell",
  "autoLogDir",
  "desktopCaptureDir",
  "osc52Clipboard",
  "clipboardHistory",
  "x11Display",
  "checkUpdates",
] as const;

/** An imported file keeps the sensitive settings and may only make screen protection, the locks and the paste question stricter */
export function guardImport(current: Settings, next: Settings): Settings {
  const kept = Object.fromEntries(KEPT_ON_IMPORT.map((k) => [k, current[k]]));
  // 0 = never locks (least strict); otherwise the shorter time wins
  const stricter = (a: number, b: number) => (a === 0 ? b : b === 0 ? a : Math.min(a, b));
  return {
    ...next,
    ...kept,
    contentProtection: current.contentProtection || next.contentProtection,
    confirmMultilinePaste: current.confirmMultilinePaste || next.confirmMultilinePaste,
    autoLockMinutes: stricter(current.autoLockMinutes, next.autoLockMinutes),
    desktopIdleTimeoutMin: stricter(current.desktopIdleTimeoutMin, next.desktopIdleTimeoutMin),
  };
}

/**
 * Applies a settings object over the current ones; values it lacks are kept, invalid ones get the default.
 * imported: from a file (settings or vault export), see guardImport.
 */
export function applySettings(raw: object, imported = false): void {
  settingsSource.imported ||= imported;
  const current = $state.snapshot(settings);
  // An older file's single rule replaces both current rules unless the file has the new ones too
  const { overwritePolicy: legacy, ...rest } = raw as LegacySettings;
  const fromLegacy = legacy === undefined ? {} : { overwriteDownload: legacy, overwriteUpload: legacy };
  const next = parseSettings({ ...current, ...fromLegacy, ...rest } as Partial<Settings>);
  Object.assign(settings, imported ? guardImport(current, next) : next);
}

export function resetSettings(): void {
  Object.assign(settings, parseSettings({}));
}

export const settings = $state<Settings>(load());

/** RDP/VNC wheel multiplier: the speed setting, negative when the scroll direction is inverted. */
export function desktopWheelSpeed(): number {
  return settings.desktopInvertScroll ? -settings.desktopScrollSpeed : settings.desktopScrollSpeed;
}
/** Active theme (the OS preference if System is selected) */
export const ui = $state({ dark: false });

const media = matchMedia("(prefers-color-scheme: dark)");

function applyTheme(): void {
  const dark = settings.theme === "system" ? media.matches : settings.theme === "dark";
  const root = document.documentElement;
  if (dark === ui.dark && root.classList.contains("dark") === dark) return;
  // Switches in one frame. Fading every element restarts inherited color transitions at each nesting level (freezes,
  // late colors), and View Transitions crash WebKitGTK 2.54 without DMABUF (NVIDIA, VM).
  root.classList.add("theme-switching");
  ui.dark = dark;
  root.classList.toggle("dark", dark);
  void root.offsetWidth; // flushes the new colors while transitions are off
  root.classList.remove("theme-switching");
}

media.addEventListener("change", applyTheme);

// Another window (moved tabs) changed the settings: theme, language and the rest follow. The value written back is the
// same parsed record, so the windows settle instead of echoing each other.
addEventListener("storage", (e) => {
  if (e.key !== KEY || e.newValue === null || e.newValue === JSON.stringify(settings)) return;
  settingsSource.remote = true;
  Object.assign(settings, load());
});

$effect.root(() => {
  $effect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(settings));
    } catch {
      // storage full or restricted
    }
  });
  $effect(() => {
    void settings.theme;
    untrack(applyTheme);
  });
});

applyTheme();

export function setTheme(theme: Theme, _origin?: Element | null): void {
  settings.theme = theme;
}

export function toggleTheme(_origin?: Element | null): void {
  setTheme(ui.dark ? "light" : "dark");
}

/** A regex rule timed out in the worker: it stays off (and Settings says so) until its pattern changes */
export function markRuleSlow(id: string): void {
  const rule = settings.highlightRules.find((r) => r.id === id);
  if (rule) rule.slow = true;
}
