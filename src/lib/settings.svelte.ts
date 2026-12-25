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

/** Evaluated per call so tests can change the user agent / platform */
export const onWindows = (): boolean => typeof navigator !== "undefined" && /Win/i.test(navigator.platform || navigator.userAgent);
/** Evaluated per call so tests can change the platform */
export const isMac = (): boolean =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

/** Same rules as the backend's X display check: empty, host:N[.S] (6000+N <= 65535) or /socket/path:N[.S] */
export function validX11Display(v: string, windows = onWindows()): boolean {
  if (!v) return true;
  const m = /^(.*):(\d+)(?:\.(\d+))?$/.exec(v);
  if (!m || /[\p{Cc}]/u.test(v)) return false;
  const [, host, n, screen = "0"] = m;
  if (Number(screen) > 0xffffffff) return false;
  if (host.startsWith("/")) return !windows && Number(n) <= 65535;
  if (6000 + Number(n) > 65535) return false;
  const name = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return host === "" || (name !== "" && new TextEncoder().encode(name).length <= 255 && !/[\s,#*?![\]@/\\]/.test(name));
}

/** Defaults of app-wide shortcuts (App.svelte); in-terminal shortcuts are fixed */
export const SHORTCUTS = {
  // The key menu (leaderKeys.ts): K is next to the palette's Ctrl+K, and no system or input method uses it
  leader: "Ctrl+Shift+K",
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
  // The neighbor on that side of the strip, also in RTL; text fields keep the keys for selecting (App.svelte)
  tabLeft: "Ctrl+Shift+ArrowLeft",
  tabRight: "Ctrl+Shift+ArrowRight",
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
  gitChanges: "Ctrl+Shift+G",
} as const;
export type ShortcutId = keyof typeof SHORTCUTS;
/** Translation keys of the shortcut names */
export const SHORTCUT_LABELS: Record<ShortcutId, string> = {
  leader: "settings.shortcutLeader",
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
  tabLeft: "settings.shortcutTabLeft",
  tabRight: "settings.shortcutTabRight",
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
  gitChanges: "settings.shortcutGitChanges",
};
export const SHORTCUT_IDS = Object.keys(SHORTCUTS) as ShortcutId[];
/** Fixed shortcuts by action (in-terminal, Ctrl+K, tab numbers, pane focus) */
export const FIXED_KEYS = {
  palette: ["Ctrl+K"],
  copyPaste: ["Ctrl+Shift+C", "Ctrl+Shift+V"],
  search: ["Ctrl+Shift+F"],
  // Not Ctrl+Shift+U: GTK and IBus start Unicode input with it
  openLink: ["Ctrl+Shift+S"],
  switchTab: "123456789".split("").flatMap((d) => [`Ctrl+${d}`, `Ctrl+Alt+${d}`]),
  focusPane: ["Up", "Down", "Left", "Right"].map((d) => `Ctrl+Alt+Arrow${d}`),
  pinnedProject: "123456789".split("").map((d) => `Alt+${d}`),
};
/** Assigning one of these counts as a conflict */
export const FIXED_SHORTCUTS = Object.values(FIXED_KEYS).flat();

/**
 * Display form of a combo: on macOS Ctrl (Cmd) and Alt (Option) show as ⌘ and ⌥; Ctrl+Tab stays ⌃Tab (⌘Tab is App
 * Switcher). Also of keys pressed one after the other ("Ctrl+Shift+K G P").
 */
export const keyLabel = (combo: string): string => {
  combo = combo.replace(/Arrow(Left|Right|Up|Down)/, (_, d: string) => ({ Left: "←", Right: "→", Up: "↑", Down: "↓" })[d]!);
  if (!isMac()) return combo;
  if (combo.includes(" ")) return combo.split(" ").map(keyLabel).join(" ");
  const ctrl = /^Ctrl\+(Shift\+)?Tab$/.test(combo) ? "⌃" : "⌘";
  return combo.replace(/^Ctrl\+/, ctrl).replace(/(^|\+|⌘|⌃)Alt\+/, "$1⌥").replace("Shift+", "⇧");
};

export const isFixedShortcut = (combo: string): boolean =>
  FIXED_SHORTCUTS.includes(combo) || (isMac() && /^Ctrl\+[CVF]$/.test(combo));

export const platformState = $state({ trayAvailable: null as boolean | null, startMinimizedError: false });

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
  // Keys sent by another program (macros, dictation) may have no code
  const c = e.code || (/^[a-z]$/i.test(e.key) ? `Key${e.key.toUpperCase()}` : /^\d$/.test(e.key) ? `Digit${e.key}` : e.key);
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

const validCombo = (v: unknown): v is string => {
  if (typeof v !== "string" || v.length > 24) return false;
  const m = /^(Ctrl\+(?:Alt\+)?|Alt\+)(Shift\+)?([^+]+)$/.exec(v);
  if (!m) return false;
  const [, , shift, key] = m;
  if (shift && key === "=") return false;
  return /^[A-Z0-9]$/.test(key) || /^F(?:[1-9]|1[0-2])$/.test(key) ||
    /^Arrow(?:Up|Down|Left|Right)$/.test(key) || Object.hasOwn(KEY_NAMES, key) ||
    (key.length === 1 && /^[^\p{L}\p{N}\p{C}\s+]$/u.test(key));
};

const clipboardCombo = (combo: string) => combo === "Ctrl+C" || combo === "Ctrl+V";

/** "" = turned off */
export const shortcut = (id: ShortcutId): string => {
  const combo = settings.shortcuts[id] ?? SHORTCUTS[id];
  return settings.ctrlCopyPaste && clipboardCombo(combo) ? "" : combo;
};

/** A custom assignment wins over a default; a key belongs to one action only. */
function cleanShortcuts(raw: unknown, ctrlCopyPaste: boolean): Settings["shortcuts"] {
  const out: Settings["shortcuts"] = {};
  const custom = new Set<string>();
  for (const id of SHORTCUT_IDS) {
    const v: unknown = raw && typeof raw === "object" ? (raw as Record<string, unknown>)[id] : undefined;
    if (v === "") out[id] = v;
    else if (validCombo(v) && !isFixedShortcut(v) && !(ctrlCopyPaste && clipboardCombo(v))) {
      if (v === SHORTCUTS[id]) out[id] = v;
      else if (!custom.has(v)) {
        custom.add(v);
        out[id] = v;
      }
    }
  }
  for (const id of SHORTCUT_IDS) if ((out[id] ?? SHORTCUTS[id]) === SHORTCUTS[id] && custom.has(SHORTCUTS[id])) out[id] = "";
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
  macOptionSide: "both" | "left" | "right";
  /** Terminal line height (1.0–2.0) */
  lineHeight: number;
  unicodeGraphemes: boolean;
  terminalImages: boolean;
  terminalWebgl: boolean;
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

export const SETTINGS_SCHEMA_VERSION = 1;

const KEY = "xaxa.settings";
const DEFAULTS: Settings = {
  theme: "system",
  fontSize: FONT_DEFAULT,
  scrollback: 10000,
  cursorStyle: "block",
  cursorBlink: true,
  copyOnSelect: false,
  ctrlCopyPaste: onWindows(),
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
  macOptionSide: "both",
  lineHeight: 1.2,
  unicodeGraphemes: false,
  terminalImages: false,
  terminalWebgl: true,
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

export type SettingKey = keyof Settings;
const keys = Object.keys(DEFAULTS) as SettingKey[];
export function defaultSettings(): Settings {
  return parseSettings({});
}

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

export function modifiedSettings(scope: readonly SettingKey[] = keys): SettingKey[] {
  const defaults = defaultSettings();
  return scope.filter((k) => !same(settings[k], defaults[k]));
}

export const settingsSave = $state<{ status: "saving" | "saved" | "error" | "corrupt" }>({ status: "saved" });
let corruptPending = false;

function decodeStored(text: string | null): Settings | null {
  if (text === null) return defaultSettings();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = null;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return parseSettings(raw);
  settingsSave.status = "corrupt";
  corruptPending = true;
  return null;
}

let migrate = false;
function load(): Settings {
  try {
    const text = localStorage.getItem(KEY);
    const value = decodeStored(text);
    migrate = value !== null && text !== null && text !== JSON.stringify(value);
    return value ?? defaultSettings();
  } catch {
    settingsSave.status = "error";
    return defaultSettings();
  }
}

/** Fields read from records written by older versions */
type LegacySettings = Partial<Settings> & { overwritePolicy?: unknown; schemaVersion?: unknown };

/** Centralizes legacy schema migrations (unversioned and older records) into the current Settings shape */
export function migrateRawSettings(raw: LegacySettings): Partial<Settings> {
  const out: Partial<Settings> = { ...raw };
  // Older versions had one rule for both directions (overwritePolicy): it becomes the default of each
  if (raw.overwritePolicy !== undefined) {
    if (out.overwriteDownload == null) out.overwriteDownload = cleanOverwrite(raw.overwritePolicy);
    if (out.overwriteUpload == null) out.overwriteUpload = cleanOverwrite(raw.overwritePolicy);
  }
  // Settings from before bellFlash: on for those who already wanted to hear about bells
  if (typeof out.bellFlash !== "boolean" && raw.notifyBell === true) {
    out.bellFlash = true;
  }
  return out;
}

/** Validates every field (stored record, imported file); anything missing or invalid gets its default */
export function parseSettings(raw: Partial<Settings>): Settings {
  const migrated = migrateRawSettings(raw as LegacySettings);
  const checklist: Partial<Settings["checklist"]> = migrated.checklist && typeof migrated.checklist === "object" ? migrated.checklist : {};
  const ctrlCopyPaste = typeof migrated.ctrlCopyPaste === "boolean" ? migrated.ctrlCopyPaste : onWindows();
  const x11Display = typeof migrated.x11Display === "string" ? migrated.x11Display.trim().slice(0, 255) : "";
  return {
    theme: migrated.theme === "light" || migrated.theme === "dark" ? migrated.theme : "system",
    fontSize: clamp(migrated.fontSize, FONT_MIN, FONT_MAX, DEFAULTS.fontSize),
    scrollback: clamp(migrated.scrollback, 1000, 100000, DEFAULTS.scrollback),
    cursorStyle: migrated.cursorStyle === "bar" || migrated.cursorStyle === "underline" ? migrated.cursorStyle : "block",
    cursorBlink: typeof migrated.cursorBlink === "boolean" ? migrated.cursorBlink : DEFAULTS.cursorBlink,
    copyOnSelect: migrated.copyOnSelect === true,
    ctrlCopyPaste,
    shortcuts: cleanShortcuts(migrated.shortcuts, ctrlCopyPaste),
    sidePanelWidth: clamp(migrated.sidePanelWidth, 220, 4000, DEFAULTS.sidePanelWidth),
    externalEditor: cleanEditor(migrated.externalEditor),
    remoteOpenWith: REMOTE_OPEN_WITH.includes(migrated.remoteOpenWith as RemoteOpenWith) ? (migrated.remoteOpenWith as RemoteOpenWith) : "internal",
    autoLockMinutes: AUTO_LOCK_OPTIONS.includes(migrated.autoLockMinutes as number)
      ? (migrated.autoLockMinutes as number)
      : DEFAULTS.autoLockMinutes,
    contentProtection: migrated.contentProtection === true,
    closeToTray: typeof migrated.closeToTray === "boolean" ? migrated.closeToTray : DEFAULTS.closeToTray,
    restoreTabs: typeof migrated.restoreTabs === "boolean" ? migrated.restoreTabs : DEFAULTS.restoreTabs,
    restoreScrollback: migrated.restoreScrollback === true,
    autoReconnect: typeof migrated.autoReconnect === "boolean" ? migrated.autoReconnect : DEFAULTS.autoReconnect,
    animateStatus: typeof migrated.animateStatus === "boolean" ? migrated.animateStatus : DEFAULTS.animateStatus,
    notifyAgent: typeof migrated.notifyAgent === "boolean" ? migrated.notifyAgent : DEFAULTS.notifyAgent,
    notifyAgentDone: typeof migrated.notifyAgentDone === "boolean" ? migrated.notifyAgentDone : DEFAULTS.notifyAgentDone,
    checkUpdates: typeof migrated.checkUpdates === "boolean" ? migrated.checkUpdates : null,
    language: isLocale(migrated.language) ? migrated.language : "system",
    transferParallel: clamp(migrated.transferParallel, 1, 10, DEFAULTS.transferParallel),
    limitDownKBps: clamp(migrated.limitDownKBps, 0, MAX_LIMIT_KBPS, 0),
    limitUpKBps: clamp(migrated.limitUpKBps, 0, MAX_LIMIT_KBPS, 0),
    preserveLinks: migrated.preserveLinks === true,
    overwriteDownload: cleanOverwrite(migrated.overwriteDownload),
    overwriteUpload: cleanOverwrite(migrated.overwriteUpload),
    confirmTransfer: typeof migrated.confirmTransfer === "boolean" ? migrated.confirmTransfer : DEFAULTS.confirmTransfer,
    keepFileVersions: typeof migrated.keepFileVersions === "boolean" ? migrated.keepFileVersions : DEFAULTS.keepFileVersions,
    clipboardHistory: typeof migrated.clipboardHistory === "boolean" ? migrated.clipboardHistory : DEFAULTS.clipboardHistory,
    rightClickPaste: migrated.rightClickPaste === true,
    fontFamily: typeof migrated.fontFamily === "string" ? migrated.fontFamily.trim().slice(0, 120) : "",
    x11Display: validX11Display(x11Display) ? x11Display : "",
    terminalScheme: TERMINAL_SCHEMES.includes(migrated.terminalScheme as TerminalScheme)
      ? (migrated.terminalScheme as TerminalScheme)
      : "default",
    confirmMultilinePaste:
      typeof migrated.confirmMultilinePaste === "boolean" ? migrated.confirmMultilinePaste : DEFAULTS.confirmMultilinePaste,
    programTabTitle: migrated.programTabTitle === true,
    osc52Clipboard: OSC52_MODES.includes(migrated.osc52Clipboard as Osc52Mode)
      ? (migrated.osc52Clipboard as Osc52Mode)
      : "off",
    // Selection key only: the backend looks the id up in the detected list, no path is executed here
    defaultShell: typeof migrated.defaultShell === "string" ? migrated.defaultShell.slice(0, 1024) : "",
    startMinimized: migrated.startMinimized === true,
    autoDownloadUpdates: migrated.autoDownloadUpdates === true,
    notifyBell: migrated.notifyBell === true,
    bellFlash: typeof migrated.bellFlash === "boolean" ? migrated.bellFlash : DEFAULTS.bellFlash,
    notifyOsc: migrated.notifyOsc === true,
    notifyTransfer: typeof migrated.notifyTransfer === "boolean" ? migrated.notifyTransfer : DEFAULTS.notifyTransfer,
    notifyDisconnect: typeof migrated.notifyDisconnect === "boolean" ? migrated.notifyDisconnect : DEFAULTS.notifyDisconnect,
    confirmCloseTab: migrated.confirmCloseTab === true,
    macOptionIsMeta: migrated.macOptionIsMeta === true,
    macOptionSide: migrated.macOptionSide === "left" || migrated.macOptionSide === "right" ? migrated.macOptionSide : "both",
    lineHeight:
      typeof migrated.lineHeight === "number" && Number.isFinite(migrated.lineHeight)
        ? Math.min(2, Math.max(1, Math.round(migrated.lineHeight * 10) / 10))
        : DEFAULTS.lineHeight,
    unicodeGraphemes: migrated.unicodeGraphemes === true,
    terminalImages: migrated.terminalImages === true,
    terminalWebgl: migrated.terminalWebgl !== false,
    screenReaderMode: migrated.screenReaderMode === true,
    bellStyle: BELL_STYLES.includes(migrated.bellStyle as BellStyle) ? (migrated.bellStyle as BellStyle) : "none",
    keywordHighlight: migrated.keywordHighlight === true,
    highlightRules: cleanRules(migrated.highlightRules),
    autoLogDir: typeof migrated.autoLogDir === "string" ? migrated.autoLogDir.slice(0, 1024) : "",
    desktopCaptureDir: typeof migrated.desktopCaptureDir === "string" ? migrated.desktopCaptureDir.slice(0, 1024) : "",
    desktopIdleTimeoutMin: DESKTOP_IDLE_OPTIONS.includes(migrated.desktopIdleTimeoutMin as number)
      ? (migrated.desktopIdleTimeoutMin as number)
      : DEFAULTS.desktopIdleTimeoutMin,
    desktopIdleAction: migrated.desktopIdleAction === "disconnect" ? "disconnect" : "lock",
    desktopScrollSpeed: DESKTOP_SCROLL_SPEEDS.includes(migrated.desktopScrollSpeed as number)
      ? (migrated.desktopScrollSpeed as number)
      : DEFAULTS.desktopScrollSpeed,
    desktopInvertScroll: migrated.desktopInvertScroll === true,
    desktopGpuVideo: migrated.desktopGpuVideo === true,
    autoLogPlain: typeof migrated.autoLogPlain === "boolean" ? migrated.autoLogPlain : DEFAULTS.autoLogPlain,
    autoLogTimestamps: typeof migrated.autoLogTimestamps === "boolean" ? migrated.autoLogTimestamps : DEFAULTS.autoLogTimestamps,
    checklist: {
      palette: checklist.palette === true,
      theme: checklist.theme === true,
      hidden: checklist.hidden === true,
    },
  };
}

const SETTINGS_FILE_FORMAT = "xaxa-terminal-settings";

const MAX_SETTINGS_BYTES = 256 << 10;

export function portableSettings(): Partial<Settings> {
  const out: Partial<Settings> = parseSettings($state.snapshot(settings));
  for (const key of KEPT_ON_IMPORT) delete out[key];
  return out;
}

export function exportSettings(): string {
  // Custom highlight patterns hold free text: they are only part of the encrypted backup.
  const out = portableSettings();
  delete out.highlightRules;
  delete out.keywordHighlight;
  return JSON.stringify({ format: SETTINGS_FILE_FORMAT, version: SETTINGS_SCHEMA_VERSION, settings: out }, null, 2);
}

function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function previewSettingsImport(text: string): SettingsImportPreview | null {
  if (text.length > MAX_SETTINGS_BYTES || new TextEncoder().encode(text).length > MAX_SETTINGS_BYTES) return null;
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (!record(file) || file.format !== SETTINGS_FILE_FORMAT || file.version !== SETTINGS_SCHEMA_VERSION) return null;
  return previewVaultSettings(file.settings);
}

/**
 * Tells History where the next settings change came from (read and cleared there): an import, or another window
 * (remote: that window already recorded it)
 */
export const settingsSource = {
  imported: false,
  remote: false,
  beforeRemote: (_changes: Partial<Settings>) => {},
  afterSave: (_saved: Settings) => {},
};

/** Settings that run programs, write files, reach the clipboard or the network: a file never changes them */
const KEPT_ON_IMPORT = [
  "copyOnSelect",
  "ctrlCopyPaste",
  "rightClickPaste",
  "autoDownloadUpdates",
  "autoReconnect",
  "restoreTabs",
  "restoreScrollback",
  "keepFileVersions",
  "autoLogPlain",
  "autoLogTimestamps",
  "notifyOsc",
  "terminalImages",
  "checklist",
  "sidePanelWidth",
  "externalEditor",
  "defaultShell",
  "autoLogDir",
  "desktopCaptureDir",
  "osc52Clipboard",
  "clipboardHistory",
  "x11Display",
  "checkUpdates",
] as const satisfies readonly SettingKey[];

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
    confirmTransfer: current.confirmTransfer || next.confirmTransfer,
    confirmCloseTab: current.confirmCloseTab || next.confirmCloseTab,
    autoLockMinutes: stricter(current.autoLockMinutes, next.autoLockMinutes),
    desktopIdleTimeoutMin: stricter(current.desktopIdleTimeoutMin, next.desktopIdleTimeoutMin),
  };
}

const SENSITIVE = new Set<SettingKey>([
  "overwriteDownload", "overwriteUpload", "preserveLinks", "remoteOpenWith", "shortcuts", "highlightRules",
  "contentProtection", "confirmMultilinePaste", "confirmTransfer", "confirmCloseTab", "autoLockMinutes",
  "desktopIdleTimeoutMin", "desktopIdleAction", "keywordHighlight", "startMinimized", "closeToTray",
]);

export interface SettingsImportPreview {
  changes: { key: SettingKey; before: unknown; after: unknown; sensitive: boolean }[];
  sensitive: boolean;
  apply: (confirmed?: boolean) => boolean | Promise<boolean>;
}

// The vault may order JSON keys differently. Rejects invalid fields that the validator dropped or converted.
function matchesSchema(value: unknown, parsed: unknown): boolean {
  if (Array.isArray(parsed)) {
    return Array.isArray(value) && value.length === parsed.length && value.every((v, i) => matchesSchema(v, parsed[i]));
  }
  if (!record(parsed)) return value === parsed;
  return record(value) && Object.entries(value).every(([k, v]) => Object.hasOwn(parsed, k) && matchesSchema(v, parsed[k]));
}

/** Validates imported shortcuts syntax and uniqueness while allowing OS-specific conflicts to be stripped by cleanShortcuts */
function validImportShortcuts(raw: unknown): boolean {
  if (!record(raw)) return false;
  const seen = new Set<string>();
  for (const [id, v] of Object.entries(raw)) {
    if (!Object.hasOwn(SHORTCUTS, id)) return false;
    if (v === "") continue;
    if (!validCombo(v) || FIXED_SHORTCUTS.includes(v)) return false;
    if (seen.has(v)) return false;
    seen.add(v);
  }
  return true;
}

export function previewVaultSettings(raw: unknown): SettingsImportPreview | null {
  if (!record(raw) || !Object.keys(raw).length) return null;
  const current = $state.snapshot(settings);
  const { overwritePolicy, ...rest } = raw;
  if (overwritePolicy !== undefined && cleanOverwrite(overwritePolicy) !== overwritePolicy) return null;
  const legacy = overwritePolicy === undefined ? {} : { overwriteDownload: overwritePolicy, overwriteUpload: overwritePolicy };
  const parsed = parseSettings({ ...current, ...legacy, ...rest } as Partial<Settings>);
  // The clipboard preference stays local: shortcuts are checked against it, not against the imported one.
  if (Object.hasOwn(rest, "shortcuts")) parsed.shortcuts = cleanShortcuts(rest.shortcuts, current.ctrlCopyPaste);
  for (const [key, value] of Object.entries(rest)) {
    // A valid DISPLAY value from another platform cannot change the local setting anyway.
    if (key === "x11Display" && typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length <= 255 && validX11Display(trimmed, false)) continue;
    }
    if (!Object.hasOwn(parsed, key)) return null;
    if (key === "shortcuts") {
      if (!validImportShortcuts(value)) return null;
      continue;
    }
    const validated = parsed[key as SettingKey];
    // Numbers in older files are clamped to the allowed range.
    if (typeof validated === "number" && typeof value === "number" && Number.isFinite(value)
      && !["autoLockMinutes", "desktopIdleTimeoutMin", "desktopScrollSpeed"].includes(key)) continue;
    const candidate = (key === "fontFamily" || key === "externalEditor") && typeof value === "string" ? value.trim() : value;
    if (!matchesSchema(candidate, validated)) return null;
  }
  // Settings that are not in the file are left as they are.
  const incoming = { ...legacy, ...rest };
  const patch = Object.fromEntries(keys.filter((k) => Object.hasOwn(incoming, k)).map((k) => [k, parsed[k]]));
  const next = guardImport(current, { ...current, ...patch });
  const changes = keys
    .filter((key) => !same(current[key], next[key]))
    .map((key) => ({ key, before: current[key], after: next[key], sensitive: SENSITIVE.has(key) }));
  const sensitive = changes.some((c) => c.sensitive);
  const original = JSON.stringify(current);
  return {
    changes: structuredClone(changes),
    sensitive,
    apply(confirmed = false) {
      if (sensitive && !confirmed) return false;
      return withSettingsLock(() => {
        if (JSON.stringify(settings) !== original) return false;
        if (!changes.length) return true;
        return persistSettings(next, false, true, true);
      });
    },
  };
}

export function importSettings(text: string): boolean | Promise<boolean> {
  return previewSettingsImport(text)?.apply() ?? false;
}

// For history and reset. Files are validated and previewed first.
export function applySettings(raw: object, recover = false): boolean | Promise<boolean> {
  return withSettingsLock(() => persistSettings(parseSettings({ ...$state.snapshot(settings), ...raw }), recover));
}

export function resetSettings(scope: SettingKey | readonly SettingKey[] = keys): boolean | Promise<boolean> {
  const defaults = defaultSettings();
  const selected = typeof scope === "string" ? [scope] : scope;
  const resetZoom = selected.includes("fontSize");
  const result = applySettings(Object.fromEntries(selected.map((k) => [k, defaults[k]])), true);
  if (resetZoom) {
    if (typeof result === "boolean") {
      if (result) zoom.offset = 0;
    } else {
      return result.then((ok) => {
        if (ok) zoom.offset = 0;
        return ok;
      });
    }
  }
  return result;
}

export const settings = $state<Settings>(load());
let baseline = $state.snapshot(settings);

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
  // After the frame with the new colors: removing it restyles every element once more
  requestAnimationFrame(() => setTimeout(() => root.classList.remove("theme-switching")));
}

