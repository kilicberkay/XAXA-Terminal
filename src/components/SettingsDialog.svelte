<script lang="ts">
  import { disable as disableAutostart, enable as enableAutostart, isEnabled as isAutostartEnabled } from "@tauri-apps/plugin-autostart";
  import { open as openFile, save as saveFile } from "@tauri-apps/plugin-dialog";
  import { tick, untrack } from "svelte";
  import { version } from "../../package.json";
  import { api } from "../lib/api";
  import { app, loadShells, vaultClosed } from "../lib/app.svelte";
  import { fold } from "../lib/fold";
  import { history } from "../lib/history.svelte";
  import { AVAILABLE, isRtl, locale, t } from "../lib/i18n.svelte";
  import { playBell } from "../lib/notify";
  import Rich from "./Rich.svelte";
  import { detectLocale, LOCALES } from "../lib/locales";
  import {
    BELL_STYLES,
    clamp,
    cleanEditor,
    comboOf,
    defaultSettings,
    DESKTOP_IDLE_OPTIONS,
    DESKTOP_SCROLL_SPEEDS,
    exportSettings,
    isFixedShortcut,
    platformState,
    FONT_MAX,
    FONT_MIN,
    previewSettingsImport,
    type SettingsImportPreview,
    type Settings,
    modifiedSettings,
    settingsSave,
    retrySettingsSave,
    isMac,
    keyHint,
    keyLabel,
    MAX_EDITOR_LEN,
    MAX_LIMIT_KBPS,
    OVERWRITE_POLICIES,
    REMOTE_OPEN_WITH,
    resetSettings,
    setTheme,
    settings,
    shortcut,
    SHORTCUT_IDS,
    SHORTCUT_LABELS,
    SHORTCUTS,
    TERMINAL_SCHEMES,
    validX11Display,
    onWindows,
    type CursorStyle,
    type DesktopIdleAction,
    type ShortcutId,
    type TerminalScheme,
    type Theme,
  } from "../lib/settings.svelte";
  import { errorText, toast, UNDO_MS } from "../lib/toast.svelte";
  import { tabWindow } from "../lib/windowRole";
  import { autoCheck, checkNow, updates } from "../lib/updates.svelte";
  import { clearVersions, versionStats } from "../lib/versions.svelte";
  import { formatSize } from "./fm/util";
  import HighlightSettings from "./HighlightSettings.svelte";
  import AiBridgeSettings from "./AiBridgeSettings.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import ClipboardClearDialog from "./ClipboardClearDialog.svelte";
  import Modal from "./Modal.svelte";
  import SettingsImportDialog, { formatSettingValue } from "./SettingsImportDialog.svelte";
  import SecuritySettings from "./security/SecuritySettings.svelte";

  type CategoryId = "general" | "terminal" | "connections" | "desktop" | "files" | "security" | "notifications" | "shortcuts" | "backup" | "about";

  // Labels are stored as translation keys; t() is called in the template (updates when the language changes)
  const THEMES: Theme[] = ["light", "dark", "system"];
  const CURSORS: CursorStyle[] = ["block", "bar", "underline"];
  const SWITCHES = ["cursorBlink", "copyOnSelect", "ctrlCopyPaste"] as const;
  const SESSION_SWITCHES = ["restoreTabs", "restoreScrollback", "confirmCloseTab"] as const;
  const NOTIFY_SWITCHES = ["notifyDisconnect", "notifyTransfer", "notifyBell", "bellFlash", "notifyOsc", "notifyAgent", "notifyAgentDone"] as const;
  const DESKTOP_SWITCHES = ["desktopInvertScroll", "desktopGpuVideo"] as const;
  let rdpEngine = $state<"FreeRDP 3" | "IronRDP" | null>(null);
  let autostart = $state(false);
  let autostartBusy = $state(false);
  let resetBusy = $state(false);
  /** Resolved default folder of automatic session logs (empty until the backend answers) */
  let defaultLogDir = $state("");
  const logDir = $derived(settings.autoLogDir || defaultLogDir);
  /** Long paths keep their end (the folder name) visible; the full path is in the tooltip */
  const pathTail = (p: string, max = 56): string => (p.length > max ? `…${p.slice(-(max - 1))}` : p);

  $effect(() => {
    if (!app.settingsOpen) return;
    let stale = false;
    // Tab windows have no access to autostart and the updater: their rows are only in the main window
    if (!tabWindow && !updates.store) {
      autostartBusy = true;
      void isAutostartEnabled()
        .then((v) => { if (!stale) { autostart = v === true; autostartError = false; } })
        .catch(() => { if (!stale) autostartError = true; })
        .finally(() => { if (!stale) autostartBusy = false; });
    }
    // These stay the same while the app runs: asked until known
    untrack(() => {
      if (!rdpEngine) void api.rdpEmbeddedEngine().then((engine) => (rdpEngine = engine)).catch(() => {});
      if (!defaultLogDir) void api.sessionLogDefaultDir().then((d) => (defaultLogDir = d)).catch(() => {});
      if (!platformSession) void api.desktopSession().then((v) => (platformSession = v)).catch(() => {});
    });
    return () => { stale = true; };
  });

  async function toggleAutostart(next: boolean): Promise<boolean> {
    autostartBusy = true;
    try {
      if (next) await enableAutostart();
      else await disableAutostart();
      autostart = next;
      autostartError = false;
      return true;
    } catch (e) {
      toast(errorText(e), "error");
      return false;
    } finally {
      autostartBusy = false;
    }
  }

  const LABEL_KEYS: Partial<Record<keyof Settings, string>> = {
    autoLockMinutes: "security.autoLock", contentProtection: "security.contentProtection",
    rightClickPaste: "settingsTransfer.rightClickPaste", autoLogDir: "settings.logFolder",
    autoLogPlain: "settings.logFormat", autoLogTimestamps: "settings.logTimestamps",
    desktopCaptureDir: "settings.captureFolder", desktopIdleTimeoutMin: "settings.desktopIdleTimeout",
    keywordHighlight: "highlight.enable", highlightRules: "highlight.title",
    transferParallel: "settingsTransfer.parallel", limitDownKBps: "settingsTransfer.limitDown",
    limitUpKBps: "settingsTransfer.limitUp", preserveLinks: "settingsTransfer.preserveLinks",
    overwriteDownload: "settingsTransfer.overwriteDownload", overwriteUpload: "settingsTransfer.overwriteUpload",
    confirmTransfer: "settingsTransfer.confirmTransfer", clipboardHistory: "settings.clipboardHistoryKeep",
  };
  const labelKey = (key: keyof Settings) => LABEL_KEYS[key] ?? `settings.${key}`;
  const settingLabel = (key: keyof Settings) => t(labelKey(key));
  const CATEGORIES: { id: CategoryId; icon: IconName; title: string; keys: (keyof Settings)[]; extra?: string[]; words?: string }[] = [
    { id: "general", icon: "settings", title: "settings.catGeneral", keys: ["theme", "language", "animateStatus", "closeToTray", "startMinimized", "restoreTabs", "restoreScrollback", "confirmCloseTab"], extra: ["settings.appearance", ...(tabWindow ? [] : ["settings.autostart"]), "settings.sessions"], words: "theme language tray startup autostart minimized tabs session close confirm" },
    { id: "terminal", icon: "terminal", title: "settings.terminal", keys: ["fontSize", "scrollback", "fontFamily", "terminalScheme", "defaultShell", "cursorStyle", "cursorBlink", "copyOnSelect", "ctrlCopyPaste", "rightClickPaste", "confirmMultilinePaste", "programTabTitle", "osc52Clipboard", "lineHeight", "bellStyle", "unicodeGraphemes", "terminalImages", "screenReaderMode", "macOptionIsMeta", "macOptionSide", "terminalWebgl", "autoLogDir", "autoLogPlain", "autoLogTimestamps", "keywordHighlight", "highlightRules"], extra: ["settings.sessionLogs", "highlight.title", "highlight.preview", "highlight.regex", "highlight.caseSensitive", "highlight.wholeWord", "highlight.notify"], words: "font color scheme paste shell wsl powershell bash osc52 screen reader accessibility option meta macos logging keyword highlight regex" },
    { id: "connections", icon: "network", title: "settings.catConnections", keys: ["autoReconnect", "x11Display"], extra: ["broker.settingsTitle", "broker.enableLabel", "broker.defaultPolicyLabel", "broker.jitLabel", "broker.agentBridgeTitle"], words: "ssh reconnect x11 display mcp ai agent broker opencode pi commandcode claude codex" },
    { id: "desktop", icon: "monitor", title: "settings.catDesktop", keys: ["desktopCaptureDir", "desktopIdleTimeoutMin", "desktopIdleAction", "desktopScrollSpeed", "desktopInvertScroll", "desktopGpuVideo"], extra: ["settings.desktopCaptures"], words: "rdp vnc screenshot recording capture idle timeout wheel touchpad gpu h264 video" },
    { id: "files", icon: "folder", title: "settings.catFiles", keys: ["externalEditor", "remoteOpenWith", "keepFileVersions", "transferParallel", "limitDownKBps", "limitUpKBps", "preserveLinks", "overwriteDownload", "overwriteUpload", "confirmTransfer"], extra: ["settings.files", "settings.fileVersions", "settings.clearVersions", "settingsTransfer.title"], words: "editor versions history undo transfer speed download upload overwrite" },
    { id: "security", icon: "shield", title: "settings.catSecurity", keys: ["autoLockMinutes", "contentProtection", "clipboardHistory"], extra: ["settings.security", "security.khTitle", "security.changeTitle", "security.exportTitle", "security.importTitle", "security.resetTitle", "security.remember", "security.vaultLocation", "security.dangerZone", "settings.clipboardHistory", "settings.clearClipboard"], words: "vault password lock known hosts remember keychain keyring device sync folder location" },
    { id: "notifications", icon: "bell", title: "settings.notifications", keys: [...NOTIFY_SWITCHES], words: "notifications alerts bell" },
    { id: "shortcuts", icon: "zap", title: "settings.shortcuts", keys: ["shortcuts"], extra: ["settings.shortcutsTabs", "settings.shortcutsEditor", "settings.shortcutCopyPaste", "settings.shortcutSearch", "settings.shortcutZoom", "settings.shortcutOpenLink", "terminal.linkPickerTitle", "settings.shortcutSwitchTab", "settings.shortcutFocusPane", "settings.shortcutCommandPalette", "settings.shortcutFmSwitchPane", "settings.shortcutEditorSave", "settings.shortcutEditorFind", "settings.shortcutsEditable", ...SHORTCUT_IDS.map((id) => SHORTCUT_LABELS[id])], words: "keyboard keybindings hotkeys ctrl link url path" },
    { id: "backup", icon: "archive", title: "settings.catBackup", keys: [], extra: ["settings.backup", "settings.exportSettings", "settings.importSettings", "settings.resetSettings"], words: "export import backup reset defaults" },
    { id: "about", icon: "info", title: "settings.catAbout", keys: ["checkUpdates", "autoDownloadUpdates"], extra: ["settings.updates", ...(tabWindow ? [] : ["settings.checkNow"])], words: "version update download about" },
  ];
  const categoryLabel = (cat: typeof CATEGORIES[number]) => t(cat.title);
  const SEARCH_ALIASES: Partial<Record<keyof Settings, string>> = {
    defaultShell: "wsl powershell cmd git bash shell",
    theme: "appearance color dark light",
    fontFamily: "font typography",
    terminalScheme: "color scheme palette",
    autoReconnect: "ssh connection retry reconnect",
    x11Display: "display x11",
    desktopGpuVideo: "rdp freerdp gpu video h264",
    desktopIdleTimeoutMin: "rdp vnc idle timeout",
    desktopScrollSpeed: "wheel touchpad mouse scroll",
    desktopCaptureDir: "screenshot recording capture",
    terminalWebgl: "gpu rendering software acceleration webgl",
    screenReaderMode: "accessibility screen reader",
    ctrlCopyPaste: "ctrl c v clipboard",
    autoLockMinutes: "vault lock inactivity password",
  };
  const settingAvailable = (key: keyof Settings) =>
    isMac() || (key !== "macOptionIsMeta" && key !== "macOptionSide");
  const HELP_KEYS: Partial<Record<keyof Settings, string>> = {
    clipboardHistory: "settings.clipboardHistoryHelp",
  };
  function settingWords(key: keyof Settings): string {
    const helpKey = HELP_KEYS[key] ?? (labelKey(key) + "Help");
    const help = t(helpKey);
    return [settingLabel(key), help === helpKey ? "" : help, SEARCH_ALIASES[key]].join(" ");
  }
  const categoryWords = (cat: typeof CATEGORIES[number]) =>
    [categoryLabel(cat), ...cat.keys.filter(settingAvailable).map(settingWords), ...(cat.extra ?? []).map((key) => t(key)), cat.words].join(" ");
  const matches = (text: string, q: string) => q.split(/\s+/).every((word) => fold(text).includes(word));
  let active = $state<CategoryId>("general");
  let filter = $state("");
  let modifiedOnly = $state(false);
  let autostartError = $state(false);
  // Raw: compared by identity with a category's keys
  let resetKeys = $state.raw<readonly (keyof Settings)[] | undefined>(undefined);
  const currentCategory = $derived(CATEGORIES.find((c) => c.id === active)!);
  const changed = $derived(changedKeys(currentCategory, fold(filter.trim())));
  function changedKeys(cat: typeof CATEGORIES[number], q = ""): (keyof Settings)[] {
    return modifiedSettings(cat.keys).filter((key) => settingAvailable(key) && (matches(categoryLabel(cat), q) || matches(settingWords(key), q)));
  }
  const showAutostart = (q = "") => autostart && (matches(t("settings.autostart"), q) || matches(t("settings.catGeneral"), q));
  const changedCategory = (cat: typeof CATEGORIES[number], q = "") => changedKeys(cat, q).length > 0 || (cat.id === "general" && showAutostart(q));

  async function revealSetting(key: keyof Settings): Promise<void> {
    modifiedOnly = false;
    filter = settingLabel(key);
    await tick();
    await tick();
    const row = searchHit(fold(filter));
    focusRow(row);
  }


  /** From the notification settings: the keyword rules live under Terminal */
  async function openHighlight(): Promise<void> {
    filter = "";
    modifiedOnly = false;
    active = "terminal";
    await tick();
    // focus() also scrolls the section into view
    const el = document.querySelector<HTMLElement>("#st-highlight input");
    el?.focus();
  }

  let panel: HTMLDivElement | undefined = $state();

  const FOCUSABLE = "input:not(:disabled), select:not(:disabled), button:not(:disabled), textarea:not(:disabled)";

  function settingText(el: HTMLElement): string {
    return (el.dataset.search ?? el.textContent ?? "").trim();
  }

  /** The search looks at the labels first, then at help texts and synonyms. */
  function searchHit(q: string): HTMLElement | null {
    if (!panel || !q) return null;
    const labels = [...panel.querySelectorAll<HTMLElement>("label, .label, h3, h4, [data-search], [role=group][aria-labelledby], button")];
    const labelText = (el: HTMLElement) => {
      const group = el.getAttribute("role") === "group" && el.getAttribute("aria-labelledby");
      return group ? document.getElementById(group)?.textContent?.trim() ?? settingText(el) : settingText(el);
    };
    const byLabel = labels.find((el) => fold(labelText(el)) === q) ??
      labels.find((el) => matches(labelText(el), q));
    const key = currentCategory.keys.find((k) => settingAvailable(k) && matches(settingWords(k), q));
    const hit = byLabel ?? (key && labels.find((el) => labelText(el) === settingLabel(key)));
    if (!hit) return null;
    const linked = hit instanceof HTMLLabelElement && hit.htmlFor ? document.getElementById(hit.htmlFor) : null;
    return hit.closest<HTMLElement>("[data-setting]") ??
      (hit.matches(FOCUSABLE) || hit.matches("[role=group]") ? hit : null) ??
      (hit.querySelector(FOCUSABLE) ? hit : null) ??
      (linked && hit.parentElement && !hit.parentElement.contains(linked) ? hit.parentElement.parentElement : null) ??
      hit.parentElement;
  }

  function focusRow(row: HTMLElement | null): void {
    if (!row) return;
    row.scrollIntoView?.({ block: "nearest" });
    const control = row.matches(FOCUSABLE)
      ? row
      : row.querySelector<HTMLElement>("[data-shortcut-recorder]:not(:disabled)") ?? row.querySelector<HTMLElement>(FOCUSABLE);
    if (control) control.focus();
    else {
      row.tabIndex = -1;
      row.focus();
    }
  }

  // Each category opens at its top; a search hit scrolls into view afterwards
  $effect(() => {
    void active;
    if (panel) panel.scrollTop = 0;
  });

  // Jumps to and highlights the matching setting, not only the category
  $effect(() => {
    const q = fold(filter.trim());
    void active;
    void modifiedOnly;
    void tick().then(() => {
      if (q !== fold(filter.trim())) return;
      panel?.querySelectorAll(".search-hit").forEach((el) => el.classList.remove("search-hit"));
      const row = searchHit(q);
      row?.classList.add("search-hit");
      row?.scrollIntoView?.({ block: "nearest" });
    });
  });

  /** Enter in the search field moves focus to the highlighted setting */
  function focusHit(e: KeyboardEvent): void {
    if (e.isComposing || e.key !== "Enter") return;
    const row = panel?.querySelector<HTMLElement>(".search-hit");
    if (!row) return;
    e.preventDefault();
    focusRow(row);
  }

  /** Vertical tablist: arrows move between categories (and open them), Home/End to the ends, Enter goes into the category */
  // Narrow window: the tabs lie on top (matches the @xl container query below); arrows follow the tab direction
  const NARROW_REM = 36;
  let layoutEl: HTMLDivElement | undefined = $state();
  let narrow = $state(false);
  $effect(() => {
    const el = layoutEl;
    if (!el || typeof ResizeObserver === "undefined") return;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const ro = new ResizeObserver(() => (narrow = el.clientWidth < NARROW_REM * rem));
    ro.observe(el);
    return () => ro.disconnect();
  });

  function tabKey(e: KeyboardEvent, i: number): void {
    if (e.key === "Enter" || (narrow && e.key === "ArrowDown")) {
      e.preventDefault();
      panel?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
      return;
    }
    const n = visibleCategories.length;
    const nextKey = narrow ? (isRtl() ? "ArrowLeft" : "ArrowRight") : "ArrowDown";
    const prevKey = narrow ? (isRtl() ? "ArrowRight" : "ArrowLeft") : "ArrowUp";
    const keys: Record<string, number> = { [nextKey]: (i + 1) % n, [prevKey]: (i - 1 + n) % n, Home: 0, End: n - 1 };
    const next = keys[e.key];
    if (next === undefined) return;
    e.preventDefault();
    active = visibleCategories[next].id;
    document.getElementById(`st-tab-${active}`)?.focus();
  }

  const visibleCategories = $derived.by(() => {
    const q = fold(filter.trim());
    return CATEGORIES.filter((c) => modifiedOnly ? changedCategory(c, q) : !q || matches(categoryWords(c), q));
  });

  /** How well a category answers the search: 0 a label is exactly it, 1 a label has it, 2 one setting's texts, 3 words spread over the category */
  function searchRank(cat: typeof CATEGORIES[number], q: string): number {
    const labels = [cat.title, ...cat.keys.filter(settingAvailable).map(labelKey), ...(cat.extra ?? [])].map((k) => t(k));
    if (labels.some((l) => fold(l) === q)) return 0;
    if (labels.some((l) => matches(l, q))) return 1;
    return cat.keys.some((k) => settingAvailable(k) && matches(settingWords(k), q)) ? 2 : 3;
  }

  // The best answer to the search opens; the open category stays when none is better. Not re-run by a click on a category.
  $effect(() => {
    const q = fold(filter.trim());
    const list = visibleCategories;
    untrack(() => {
      if (!list.length) return;
      const open = list.findIndex((c) => c.id === active);
      if (open >= 0 && !q) return;
      const ranks = list.map((c) => searchRank(c, q));
      const best = Math.min(...ranks);
      if (open < 0 || ranks[open] > best) active = list[ranks.indexOf(best)].id;
    });
  });

  // A shell missing from the list (WSL was slow at startup) is looked for once more
  $effect(() => {
    if (!app.settingsOpen || active !== "terminal") return;
    untrack(() => {
      if (settings.defaultShell && !app.shells.some((s) => s.id === settings.defaultShell)) void loadShells();
    });
  });

  /** Native name of the language in use when the setting is "System" */
  const systemName = $derived(
    LOCALES.find(
      (l) =>
        l.code ===
        detectLocale(
          navigator.languages,
          AVAILABLE.map((a) => a.code),
        ),
    )?.name ?? "",
  );

  type NumKey = "fontSize" | "scrollback" | "transferParallel" | "limitDownKBps" | "limitUpKBps";

  // Saved while typing (nothing lost on Esc); onchange also clamps the field and writes it back
  function commitNum(input: HTMLInputElement, key: NumKey, min: number, max: number, writeBack: boolean): void {
    const n = input.valueAsNumber;
    // The "1" of "16" is not a value yet: clamping it would also rewrite the field under the user's fingers
    if (!writeBack && !(n >= min && n <= max)) return;
    settings[key] = clamp(n, min, max, settings[key]);
    if (writeBack) input.value = String(settings[key]);
  }

  // Fields whose stored value is trimmed or rounded: while one has the focus its text is left alone, or the "." of "1.5"
  // and the space of "Fira Code" would vanish while typing. onchange writes the stored value back.
  type HeldKey = "lineHeight" | "fontFamily" | "externalEditor";
  let held = $state.raw<{ key: HeldKey; value: string | number } | null>(null);
  const fieldValue = (key: HeldKey) => (held?.key === key ? held.value : settings[key]);

  function commitLineHeight(input: HTMLInputElement, writeBack: boolean): void {
    const n = input.valueAsNumber;
    if (!writeBack && !(n >= 1 && n <= 2)) return;
    if (Number.isFinite(n)) settings.lineHeight = Math.min(2, Math.max(1, Math.round(n * 10) / 10));
    if (writeBack) input.value = String(settings.lineHeight);
  }

  // ---- File versions: count and size while Files is open, Clear asks first ----
  let versionInfo = $state<{ count: number; bytes: number } | null>(null);
  let clearVersionsOpen = $state(false);
  const versionsText = $derived(
    !versionInfo
      ? ""
      : versionInfo.count
        ? t("settings.fileVersionsCount", { count: versionInfo.count, size: formatSize(versionInfo.bytes, locale()) })
        : t("settings.fileVersionsNone"),
  );

  async function refreshVersions(): Promise<void> {
    versionInfo = await versionStats().catch(() => null);
  }

  $effect(() => {
    if (app.settingsOpen && active === "files") void refreshVersions();
  });

  async function confirmClearVersions(): Promise<void> {
    clearVersionsOpen = false;
    try {
      await clearVersions();
      // History rows that pointed to them lose Restore and line stats now, not on the next history load
      history.versions = {};
      toast(t("settings.versionsCleared"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
    await refreshVersions();
  }

  let clearClipboardOpen = $state(false);

  // ---- Settings file / reset ----
  let resetOpen = $state(false);
  let importPreview = $state.raw<SettingsImportPreview | null>(null);
  const settingsFilters = () => [{ name: t("settings.settingsFile"), extensions: ["json"] }];

  async function exportToFile(): Promise<void> {
    try {
      const path = await saveFile({ title: t("settings.exportSettings"), defaultPath: "xaxa-settings.json", filters: settingsFilters() });
      if (!path) return;
      await api.fsWriteText(path, exportSettings());
      toast(t("settings.exported"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function importFromFile(): Promise<void> {
    try {
      const path = await openFile({ title: t("settings.importSettings"), multiple: false, directory: false, filters: settingsFilters() });
      if (typeof path !== "string") return;
      const preview = previewSettingsImport(await api.fsReadText(path));
      // Locked while the file picker was open: a dialog would open on top of the lock screen
      if (vaultClosed()) return;
      importPreview = preview;
      if (!importPreview) toast(t("settings.importInvalid"), "error");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function commitEditor(input: HTMLInputElement, writeBack: boolean): void {
    settings.externalEditor = cleanEditor(input.value);
    if (writeBack) input.value = settings.externalEditor;
  }

  function commitFontFamily(input: HTMLInputElement, writeBack: boolean): void {
    settings.fontFamily = input.value.trim().slice(0, 120);
    if (writeBack) input.value = settings.fontFamily;
  }

  let x11Draft = $state("");
  let x11Busy = $state(false);
  let x11Result = $state("");
  let platformSession = $state("");
  $effect(() => { x11Draft = settings.x11Display; x11Result = ""; });
  const x11Invalid = $derived(!validX11Display(x11Draft));

  function commitX11Display(input: HTMLInputElement, writeBack: boolean): void {
    x11Draft = input.value.trim().slice(0, 255);
    x11Result = "";
    if (validX11Display(x11Draft)) settings.x11Display = x11Draft;
    if (writeBack) input.value = x11Draft;
  }

  async function testX11(): Promise<void> {
    const value = x11Draft;
    x11Busy = true;
    try {
      const { display, env } = await api.testX11Display(value);
      if (value === x11Draft)
        x11Result = [t("settings.x11Reachable", { display }), ...(env && env !== display ? [t("settings.x11Overridden", { display: env })] : [])].join(" ");
    } catch (e) {
      if (value === x11Draft) x11Result = errorText(e);
    } finally { x11Busy = false; }
  }

  // ---- Shortcut binding ----
  let recording = $state<ShortcutId | null>(null);
  let conflict = $state("");
  let conflictReplace = $state<{ target: ShortcutId; other: ShortcutId; combo: string } | null>(null);
  /** Alt+letter/digit/punctuation is also a shell key (readline Alt+B/F/.): allowed, with a warning */
  let altWarning = $state("");

  function applyConflictReplace(): void {
    if (!conflictReplace) return;
    const { target, other, combo } = conflictReplace;
    if (SHORTCUTS[other] === "") delete settings.shortcuts[other];
    else settings.shortcuts[other] = "";
    if (combo === SHORTCUTS[target]) delete settings.shortcuts[target];
    else settings.shortcuts[target] = combo;
    conflict = "";
    conflictReplace = null;
    altWarning = /^Alt\+(Shift\+)?[^+]$/.test(combo) ? t("settings.shortcutAltWarning", { keys: keyLabel(combo) }) : "";
    recording = null;
  }

  function resetShortcut(id: ShortcutId): void {
    const keys = SHORTCUTS[id];
    const other = keys && SHORTCUT_IDS.find((x) => x !== id && shortcut(x) === keys);
    altWarning = "";
    conflict = other ? t("settings.shortcutConflict", { keys: keyLabel(keys), action: t(SHORTCUT_LABELS[other]) }) : "";
    conflictReplace = other ? { target: id, other, combo: keys } : null;
    if (!other) delete settings.shortcuts[id];
  }

  function recordKey(e: KeyboardEvent, id: ShortcutId): void {
    if (recording !== id) return;
    if (e.isComposing) {
      // Keep IME composition keys from activating the recorder or closing the dialog
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey) return; // Tab moves focus and ends recording (blur)
    e.preventDefault();
    e.stopPropagation(); // Esc must not close the settings dialog
    if (e.key === "Escape") {
      recording = null;
      return;
    }
    if ((e.key === "Backspace" || e.key === "Delete") && !e.ctrlKey && !e.metaKey && !e.altKey) {
      conflict = altWarning = "";
      conflictReplace = null;
      if (SHORTCUTS[id] === "") delete settings.shortcuts[id];
      else settings.shortcuts[id] = "";
      recording = null;
      return;
    }
    const combo = comboOf(e);
    if (!combo) return; // only a modifier, or no Ctrl: keep waiting
    const other = SHORTCUT_IDS.find((x) => x !== id && shortcut(x) === combo);
    const fixedCopyPaste = settings.ctrlCopyPaste && (combo === "Ctrl+C" || combo === "Ctrl+V");
    if (other || isFixedShortcut(combo) || fixedCopyPaste) {
      conflict = t("settings.shortcutConflict", {
        keys: keyLabel(combo),
        action: other ? t(SHORTCUT_LABELS[other]) : t("settings.shortcutFixed"),
      });
      conflictReplace = other && !isFixedShortcut(combo) && !fixedCopyPaste ? { target: id, other, combo } : null;
      return;
    }
    conflict = "";
    conflictReplace = null;
    altWarning = /^Alt\+(Shift\+)?[^+]$/.test(combo) ? t("settings.shortcutAltWarning", { keys: keyLabel(combo) }) : "";
    if (combo === SHORTCUTS[id]) delete settings.shortcuts[id];
    else settings.shortcuts[id] = combo;
    recording = null;
  }

  let updateResult = $state("");
  /** Portable or package manager: the app does not look for updates itself */
  const checksOff = $derived(updates.managed && !updates.packaged);

  async function checkUpdatesNow(): Promise<void> {
    updateResult = "";
    try {
      const u = await checkNow();
      updateResult = !u
        ? t("settings.upToDate")
        : updates.phase !== "installed"
          ? t("settings.updateAvailable", { version: u.version })
          : updates.newer
            ? `${t("update.installed")} ${t("update.newerAfterRestart", { version: updates.newer })}`
            : t("update.installed");
      if (u && !vaultClosed()) updates.dialogOpen = true;
    } catch (e) {
      toast(t("settings.updateCheckFailed", { error: errorText(e) }), "error");
    }
  }

  async function browseLogDir(): Promise<void> {
    try {
      const path = await openFile({ title: t("settings.pickLogFolder"), multiple: false, directory: true });
      if (typeof path === "string") settings.autoLogDir = path;
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function browseCaptureDir(): Promise<void> {
    try {
      const picked = await openFile({ directory: true, defaultPath: settings.desktopCaptureDir || undefined });
      if (typeof picked === "string") settings.desktopCaptureDir = picked;
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function browseEditor(): Promise<void> {
    try {
      const path = await openFile({ title: t("settings.pickEditor"), multiple: false, directory: false });
      if (typeof path === "string") settings.externalEditor = cleanEditor(path);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }
</script>

{#snippet switchRow(key: (typeof SWITCHES | typeof SESSION_SWITCHES | typeof NOTIFY_SWITCHES | typeof DESKTOP_SWITCHES)[number] | "animateStatus" | "autoReconnect" | "terminalWebgl")}
  {@const disabled = (key === "restoreScrollback" && !settings.restoreTabs) || (key === "desktopGpuVideo" && rdpEngine === "IronRDP")}
  <!-- Only the label dims: the help text of a disabled setting says how to enable it and stays readable -->
  <div class="flex items-start justify-between gap-4">
    <div>
      <label class="text-sm text-fg {disabled ? 'opacity-60' : ''}" for="st-{key}">{t(`settings.${key}`)}</label>
      <p id="st-{key}-help" class="help">{t(`settings.${key}Help`)}</p>
      {#if key === "desktopGpuVideo" && rdpEngine === "IronRDP"}<p id="st-gpu-unavailable" class="help">{t("settings.desktopGpuVideoUnavailable")}</p>{/if}
    </div>
    <input
      id="st-{key}"
      type="checkbox"
      class="switch mt-0.5"
      role="switch"
      aria-describedby="st-{key}-help{key === 'desktopGpuVideo' && rdpEngine === 'IronRDP' ? ' st-gpu-unavailable' : ''}"
      {disabled}
      checked={settings[key] && (key !== "desktopGpuVideo" || rdpEngine !== "IronRDP")}
      onchange={(e) => {
        if (key === "ctrlCopyPaste" && e.currentTarget.checked) {
          const other = SHORTCUT_IDS.find((id) => ["Ctrl+C", "Ctrl+V"].includes(shortcut(id)));
          if (other) {
            e.currentTarget.checked = settings.ctrlCopyPaste;
            toast(t("settings.shortcutConflict", { keys: keyLabel(shortcut(other)), action: t(SHORTCUT_LABELS[other]) }), "error");
            return;
          }
        }
        settings[key] = e.currentTarget.checked;
      }}
    />
  </div>
{/snippet}

<Modal
  bind:open={app.settingsOpen}
  title={t("settings.title")}
  width="max-w-3xl"
  flush={true}
  onclose={() => { filter = ""; modifiedOnly = false; x11Draft = settings.x11Display; x11Result = ""; conflict = altWarning = updateResult = ""; conflictReplace = null; }}
>
  <div class="@container flex h-[min(640px,calc(85vh-3rem-2px))] flex-col" bind:this={layoutEl}>
  <div class="flex min-h-0 flex-1 flex-col @xl:flex-row">
    <aside class="flex shrink-0 flex-col gap-2 border-b border-line bg-wash/40 p-2.5 @xl:w-[210px] @xl:border-e @xl:border-b-0">
      <div class="relative">
        <Icon name="search" size={14} class="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
        <input
          type="search"
          class="field field-sm ps-8 text-xs"
          placeholder={t("settings.searchPlaceholder")}
          aria-label={t("settings.search")}
          bind:value={filter}
          onkeydown={focusHit}
        />
      </div>
      <label class="check px-1 text-xs">
        <input type="checkbox" bind:checked={modifiedOnly} />
        {t("settings.modifiedOnly")}
      </label>
      <div
        class="flex gap-0.5 overflow-x-auto @xl:flex-1 @xl:flex-col @xl:overflow-x-visible @xl:overflow-y-auto"
        role="tablist"
        aria-orientation={narrow ? "horizontal" : "vertical"}
        aria-label={t("settings.title")}
      >
        {#each visibleCategories as cat, i (cat.id)}
          <button
            type="button"
            role="tab"
            id="st-tab-{cat.id}"
            aria-selected={active === cat.id}
            aria-controls="st-panel"
            tabindex={active === cat.id ? 0 : -1}
            onkeydown={(e) => tabKey(e, i)}
            class="flex shrink-0 items-center gap-2 rounded-lg px-2.5 py-2 text-start text-xs font-medium whitespace-nowrap transition-colors focus-visible:-outline-offset-2 @xl:whitespace-normal {active === cat.id
              ? 'bg-accent-soft text-link'
              : 'text-fg-2 hover:bg-wash hover:text-fg-strong'}"
            title={categoryLabel(cat)}
            onclick={() => (active = cat.id)}
          >
            <Icon name={cat.icon} size={15} />
            <span class="min-w-0 break-words">{categoryLabel(cat)}</span>
          </button>
        {/each}
      </div>
    </aside>

    <div
      bind:this={panel}
      id="st-panel"
      class="min-h-0 min-w-0 flex-1 overflow-y-auto p-5"
      role={visibleCategories.length ? "tabpanel" : undefined}
      aria-labelledby={visibleCategories.length ? `st-tab-${active}` : undefined}
      tabindex="-1"
    >
      {#if !visibleCategories.length}
        <p class="empty" role="status">{t("settings.noMatch")}</p>
      {:else if modifiedOnly}
        {@const defaults = defaultSettings()}
        <ul class="divide-y divide-line">
          {#each changed as key (key)}
            <li class="flex items-center justify-between gap-2 py-2 text-sm" data-setting data-search={settingWords(key)}>
              <div class="min-w-0">
                <button type="button" class="text-start text-link hover:underline" onclick={() => revealSetting(key)}>{settingLabel(key)}</button>
                <div class="truncate text-xs text-muted">
                  {#if key === "highlightRules"}
                    {t("security.settingsImportRulesChanged")}
                  {:else}
                    <bdi>{formatSettingValue(key, settings[key])}</bdi>
                    <span aria-hidden="true"> {isRtl() ? "←" : "→"} </span>
                    <bdi>{formatSettingValue(key, defaults[key])}</bdi>
                  {/if}
                </div>
              </div>
              <button type="button" class="btn btn-xs shrink-0" aria-label={`${t("settings.shortcutReset")}: ${settingLabel(key)}`} onclick={() => {
                resetKeys = [key]; resetOpen = true;
              }}>{t("settings.shortcutReset")}</button>
            </li>
          {/each}
          {#if active === "general" && showAutostart(fold(filter.trim()))}
            <li class="flex items-center justify-between py-2 text-sm" data-setting data-search={t("settings.autostart")}>
              <span>{t("settings.autostart")}</span>
              <button type="button" class="btn btn-xs" disabled={autostartBusy} onclick={() => { resetKeys = []; resetOpen = true; }}>{t("settings.shortcutReset")}</button>
            </li>
          {/if}
        </ul>
        {#if !changed.length && !(active === "general" && showAutostart(fold(filter.trim())))}<p class="empty" role="status">{t("settings.noMatch")}</p>{/if}
      {:else if active === "general"}
        <div class="divide-y divide-line">
          <section class="space-y-3 pb-5" aria-labelledby="st-h-look">
            <h3 id="st-h-look" class="text-sm font-semibold text-fg-strong">{t("settings.appearance")}</h3>
            {#if platformSession}<p class="help">{t("settings.displaySession", { session: platformSession })}</p>{/if}
            <div>
              <span class="label" id="st-theme">{t("settings.theme")}</span>
              <div class="segmented" role="group" aria-labelledby="st-theme">
                {#each THEMES as theme (theme)}
                  <button
                    type="button"
                    class="segment"
                    aria-pressed={settings.theme === theme}
                    onclick={(e) => setTheme(theme, e.currentTarget)}
                  >
                    {t(`settings.theme.${theme}`)}
                  </button>
                {/each}
              </div>
            </div>
            <div>
              <label class="label" for="st-language">{t("settings.language")}</label>
              <select id="st-language" class="field w-64 max-w-full" bind:value={settings.language}>
                <option value="system">{t("settings.languageSystem", { name: systemName })}</option>
                {#each AVAILABLE as l (l.code)}
                  <option value={l.code} lang={l.code}>{l.name}</option>
                {/each}
              </select>
            </div>
            {@render switchRow("animateStatus")}
            <div class="flex items-start justify-between gap-4">
              <div>
                <label class="text-sm text-fg" for="st-close-to-tray">{t("settings.closeToTray")}</label>
                <p id="st-close-to-tray-help" class="help">{t("settings.closeToTrayHelp")}</p>
                {#if platformState.trayAvailable === false}<p id="st-tray-unavailable" class="help">{t("settings.trayUnavailable")}</p>{/if}
              </div>
              <input
                id="st-close-to-tray"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-close-to-tray-help{platformState.trayAvailable === false ? ' st-tray-unavailable' : ''}"
                disabled={platformState.trayAvailable === false}
                bind:checked={() => platformState.trayAvailable !== false && settings.closeToTray, (on) => (settings.closeToTray = on)}
              />
            </div>
            {#if !tabWindow && !updates.store}
              <div class="flex items-start justify-between gap-4">
                <div>
                  <label class="text-sm text-fg" for="st-autostart">{t("settings.autostart")}</label>
                  <p id="st-autostart-help" class="help">{t("settings.autostartHelp")}</p>
                  {#if autostartError}<p id="st-autostart-err" class="field-error" role="alert">{t("settings.autostartUnavailable")}</p>{/if}
                </div>
                <input
                  id="st-autostart"
                  type="checkbox"
                  class="switch mt-0.5"
                  role="switch"
                  aria-describedby="st-autostart-help{autostartError ? ' st-autostart-err' : ''}"
                  disabled={autostartBusy || autostartError}
                  checked={autostart}
                  onchange={(e) => {
                    const next = e.currentTarget.checked;
                    // The switch shows the real state: it changes with `autostart` only when the plugin succeeds
                    e.currentTarget.checked = autostart;
                    void toggleAutostart(next);
                  }}
                />
              </div>
              <div class="flex items-start justify-between gap-4">
                <div>
                  <label class="text-sm text-fg {autostart && settings.closeToTray && platformState.trayAvailable !== false ? '' : 'opacity-60'}" for="st-start-minimized">{t("settings.startMinimized")}</label>
                  <p id="st-start-minimized-help" class="help">{t("settings.startMinimizedHelp")}</p>
                  {#if platformState.startMinimizedError}<p id="st-start-minimized-err" class="field-error" role="alert">{t("settings.startMinimizedError")}</p>{/if}
                </div>
                <input
                  id="st-start-minimized"
                  type="checkbox"
                  class="switch mt-0.5"
                  role="switch"
                  aria-describedby="st-start-minimized-help{platformState.startMinimizedError ? ' st-start-minimized-err' : ''}"
                  disabled={!autostart || !settings.closeToTray || platformState.trayAvailable === false}
                  bind:checked={() => autostart && settings.closeToTray && platformState.trayAvailable !== false && settings.startMinimized, (on) => (settings.startMinimized = on)}
                />
              </div>
            {/if}
          </section>

          <section class="space-y-3 py-5" aria-labelledby="st-h-sessions">
            <h3 id="st-h-sessions" class="text-sm font-semibold text-fg-strong">{t("settings.sessions")}</h3>
            {#each SESSION_SWITCHES as key (key)}
              {@render switchRow(key)}
            {/each}
          </section>

        </div>
      {:else if active === "terminal"}
        <div class="divide-y divide-line">
          <section class="space-y-4 pb-5" aria-labelledby="st-h-term">
            <h3 id="st-h-term" class="text-sm font-semibold text-fg-strong">{t("settings.terminal")}</h3>
            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="label" for="st-font">{t("settings.fontSize")}</label>
                <input
                  id="st-font"
                  class="field"
                  type="number"
                  min={FONT_MIN}
                  max={FONT_MAX}
                  aria-describedby="st-font-help"
                  value={settings.fontSize}
                  oninput={(e) => commitNum(e.currentTarget, "fontSize", FONT_MIN, FONT_MAX, false)}
                  onchange={(e) => commitNum(e.currentTarget, "fontSize", FONT_MIN, FONT_MAX, true)}
                />
                <p id="st-font-help" class="help">{t("settings.fontSizeHelp", { min: FONT_MIN, max: FONT_MAX })}</p>
              </div>
              <div>
                <label class="label" for="st-scroll">{t("settings.scrollback")}</label>
                <input
                  id="st-scroll"
                  class="field"
                  type="number"
                  min="1000"
                  max="100000"
                  step="1000"
                  aria-describedby="st-scroll-help"
                  value={settings.scrollback}
                  oninput={(e) => {
                    // A lower value trims every open terminal's history at once: the keystrokes of "50000" pass
                    // through "5" (clamped to 1000), so only a raise applies while typing, a lowering on change
                    if (e.currentTarget.valueAsNumber > settings.scrollback) commitNum(e.currentTarget, "scrollback", 1000, 100000, false);
                  }}
                  onchange={(e) => commitNum(e.currentTarget, "scrollback", 1000, 100000, true)}
                />
                <p id="st-scroll-help" class="help">{t("settings.scrollbackHelp", { min: 1000, max: 100000 })}</p>
              </div>
            </div>

            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="label" for="st-font-family">{t("settings.fontFamily")}</label>
                <input
                  id="st-font-family"
                  class="field font-mono text-xs"
                  maxlength="120"
                  spellcheck="false"
                  autocomplete="off"
                  dir="ltr"
                  placeholder={t("settings.fontFamilyPlaceholder")}
                  value={fieldValue("fontFamily")}
                  onfocus={() => (held = { key: "fontFamily", value: settings.fontFamily })}
                  onblur={() => (held = null)}
                  oninput={(e) => commitFontFamily(e.currentTarget, false)}
                  onchange={(e) => commitFontFamily(e.currentTarget, true)}
                />
              </div>
              <div>
                <label class="label" for="st-scheme">{t("settings.terminalScheme")}</label>
                <select id="st-scheme" class="field" bind:value={settings.terminalScheme}>
                  {#each TERMINAL_SCHEMES as scheme (scheme)}
                    <option value={scheme}>{t(`settings.scheme.${scheme}`)}</option>
                  {/each}
                </select>
              </div>
            </div>

            <div>
              <label class="label" for="st-default-shell">{t("settings.defaultShell")}</label>
              <select id="st-default-shell" class="field w-72 max-w-full" aria-describedby="st-default-shell-help" bind:value={settings.defaultShell}>
                <option value="">{t("settings.defaultShellSystem")}</option>
                {#each app.shells as s (s.id)}
                  <option value={s.id}>{s.name}</option>
                {/each}
                <!-- If the saved shell is no longer found, the selection must not change silently -->
                {#if settings.defaultShell && !app.shells.some((s) => s.id === settings.defaultShell)}
                  <option value={settings.defaultShell}>{t("settings.defaultShellMissing", { id: settings.defaultShell })}</option>
                {/if}
              </select>
              <p id="st-default-shell-help" class="help">{t("settings.defaultShellHelp")}</p>
            </div>

            <div>
              <span class="label" id="st-cursor">{t("settings.cursorStyle")}</span>
              <div class="segmented" role="group" aria-labelledby="st-cursor">
                {#each CURSORS as c (c)}
                  <button
                    type="button"
                    class="segment"
                    aria-pressed={settings.cursorStyle === c}
                    onclick={() => (settings.cursorStyle = c)}
                  >
                    {t(`settings.cursor.${c}`)}
                  </button>
                {/each}
              </div>
            </div>

            {#each SWITCHES as key (key)}
              {@render switchRow(key)}
            {/each}

            <div class="flex items-start justify-between gap-4">
              <div>
                <label class="text-sm text-fg" for="st-rightClickPaste">{t("settingsTransfer.rightClickPaste")}</label>
                <p id="st-rightClickPaste-help" class="help">{t("settingsTransfer.rightClickPasteHelp")}</p>
              </div>
              <input
                id="st-rightClickPaste"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-rightClickPaste-help"
                bind:checked={settings.rightClickPaste}
              />
            </div>

            <div class="flex items-start justify-between gap-4">
              <div>
                <label class="text-sm text-fg" for="st-confirmMultilinePaste">
                  {t("settings.confirmMultilinePaste")}
                </label>
                <p id="st-confirmMultilinePaste-help" class="help">
                  {t("settings.confirmMultilinePasteHelp",
                  )}
                </p>
              </div>
              <input
                id="st-confirmMultilinePaste"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-confirmMultilinePaste-help"
                bind:checked={settings.confirmMultilinePaste}
              />
            </div>

            <div class="flex items-start justify-between gap-4">
              <div>
                <label class="text-sm text-fg" for="st-programTabTitle">{t("settings.programTabTitle")}</label>
                <p id="st-programTabTitle-help" class="help">{t("settings.programTabTitleHelp")}</p>
              </div>
              <input
                id="st-programTabTitle"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-programTabTitle-help"
                bind:checked={settings.programTabTitle}
              />
            </div>

            <div>
              <label class="label" for="st-osc52">
                {t("settings.osc52Clipboard")}
              </label>
              <select id="st-osc52" class="field w-64 max-w-full" aria-describedby="st-osc52-help" bind:value={settings.osc52Clipboard}>
                <option value="off">{t("settings.osc52.off")}</option>
                <option value="write">{t("settings.osc52.write")}</option>
                <option value="readwrite">{t("settings.osc52.readwrite")}</option>
              </select>
              <p id="st-osc52-help" class="help">
                {t("settings.osc52ClipboardHelp",
                )}
              </p>
            </div>

            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="label" for="st-line-height">{t("settings.lineHeight")}</label>
                <input
                  id="st-line-height"
                  class="field"
                  type="number"
                  min="1"
                  max="2"
                  step="0.1"
                  aria-describedby="st-line-height-help"
                  value={fieldValue("lineHeight")}
                  onfocus={() => (held = { key: "lineHeight", value: settings.lineHeight })}
                  onblur={() => (held = null)}
                  oninput={(e) => commitLineHeight(e.currentTarget, false)}
                  onchange={(e) => commitLineHeight(e.currentTarget, true)}
                />
                <p id="st-line-height-help" class="help">{t("settings.lineHeightHelp", { min: "1.0", max: "2.0" })}</p>
              </div>
              <div>
                <label class="label" for="st-bell">{t("settings.bellStyle")}</label>
                <select
                  id="st-bell"
                  class="field"
                  aria-describedby="st-bell-help"
                  bind:value={settings.bellStyle}
                  onchange={(e) => e.currentTarget.value === "sound" && playBell()}
                >
                  {#each BELL_STYLES as b (b)}
                    <option value={b}>{t(`settings.bell.${b}`)}</option>
                  {/each}
                </select>
                <p id="st-bell-help" class="help">{t("settings.bellStyleHelp")}</p>
              </div>
            </div>

            {#each ["unicodeGraphemes", "terminalImages"] as key (key)}
              <div class="flex items-start justify-between gap-4">
                <label class="text-sm text-fg" for="st-{key}">{t(`settings.${key}`)}</label>
                <input id="st-{key}" type="checkbox" class="switch mt-0.5" role="switch"
                  bind:checked={settings[key as "unicodeGraphemes" | "terminalImages"]} />
              </div>
            {/each}

            <div class="flex items-start justify-between gap-4">
              <div>
                <label class="text-sm text-fg" for="st-screenReader">{t("settings.screenReaderMode")}</label>
                <p id="st-screenReader-help" class="help">{t("settings.screenReaderModeHelp")}</p>
              </div>
              <input
                id="st-screenReader"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-screenReader-help"
                bind:checked={settings.screenReaderMode}
              />
            </div>

            {@render switchRow("terminalWebgl")}
            {#if isMac()}
              <div class="flex items-start justify-between gap-4">
                <div>
                  <label class="text-sm text-fg" for="st-macOptionIsMeta">{t("settings.macOptionIsMeta")}</label>
                  <p id="st-macOptionIsMeta-help" class="help">{t("settings.macOptionIsMetaHelp")}</p>
                </div>
                <input
                  id="st-macOptionIsMeta"
                  type="checkbox"
                  class="switch mt-0.5"
                  role="switch"
                  aria-describedby="st-macOptionIsMeta-help"
                  bind:checked={settings.macOptionIsMeta}
                />
              </div>
                <div>
                  <label class="label {settings.macOptionIsMeta ? '' : 'opacity-60'}" for="st-mac-option-side">{t("settings.macOptionSide")}</label>
                  <select id="st-mac-option-side" class="field w-64 max-w-full" disabled={!settings.macOptionIsMeta} aria-describedby="st-mac-option-side-help" bind:value={settings.macOptionSide}>
                    {#each ["both", "left", "right"] as const as side}
                      <option value={side}>{t(`settings.macOptionSide.${side}`)}</option>
                    {/each}
                  </select>
                  <p id="st-mac-option-side-help" class="help">{t("settings.macOptionSideHelp")}</p>
                </div>
            {/if}
          </section>

          <section class="space-y-3 py-5" aria-labelledby="st-h-logs" aria-describedby="st-logs-help">
            <h3 id="st-h-logs" class="text-sm font-semibold text-fg-strong">{t("settings.sessionLogs")}</h3>
            <p id="st-logs-help" class="help">{t("settings.sessionLogsHelp")}</p>
            <div class="flex items-start justify-between gap-3" role="group" aria-labelledby="st-log-dir">
              <div class="min-w-0">
                <p id="st-log-dir" class="text-sm text-fg">{t("settings.logFolder")}</p>
                {#if logDir}
                  <p class="mt-1 font-mono text-xs text-fg-2" dir="ltr" title={logDir}>{pathTail(logDir)}</p>
                {:else}
                  <p class="help mt-1">{t("settings.logFolderDefault")}</p>
                {/if}
              </div>
              <div class="flex shrink-0 gap-1.5">
                <button type="button" class="btn btn-sm" onclick={browseLogDir}>
                  <Icon name="folder" size={13} />{t("settings.browse")}
                </button>
                {#if settings.autoLogDir}
                  <button type="button" class="btn btn-ghost btn-sm" onclick={() => (settings.autoLogDir = "")}>
                    {t("settings.clearLogFolder")}
                  </button>
                {/if}
              </div>
            </div>
            <div>
              <label class="label" for="st-log-format">{t("settings.logFormat")}</label>
              <select
                id="st-log-format"
                class="field w-72 max-w-full"
                value={settings.autoLogPlain ? "plain" : "raw"}
                onchange={(e) => (settings.autoLogPlain = e.currentTarget.value === "plain")}
              >
                <option value="plain">{t("terminal.logPlain")}</option>
                <option value="raw">{t("terminal.logRaw")}</option>
              </select>
            </div>
            <div class="flex items-start justify-between gap-4">
              <!-- Raw logs have no timestamps: shown off and dimmed, the stored choice is kept for plain text -->
              <div>
                <label class="text-sm text-fg {settings.autoLogPlain ? '' : 'opacity-60'}" for="st-log-timestamps">{t("settings.logTimestamps")}</label>
                <p id="st-log-timestamps-help" class="help">{t("settings.logTimestampsHelp")}</p>
              </div>
              <input
                id="st-log-timestamps"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-log-timestamps-help"
                disabled={!settings.autoLogPlain}
                checked={settings.autoLogPlain && settings.autoLogTimestamps}
                onchange={(e) => (settings.autoLogTimestamps = e.currentTarget.checked)}
              />
            </div>
          </section>

          <div id="st-highlight" class="pt-5">
            <HighlightSettings />
          </div>
        </div>
      {:else if active === "connections"}
        <section class="space-y-3" aria-labelledby="st-h-conn">
          <h3 id="st-h-conn" class="text-sm font-semibold text-fg-strong">{t("settings.catConnections")}</h3>
          {@render switchRow("autoReconnect")}
            <div>
              <label class="label" for="st-x11-display">{t("settings.x11Display")}</label>
              <input
                id="st-x11-display"
                class="field font-mono text-xs"
                maxlength="255"
                spellcheck="false"
                autocomplete="off"
                dir="ltr"
                placeholder="127.0.0.1:0.0"
                aria-describedby="st-x11-display-help{x11Invalid ? ' st-x11-display-err' : ''}"
                aria-invalid={x11Invalid}
                value={x11Draft}
                oninput={(e) => commitX11Display(e.currentTarget, false)}
                onchange={(e) => commitX11Display(e.currentTarget, true)}
              />
              {#if x11Invalid}<p id="st-x11-display-err" class="field-error" role="alert">{t("settings.x11DisplayInvalid")}</p>{/if}
              <p id="st-x11-display-help" class="help">{t("settings.x11DisplayHelp")}</p>
              <button type="button" class="btn btn-sm mt-2" disabled={x11Invalid || x11Busy} onclick={testX11}>{t("settings.x11Test")}</button>
              {#if x11Result}<p class="help mt-1" aria-live="polite">{x11Result}</p>{/if}
            </div>
        </section>
        <AiBridgeSettings />
      {:else if active === "desktop"}
          <section class="space-y-3" aria-labelledby="st-h-captures">
            <h3 id="st-h-captures" class="text-sm font-semibold text-fg-strong">{t("settings.desktopCaptures")}</h3>
            <p id="st-captures-help" class="help">{t("settings.desktopCapturesHelp")}</p>
            <div class="flex items-start justify-between gap-3" role="group" aria-labelledby="st-capture-dir" aria-describedby="st-captures-help">
              <div class="min-w-0">
                <p id="st-capture-dir" class="text-sm text-fg">{t("settings.captureFolder")}</p>
                {#if settings.desktopCaptureDir}
                  <p class="mt-1 font-mono text-xs text-fg-2" dir="ltr" title={settings.desktopCaptureDir}>{pathTail(settings.desktopCaptureDir)}</p>
                {:else}
                  <p class="help mt-1">{t("settings.captureFolderDefault")}</p>
                {/if}
              </div>
              <div class="flex shrink-0 gap-1.5">
                <button type="button" class="btn btn-sm" onclick={browseCaptureDir}>
                  <Icon name="folder" size={13} />{t("settings.browse")}
                </button>
                {#if settings.desktopCaptureDir}
                  <button type="button" class="btn btn-ghost btn-sm" onclick={() => (settings.desktopCaptureDir = "")}>
                    {t("settings.shortcutReset")}
                  </button>
                {/if}
              </div>
            </div>
            <div>
              <label class="label" for="st-desktop-idle">{t("settings.desktopIdleTimeout")}</label>
              <select
                id="st-desktop-idle"
                class="field w-72 max-w-full"
                aria-describedby="st-desktop-idle-help"
                value={String(settings.desktopIdleTimeoutMin)}
                onchange={(e) => (settings.desktopIdleTimeoutMin = Number(e.currentTarget.value))}
              >
                {#each DESKTOP_IDLE_OPTIONS as mins (mins)}
                  <option value={String(mins)}>
                    {mins === 0 ? t("settings.desktopIdleOff") : t("settings.desktopIdleMinutes", { min: mins })}
                  </option>
                {/each}
              </select>
              <p id="st-desktop-idle-help" class="help">{t("settings.desktopIdleTimeoutHelp")}</p>
            </div>
              <div>
                <label class="label {settings.desktopIdleTimeoutMin > 0 ? '' : 'opacity-60'}" for="st-desktop-idle-action">{t("settings.desktopIdleAction")}</label>
                <select
                  id="st-desktop-idle-action"
                  class="field w-72 max-w-full"
                  disabled={settings.desktopIdleTimeoutMin <= 0}
                  aria-describedby="st-desktop-idle-action-help"
                  value={settings.desktopIdleAction}
                  onchange={(e) => (settings.desktopIdleAction = e.currentTarget.value as DesktopIdleAction)}
                >
                  <option value="lock">{t("settings.desktopIdleLock")}</option>
                  <option value="disconnect">{t("settings.desktopIdleDisconnect")}</option>
                </select>
                <p id="st-desktop-idle-action-help" class="help">{t("settings.desktopIdleActionHelp")}</p>
              </div>
            <div>
              <label class="label" for="st-desktop-scroll">{t("settings.desktopScrollSpeed")}</label>
              <select
                id="st-desktop-scroll"
                class="field w-72 max-w-full"
                value={String(settings.desktopScrollSpeed)}
                onchange={(e) => (settings.desktopScrollSpeed = Number(e.currentTarget.value))}
              >
                {#each DESKTOP_SCROLL_SPEEDS as speed (speed)}
                  <option value={String(speed)}>{speed}×</option>
                {/each}
              </select>
            </div>
            {#each DESKTOP_SWITCHES as key (key)}
              {@render switchRow(key)}
            {/each}
          </section>
      {:else if active === "notifications"}
          <section class="space-y-3" aria-labelledby="st-h-notify">
            <h3 id="st-h-notify" class="text-sm font-semibold text-fg-strong">{t("settings.notifications")}</h3>
            {#each NOTIFY_SWITCHES as key (key)}
              {@render switchRow(key)}
            {/each}
            <p class="help">
              {t("highlight.generalHint")}
              <button type="button" class="text-link underline underline-offset-2" onclick={openHighlight}
                >{t("highlight.openSettings")}</button
              >
            </p>
          </section>

      {:else if active === "backup"}
          <section class="space-y-3" aria-labelledby="st-h-backup">
            <h3 id="st-h-backup" class="text-sm font-semibold text-fg-strong">{t("settings.backup")}</h3>
            <p class="help">{t("settings.backupHelp")} {t("settings.importKeepsHelp")}</p>
            <div class="flex flex-wrap gap-2">
              <button type="button" class="btn btn-sm" onclick={exportToFile}>
                <Icon name="download" size={13} />{t("settings.exportSettings")}
              </button>
              <button type="button" class="btn btn-sm" onclick={importFromFile}>
                <Icon name="upload" size={13} />{t("settings.importSettings")}
              </button>
              <button type="button" class="btn btn-danger-outline btn-sm ms-auto" onclick={() => { resetKeys = undefined; resetOpen = true; }}>
                <Icon name="refresh" size={13} />{t("settings.resetSettings")}
              </button>
            </div>
          </section>
      {:else if active === "files"}
        <div class="divide-y divide-line">
          <section class="space-y-3 pb-5" aria-labelledby="st-h-files">
            <h3 id="st-h-files" class="text-sm font-semibold text-fg-strong">{t("settings.files")}</h3>
            <div>
              <label class="label" for="st-editor">{t("settings.externalEditor")}</label>
              <div class="flex gap-2">
                <input
                  id="st-editor"
                  class="field font-mono text-xs"
                  maxlength={MAX_EDITOR_LEN}
                  spellcheck="false"
                  autocomplete="off"
                  dir="ltr"
                  placeholder={t("settings.systemDefault")}
                  aria-describedby="st-editor-help"
                  value={fieldValue("externalEditor")}
                  onfocus={() => (held = { key: "externalEditor", value: settings.externalEditor })}
                  onblur={() => (held = null)}
                  oninput={(e) => commitEditor(e.currentTarget, false)}
                  onchange={(e) => commitEditor(e.currentTarget, true)}
                />
                {#if settings.externalEditor}
                  <button
                    type="button"
                    class="btn-icon shrink-0"
                    aria-label={t("settings.clearEditor")}
                    title={t("settings.clearEditor")}
                    onclick={() => (settings.externalEditor = "")}
                  >
                    <Icon name="x" size={14} />
                  </button>
                {/if}
                <button type="button" class="btn shrink-0" onclick={browseEditor}>{t("settings.browse")}</button>
              </div>
              <p id="st-editor-help" class="help">{t("settings.externalEditorHelp")}</p>
            </div>
            <div>
              <label class="label" for="st-openWith">{t("settings.remoteOpenWith")}</label>
              <select id="st-openWith" class="field w-72 max-w-full" aria-describedby="st-openWith-help" bind:value={settings.remoteOpenWith}>
                {#each REMOTE_OPEN_WITH as w (w)}
                  <option value={w}>{t(`settings.openWith.${w}`)}</option>
                {/each}
              </select>
              <p id="st-openWith-help" class="help">{t("settings.remoteOpenWithHelp")}</p>
            </div>
          </section>

          <section class="space-y-3 py-5" aria-labelledby="st-h-versions">
            <h3 id="st-h-versions" class="text-sm font-semibold text-fg-strong">{t("settings.fileVersions")}</h3>
            <div class="flex items-start justify-between gap-4">
              <div>
                <label class="text-sm text-fg" for="st-keepFileVersions">{t("settings.keepFileVersions")}</label>
                <p id="st-keepFileVersions-help" class="help">{t("settings.keepFileVersionsHelp")}</p>
              </div>
              <input
                id="st-keepFileVersions"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-keepFileVersions-help"
                bind:checked={settings.keepFileVersions}
              />
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <p id="st-versions-stats" class="help" aria-live="polite">{versionsText}</p>
              <button
                type="button"
                class="btn btn-danger-outline btn-sm ms-auto"
                aria-describedby="st-versions-stats"
                onclick={() => (clearVersionsOpen = true)}
              >
                <Icon name="trash" size={13} />{t("settings.clearVersions")}
              </button>
            </div>
          </section>

          <section class="space-y-4 pt-5" aria-labelledby="st-h-xfer">
            <h3 id="st-h-xfer" class="text-sm font-semibold text-fg-strong">{t("settingsTransfer.title")}</h3>
            <div class="grid grid-cols-1 gap-3 @md:grid-cols-3">
              <div>
                <label class="label" for="st-parallel">{t("settingsTransfer.parallel")}</label>
                <input
                  id="st-parallel"
                  class="field"
                  type="number"
                  min="1"
                  max="10"
                  aria-describedby="st-parallel-help"
                  value={settings.transferParallel}
                  oninput={(e) => commitNum(e.currentTarget, "transferParallel", 1, 10, false)}
                  onchange={(e) => commitNum(e.currentTarget, "transferParallel", 1, 10, true)}
                />
                <p id="st-parallel-help" class="help">{t("settingsTransfer.parallelHelp", { min: 1, max: 10 })}</p>
              </div>
              <div>
                <label class="label" for="st-limit-down">{t("settingsTransfer.limitDown")}</label>
                <input
                  id="st-limit-down"
                  class="field"
                  type="number"
                  min="0"
                  max={MAX_LIMIT_KBPS}
                  step="64"
                  aria-describedby="st-limit-help"
                  value={settings.limitDownKBps}
                  oninput={(e) => commitNum(e.currentTarget, "limitDownKBps", 0, MAX_LIMIT_KBPS, false)}
                  onchange={(e) => commitNum(e.currentTarget, "limitDownKBps", 0, MAX_LIMIT_KBPS, true)}
                />
              </div>
              <div>
                <label class="label" for="st-limit-up">{t("settingsTransfer.limitUp")}</label>
                <input
                  id="st-limit-up"
                  class="field"
                  type="number"
                  min="0"
                  max={MAX_LIMIT_KBPS}
                  step="64"
                  aria-describedby="st-limit-help"
                  value={settings.limitUpKBps}
                  oninput={(e) => commitNum(e.currentTarget, "limitUpKBps", 0, MAX_LIMIT_KBPS, false)}
                  onchange={(e) => commitNum(e.currentTarget, "limitUpKBps", 0, MAX_LIMIT_KBPS, true)}
                />
              </div>
            </div>
            <label class="check">
              <input type="checkbox" bind:checked={settings.preserveLinks} />
              {t("settingsTransfer.preserveLinks")}
            </label>
            <p id="st-limit-help" class="help -mt-2">{t("settingsTransfer.limitHelp")}</p>
            {#each [["overwriteDownload", "st-overwrite-down"], ["overwriteUpload", "st-overwrite-up"]] as const as [key, id] (key)}
              <div>
                <label class="label" for={id}>{t(`settingsTransfer.${key}`)}</label>
                <select {id} class="field w-72 max-w-full" aria-describedby="st-overwrite-help" bind:value={settings[key]}>
                  {#each OVERWRITE_POLICIES as p (p)}
                    <option value={p}>{t(`settingsTransfer.policy.${p}`)}</option>
                  {/each}
                </select>
              </div>
            {/each}
            <p id="st-overwrite-help" class="help -mt-2">{t("settingsTransfer.overwriteHelp")}</p>
            <div class="flex items-start justify-between gap-4">
              <div>
                <label class="text-sm text-fg" for="st-confirmTransfer">{t("settingsTransfer.confirmTransfer")}</label>
                <p id="st-confirmTransfer-help" class="help">{t("settingsTransfer.confirmTransferHelp")}</p>
              </div>
              <input
                id="st-confirmTransfer"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-confirmTransfer-help"
                bind:checked={settings.confirmTransfer}
              />
            </div>
          </section>
        </div>
      {:else if active === "security"}
        <section class="space-y-3" aria-labelledby="st-h-sec">
          <h3 id="st-h-sec" class="text-sm font-semibold text-fg-strong">{t("settings.security")}</h3>
          <SecuritySettings />
        </section>
        <section class="mt-5 space-y-3 border-t border-line pt-5" aria-labelledby="st-h-clip">
          <h3 id="st-h-clip" class="text-sm font-semibold text-fg-strong">{t("settings.clipboardHistory")}</h3>
          <div class="flex items-start justify-between gap-4">
            <div>
              <label class="text-sm text-fg" for="st-clipboardHistory">{t("settings.clipboardHistoryKeep")}</label>
              <p id="st-clipboardHistory-help" class="help">{t("settings.clipboardHistoryHelp")}</p>
            </div>
            <input
              id="st-clipboardHistory"
              type="checkbox"
              class="switch mt-0.5"
              role="switch"
              aria-describedby="st-clipboardHistory-help"
              bind:checked={settings.clipboardHistory}
            />
          </div>
          <button type="button" class="btn btn-danger-outline btn-sm" onclick={() => (clearClipboardOpen = true)}>
            <Icon name="trash" size={13} />{t("settings.clearClipboard")}
          </button>
        </section>
      {:else if active === "shortcuts"}
        <section class="space-y-4" aria-labelledby="st-h-keys">
          <h3 id="st-h-keys" class="text-sm font-semibold text-fg-strong">{t("settings.shortcuts")}</h3>

          <div class="space-y-2">
            <h4 class="eyebrow">{t("settings.terminal")}</h4>
            <dl class="grid grid-cols-[14rem_1fr] gap-x-4 gap-y-1.5 text-xs text-fg-2">
              <dt dir="ltr">
                {#if isMac()}
                  <span class="kbd">{keyLabel("Ctrl+C")}</span> / <span class="kbd">{keyLabel("Ctrl+V")}</span> / <span class="kbd">{keyLabel("Ctrl+Shift+C")}</span> / <span class="kbd">{keyLabel("Ctrl+Shift+V")}</span>
                {:else}
                  <span class="kbd">{keyLabel("Ctrl+Shift+C")}</span> / <span class="kbd">{keyLabel("Ctrl+Shift+V")}</span>{#if settings.ctrlCopyPaste}
                    / <span class="kbd">Ctrl+C</span> / <span class="kbd">Ctrl+V</span>{/if}
                {/if}
              </dt>
              <dd data-setting data-search={t("settings.shortcutCopyPaste")}>{t("settings.shortcutCopyPaste")}</dd>
              <dt dir="ltr">
                {#if isMac()}
                  <span class="kbd">{keyLabel("Ctrl+F")}</span> / <span class="kbd">{keyLabel("Ctrl+Shift+F")}</span>
                {:else}
                  <span class="kbd">{keyLabel("Ctrl+Shift+F")}</span>
                {/if}
              </dt>
              <dd data-setting data-search={t("settings.shortcutSearch")}>{t("settings.shortcutSearch")}</dd>
              <dt dir="ltr"><span class="kbd">{keyLabel("Ctrl+")}{t("settings.wheel")}</span></dt>
              <dd data-setting data-search={t("settings.shortcutZoom")}>{t("settings.shortcutZoom")}</dd>
              <dt dir="ltr"><span class="kbd">{keyLabel("Ctrl+")}{t("settings.click")}</span></dt>
              <dd data-setting data-search={t("settings.shortcutOpenLink")}>{t("settings.shortcutOpenLink")}</dd>
              <dt dir="ltr"><span class="kbd">{keyLabel("Ctrl+Shift+S")}</span></dt>
              <dd data-setting data-search={t("terminal.linkPickerTitle")}>{t("terminal.linkPickerTitle")}</dd>
            </dl>
          </div>

          <div class="space-y-2">
            <h4 class="eyebrow">
              {t("settings.shortcutsTabs")}
            </h4>
            <dl class="grid grid-cols-[14rem_1fr] gap-x-4 gap-y-1.5 text-xs text-fg-2">
              <dt dir="ltr"><span class="kbd">{keyLabel("Ctrl+1..9")}</span> / <span class="kbd">{keyLabel("Ctrl+Alt+1..9")}</span></dt>
              <dd data-setting data-search={t("settings.shortcutSwitchTab")}>{t("settings.shortcutSwitchTab")}</dd>
              <dt dir="ltr"><span class="kbd">{keyLabel("Ctrl+Alt+Arrow")}</span></dt>
              <dd data-setting data-search={t("settings.shortcutFocusPane")}>{t("settings.shortcutFocusPane")}</dd>
              <dt dir="ltr"><span class="kbd">{keyLabel("Ctrl+K")}</span></dt>
              <dd data-setting data-search={t("settings.shortcutCommandPalette")}>{t("settings.shortcutCommandPalette")}</dd>
              <dt dir="ltr"><span class="kbd">Tab</span></dt>
              <dd data-setting data-search={t("settings.shortcutFmSwitchPane")}>{t("settings.shortcutFmSwitchPane")}</dd>
            </dl>
          </div>

          <div class="space-y-2">
            <div class="flex items-center justify-between gap-2">
              <h4 class="eyebrow">
                {t("settings.shortcutsEditable")}
              </h4>
              {#if Object.keys(settings.shortcuts).length}
                <button
                  type="button"
                  class="btn btn-xs btn-danger-ghost"
                  onclick={() => {
                    const prev = { ...settings.shortcuts };
                    for (const k of SHORTCUT_IDS) delete settings.shortcuts[k];
                    conflict = altWarning = "";
                    conflictReplace = null;
                    recording = null;
                    toast(t("settings.shortcutsResetDone"), "info", UNDO_MS, {
                      label: t("common.undo"),
                      // Not over a shortcut set meanwhile, nor onto keys taken meanwhile
                      run: () => {
                        const now = { ...settings.shortcuts };
                        const taken = Object.values(now);
                        Object.assign(settings.shortcuts, Object.fromEntries(Object.entries(prev).filter(([k, v]) => !(k in now) && !(v && taken.includes(v)))));
                      },
                    });
                  }}
                >
                  {t("settings.shortcutResetAll")}
                </button>
              {/if}
            </div>
            <p class="help">{t("settings.shortcutsEditableHelp")}</p>
            {#if conflict}
              <div class="sticky top-0 z-10 flex items-center justify-between gap-2 rounded-md border border-danger-border/40 bg-danger-soft px-2.5 py-1.5 text-xs text-danger" role="alert">
                <span>{conflict}</span>
                {#if conflictReplace}
                  <button type="button" class="btn btn-xs shrink-0" onclick={applyConflictReplace}>{t("settings.shortcutReplace")}</button>
                {/if}
              </div>
            {/if}
            {#if altWarning}<p class="sticky top-0 z-10 rounded-md border border-warn-line bg-warn-soft px-2.5 py-1.5 text-xs text-warn-fg" role="status">{altWarning}</p>{/if}
            <ul class="space-y-1 text-xs text-fg-2">
              {#each SHORTCUT_IDS as id (id)}
                <li class="flex items-center justify-between gap-3" data-setting data-search={t(SHORTCUT_LABELS[id])}>
                  <span id="sc-{id}">{t(SHORTCUT_LABELS[id])}</span>
                  <span class="flex items-center gap-1">
                    {#if settings.shortcuts[id] !== undefined}
                      <button
                        type="button"
                        class="btn-icon size-6"
                        aria-label="{t('settings.shortcutReset')}: {t(SHORTCUT_LABELS[id])}"
                        title={keyHint(t("settings.shortcutReset"), SHORTCUTS[id])}
                        onclick={() => resetShortcut(id)}
                      >
                        <Icon name="refresh" size={12} />
                      </button>
                    {/if}
                    <button
                      type="button"
                      id="scb-{id}"
                      class="kbd w-36 cursor-pointer justify-center text-center {recording === id ? 'ring-2 ring-primary-500' : ''}"
                      dir="ltr"
                      data-shortcut-recorder
                      aria-labelledby="sc-{id} scb-{id}"
                      aria-pressed={recording === id}
                      onclick={(e) => {
                        // WebKit on macOS does not focus a clicked button, and the keys arrive at the focused element
                        e.currentTarget.focus();
                        conflict = altWarning = "";
                        recording = recording === id ? null : id;
                      }}
                      onkeydown={(e) => recordKey(e, id)}
                      onblur={() => recording === id && (recording = null)}
                    >
                      {recording === id ? t("settings.shortcutRecord") : keyLabel(shortcut(id)) || t("settings.shortcutOff")}
                    </button>
                  </span>
                </li>
              {/each}
            </ul>
          </div>

          <div class="space-y-2">
            <h4 class="eyebrow">
              {t("settings.shortcutsEditor")}
            </h4>
            <dl class="grid grid-cols-[14rem_1fr] gap-x-4 gap-y-1.5 text-xs text-fg-2">
              <dt dir="ltr"><span class="kbd">{keyLabel("Ctrl+S")}</span></dt>
              <dd data-setting data-search={t("settings.shortcutEditorSave")}>{t("settings.shortcutEditorSave")}</dd>
              <dt dir="ltr"><span class="kbd">{keyLabel("Ctrl+F")}</span></dt>
              <dd data-setting data-search={t("settings.shortcutEditorFind")}>{t("settings.shortcutEditorFind")}</dd>
            </dl>
          </div>
        </section>
      {:else if active === "about"}
        <section class="space-y-4" aria-labelledby="st-h-upd">
          <h3 id="st-h-upd" class="text-sm font-semibold text-fg-strong">{t("settings.updates")}</h3>
          {#if updates.packaged}
            <p class="help">{t("update.packageNote")}</p>
          {:else if updates.managed}
            <p class="help">{t(updates.store ? "update.storeNote" : onWindows() ? "update.portableNote" : "update.managed")}</p>
          {/if}
          <div class="flex items-start justify-between gap-4">
            <div>
              <label class="text-sm text-fg {checksOff ? 'opacity-60' : ''}" for="st-checkUpdates">{t("settings.checkUpdates")}</label>
              <p id="st-checkUpdates-help" class="help">{t("settings.checkUpdatesHelp")}</p>
            </div>
            <input
              id="st-checkUpdates"
              type="checkbox"
              class="switch mt-0.5"
              role="switch"
              aria-describedby="st-checkUpdates-help"
              disabled={checksOff}
              checked={settings.checkUpdates === true && !checksOff}
              onchange={(e) => {
                settings.checkUpdates = e.currentTarget.checked;
                if (settings.checkUpdates && !tabWindow) void autoCheck();
              }}
            />
          </div>
          <div class="flex items-start justify-between gap-4">
            <div>
              <label class="text-sm text-fg {settings.checkUpdates === true && !updates.managed ? '' : 'opacity-60'}" for="st-autoDownloadUpdates">{t("settings.autoDownloadUpdates")}</label>
              <p id="st-autoDownloadUpdates-help" class="help">{t("settings.autoDownloadUpdatesHelp")}</p>
            </div>
            <input
              id="st-autoDownloadUpdates"
              type="checkbox"
              class="switch mt-0.5"
              role="switch"
              aria-describedby="st-autoDownloadUpdates-help"
              disabled={settings.checkUpdates !== true || updates.managed}
              bind:checked={() => settings.autoDownloadUpdates && !updates.managed, (on) => (settings.autoDownloadUpdates = on)}
            />
          </div>
          <div class="flex items-center gap-3">
            {#if !tabWindow}
              <button type="button" class="btn btn-sm shrink-0" disabled={updates.checking || checksOff} onclick={checkUpdatesNow}>
                <Icon name="refresh" size={14} class={updates.checking ? "animate-spin" : ""} />{t("settings.checkNow")}
              </button>
            {/if}
            <p class="min-w-0 text-xs text-muted" role="status">
              <Rich key="settings.currentVersion" params={{ version: `v${version}` }} tag="span" tagClass="font-mono" dir="ltr" />{#if updateResult}<br />{updateResult}{/if}
            </p>
          </div>
        </section>
      {/if}
      {#if visibleCategories.length && currentCategory.keys.length && changedCategory(currentCategory)}
        <div class="mt-5 border-t border-line pt-3">
          <button class="btn btn-sm" type="button" onclick={() => { resetKeys = currentCategory.keys; resetOpen = true; }}>
            {t("settings.resetCategory")}
          </button>
        </div>
      {/if}
    </div>
  </div>
  <div class="flex shrink-0 items-center justify-between gap-2 border-t border-line px-4 py-2 text-xs text-muted">
    <span aria-live="polite" class={settingsSave.status === "error" || settingsSave.status === "corrupt" ? "text-danger" : ""}>{t(`settings.save.${settingsSave.status}`)}</span>
    {#if settingsSave.status === "error" || settingsSave.status === "corrupt"}
      <button type="button" class="btn btn-xs" onclick={() => retrySettingsSave()}>{t("settings.retrySave")}</button>
    {/if}
  </div>
  </div>
</Modal>

<SettingsImportDialog bind:preview={importPreview} />

<ConfirmDialog
  bind:open={resetOpen}
  title={t("settings.resetSettings")}
  action={t("settings.resetSettings")}
  onconfirm={async () => {
    if (resetBusy) return;
    resetBusy = true;
    const scope = resetKeys;
    const resetAutostart = !tabWindow && !updates.store && (scope === undefined || scope === currentCategory.keys && active === "general" || scope?.length === 0);
    let wasEnabled = false;
    try {
      if (resetAutostart) {
        try {
          wasEnabled = await isAutostartEnabled() === true;
        } catch (e) {
          if (scope?.length === 0) throw e;
        }
        if (wasEnabled && !await toggleAutostart(false)) return;
      }
      if (await resetSettings(scope)) {
        resetOpen = false;
        toast(t("settings.resetDone"), "success");
      } else if (wasEnabled) {
        await toggleAutostart(true);
      }
    } catch (e) {
      toast(errorText(e), "error");
    } finally { resetBusy = false; }
  }}
>
  <p class="text-fg-2">{resetKeys === undefined ? t("settings.resetConfirm") : t("settings.resetSelectedConfirm")}</p>
  {#if resetKeys !== undefined}
    <p class="mt-2 font-medium text-fg">
      {resetKeys.length === 0
        ? t("settings.autostart")
        : resetKeys.length === 1
          ? settingLabel(resetKeys[0])
          : categoryLabel(currentCategory)}
    </p>
  {/if}
</ConfirmDialog>

<ConfirmDialog
  bind:open={clearVersionsOpen}
  title={t("settings.clearVersionsTitle")}
  action={t("settings.clearVersionsConfirm")}
  icon="trash"
  onconfirm={confirmClearVersions}
>
  <p class="text-fg-2">{t("settings.clearVersionsBody")}</p>
  {#if versionsText}<p class="mt-2 text-fg-2">{versionsText}</p>{/if}
</ConfirmDialog>

<ClipboardClearDialog bind:open={clearClipboardOpen} />
