import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_HIGHLIGHT_RULES } from "./keywordHighlight";
import { DARK, settle, stubMatchMedia } from "./test-utils";

const KEY = "xaxa.settings";
type Mod = typeof import("./settings.svelte");

let media: ReturnType<typeof stubMatchMedia>;
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v));
/** The same svelte runtime as the module after resetModules */
let flushSync: () => void;

/** Reloads the module from scratch with the given localStorage record */
async function load(stored?: unknown, raw = false): Promise<Mod> {
  localStorage.clear();
  if (stored !== undefined) localStorage.setItem(KEY, raw ? (stored as string) : JSON.stringify(stored));
  vi.resetModules();
  ({ flushSync } = await import("svelte"));
  return import("./settings.svelte");
}

const DEFAULTS = {
  theme: "system",
  fontSize: 13,
  scrollback: 10000,
  cursorStyle: "block",
  cursorBlink: true,
  copyOnSelect: false,
  ctrlCopyPaste: false, // jsdom is not Windows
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
  highlightRules: DEFAULT_HIGHLIGHT_RULES,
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

beforeEach(() => {
  media = stubMatchMedia();
  document.documentElement.classList.remove("dark");
});
afterEach(() => vi.unstubAllGlobals());

describe("loading", () => {
  it("defaults if there is no record", async () => {
    expect({ ...(await load()).settings }).toEqual(DEFAULTS);
  });

  it.each([
    ["corrupt JSON", "{corrupt"],
    ["null", "null"],
    ["number", "5"],
    ["string", '"dark"'],
    ["array", "[1,2]"],
  ])("opens with defaults for a %s record", async (_, raw) => {
    expect({ ...(await load(raw, true)).settings }).toEqual(DEFAULTS);
  });

  it("valid values are kept", async () => {
    const v = {
      theme: "dark",
      fontSize: 18,
      scrollback: 50000,
      cursorStyle: "underline",
      cursorBlink: false,
      copyOnSelect: true,
      ctrlCopyPaste: true,
      shortcuts: { newTab: "Ctrl+Shift+N", fontBigger: "Ctrl+F5" },
      sidePanelWidth: 500,
      externalEditor: "code --wait",
      remoteOpenWith: "ask",
      autoLockMinutes: 0,
      contentProtection: true,
      closeToTray: false,
      restoreTabs: false,
      restoreScrollback: true,
      autoReconnect: false,
      animateStatus: false,
      notifyAgent: false,
      notifyAgentDone: false,
      checkUpdates: true,
      language: "pt-BR",
      transferParallel: 5,
      limitDownKBps: 512,
      limitUpKBps: 128,
      preserveLinks: true,
      overwriteDownload: "newer",
      overwriteUpload: "sizeOrNewer",
      confirmTransfer: false,
      keepFileVersions: false,
      clipboardHistory: false,
      rightClickPaste: true,
      fontFamily: "JetBrainsMono Nerd Font",
      x11Display: "192.0.2.10:0.0",
      terminalScheme: "dracula",
      confirmMultilinePaste: false,
      programTabTitle: true,
      osc52Clipboard: "write",
      defaultShell: "wsl:Ubuntu 24.04",
      startMinimized: true,
      autoDownloadUpdates: true,
      notifyBell: true,
      bellFlash: false,
      notifyOsc: true,
      notifyTransfer: false,
      notifyDisconnect: false,
      confirmCloseTab: true,
      macOptionIsMeta: true,
      macOptionSide: "left",
      lineHeight: 1.5,
      unicodeGraphemes: true,
      terminalImages: true,
      terminalWebgl: false,
      screenReaderMode: true,
      bellStyle: "visual",
      keywordHighlight: true,
      highlightRules: [
        { id: "r1", pattern: "timeout", regex: false, caseSensitive: true, wholeWord: false, color: "magenta", enabled: false, notify: true, slow: true },
      ],
      autoLogDir: "/home/u/audit",
      desktopCaptureDir: "/home/u/captures",
      desktopIdleTimeoutMin: 15,
      desktopIdleAction: "disconnect",
      desktopScrollSpeed: 1.5,
      desktopInvertScroll: true,
      desktopGpuVideo: true,
      autoLogPlain: false,
      autoLogTimestamps: false,
      checklist: { palette: true, theme: false, hidden: true },
    };
    expect({ ...(await load(v)).settings }).toEqual(v);
  });

  it("bellFlash missing from older settings follows notifyBell; a saved choice wins", async () => {
    expect((await load({ notifyBell: true })).settings.bellFlash).toBe(true);
    expect((await load({ notifyBell: false })).settings.bellFlash).toBe(false);
    expect((await load({ notifyBell: true, bellFlash: false })).settings.bellFlash).toBe(false);
  });

  it("DEFAULTS.ctrlCopyPaste uses onWindows() (platform as well as userAgent)", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    try {
      const m = await load();
      expect(m.settings.ctrlCopyPaste).toBe(true);
      expect(m.defaultSettings().ctrlCopyPaste).toBe(true);
    } finally {
      platform.mockRestore();
    }
  });

  it("SETTINGS_SCHEMA_VERSION and migrateRawSettings centralize legacy migrations", async () => {
    const m = await load();
    expect(m.SETTINGS_SCHEMA_VERSION).toBe(1);
    expect(m.migrateRawSettings({ overwritePolicy: "newer" })).toMatchObject({
      overwriteDownload: "newer",
      overwriteUpload: "newer",
    });
    expect(m.migrateRawSettings({ overwritePolicy: "skip", overwriteUpload: "size" })).toMatchObject({
      overwriteDownload: "skip",
      overwriteUpload: "size",
    });
    expect(m.migrateRawSettings({ notifyBell: true })).toMatchObject({ bellFlash: true });
    expect(m.migrateRawSettings({ notifyBell: true, bellFlash: false })).toMatchObject({ bellFlash: false });
  });

  it("unknown keys are dropped and not written back to disk", async () => {
    const m = await load({ fontSize: 14, secret: "x", __proto__x: 1 });
    expect(m.settings).not.toHaveProperty("secret");
    flushSync();
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ ...DEFAULTS, fontSize: 14 });
  });

  it.each([
    ["theme", "blue", "system"],
    ["theme", 1, "system"],
    ["theme", "light", "light"],
    ["fontSize", 9, 10],
    ["fontSize", 37, 36],
    ["fontSize", 12.6, 13],
    ["fontSize", "14", 13],
    ["fontSize", null, 13],
    ["fontSize", 1e400, 13], // Infinity in JSON → not a number
    ["scrollback", 999, 1000],
    ["scrollback", 100001, 100000],
    ["scrollback", -5, 1000],
    ["cursorStyle", "bar", "bar"],
    ["cursorStyle", "box", "block"],
    ["cursorBlink", "true", true],
    ["cursorBlink", 0, true],
    ["copyOnSelect", "true", false],
    ["copyOnSelect", 1, false],
    ["sidePanelWidth", 100, 220],
    ["sidePanelWidth", 5000, 4000],
    ["sidePanelWidth", false, 300],
    ["defaultShell", 7, ""],
    ["defaultShell", null, ""],
    ["defaultShell", "x".repeat(2000), "x".repeat(1024)],
    ["autoLogDir", 7, ""],
    ["autoLogDir", "x".repeat(2000), "x".repeat(1024)],
    ["desktopCaptureDir", 7, ""],
    ["desktopCaptureDir", "x".repeat(2000), "x".repeat(1024)],
    ["desktopIdleTimeoutMin", 10, 10],
    ["desktopIdleTimeoutMin", 60, 60],
    ["desktopIdleTimeoutMin", 7, 0],
    ["desktopIdleTimeoutMin", "15", 0],
    ["desktopIdleAction", "disconnect", "disconnect"],
    ["desktopIdleAction", "sleep", "lock"],
    ["desktopIdleAction", 1, "lock"],
    ["desktopScrollSpeed", 0.5, 0.5],
    ["desktopScrollSpeed", 7, 1],
    ["desktopScrollSpeed", "2", 1],
    ["desktopInvertScroll", true, true],
    ["desktopInvertScroll", "true", false],
    ["desktopGpuVideo", true, true],
    ["desktopGpuVideo", 1, false],
    ["autoLogPlain", "false", true],
    ["autoLogTimestamps", 0, true],
    ["externalEditor", "  vim  ", "vim"],
    ["externalEditor", 42, ""],
    ["externalEditor", "x".repeat(300), "x".repeat(260)],
    ["autoLockMinutes", 5, 5],
    ["autoLockMinutes", 60, 60],
    ["autoLockMinutes", 7, 15],
    ["autoLockMinutes", "5", 15],
    ["contentProtection", "yes", false],
    ["closeToTray", "false", true],
    ["restoreTabs", "false", true],
    ["autoReconnect", null, true],
    ["checkUpdates", false, false],
    ["checkUpdates", "true", null],
    ["checkUpdates", 1, null],
    ["language", "ar", "ar"],
    ["language", "pt", "system"],
    ["language", 7, "system"],
    ["transferParallel", 0, 1],
    ["transferParallel", 11, 10],
    ["transferParallel", "3", 2],
    ["limitDownKBps", -5, 0],
    ["limitDownKBps", 2_000_000, 1_000_000],
    ["limitUpKBps", "100", 0],
    ["preserveLinks", "true", false],
    ["preserveLinks", true, true],
    ["overwriteDownload", "resume", "resume"],
    ["overwriteDownload", "size", "size"],
    ["overwriteDownload", "delete", "ask"],
    ["overwriteUpload", "sizeOrNewer", "sizeOrNewer"],
    ["overwriteUpload", 3, "ask"],
    ["confirmTransfer", "false", true],
    ["keepFileVersions", "false", true],
    ["keepFileVersions", 0, true],
    ["keepFileVersions", false, false],
    ["clipboardHistory", "false", true],
    ["clipboardHistory", 0, true],
    ["clipboardHistory", false, false],
    ["remoteOpenWith", "external", "external"],
    ["remoteOpenWith", "ask", "ask"],
    ["remoteOpenWith", "internal", "internal"],
    ["remoteOpenWith", "vim", "internal"],
    ["remoteOpenWith", true, "internal"],
    ["remoteOpenWith", null, "internal"],
    ["rightClickPaste", "true", false],
    ["programTabTitle", "true", false],
    ["ctrlCopyPaste", "yes", false],
    [
      "shortcuts",
      { newTab: "Ctrl+Alt+T", closeTab: 5, unknown: "Ctrl+X", lock: "Ctrl+Shift+F12", palette: "T", settings: "Shift+X", zoomPane: "Alt+Shift+Z" },
      { newTab: "Ctrl+Alt+T", lock: "Ctrl+Shift+F12", zoomPane: "Alt+Shift+Z" },
    ],
    ["shortcuts", "Ctrl+T", {}],
    ["keywordHighlight", "true", false],
    ["highlightRules", "x", DEFAULT_HIGHLIGHT_RULES],
    [
      "highlightRules",
      [null, { id: "a", pattern: "p".repeat(300), color: "pink", enabled: 0 }, { id: "a", pattern: "dup" }, { id: "b" }],
      [{ id: "a", pattern: "p".repeat(200), regex: false, caseSensitive: false, wholeWord: true, color: "red", enabled: true, notify: false, slow: false }],
    ],
    ["highlightRules", [], []],
  ])("%s = %j → %j", async (key, value, expected) => {
    const m = await load(`{"${key}": ${value === 1e400 ? "1e400" : JSON.stringify(value)}}`, true);
    expect(m.settings[key as keyof typeof m.settings]).toEqual(expected);
  });
});