media.addEventListener("change", applyTheme);

// Each window applies only the fields it changed on top of the newest record.
function persistSettings(staged?: Settings, recover = false, imported = false, abortOnRemote = false): boolean {
  try {
    const text = localStorage.getItem(KEY);
    const stored = decodeStored(text);
    if (!stored) {
      if (!recover) return false;
      // When the user asks for a recovery, the corrupt record is kept before it is replaced.
      const backup = KEY + ".corrupt";
      const previous = localStorage.getItem(backup);
      if (previous !== text) localStorage.setItem(previous === null ? backup : backup + "." + Date.now(), text!);
    }
    let next = staged ? { ...staged } : $state.snapshot(settings);
    const remote: Partial<Settings> = {};
    if (stored && !same(stored, baseline)) {
      // The preview does not include another window's changes.
      if (abortOnRemote) {
        persistSettings();
        return false;
      }
      for (const k of keys) {
        if (!same(stored[k], baseline[k]) && same(next[k], baseline[k])) {
          Object.assign(remote, { [k]: stored[k] });
        }
      }
      Object.assign(next, remote);
    }
    next = parseSettings(next);
    const value = JSON.stringify(next);
    if (value !== text && (text !== null || !same(next, defaultSettings()))) localStorage.setItem(KEY, value);
    if (Object.keys(remote).length) {
      settingsSource.beforeRemote(structuredClone(remote));
      settingsSource.remote = true;
      Object.assign(settings, structuredClone(remote));
    }
    for (const key of keys) {
      if (!same(settings[key], next[key])) Object.assign(settings, { [key]: structuredClone(next[key]) });
    }
    baseline = structuredClone(next);
    migrate = false;
    corruptPending = false;
    settingsSave.status = "saved";
    if (imported) settingsSource.imported = true;
    settingsSource.afterSave(structuredClone(next));
    return true;
  } catch {
    settingsSave.status = "error";
    return false;
  }
}