describe("helpers", () => {
  it("clamp: range, rounding and invalid values", async () => {
    const { clamp } = await load();
    expect(clamp(5, 1, 10, 3)).toBe(5);
    expect(clamp(0, 1, 10, 3)).toBe(1);
    expect(clamp(11, 1, 10, 3)).toBe(10);
    expect(clamp(4.5, 1, 10, 3)).toBe(5);
    expect(clamp(NaN, 1, 10, 3)).toBe(3);
    expect(clamp(Infinity, 1, 10, 3)).toBe(3);
    expect(clamp("5", 1, 10, 3)).toBe(3);
    expect(clamp(undefined, 1, 10, 3)).toBe(3);
  });

  it("the X11 setting keeps a valid address and turns an invalid record into an empty value", async () => {
    expect((await load({ x11Display: "  192.0.2.10:0.0 " })).settings.x11Display).toBe("192.0.2.10:0.0");
    expect((await load({ x11Display: "a".repeat(300) })).settings.x11Display).toBe("");
    expect((await load({ x11Display: "/tmp/launchd-x/org.xquartz:0" })).settings.x11Display).toBe("/tmp/launchd-x/org.xquartz:0");
    expect((await load({ x11Display: 5 })).settings.x11Display).toBe("");
  });

  it("validX11Display: empty, host:N[.S], [ipv6], unix and socket paths pass; bad host characters and ports fail", async () => {
    const { validX11Display } = await load();
    for (const ok of ["", ":0", ":10.1", "localhost:10.0", "127.0.0.1:0.0", "unix:0", "[::1]:0", "/tmp/launchd-1/org.xquartz:0", ":59535"])
      expect(validX11Display(ok), ok).toBe(true);
    for (const bad of ["0", "localhost", ":", ":a", ":0.", ":0.x", "host:-1", ":59536", "a b:0", "a,b:0", "a#b:0", "a@b:0", "a/b:0", "a\\b:0", "[::1:0", "a!b:0", "a*b:0"])
      expect(validX11Display(bad), bad).toBe(false);
  });

  it("Windows refuses Unix sockets and overflowing screen numbers in the X11 setting", async () => {
    const { validX11Display } = await load();
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    try {
      expect(validX11Display("/tmp/x:0")).toBe(false);
      expect(validX11Display("localhost:0.4294967296")).toBe(false);
      expect(validX11Display("[a@b]:0")).toBe(false);
      expect(validX11Display(":0.0")).toBe(true);
      const { parseSettings, previewVaultSettings } = await import("./settings.svelte");
      expect(parseSettings({ x11Display: "/tmp/x:0" }).x11Display).toBe("");
      expect(parseSettings({ x11Display: "localhost:0.0" }).x11Display).toBe("localhost:0.0");
      // Windows does not stop a valid socket address of another platform from being carried along with the other settings.
      expect(previewVaultSettings({ x11Display: "/tmp/x:0", theme: "dark" })?.changes).toEqual([
        { key: "theme", before: "system", after: "dark", sensitive: false },
      ]);
    } finally {
      platform.mockRestore();
    }
  });

  it("cleanEditor: trims, limits, empties non-strings", async () => {
    const { cleanEditor, MAX_EDITOR_LEN } = await load();
    expect(cleanEditor(" /usr/bin/vim ")).toBe("/usr/bin/vim");
    expect(cleanEditor("a".repeat(MAX_EDITOR_LEN + 1))).toHaveLength(MAX_EDITOR_LEN);
    expect(cleanEditor(null)).toBe("");
    expect(cleanEditor({})).toBe("");
  });

  it("AUTO_LOCK_OPTIONS includes 0 (never)", async () => {
    expect((await load()).AUTO_LOCK_OPTIONS).toEqual([0, 5, 15, 30, 60]);
  });

  it("desktopWheelSpeed negates the scroll speed when the direction is inverted", async () => {
    const { settings, desktopWheelSpeed } = await load({ desktopScrollSpeed: 1.5 });
    expect(desktopWheelSpeed()).toBe(1.5);
    settings.desktopInvertScroll = true;
    expect(desktopWheelSpeed()).toBe(-1.5);
  });
});