// Web Locks puts the reads and writes of the windows of one origin in order.
function withSettingsLock(action: () => boolean, timeoutMs?: number): boolean | Promise<boolean> {
  if (!navigator.locks) return action();
  const previous = settingsSave.status;
  settingsSave.status = "saving";
  const controller = timeoutMs === undefined ? null : new AbortController();
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  const request = controller ? navigator.locks.request(KEY, { signal: controller.signal }, action) : navigator.locks.request(KEY, action);
  return request.then((saved) => {
    if (settingsSave.status === "saving") settingsSave.status = previous === "saving" ? "saved" : previous;
    return saved;
  }).catch(() => {
    settingsSave.status = "error";
    return false;
  }).finally(() => clearTimeout(timer));
}

export function retrySettingsSave(): boolean | Promise<boolean> {
  const recover = settingsSave.status === "corrupt" || corruptPending;
  return withSettingsLock(() => persistSettings(undefined, recover));
}

let pendingSave = false;
function scheduleSettingsSave(): void {
  if (pendingSave) return;
  pendingSave = true;
  let started = false;
  const result = withSettingsLock(() => {
    started = true;
    pendingSave = false;
    return persistSettings();
  });
  if (typeof result !== "boolean") void result.finally(() => { if (!started) pendingSave = false; });
}

/** Finishes the waiting saves before quitting or locking. */
export async function flushSettingsSave(): Promise<boolean> {
  return await withSettingsLock(() => persistSettings(), 2000);
}

// Old events may still be queued: the newest record is read instead of the event's value.
addEventListener("storage", (e) => {
  if (e.key === KEY || e.key === null) scheduleSettingsSave();
});

$effect.root(() => {
  $effect(() => {
    if (JSON.stringify(settings) === JSON.stringify(baseline) && !migrate) return;
    untrack(scheduleSettingsSave);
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