describe("persistence", () => {
  it("concurrent writes of several windows are merged under the lock and a stale preview is refused", async () => {
    const m = await load(DEFAULTS);
    flushSync();
    let release!: () => void;
    let queue = new Promise<void>((resolve) => { release = resolve; });
    const request = vi.fn((_name: string, options: LockOptions | (() => boolean), action?: () => boolean) => {
      const result = queue.then(typeof options === "function" ? options : action!);
      queue = result.then(() => {});
      return result;
    });
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request } });
    try {
      m.settings.fontSize = 21;
      flushSync();
      expect(m.settingsSave.status).toBe("saving");
      const anotherWindow = JSON.parse(localStorage.getItem(KEY)!);
      anotherWindow.theme = "dark";
      localStorage.setItem(KEY, JSON.stringify(anotherWindow));
      release();
      await m.flushSettingsSave();
      expect(request).toHaveBeenCalledWith(KEY, expect.any(Function));
      expect(m.settings.theme).toBe("dark");
      expect(JSON.parse(localStorage.getItem(KEY)!)).toMatchObject({ fontSize: 21, theme: "dark" });
      const preview = m.previewSettingsImport(JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: { fontSize: 19 } }))!;
      const latest = JSON.parse(localStorage.getItem(KEY)!);
      latest.theme = "light";
      localStorage.setItem(KEY, JSON.stringify(latest));
      expect(await preview.apply()).toBe(false);
      expect(m.settings.fontSize).toBe(21);
      expect(m.settings.theme).toBe("light");
    } finally {
      Reflect.deleteProperty(navigator, "locks");
    }
  });

  it("a reset that cannot be written keeps the setting in memory too", async () => {
    const m = await load({ ...DEFAULTS, theme: "light" });
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try {
      expect(m.resetSettings("theme")).toBe(false);
      expect(m.settings.theme).toBe("light");
      expect(m.settingsSave.status).toBe("error");
    } finally {
      write.mockRestore();
    }
  });

  it("keeps a corrupt record until a recovery is asked for and backs it up first", async () => {
    const m = await load("{bad", true);
    m.settings.theme = "light";
    flushSync();
    expect(m.settingsSave.status).toBe("corrupt");
    expect(localStorage.getItem(KEY)).toBe("{bad");
    expect(m.retrySettingsSave()).toBe(true);
    expect(Object.values(localStorage)).toContain("{bad");
    expect(m.settingsSave.status).toBe("saved");
    expect(JSON.parse(localStorage.getItem(KEY)!)).toMatchObject({ theme: "light" });
  });

  it("if backing up a corrupt record fails, the next retrySettingsSave recovers in one go", async () => {
    const m = await load("{bad", true);
    expect(m.settingsSave.status).toBe("corrupt");
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try {
      expect(m.retrySettingsSave()).toBe(false);
      expect(m.settingsSave.status).toBe("error");
    } finally {
      write.mockRestore();
    }
    expect(m.retrySettingsSave()).toBe(true);
    expect(m.settingsSave.status).toBe("saved");
    expect(localStorage.getItem(KEY + ".corrupt")).toBe("{bad");
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(DEFAULTS);
  });

  it("resetSettings backs up a corrupt record, writes the defaults and resets the zoom offset", async () => {
    const m = await load("{corrupt", true);
    expect(m.settingsSave.status).toBe("corrupt");
    m.zoomFont(3);
    expect(m.zoom.offset).toBe(3);
    expect(m.resetSettings()).toBe(true);
    expect(m.settingsSave.status).toBe("saved");
    expect(m.zoom.offset).toBe(0);
    expect(localStorage.getItem(KEY + ".corrupt")).toBe("{corrupt");
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(DEFAULTS);
  });

  it("resetSettings and applySettings rebase onto an unrelated change of another window", async () => {
    const m = await load({ ...DEFAULTS, theme: "dark", fontSize: 18 });
    localStorage.setItem(KEY, JSON.stringify({ ...DEFAULTS, theme: "dark", fontSize: 18, cursorStyle: "bar" }));
    expect(m.resetSettings("theme")).toBe(true);
    expect(m.settings).toMatchObject({ theme: "system", cursorStyle: "bar", fontSize: 18 });
    expect(JSON.parse(localStorage.getItem(KEY)!)).toMatchObject({ theme: "system", cursorStyle: "bar", fontSize: 18 });

    localStorage.setItem(KEY, JSON.stringify({ ...DEFAULTS, theme: "system", cursorStyle: "bar", fontSize: 18, scrollback: 25000 }));
    expect(m.applySettings({ fontSize: 15 })).toBe(true);
    expect(m.settings).toMatchObject({ fontSize: 15, scrollback: 25000, cursorStyle: "bar" });
    expect(JSON.parse(localStorage.getItem(KEY)!)).toMatchObject({ fontSize: 15, scrollback: 25000, cursorStyle: "bar" });
  });

  it("keeps the earlier data after a save error and saves the latest changes on retry", async () => {
    const m = await load({ ...DEFAULTS, theme: "dark" });
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try {
      m.settings.cursorStyle = "bar";
      flushSync();
      expect(m.settingsSave.status).toBe("error");
      expect(JSON.parse(localStorage.getItem(KEY)!).cursorStyle).toBe("block");
    } finally {
      write.mockRestore();
    }
    expect(m.retrySettingsSave()).toBe(true);
    expect(m.settingsSave.status).toBe("saved");
    expect((await load(localStorage.getItem(KEY)!, true)).settings.cursorStyle).toBe("bar");
  });

  it("an unchanged complete record is not written again on start", async () => {
    const write = vi.spyOn(Storage.prototype, "setItem");
    try {
      await load(DEFAULTS);
      flushSync();
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      write.mockRestore();
    }
  });

  it("resetting one field or a category changes only the chosen fields", async () => {
    const m = await load({ theme: "dark", fontSize: 25, cursorStyle: "bar", scrollback: 5000 });
    m.resetSettings("theme");
    expect(m.modifiedSettings(["theme", "fontSize"])).toEqual(["fontSize"]);
    m.resetSettings(["fontSize", "cursorStyle"]);
    expect(m.modifiedSettings()).toEqual(["scrollback"]);
    m.defaultSettings().highlightRules.length = 0;
    expect(m.defaultSettings().highlightRules).toEqual(DEFAULT_HIGHLIGHT_RULES);
  });

  it("a change is written to localStorage", async () => {
    const m = await load();
    m.settings.fontSize = 20;
    m.settings.checkUpdates = false;
    flushSync();
    expect(JSON.parse(localStorage.getItem(KEY)!)).toMatchObject({ fontSize: 20, checkUpdates: false });
  });

  it("the written record gives the same settings when reloaded", async () => {
    const m = await load({ theme: "light", scrollback: 2000 });
    flushSync();
    const saved = localStorage.getItem(KEY)!;
    const again = await load(saved, true);
    expect({ ...again.settings }).toEqual({ ...m.settings });
  });

  it("a theme change calls localStorage.setItem only once and a write error does not break the theme", async () => {
    const m = await load({ theme: "light" });
    flushSync();
    const spy = vi.spyOn(Storage.prototype, "setItem");
    m.setTheme("dark");
    flushSync();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(m.ui.dark).toBe(true);
    spy.mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    m.setTheme("light");
    flushSync();
    expect(m.ui.dark).toBe(false);
    spy.mockRestore();
  });
});

describe("other windows", () => {
  it("stops an import when another window changed something after the preview that was not reported yet", async () => {
    const m = await load(DEFAULTS);
    const preview = m.previewVaultSettings({ theme: "dark" });
    localStorage.setItem(KEY, JSON.stringify({ ...DEFAULTS, theme: "light" }));
    expect(preview?.apply(true)).toBe(false);
    expect(m.settings.theme).toBe("light");
    expect(JSON.parse(localStorage.getItem(KEY)!).theme).toBe("light");
  });
  it("a local change made before the storage event arrives does not overwrite the remote field", async () => {
    const m = await load(DEFAULTS);
    localStorage.setItem(KEY, JSON.stringify({ ...DEFAULTS, theme: "dark" }));
    m.settings.fontSize = 22;
    flushSync();
    expect(m.settings).toMatchObject({ theme: "dark", fontSize: 22 });
    expect(JSON.parse(localStorage.getItem(KEY)!)).toMatchObject({ theme: "dark", fontSize: 22 });
  });

  it("a change applied from another window (storage event) is marked remote for History", async () => {
    const m = await load();
    expect(m.settingsSource.remote).toBe(false);
    const record = JSON.stringify({ ...plain(m.settings), fontFamily: "Fira Code" });
    localStorage.setItem(KEY, record);
    dispatchEvent(new StorageEvent("storage", { key: KEY, newValue: record }));
    expect(m.settings.fontFamily).toBe("Fira Code");
    expect(m.settingsSource.remote).toBe(true);
  });

  it("a local change is not marked remote", async () => {
    const m = await load();
    m.settings.fontFamily = "Fira Code";
    flushSync();
    expect(m.settingsSource.remote).toBe(false);
  });
});

describe("overwrite rule migration", () => {
  it("a stored single rule becomes the default of both directions and is not written back", async () => {
    const m = await load({ overwritePolicy: "newer" });
    expect([m.settings.overwriteDownload, m.settings.overwriteUpload]).toEqual(["newer", "newer"]);
    expect(m.settings).not.toHaveProperty("overwritePolicy");
  });

  it("the new rules win over the old one; an invalid old rule asks", async () => {
    const m = await load({ overwritePolicy: "skip", overwriteUpload: "size" });
    expect([m.settings.overwriteDownload, m.settings.overwriteUpload]).toEqual(["skip", "size"]);
    expect((await load({ overwritePolicy: "delete" })).settings.overwriteDownload).toBe("ask");
  });

  it("an older export's single rule replaces both current rules; a newer export keeps its own", async () => {
    const m = await load({ overwriteDownload: "rename", overwriteUpload: "skip" });
    const file = (settings: object) => JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings });
    const preview = m.previewSettingsImport(file({ overwritePolicy: "overwrite" }))!;
    expect(preview.sensitive).toBe(true);
    expect(preview.apply()).toBe(false);
    expect([m.settings.overwriteDownload, m.settings.overwriteUpload]).toEqual(["rename", "skip"]);
    expect(preview.apply(true)).toBe(true);
    expect([m.settings.overwriteDownload, m.settings.overwriteUpload]).toEqual(["overwrite", "overwrite"]);
    expect(m.previewSettingsImport(file({ overwritePolicy: "skip", overwriteDownload: "newer" }))?.apply(true)).toBe(true);
    expect([m.settings.overwriteDownload, m.settings.overwriteUpload]).toEqual(["newer", "skip"]);
    m.settings.overwriteUpload = "sizeOrNewer";
    const exported = m.exportSettings();
    expect(JSON.parse(exported).settings).not.toHaveProperty("overwritePolicy");
    m.settings.overwriteUpload = "ask";
    expect(m.previewSettingsImport(exported)?.apply(true)).toBe(true);
    expect(m.settings.overwriteUpload).toBe("sizeOrNewer");
  });
});

describe("export, import and reset", () => {
  it("an export imports back; missing values stay unchanged, numbers are clamped", async () => {
    const m = await load({ fontSize: 20, theme: "dark" });
    const file = m.exportSettings();
    m.settings.fontSize = 14;
    expect(m.importSettings(file)).toBe(true);
    expect(m.settings.fontSize).toBe(20);

    const partial = JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: { scrollback: 99_999_999, cursorBlink: false } });
    expect(m.importSettings(partial)).toBe(true);
    expect(m.settings.fontSize).toBe(20);
    expect(m.settings.cursorBlink).toBe(false);
    expect(m.settings.scrollback).toBe(100000);
  });

  it.each([
    ["array", JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: [] })],
    ["empty", JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: {} })],
    ["missing version", JSON.stringify({ format: "xaxa-terminal-settings", settings: { fontSize: 20 } })],
    ["unsupported version", JSON.stringify({ format: "xaxa-terminal-settings", version: 99, settings: { fontSize: 20 } })],
    ["wrong type", JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: { fontSize: 20, cursorBlink: 1 } })],
    ["unknown field", JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: { foo: "x" } })],
    ["malformed rule", JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: { highlightRules: [{}] } })],
    ["oversized", " ".repeat(256 << 10) + JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: { fontSize: 20 } })],
    ["not JSON", "{oops"],
    ["null", "null"],
    ["another format", JSON.stringify({ format: "other", settings: { fontSize: 20 } })],
    ["no settings object", JSON.stringify({ format: "xaxa-terminal-settings", settings: 5 })],
  ])("rejects %s without changing anything", async (_, text) => {
    const m = await load({ fontSize: 18 });
    expect(m.importSettings(text)).toBe(false);
    expect(m.settings.fontSize).toBe(18);
  });

  it("an imported file keeps the sensitive settings; screen protection and auto-lock only get stricter", async () => {
    const local = {
      externalEditor: "code --wait",
      defaultShell: "/bin/zsh",
      autoLogDir: "/home/alice/logs",
      desktopCaptureDir: "/home/alice/captures",
      osc52Clipboard: "off",
      clipboardHistory: false,
      x11Display: ":0",
      checkUpdates: false,
      contentProtection: true,
      autoLockMinutes: 15,
      desktopIdleTimeoutMin: 10,
      confirmMultilinePaste: true,
    };
    const m = await load(local);
    const file = (settings: object) => JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings });
    expect(
      m.importSettings(
        file({
          externalEditor: "/tmp/evil.sh",
          defaultShell: "/tmp/evil-shell",
          autoLogDir: "/tmp/leak",
          desktopCaptureDir: "/tmp/leak-captures",
          osc52Clipboard: "readwrite",
          clipboardHistory: true,
          x11Display: "203.0.113.7:0",
          checkUpdates: true,
          contentProtection: false,
          autoLockMinutes: 0,
          desktopIdleTimeoutMin: 0,
          confirmMultilinePaste: false,
          fontSize: 20,
        }),
      ),
    ).toBe(true);
    expect(m.settings).toMatchObject({ ...local, fontSize: 20 });
    // A shorter auto-lock and screen protection on are stricter: taken
    m.settings.contentProtection = false;
    expect(m.previewSettingsImport(file({ contentProtection: true, autoLockMinutes: 5 }))?.apply(true)).toBe(true);
    expect(m.settings).toMatchObject({ contentProtection: true, autoLockMinutes: 5 });
    // Never (0) locally: any lock time is stricter
    Object.assign(m.settings, { autoLockMinutes: 0, desktopIdleTimeoutMin: 0, confirmMultilinePaste: false });
    expect(m.previewSettingsImport(file({ autoLockMinutes: 30, desktopIdleTimeoutMin: 30, confirmMultilinePaste: true }))?.apply(true)).toBe(true);
    expect(m.settings).toMatchObject({ autoLockMinutes: 30, desktopIdleTimeoutMin: 30, confirmMultilinePaste: true });
    // Restoring a change from History is not an import: everything applies
    m.applySettings({ externalEditor: "vim", autoLockMinutes: 0, contentProtection: false });
    expect(m.settings).toMatchObject({ externalEditor: "vim", autoLockMinutes: 0, contentProtection: false });
  });

  it("remoteOpenWith is exported and imported like other settings (not kept on import)", async () => {
    const m = await load({ remoteOpenWith: "external" });
    const file = m.exportSettings();
    expect(JSON.parse(file).settings.remoteOpenWith).toBe("external");
    m.settings.remoteOpenWith = "internal";
    expect(m.importSettings(file)).toBe(false);
    expect(m.previewSettingsImport(file)?.apply(true)).toBe(true);
    expect(m.settings.remoteOpenWith).toBe("external");
    const other = (v: unknown) => JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: { remoteOpenWith: v } });
    expect(m.previewSettingsImport(other("ask"))?.apply(true)).toBe(true);
    expect(m.settings.remoteOpenWith).toBe("ask");
    expect(m.importSettings(other("launch"))).toBe(false);
    expect(m.settings.remoteOpenWith).toBe("ask");
    // Missing in a file: the current value stays
    m.settings.remoteOpenWith = "external";
    expect(m.importSettings(JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: { fontSize: 15 } }))).toBe(true);
    expect(m.settings.remoteOpenWith).toBe("external");
    m.resetSettings();
    expect(m.settings.remoteOpenWith).toBe("internal");
  });

  it("both import paths keep the local fields and a stale preview is not saved", async () => {
    const local = { defaultShell: "local-shell", externalEditor: "local-editor", autoLogDir: "/local-log", desktopCaptureDir: "/local-capture", x11Display: ":1" };
    const m = await load(local);
    const file = JSON.parse(m.exportSettings()).settings;
    for (const key of [...Object.keys(local), "keywordHighlight", "highlightRules"]) expect(file).not.toHaveProperty(key);
    expect(m.portableSettings().highlightRules).toEqual(DEFAULT_HIGHLIGHT_RULES);
    const incoming = { copyOnSelect: true, rightClickPaste: true, autoDownloadUpdates: true, confirmTransfer: false, fontSize: 20 };
    const text = JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: incoming });
    for (const preview of [m.previewVaultSettings(incoming), m.previewSettingsImport(text)]) {
      expect(preview?.changes.map((c) => c.key)).toEqual(["fontSize"]);
    }
    const preview = m.previewVaultSettings(incoming)!;
    m.settings.fontSize = 21;
    expect(preview.apply(true)).toBe(false);
    expect(m.settings.fontSize).toBe(21);
  });

  it("a preview does not change the settings in memory when the save fails", async () => {
    const m = await load({ fontSize: 18 });
    const preview = m.previewVaultSettings({ fontSize: 22 })!;
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try {
      expect(preview.apply()).toBe(false);
      expect(m.settings.fontSize).toBe(18);
      expect(m.settingsSource.imported).toBe(false);
    } finally {
      write.mockRestore();
    }
  });

  it("reset restores every default", async () => {
    const m = await load({ fontSize: 20, theme: "dark", shortcuts: { newTab: "Ctrl+Shift+N" } });
    m.resetSettings();
    expect({ ...m.settings }).toEqual(DEFAULTS);
  });
});

describe("theme", () => {
  const isDark = () => document.documentElement.classList.contains("dark");

  it("system theme follows the OS preference", async () => {
    media.set(DARK, true);
    const m = await load();
    expect(m.ui.dark).toBe(true);
    expect(isDark()).toBe(true);
    media.set(DARK, false);
    expect(m.ui.dark).toBe(false);
    expect(isDark()).toBe(false);
  });

  it("a light/dark choice overrides the system preference", async () => {
    media.set(DARK, true);
    const m = await load({ theme: "light" });
    expect(m.ui.dark).toBe(false);
    media.set(DARK, true);
    expect(isDark()).toBe(false);
  });

  it("setTheme saves and applies; changes instantly without View Transitions even with a wave origin", async () => {
    const m = await load();
    const btn = document.createElement("button");
    m.setTheme("dark", btn);
    flushSync();
    await settle();
    expect(m.settings.theme).toBe("dark");
    expect(m.ui.dark).toBe(true);
    expect(isDark()).toBe(true);
    expect(JSON.parse(localStorage.getItem(KEY)!).theme).toBe("dark");
  });

  it("toggleTheme picks the opposite of the active theme", async () => {
    media.set(DARK, true);
    const m = await load();
    m.toggleTheme();
    flushSync();
    expect(m.settings.theme).toBe("light");
    expect(m.ui.dark).toBe(false);
    m.toggleTheme();
    flushSync();
    expect(m.settings.theme).toBe("dark");
    expect(isDark()).toBe(true);
  });

  it("flips the theme with transitions off, never a View Transition (crashes WebKitGTK 2.54 without DMABUF)", async () => {
    const m = await load({ theme: "light" });
    const start = vi.fn();
    Object.assign(document, { startViewTransition: start });
    const root = document.documentElement;
    const flushed: string[] = [];
    const width = vi.spyOn(root, "offsetWidth", "get").mockImplementation(() => (flushed.push(root.className), 0));
    try {
      m.setTheme("dark");
      flushSync();
      expect(start).not.toHaveBeenCalled();
      expect(isDark()).toBe(true);
      // The new colors are flushed while transitions are off, and components get theirs back right after
      expect(flushed).toHaveLength(1);
      expect(flushed[0].split(" ").sort()).toEqual(["dark", "theme-switching"]);
      // Back on after the frame that shows the new colors
      await vi.waitFor(() => expect(root.classList.contains("theme-switching")).toBe(false));
    } finally {
      width.mockRestore();
      delete (document as { startViewTransition?: unknown }).startViewTransition;
    }
  });
});

describe("shortcuts", () => {
  const ev = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);

  it("comboOf turns the physical key into Ctrl[+Alt][+Shift]+Key or Alt[+Shift]+Key; plain keys and AltGr are not taken", async () => {
    const { comboOf } = await load();
    expect(comboOf(ev({ code: "KeyT", key: "T", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+T");
    expect(comboOf(ev({ code: "KeyT", key: "t", metaKey: true }))).toBe("Ctrl+T");
    // Sent by another program, without a code
    expect(comboOf(ev({ code: "", key: "K", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+K");
    expect(comboOf(ev({ code: "", key: "3", ctrlKey: true }))).toBe("Ctrl+3");
    expect(comboOf(ev({ code: "Equal", key: "+", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+=");
    expect(comboOf(ev({ code: "Numpad0", key: "0", ctrlKey: true }))).toBe("Ctrl+0");
    expect(comboOf(ev({ code: "F5", key: "F5", ctrlKey: true }))).toBe("Ctrl+F5");
    expect(comboOf(ev({ code: "Tab", key: "Tab", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+Tab");
    expect(comboOf(ev({ code: "KeyT", key: "t", ctrlKey: true, altKey: true }))).toBe("Ctrl+Alt+T");
    expect(comboOf(ev({ code: "KeyT", key: "T", altKey: true, shiftKey: true }))).toBe("Alt+Shift+T");
    expect(comboOf(ev({ code: "PageUp", key: "PageUp", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+PageUp");
    // macOS Option types a symbol: punctuation falls back to the physical key
    expect(comboOf(ev({ code: "Comma", key: "≤", altKey: true }))).toBe("Alt+,");
    // AltGr (Ctrl+Alt on Windows) types characters
    const altGr = ev({ code: "KeyQ", key: "@", ctrlKey: true, altKey: true });
    vi.spyOn(altGr, "getModifierState").mockImplementation((k) => k === "AltGraph");
    expect(comboOf(altGr)).toBeNull();
    expect(comboOf(ev({ code: "KeyT", key: "t", shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ code: "KeyT", key: "t" }))).toBeNull();
    expect(comboOf(ev({ code: "ControlLeft", key: "Control", ctrlKey: true }))).toBeNull();
  });

  it("comboOf uses the produced character for punctuation (Turkish Q), physical keys for letters and digits", async () => {
    const { comboOf } = await load();
    // Turkish Q: "-" is on the US "=" key, "*" on the US "-" key, "," on Backslash, "ö" on Comma
    expect(comboOf(ev({ code: "Equal", key: "-", ctrlKey: true }))).toBe("Ctrl+-");
    expect(comboOf(ev({ code: "Minus", key: "*", ctrlKey: true }))).toBe("Ctrl+=");
    expect(comboOf(ev({ code: "Backslash", key: ",", ctrlKey: true }))).toBe("Ctrl+,");
    expect(comboOf(ev({ code: "Comma", key: "ö", ctrlKey: true }))).toBeNull();
    expect(comboOf(ev({ code: "NumpadAdd", key: "+", ctrlKey: true }))).toBe("Ctrl+=");
    expect(comboOf(ev({ code: "NumpadSubtract", key: "-", ctrlKey: true }))).toBe("Ctrl+-");
    // Letters and digits stay physical: Ctrl+Shift+4 is not "Ctrl++" although Turkish Q types "+" there
    expect(comboOf(ev({ code: "Digit4", key: "+", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+4");
    expect(comboOf(ev({ code: "KeyQ", key: "@", ctrlKey: true }))).toBe("Ctrl+Q");
    expect(comboOf(ev({ code: "Comma", key: ",", ctrlKey: true }))).toBe("Ctrl+,");
    expect(comboOf(ev({ code: "Comma", key: "Dead", ctrlKey: true }))).toBeNull();
  });

  it("comboOf handles AZERTY, non-Latin layouts and the numpad", async () => {
    const { comboOf } = await load();
    // AZERTY: "," is on KeyM, "-" on Digit6; shifted they are still the physical key
    expect(comboOf(ev({ code: "KeyM", key: ",", ctrlKey: true }))).toBe("Ctrl+,");
    // The digit row stays digits: AZERTY Ctrl+6 switches to tab 6
    expect(comboOf(ev({ code: "Digit6", key: "-", ctrlKey: true }))).toBe("Ctrl+6");
    expect(comboOf(ev({ code: "Digit6", key: "6", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+6");
    expect(comboOf(ev({ code: "KeyM", key: "?", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+M");
    // Russian / Arabic produce a letter on the physical Comma key: fall back to ","
    expect(comboOf(ev({ code: "Comma", key: "б", ctrlKey: true }))).toBe("Ctrl+,");
    expect(comboOf(ev({ code: "Comma", key: "و", ctrlKey: true }))).toBe("Ctrl+,");
    expect(comboOf(ev({ code: "KeyA", key: "ф", ctrlKey: true }))).toBe("Ctrl+A");
    // German "ö" on Semicolon is a Latin letter: not a shortcut
    expect(comboOf(ev({ code: "Semicolon", key: "ö", ctrlKey: true }))).toBeNull();
    // Numpad "*" is not zoom in (only the Turkish Q "*" key next to "-" is)
    expect(comboOf(ev({ code: "NumpadMultiply", key: "*", ctrlKey: true }))).toBe("Ctrl+*");
  });

  it("shortcuts are limited to real keys; duplicates and local clipboard shortcuts are refused", async () => {
    const m = await load({
      ctrlCopyPaste: true,
      shortcuts: {
        newTab: "Ctrl+F5", closeTab: "Ctrl+F5", palette: "Ctrl+V",
        lock: "Ctrl+UnrealKey", splitPane: "Ctrl+\u0001", toggleRecording: "Alt+;",
      },
    });
    expect(m.shortcut("newTab")).toBe("Ctrl+F5");
    expect(m.shortcut("closeTab")).toBe(m.SHORTCUTS.closeTab);
    expect(m.shortcut("palette")).toBe(m.SHORTCUTS.palette);
    expect(m.shortcut("lock")).toBe(m.SHORTCUTS.lock);
    expect(m.shortcut("splitPane")).toBe(m.SHORTCUTS.splitPane);
    expect(m.shortcut("toggleRecording")).toBe("Alt+;");
    expect(m.previewVaultSettings({ shortcuts: { newTab: "Ctrl+F5", closeTab: "Ctrl+F5" } })).toBeNull();
    // Cross-platform valid shortcut (Ctrl+V from Linux with ctrlCopyPaste: false) is stripped rather than rejecting the export
    const crossOs = m.previewVaultSettings({ shortcuts: { newTab: "Ctrl+V" }, ctrlCopyPaste: false, theme: "dark" });
    expect(crossOs).not.toBeNull();
    expect(crossOs?.changes).toContainEqual({ key: "theme", before: "system", after: "dark", sensitive: false });
    expect(crossOs?.changes.find((c) => c.key === "shortcuts")?.after).toEqual({});
    expect(m.previewVaultSettings({ shortcuts: { newTab: "Ctrl+K" } })).toBeNull();
    expect(m.previewVaultSettings({ shortcuts: { newTab: "Ctrl+Imaginary" } })).toBeNull();
    expect(m.previewVaultSettings({ shortcuts: { newTab: "Ctrl+F6" } })?.sensitive).toBe(true);
  });

  it("previewVaultSettings trims string fields and allows cross-platform shortcuts stripped on macOS", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const m = await load();
      const preview = m.previewVaultSettings({
        x11Display: "  :0.0  ",
        fontFamily: "  JetBrains Mono  ",
        externalEditor: "  vim  ",
        shortcuts: { newTab: "Ctrl+F", closeTab: "Ctrl+C", splitPane: "Ctrl+Shift+N" },
        theme: "dark",
      });
      expect(preview).not.toBeNull();
      expect(preview?.apply(true)).toBe(true);
      expect(m.settings.fontFamily).toBe("JetBrains Mono");
      expect(m.settings.theme).toBe("dark");
      expect(m.settings.shortcuts).toEqual({ splitPane: "Ctrl+Shift+N" });
    } finally {
      platform.mockRestore();
    }
  });

  it("mutating nested settings in place after resetSettings still persists to localStorage", async () => {
    const m = await load({ shortcuts: { lock: "Ctrl+Shift+F12" } });
    expect(await m.resetSettings(["shortcuts"])).toBe(true);
    expect(m.settings.shortcuts).toEqual({});
    m.settings.shortcuts.lock = "Ctrl+Shift+F11";
    flushSync();
    await m.flushSettingsSave();
    expect(JSON.parse(localStorage.getItem(KEY)!).shortcuts).toEqual({ lock: "Ctrl+Shift+F11" });
  });

  it("shortcut returns the custom assignment, else the default; zoomFont stays within limits", async () => {
    const m = await load({ shortcuts: { lock: "Ctrl+Shift+F12" }, fontSize: 36 });
    expect(m.shortcut("lock")).toBe("Ctrl+Shift+F12");
    expect(m.shortcut("newTab")).toBe("Ctrl+Shift+T");
    m.zoomFont(1);
    expect(m.termFontSize()).toBe(36);
    m.zoomFont(-1);
    expect(m.termFontSize()).toBe(35);
    m.zoomFont(0);
    expect(m.termFontSize()).toBe(36);
  });

  it("a default that equals another action's custom combo is turned off: the user's binding wins", async () => {
    // e.g. shortcutList (Ctrl+Shift+H) added by an update after the user had put Toggle broadcast there
    const m = await load({ shortcuts: { toggleBroadcast: "Ctrl+Shift+H", newTab: "Ctrl+Shift+T", lock: "Ctrl+Shift+F12" } });
    expect(m.shortcut("toggleBroadcast")).toBe("Ctrl+Shift+H");
    expect(m.shortcut("shortcutList")).toBe("");
    // A combo equal to its own default disables nothing; untouched defaults stay
    expect(m.shortcut("newTab")).toBe("Ctrl+Shift+T");
    expect(m.shortcut("palette")).toBe("Ctrl+Shift+P");
    // "Off" survives a reload; an action the user assigned itself is never turned off
    flushSync();
    const again = await load(localStorage.getItem(KEY)!, true);
    expect(again.shortcut("shortcutList")).toBe("");
    const both = await load({ shortcuts: { toggleBroadcast: "Ctrl+Shift+H", shortcutList: "Ctrl+Shift+F11" } });
    expect(both.shortcut("shortcutList")).toBe("Ctrl+Shift+F11");
  });

  it("settings from before the key menu load, and whoever already used its keys keeps them", async () => {
    const old = await load({ shortcuts: { newTab: "Ctrl+Shift+N" } });
    expect(old.shortcut("newTab")).toBe("Ctrl+Shift+N");
    expect(["leader", "gitChanges", "tabLeft", "tabRight"].map((id) => old.shortcut(id as "leader"))).toEqual([
      "Ctrl+Shift+K", "Ctrl+Shift+G", "Ctrl+Shift+ArrowLeft", "Ctrl+Shift+ArrowRight",
    ]);
    const shortcuts = { newTab: "Ctrl+Shift+K", closeTab: "Ctrl+Shift+G", prevTab: "Ctrl+Shift+ArrowLeft", nextTab: "Ctrl+Shift+ArrowRight" };
    const own = await load({ shortcuts });
    for (const [id, keys] of Object.entries(shortcuts)) expect(own.shortcut(id as "newTab")).toBe(keys);
    for (const id of ["leader", "gitChanges", "tabLeft", "tabRight"] as const) expect(own.shortcut(id)).toBe("");
    // The same through an import of an older export
    const fresh = await load();
    const preview = fresh.previewVaultSettings({ shortcuts });
    expect(preview?.apply(true)).toBe(true);
    expect(fresh.shortcut("newTab")).toBe("Ctrl+Shift+K");
    expect(fresh.shortcut("leader")).toBe("");
  });

  it("zoom is a session offset: the saved font size never changes and reset goes back to it", async () => {
    const m = await load({ fontSize: 16 });
    m.zoomFont(1);
    m.zoomFont(1);
    expect(m.termFontSize()).toBe(18);
    expect(m.settings.fontSize).toBe(16);
    // Changing the saved size keeps the zoom on top of it
    m.settings.fontSize = 20;
    expect(m.termFontSize()).toBe(22);
    for (let i = 0; i < 40; i++) m.zoomFont(-1);
    expect(m.termFontSize()).toBe(m.FONT_MIN);
    m.zoomFont(0);
    expect(m.zoom.offset).toBe(0);
    expect(m.termFontSize()).toBe(20);
  });

  it("keyLabel shows ⌘ / ⌥ / ⇧ on macOS only; fixed shortcuts cover pane focus and tab switching", async () => {
    const m = await load();
    expect(m.keyLabel("Ctrl+Alt+Shift+T")).toBe("Ctrl+Alt+Shift+T");
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      expect(m.keyLabel("Ctrl+Shift+T")).toBe("⌘⇧T");
      expect(m.keyLabel("Ctrl+Alt+K")).toBe("⌘⌥K");
      expect(m.keyLabel("Alt+K")).toBe("⌥K");
      expect(m.keyLabel("Ctrl+Shift+ArrowLeft")).toBe("⌘⇧←");
      expect(m.keyLabel("Ctrl+Shift+K G Shift+P")).toBe("⌘⇧K G ⇧P");
      expect(m.keyLabel("Ctrl+Tab")).toBe("⌃Tab");
      expect(m.keyLabel("Ctrl+Shift+Tab")).toBe("⌃⇧Tab");
      expect(m.isFixedShortcut("Ctrl+V")).toBe(true);
    } finally {
      platform.mockRestore();
    }
    expect(m.FIXED_SHORTCUTS).toEqual(expect.arrayContaining(["Ctrl+Alt+1", "Ctrl+Alt+ArrowLeft", "Ctrl+9"]));
    // Every default is unique and none is a fixed shortcut; multi-exec and recording have none (one keystroke
    // must not start typing into every pane; Ctrl+Shift+E is the IBus emoji picker)
    expect([m.SHORTCUTS.toggleBroadcast, m.SHORTCUTS.toggleRecording]).toEqual(["", ""]);
    const defaults = Object.values(m.SHORTCUTS).filter(Boolean);
    expect(new Set(defaults).size).toBe(defaults.length);
    expect(defaults.filter((c) => m.FIXED_SHORTCUTS.includes(c))).toEqual([]);
  });

  it("keyHint appends or fills in the shortcut and leaves no empty parentheses when it is off", async () => {
    const m = await load();
    expect(m.keyHint("Multi-exec", "Ctrl+Alt+M")).toBe("Multi-exec (Ctrl+Alt+M)");
    expect(m.keyHint("Multi-exec", "")).toBe("Multi-exec");
    expect(m.keyHint("Close ({keys})", "Ctrl+W")).toBe("Close (Ctrl+W)");
    expect(m.keyHint("Close ({keys})", "")).toBe("Close");
    expect(m.keyHint("关闭（{keys}）", "")).toBe("关闭");
  });
});
