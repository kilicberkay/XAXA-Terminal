import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { version } from "../../package.json";
import type { FileVersionMeta } from "../lib/api";
import { app } from "../lib/app.svelte";
import { canRestore, history } from "../lib/history.svelte";
import { loadLocale } from "../lib/i18n.svelte";
import { FONT_MIN, settings, settingsSave, platformState, TERMINAL_SCHEMES, type Settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import { updates } from "../lib/updates.svelte";
import SettingsDialog from "./SettingsDialog.svelte";
import SettingsImportDialog, { formatSettingValue } from "./SettingsImportDialog.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

// settings.svelte.ts uses matchMedia when the module loads; jsdom has none
vi.hoisted(() => {
  window.matchMedia ??= ((q: string) =>
    ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));

const initial: Settings = { ...settings };
const sw = (name: string) => screen.getByRole("switch", { name }) as HTMLInputElement;
const btn = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const num = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const status = () => screen.getByRole("status");

async function openCat(name: string): Promise<void> {
  const nav = screen.getByRole("tablist", { name: "Settings" });
  await fireEvent.click(within(nav).getByRole("tab", { name }));
  await tick();
}

beforeEach(() => {
  Object.assign(settings, initial);
  app.settingsOpen = true;
  updates.available = null;
  updates.checking = false;
  updates.dialogOpen = false;
  updates.phase = "idle";
  updates.newer = null;
  toasts.length = 0;
  vi.mocked(check).mockReset();
  vi.mocked(openFile).mockReset();
  mockApi();
});
afterEach(() => clearMocks());

describe("SettingsDialog", () => {
  it("the output option is disabled while tab restore is off", async () => {
    settings.restoreTabs = false;
    render(SettingsDialog);
    expect(sw("Restore previous terminal output").disabled).toBe(true);
    await fireEvent.click(sw("Restore tabs"));
    expect(sw("Restore previous terminal output").disabled).toBe(false);
  });

  it("language picker: system language (en) and languages with a dictionary; the choice updates the setting and html lang", async () => {
    render(SettingsDialog);
    const select = screen.getByLabelText("Language") as HTMLSelectElement;
    const options = [...select.options];
    expect(options[0].value).toBe("system");
    expect(options[0].textContent).toBe("System (English)");
    expect(options.map((o) => o.value)).toEqual(expect.arrayContaining(["en", "tr"]));
    expect(options.find((o) => o.value === "en")?.lang).toBe("en");
    await fireEvent.change(select, { target: { value: "tr" } });
    await tick();
    expect(settings.language).toBe("tr");
    // The lazy dictionary import is slow on a cold, loaded first run: wait for it, not for waitFor's 1 s default
    await loadLocale("tr");
    await waitFor(() => expect(document.documentElement.lang).toBe("tr"));
    // The UI switches to Turkish without a reload
    expect(screen.getByLabelText("Dil")).toBe(select);
    await fireEvent.change(select, { target: { value: "system" } });
    await tick();
    expect(document.documentElement.lang).toBe("en");
  });

  it("opens via app.settingsOpen; closing resets the flag", async () => {
    render(SettingsDialog);
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();
    await fireEvent.click(btn("Close"));
    await tick();
    expect(app.settingsOpen).toBe(false);
  });

  it("the side menu search filters categories and switches to the match", async () => {
    render(SettingsDialog);
    const search = screen.getByRole("searchbox", { name: "Search settings" });
    await fireEvent.input(search, { target: { value: "scrollback" } });
    await tick();
    const nav = screen.getByRole("tablist", { name: "Settings" });
    expect(within(nav).getAllByRole("tab").map((b) => b.textContent?.trim())).toEqual(["Terminal"]);
    expect(screen.getByLabelText("Scrollback")).toBeTruthy();
    await fireEvent.input(search, { target: { value: "zzzz-no-match" } });
    await tick();
    expect(screen.getByRole("status").textContent).toBe("No settings match your filter.");
  });

  it.each([
    ["autostart", "General"],
    ["notification", "Desktop notifications"],
    ["osc52", "Terminal"],
    ["line height", "Terminal"],
    ["screen reader", "Terminal"],
    ["log folder", "Terminal"],
    ["reopen closed tab", "Shortcuts"],
    ["multi-exec", "Shortcuts"],
  ])("newer settings are searchable too: %j → %s", async (q, cat) => {
    render(SettingsDialog);
    await fireEvent.input(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: q } });
    await tick();
    const nav = screen.getByRole("tablist", { name: "Settings" });
    expect(within(nav).getAllByRole("tab").map((b) => b.textContent?.trim())).toContain(cat);
  });

  it.each([
    ["General", "Restore tabs", "restoreTabs"],
    ["General", "Restore previous terminal output", "restoreScrollback"],
    ["Connections", "Reconnect when dropped", "autoReconnect"],
    ["Terminal", "Blinking cursor", "cursorBlink"],
    ["Terminal", "Copy on select", "copyOnSelect"],
    ["Terminal", "Confirm multi-line paste", "confirmMultilinePaste"],
    ["Security & Vault", "Screen capture protection", "contentProtection"],
    ["Security & Vault", "Keep clipboard history", "clipboardHistory"],
  ] as const)("switch '%s' → '%s' shows the initial value and toggles it (%s)", async (cat, name, key) => {
    // Linux (jsdom) has no capture protection: its switch stays off there
    const platform = key === "contentProtection" ? vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32") : null;
    for (const start of [true, false]) {
      settings[key] = start;
      const { unmount } = render(SettingsDialog);
      if (cat !== "General") await openCat(cat);
      expect(sw(name).checked).toBe(start);
      await fireEvent.click(sw(name));
      expect(settings[key]).toBe(!start);
      expect(sw(name).checked).toBe(!start);
      unmount();
    }
    platform?.mockRestore();
  });

  it("desktop notifications link to keyword highlighting under Terminal and focus its switch", async () => {
    render(SettingsDialog);
    await openCat("Desktop notifications");
    await fireEvent.click(btn("Open keyword highlighting"));
    await tick();
    expect(document.activeElement).toBe(sw("Highlight keywords"));
  });

  it("the switch reflects external changes", async () => {
    render(SettingsDialog);
    await openCat("Terminal");
    settings.copyOnSelect = true;
    await tick();
    expect(sw("Copy on select").checked).toBe(true);
  });

  it("auto-check: shows off when unset (null); turning on sets true, off sets false", async () => {
    settings.checkUpdates = null;
    render(SettingsDialog);
    await openCat("About & Updates");
    const s = sw("Check for updates automatically");
    expect(s.checked).toBe(false);
    await fireEvent.click(s);
    expect(settings.checkUpdates).toBe(true);
    await fireEvent.click(s);
    expect(settings.checkUpdates).toBe(false);
  });

  it("auto-check: shows on when true", async () => {
    settings.checkUpdates = true;
    render(SettingsDialog);
    await openCat("About & Updates");
    expect(sw("Check for updates automatically").checked).toBe(true);
  });

  it("theme buttons show and change the selected theme", async () => {
    settings.theme = "light";
    render(SettingsDialog);
    const group = screen.getByRole("group", { name: "Theme" });
    const pressed = () =>
      within(group)
        .getAllByRole("button")
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent?.trim());
    expect(pressed()).toEqual(["Light"]);
    await fireEvent.click(within(group).getByRole("button", { name: "Dark" }));
    expect(settings.theme).toBe("dark");
    expect(pressed()).toEqual(["Dark"]);
    await fireEvent.click(within(group).getByRole("button", { name: "System" }));
    expect(settings.theme).toBe("system");
  });

  it("cursor style buttons show and change the selected style", async () => {
    settings.cursorStyle = "bar";
    render(SettingsDialog);
    await openCat("Terminal");
    const group = screen.getByRole("group", { name: "Cursor style" });
    expect(within(group).getByRole("button", { name: "Bar" }).getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(within(group).getByRole("button", { name: "Underline" }));
    expect(settings.cursorStyle).toBe("underline");
    expect(within(group).getByRole("button", { name: "Underline" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(group).getByRole("button", { name: "Bar" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("Terminal: sets the font family and color scheme", async () => {
    render(SettingsDialog);
    await openCat("Terminal");
    const ff = screen.getByLabelText("Font family") as HTMLInputElement;
    expect(ff.placeholder).toBe("Geist Mono (default)");
    await fireEvent.input(ff, { target: { value: "  JetBrains Mono  " } });
    expect(settings.fontFamily).toBe("JetBrains Mono");

    const scheme = screen.getByLabelText("Color scheme") as HTMLSelectElement;
    expect([...scheme.options].map((o) => o.value)).toEqual(TERMINAL_SCHEMES);
    await fireEvent.change(scheme, { target: { value: "nord" } });
    expect(settings.terminalScheme).toBe("nord");
  });

  it.each([
    ["Font size", "fontSize", "16", 16],
    ["Font size", "fontSize", "99", 36],
    ["Font size", "fontSize", "3", 10],
    ["Font size", "fontSize", "", 13],
    ["Scrollback", "scrollback", "5000", 5000],
    ["Scrollback", "scrollback", "999999", 100000],
    ["Scrollback", "scrollback", "1", 1000],
  ] as const)("%s field %j → %d (clamped and written back to the field)", async (label, key, input, expected) => {
    render(SettingsDialog);
    await openCat("Terminal");
    expect(num(label).value).toBe(String(initial[key]));
    await fireEvent.change(num(label), { target: { value: input } });
    expect(settings[key]).toBe(expected);
    expect(num(label).value).toBe(String(expected));
  });

  it("numeric fields save instantly on input (not lost if Esc is pressed right away)", async () => {
    render(SettingsDialog);
    await openCat("Terminal");
    await fireEvent.input(num("Font size"), { target: { value: "18" } });
    await fireEvent.keyDown(document.body, { key: "Escape" });
    await flush();
    expect(app.settingsOpen).toBe(false);
    expect(settings.fontSize).toBe(18);
  });

  it("a half-typed number below the minimum changes nothing until the field is left", async () => {
    settings.fontSize = 13;
    render(SettingsDialog);
    await openCat("Terminal");
    const el = num("Font size");
    await fireEvent.input(el, { target: { value: "1" } });
    expect([settings.fontSize, el.value]).toEqual([13, "1"]);
    await fireEvent.input(el, { target: { value: "16" } });
    expect(settings.fontSize).toBe(16);
    await fireEvent.input(el, { target: { value: "1" } });
    await fireEvent.change(el);
    expect([settings.fontSize, el.value]).toEqual([FONT_MIN, String(FONT_MIN)]);
  });

  it("the search opens the category with the best answer, and leaves a clicked one alone", async () => {
    render(SettingsDialog);
    const search = screen.getByRole("searchbox", { name: "Search settings" });
    const selected = () => screen.getByRole("tab", { selected: true }).textContent?.trim();
    await fireEvent.input(search, { target: { value: "Font size" } });
    await tick();
    expect(selected()).toBe("Terminal");
    await fireEvent.input(search, { target: { value: "terminal" } });
    await tick();
    await openCat("Desktop notifications");
    expect(selected()).toBe("Desktop notifications");
  });

  it("looks for the default shell again when it is not in the list", async () => {
    settings.defaultShell = "wsl:Ubuntu";
    const io = mockApi({ local_shells: () => [{ id: "wsl:Ubuntu", name: "Ubuntu", path: "wsl", args: [] }] });
    render(SettingsDialog);
    await openCat("Terminal");
    await flush();
    expect(io.argsOf("local_shells")).toHaveLength(1);
    expect((screen.getByLabelText("Default shell") as HTMLSelectElement).selectedOptions[0].textContent).toBe("Ubuntu");
    app.shells = [];
  });

  it("the X11 test says when the DISPLAY variable is what connections use", async () => {
    let env: string | null = ":0";
    mockApi({ test_x11_display: () => ({ display: "localhost:10.0", env }) });
    render(SettingsDialog);
    await openCat("Connections");
    await fireEvent.click(btn("Test X11 display"));
    await flush();
    expect(screen.getByText(/localhost:10\.0 is reachable.*DISPLAY is set to :0/)).toBeTruthy();
    env = null;
    await fireEvent.click(btn("Test X11 display"));
    await flush();
    expect(screen.queryByText(/DISPLAY is set to/)).toBeNull();
  });

  it("scrollback is not lowered while typing (each keystroke would trim open terminals' history)", async () => {
    render(SettingsDialog);
    await openCat("Terminal");
    const field = num("Scrollback");
    for (const value of ["5", "50", "500", "5000"]) {
      await fireEvent.input(field, { target: { value } });
      expect(settings.scrollback).toBe(10000);
    }
    await fireEvent.input(field, { target: { value: "50000" } });
    expect(settings.scrollback).toBe(50000);
    await fireEvent.input(field, { target: { value: "2000" } });
    expect(settings.scrollback).toBe(50000);
    await fireEvent.change(field, { target: { value: "2000" } });
    expect(settings.scrollback).toBe(2000);
  });

  it("the auto-lock select shows the setting and writes it as a number", async () => {
    settings.autoLockMinutes = 5;
    render(SettingsDialog);
    await openCat("Security & Vault");
    const sel = screen.getByLabelText("Lock automatically when idle") as HTMLSelectElement;
    expect(sel.value).toBe("5");
    await fireEvent.change(sel, { target: { value: "0" } });
    expect(settings.autoLockMinutes).toBe(0);
    expect(sel.selectedOptions[0].textContent).toBe("Never");
  });

  it("Transfers: parallel count and speed limits are clamped; the overwrite rule is selectable", async () => {
    render(SettingsDialog);
    await openCat("Files & Transfers");
    const par = num("Simultaneous transfers");
    await fireEvent.change(par, { target: { value: "25" } });
    expect(settings.transferParallel).toBe(10);
    expect(par.value).toBe("10");
    await fireEvent.change(num("Download limit (KiB/s)"), { target: { value: "512" } });
    await fireEvent.change(num("Upload limit (KiB/s)"), { target: { value: "-3" } });
    expect([settings.limitDownKBps, settings.limitUpKBps]).toEqual([512, 0]);
    const down = screen.getByLabelText("Downloads: if the target already exists") as HTMLSelectElement;
    const up = screen.getByLabelText("Uploads: if the target already exists") as HTMLSelectElement;
    expect([down.value, up.value]).toEqual(["ask", "ask"]);
    await fireEvent.change(down, { target: { value: "newer" } });
    await fireEvent.change(up, { target: { value: "size" } });
    expect([settings.overwriteDownload, settings.overwriteUpload]).toEqual(["newer", "size"]);
    expect([...up.options].map((o) => o.value)).toEqual(["ask", "overwrite", "newer", "size", "sizeOrNewer", "resume", "rename", "skip"]);
    expect(sw("Confirm before transferring").checked).toBe(true);
    await fireEvent.click(sw("Confirm before transferring"));
    expect(settings.confirmTransfer).toBe(false);
  });

  it("Files: 'Open remote files with' sits with the external editor and changes the setting", async () => {
    render(SettingsDialog);
    await openCat("Files & Transfers");
    const files = screen.getByRole("region", { name: "Files" });
    const sel = within(files).getByLabelText("Open remote files with") as HTMLSelectElement;
    expect(sel.value).toBe("internal");
    expect([...sel.options].map((o) => [o.value, o.textContent])).toEqual([
      ["internal", "Built-in editor"],
      ["external", "External editor"],
      ["ask", "Ask every time"],
    ]);
    expect(document.getElementById(sel.getAttribute("aria-describedby")!)?.textContent).toBe("Used for double-click and Enter.");
    await fireEvent.change(sel, { target: { value: "ask" } });
    expect(settings.remoteOpenWith).toBe("ask");
    await fireEvent.change(sel, { target: { value: "external" } });
    expect(settings.remoteOpenWith).toBe("external");
    settings.remoteOpenWith = "internal";
  });

  it("Terminal: the 'Right-click pastes' switch changes the setting", async () => {
    render(SettingsDialog);
    await openCat("Terminal");
    expect(sw("Right-click pastes").checked).toBe(false);
    await fireEvent.click(sw("Right-click pastes"));
    expect(settings.rightClickPaste).toBe(true);
  });

  it("external editor: the typed value is trimmed and saved; the Clear button empties the field", async () => {
    render(SettingsDialog);
    await openCat("Files & Transfers");
    const input = screen.getByLabelText("External editor") as HTMLInputElement;
    expect(screen.queryByRole("button", { name: "Clear external editor" })).toBeNull();
    await fireEvent.change(input, { target: { value: "  code --wait  " } });
    expect(settings.externalEditor).toBe("code --wait");
    expect(input.value).toBe("code --wait");
    await fireEvent.click(btn("Clear external editor"));
    expect(settings.externalEditor).toBe("");
    expect(input.value).toBe("");
  });

  it("external editor: Browse writes the chosen path; cancelling leaves it unchanged", async () => {
    settings.externalEditor = "vim";
    render(SettingsDialog);
    await openCat("Files & Transfers");
    const files = screen.getByRole("region", { name: "Files" });
    vi.mocked(openFile).mockResolvedValueOnce(null);
    await fireEvent.click(within(files).getByRole("button", { name: "Browse" }));
    await flush();
    expect(settings.externalEditor).toBe("vim");
    vi.mocked(openFile).mockResolvedValueOnce("/usr/bin/code");
    await fireEvent.click(within(files).getByRole("button", { name: "Browse" }));
    await flush();
    expect(settings.externalEditor).toBe("/usr/bin/code");
    expect((screen.getByLabelText("External editor") as HTMLInputElement).value).toBe("/usr/bin/code");
  });

  it("Terminal: automatic session logs show the resolved folder; Browse/Default change it; format and timestamps", async () => {
    const DEFAULT_DIR = "/home/u/.local/share/xaxa/logs/sessions";
    mockApi({ session_log_default_dir: () => DEFAULT_DIR });
    render(SettingsDialog);
    await openCat("Terminal");
    await flush();
    const logs = screen.getByRole("region", { name: "Automatic session logs" });
    expect(logs.getAttribute("aria-describedby")).toBe("st-logs-help");
    const folder = within(logs).getByRole("group", { name: "Log folder" });
    expect(within(folder).getByTitle(DEFAULT_DIR).textContent).toBe(DEFAULT_DIR);
    expect(within(folder).queryByRole("textbox")).toBeNull();
    expect(within(folder).queryByRole("button", { name: "Use the default log folder" })).toBeNull();

    const long = "/home/u/" + "deep/".repeat(20) + "audit-logs";
    vi.mocked(openFile).mockResolvedValueOnce(long);
    await fireEvent.click(within(folder).getByRole("button", { name: "Browse" }));
    await flush();
    expect(vi.mocked(openFile)).toHaveBeenCalledWith(expect.objectContaining({ directory: true }));
    expect(settings.autoLogDir).toBe(long);
    // A long path keeps its end visible; the full path is in the tooltip
    const shown = within(folder).getByTitle(long).textContent!;
    expect(shown.startsWith("…") && shown.endsWith("/audit-logs") && shown.length < long.length).toBe(true);
    await fireEvent.click(within(folder).getByRole("button", { name: "Use the default log folder" }));
    expect(settings.autoLogDir).toBe("");

    expect(screen.getByLabelText("Format").className).toContain("w-72");
    expect(sw("Timestamp each line").checked).toBe(true);
    await fireEvent.change(screen.getByLabelText("Format"), { target: { value: "raw" } });
    expect(settings.autoLogPlain).toBe(false);
    // Raw: shown off and disabled, the stored choice is kept for plain text
    expect(sw("Timestamp each line")).toMatchObject({ checked: false, disabled: true });
    expect(settings.autoLogTimestamps).toBe(true);
    await fireEvent.change(screen.getByLabelText("Format"), { target: { value: "plain" } });
    expect(sw("Timestamp each line")).toMatchObject({ checked: true, disabled: false });
  });

  it("start minimized needs the tray icon: off and disabled without Close to tray", async () => {
    mockApi({ "plugin:autostart|is_enabled": () => true });
    render(SettingsDialog);
    await flush();
    expect(sw("Start minimized to tray").disabled).toBe(false);
    await fireEvent.click(sw("Close to system tray"));
    expect(sw("Start minimized to tray").disabled).toBe(true);
  });

  it("an unavailable system tray is shown as off without changing the saved choice", async () => {
    const prev = platformState.trayAvailable;
    platformState.trayAvailable = false;
    settings.closeToTray = true;
    settings.startMinimized = true;
    mockApi({ "plugin:autostart|is_enabled": () => true });
    try {
      render(SettingsDialog);
      await flush();
      expect(sw("Close to system tray")).toMatchObject({ checked: false, disabled: true });
      expect(sw("Start minimized to tray")).toMatchObject({ checked: false, disabled: true });
      expect(settings).toMatchObject({ closeToTray: true, startMinimized: true });
      platformState.trayAvailable = true;
      await tick();
      expect(sw("Close to system tray")).toMatchObject({ checked: true, disabled: false });
      expect(sw("Start minimized to tray")).toMatchObject({ checked: true, disabled: false });
    } finally {
      platformState.trayAvailable = prev;
    }
  });

  it("IronRDP shows the GPU option disabled, and the idle action depends on the timeout", async () => {
    settings.desktopGpuVideo = true;
    settings.desktopIdleTimeoutMin = 0;
    mockApi({ rdp_embedded_engine: () => "IronRDP" });
    render(SettingsDialog);
    await openCat("Remote Desktop");
    await flush();
    expect(sw("GPU video decoding (experimental, FreeRDP)")).toMatchObject({ checked: false, disabled: true });
    expect(settings.desktopGpuVideo).toBe(true);
    expect(screen.getByLabelText("When idle")).toMatchObject({ disabled: true });
    await fireEvent.change(screen.getByLabelText("Idle timeout"), { target: { value: "5" } });
    expect(screen.getByLabelText("When idle")).toMatchObject({ disabled: false });
  });

  it("General: tray, start minimized and notification switches update the settings", async () => {
    mockApi({ "plugin:autostart|is_enabled": () => true });
    render(SettingsDialog);
    await flush();
    const keys = [
      ["Close to system tray", "closeToTray"],
      ["Start minimized to tray", "startMinimized"],
      ["Disconnection", "notifyDisconnect"],
      ["File transfer finished", "notifyTransfer"],
      ["Terminal bell and long commands", "notifyBell"],
    ] as const;
    for (const [name, key] of keys) {
      if (key === "startMinimized") { settings.closeToTray = true; await tick(); }
      if (key === "notifyDisconnect") await openCat("Desktop notifications");
      const before = settings[key];
      expect(sw(name).checked).toBe(before);
      await fireEvent.click(sw(name));
      expect(settings[key]).toBe(!before);
    }
  });

  it("launch on startup: the state comes from the plugin; an enable error is reported and the switch reverts", async () => {
    let enabled = true;
    const ipc = mockApi({
      "plugin:autostart|is_enabled": () => enabled,
      "plugin:autostart|disable": () => {
        enabled = false;
        return null;
      },
      "plugin:autostart|enable": () => {
        throw "permission denied";
      },
    });
    render(SettingsDialog);
    await flush();
    const s = sw("Launch on system startup");
    expect(s.checked).toBe(true);

    await fireEvent.click(s);
    await flush();
    expect(ipc.called("plugin:autostart|disable")).toBe(true);
    expect(s.checked).toBe(false);

    await fireEvent.click(s);
    await flush();
    expect(toasts.map((t) => t.message)).toEqual(["permission denied"]);
    expect(s.checked).toBe(false);
    expect(s.disabled).toBe(false);
  });

  it("Terminal: writes OSC 52, bell style and screen reader settings", async () => {
    render(SettingsDialog);
    await openCat("Terminal");
    await fireEvent.change(screen.getByLabelText("OSC 52 clipboard (tmux / vim)"), { target: { value: "write" } });
    expect(settings.osc52Clipboard).toBe("write");
    await fireEvent.change(screen.getByRole("combobox", { name: "Terminal bell" }), { target: { value: "none" } });
    expect(settings.bellStyle).toBe("none");
    const sr = settings.screenReaderMode;
    await fireEvent.click(sw("Screen reader mode"));
    expect(settings.screenReaderMode).toBe(!sr);
  });

  it("the Sessions group contains the session switches", () => {
    render(SettingsDialog);
    const group = screen.getByRole("region", { name: "Sessions" });
    expect(within(group).getAllByRole("switch").map((s) => s.getAttribute("aria-describedby"))).toEqual([
      "st-restoreTabs-help",
      "st-restoreScrollback-help",
      "st-confirmCloseTab-help",
    ]);
    expect(within(group).getByRole("switch", { name: "Restore tabs" })).toBeTruthy();
    expect(within(group).getByText(/Passwords are not\./)).toBeTruthy();
  });

  it("never dims the help text of a disabled setting: it says how to enable it", async () => {
    settings.restoreTabs = false;
    settings.closeToTray = false;
    settings.desktopIdleTimeoutMin = 0;
    settings.checkUpdates = false;
    render(SettingsDialog);
    let disabled = 0;
    for (const cat of ["General", "Terminal", "Remote Desktop", "About & Updates"]) {
      await openCat(cat);
      for (const el of document.querySelectorAll<HTMLElement>("#st-panel :disabled[aria-describedby]")) {
        disabled++;
        const help = document.getElementById(el.getAttribute("aria-describedby")!.split(" ")[0])!;
        expect(help.closest("[class*=opacity-]"), help.id).toBeNull();
      }
    }
    expect(disabled).toBeGreaterThanOrEqual(4);
  });

  it("lists shortcuts in groups", async () => {
    render(SettingsDialog);
    await openCat("Shortcuts");
    const keys = screen.getByRole("region", { name: "Shortcuts" });
    const rows = [...keys.querySelectorAll("dt")].map((dt) => [
      dt.textContent?.replace(/\s+/g, " ").trim(),
      dt.nextElementSibling?.textContent?.trim(),
    ]);
    expect(rows).toEqual(
      expect.arrayContaining([
        ["Ctrl+Shift+C / Ctrl+Shift+V", "Copy / paste (or right-click)"],
        ["Ctrl+Shift+F", "Search in terminal"],
        ["Ctrl+Wheel", "Zoom in / out / reset font size"],
        ["Ctrl+1..9 / Ctrl+Alt+1..9", "Switch to tab 1–9"],
        ["Ctrl+K", "Quick connect / command palette"],
        ["Ctrl+S", "Save file"],
      ]),
    );
    // App shortcuts are in an editable list: name + current keys
    expect(screen.getByRole("button", { name: "New local terminal tab Ctrl+Shift+T" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Lock vault Ctrl+Shift+L" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Increase font size Ctrl+=" })).toBeTruthy();
  });

  it("shows shortcuts with ⌘/⌥/⇧ on macOS", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      render(SettingsDialog);
      await openCat("Shortcuts");
      const keys = screen.getByRole("region", { name: "Shortcuts" });
      const dts = [...keys.querySelectorAll("dt")].map((dt) => dt.textContent?.replace(/\s+/g, " ").trim());
      expect(dts).toEqual(expect.arrayContaining(["⌘C / ⌘V / ⌘⇧C / ⌘⇧V", "⌘F / ⌘⇧F", "⌘Wheel", "⌘Click", "⌘1..9 / ⌘⌥1..9", "⌘K"]));
      expect(screen.getByRole("button", { name: "New local terminal tab ⌘⇧T" })).toBeTruthy();
    } finally {
      platform.mockRestore();
    }
  });

  it("records a shortcut; warns on conflicts, Esc cancels, reset restores the default", async () => {
    settings.shortcuts = {};
    render(SettingsDialog);
    await openCat("Shortcuts");
    const rec = screen.getByRole("button", { name: "New local terminal tab Ctrl+Shift+T" });
    await fireEvent.click(rec);
    expect(rec.textContent?.trim()).toBe("Press keys…");
    // WebKit on macOS does not focus a clicked button by itself
    expect(document.activeElement).toBe(rec);
    // Keys that belong to an IME composition are not recorded
    await fireEvent.keyDown(rec, { key: "Enter", code: "Enter", isComposing: true });
    await fireEvent.keyDown(rec, { key: "N", code: "KeyN", ctrlKey: true, shiftKey: true, isComposing: true });
    await fireEvent.keyDown(rec, { key: "Escape", code: "Escape", isComposing: true });
    expect(settings.shortcuts).toEqual({});
    expect(rec.textContent?.trim()).toBe("Press keys…");
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();
    // Only a modifier, or a key without Ctrl: keep waiting
    await fireEvent.keyDown(rec, { key: "Control", code: "ControlLeft", ctrlKey: true });
    await fireEvent.keyDown(rec, { key: "n", code: "KeyN" });
    expect(settings.shortcuts).toEqual({});
    // A key assigned to another action is rejected
    await fireEvent.keyDown(rec, { key: "L", code: "KeyL", ctrlKey: true, shiftKey: true });
    expect(screen.getByRole("alert").textContent).toContain("Ctrl+Shift+L is already used: Lock vault");
    // A built-in shortcut is rejected too
    await fireEvent.keyDown(rec, { key: "k", code: "KeyK", ctrlKey: true });
    expect(screen.getByRole("alert").textContent).toContain("built-in shortcut");
    expect(settings.shortcuts).toEqual({});
    await fireEvent.keyDown(rec, { key: "N", code: "KeyN", ctrlKey: true, shiftKey: true });
    expect(settings.shortcuts).toEqual({ newTab: "Ctrl+Shift+N" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(rec.textContent?.trim()).toBe("Ctrl+Shift+N");

    // Esc stops recording; the binding is unchanged
    await fireEvent.click(rec);
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    rec.dispatchEvent(esc);
    await tick();
    expect(esc.defaultPrevented).toBe(true);
    expect(rec.textContent?.trim()).toBe("Ctrl+Shift+N");

    await fireEvent.click(screen.getByRole("button", { name: "Reset to default: New local terminal tab" }));
    expect(settings.shortcuts).toEqual({});
    expect(rec.textContent?.trim()).toBe("Ctrl+Shift+T");
    // An Alt+letter is a shell key too (readline): saved, with a warning; turned-off defaults show "Off"
    await fireEvent.click(rec);
    await fireEvent.keyDown(rec, { key: "b", code: "KeyB", altKey: true });
    expect(settings.shortcuts).toEqual({ newTab: "Alt+B" });
    expect(screen.getByRole("status").textContent).toContain("Alt+B");
    await fireEvent.click(rec);
    expect(screen.queryByRole("status")).toBeNull();
    await fireEvent.keyDown(rec, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Toggle multi-exec Off" })).toBeTruthy();
    settings.shortcuts = {};
  });

  it("resetting one shortcut does not take keys another action uses now", async () => {
    settings.shortcuts = { newTab: "Ctrl+Shift+J", splitPane: "Ctrl+Shift+T" };
    render(SettingsDialog);
    await openCat("Shortcuts");
    const reset = screen.getByRole("button", { name: "Reset to default: New local terminal tab" });
    await fireEvent.click(reset);
    expect(settings.shortcuts.newTab).toBe("Ctrl+Shift+J");
    expect(screen.getByRole("alert").textContent).toContain("Ctrl+Shift+T is already used");
    delete settings.shortcuts.splitPane;
    await fireEvent.click(reset);
    expect(settings.shortcuts).toEqual({});
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("the pinned project keys (Alt+1..9) cannot be taken by another action", async () => {
    settings.shortcuts = {};
    render(SettingsDialog);
    await openCat("Shortcuts");
    const rec = screen.getByRole("button", { name: "New local terminal tab Ctrl+Shift+T" });
    await fireEvent.click(rec);
    await fireEvent.keyDown(rec, { key: "3", code: "Digit3", altKey: true });
    expect(settings.shortcuts).toEqual({});
    expect(screen.getByRole("alert").textContent).toContain("Alt+3 is already used: built-in shortcut");
  });

  it("every label on screen is found by the settings search", async () => {
    settings.highlightRules = [{ id: "r1", pattern: "error", regex: false, caseSensitive: false, wholeWord: true, color: "red", enabled: true, notify: false, slow: false }];
    render(SettingsDialog);
    await flush();
    const missed: string[] = [];
    for (const tab of screen.getAllByRole("tab").map((x) => x.textContent!.trim())) {
      await openCat(tab);
      const labels = [...screen.getByRole("tabpanel").querySelectorAll<HTMLElement>("label, .label, h3, h4, [data-search]")]
        .map((el) => (el.dataset.search ?? el.textContent ?? "").trim())
        .filter(Boolean);
      const search = screen.getByRole("searchbox", { name: "Search settings" });
      for (const label of new Set(labels)) {
        await fireEvent.input(search, { target: { value: label } });
        if (!screen.queryByRole("tab", { name: tab })) missed.push(`${tab}: ${label}`);
      }
      await fireEvent.input(search, { target: { value: "" } });
    }
    expect(missed).toEqual([]);
  });

  it("search focuses the right control for a shell synonym and for a modified setting", async () => {
    settings.fontSize = 21;
    render(SettingsDialog);
    const search = screen.getByRole("searchbox", { name: "Search settings" });
    await fireEvent.input(search, { target: { value: "powershell" } });
    await flush();
    await fireEvent.keyDown(search, { key: "Enter" });
    expect(document.activeElement).toBe(screen.getByLabelText("Default shell"));
    await fireEvent.input(search, { target: { value: "font size" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Modified settings only" }));
    await flush();
    await fireEvent.keyDown(search, { key: "Enter" });
    expect(document.activeElement).toBe(btn("Font size"));
    await fireEvent.click(btn("Font size"));
    await flush();
    expect(document.activeElement).toBe(screen.getByLabelText("Font size"));
  });

  it("the Ctrl+C and Ctrl+V setting does not override an existing custom shortcut", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
    try {
      settings.ctrlCopyPaste = false;
      settings.shortcuts = { newTab: "Ctrl+C" };
      render(SettingsDialog);
      await openCat("Terminal");
      const control = sw("Copy and paste with Ctrl+C / Ctrl+V");
      await fireEvent.click(control);
      expect(control.checked).toBe(false);
      expect(settings.ctrlCopyPaste).toBe(false);
      expect(settings.shortcuts.newTab).toBe("Ctrl+C");
      expect(toasts.at(-1)?.message).toContain("Ctrl+C is already used");
    } finally { platform.mockRestore(); }
  });

  it("settings search finds a Turkish label that starts with a dotted capital İ", async () => {
    settings.language = "tr";
    await loadLocale("tr");
    render(SettingsDialog);
    await tick();
    await fireEvent.input(screen.getByRole("searchbox"), { target: { value: "imleç" } });
    expect(screen.getAllByRole("tab").map((x) => x.textContent?.trim())).toEqual(["Terminal"]);
    expect(document.querySelector(".search-hit")).toBeTruthy();
  });

  it("the backup section says which settings an import leaves alone", async () => {
    render(SettingsDialog);
    await openCat("Backup & Restore");
    expect(screen.getByText(/An import keeps this computer's programs, folders/)).toBeTruthy();
  });

  it("Reset all clears the custom shortcuts with an Undo that brings them back", async () => {
    settings.shortcuts = { newTab: "Ctrl+Shift+N", lock: "" };
    toasts.splice(0);
    render(SettingsDialog);
    await openCat("Shortcuts");
    await fireEvent.click(screen.getByRole("button", { name: "Reset all" }));
    expect(settings.shortcuts).toEqual({});
    const undo = toasts.find((x) => x.message === "All shortcuts were reset to their defaults.");
    expect(undo?.action?.label).toBe("Undo");
    undo!.action!.run();
    expect(settings.shortcuts).toEqual({ newTab: "Ctrl+Shift+N", lock: "" });
    settings.shortcuts = {};
    toasts.splice(0);
  });

  it("Undo of Reset all leaves shortcuts that were set meanwhile alone", async () => {
    settings.shortcuts = { newTab: "Ctrl+Shift+N", lock: "", closeTab: "Ctrl+Alt+Shift+U" };
    toasts.splice(0);
    render(SettingsDialog);
    await openCat("Shortcuts");
    await fireEvent.click(screen.getByRole("button", { name: "Reset all" }));
    settings.shortcuts.newTab = "Ctrl+Alt+Shift+U";
    toasts.at(-1)!.action!.run();
    expect(settings.shortcuts).toEqual({ newTab: "Ctrl+Alt+Shift+U", lock: "" });
    settings.shortcuts = {};
    toasts.splice(0);
  });

  it("nothing opens on top of the lock screen when the vault locks during a file picker or an update check", async () => {
    app.vault = "unlocked";
    settings.checkUpdates = true;
    mockApi({ fs_read_text: () => '{"settings": {"fontSize": 21}}' });
    let picked!: (p: string) => void;
    vi.mocked(openFile).mockReturnValueOnce(new Promise<string>((r) => (picked = r)) as never);
    let found!: (u: Update) => void;
    vi.mocked(check).mockReturnValueOnce(new Promise<Update>((r) => (found = r)));
    render(SettingsDialog);
    await openCat("About & Updates");
    await fireEvent.click(btn("Check now"));
    await openCat("Backup & Restore");
    await fireEvent.click(btn("Import settings"));
    app.vault = "locked";
    picked("/home/u/xaxa-settings.json");
    found({ version: "99.0.0", currentVersion: "1.0.0" } as Update);
    await flush();
    expect(screen.queryByRole("dialog", { name: "Import settings" })).toBeNull();
    expect(updates.dialogOpen).toBe(false);
    app.vault = "unlocked";
  });

  it("categories are tabs: one tab stop, arrows/Home/End move and open, the panel is labelled by the tab", async () => {
    render(SettingsDialog);
    const tabs = within(screen.getByRole("tablist", { name: "Settings" })).getAllByRole("tab");
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, ...tabs.slice(1).map(() => -1)]);
    expect(tabs).toHaveLength(10);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    tabs[0].focus();
    await fireEvent.keyDown(tabs[0], { key: "ArrowDown" });
    await tick();
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel", { name: "Terminal" })).toBeTruthy();
    await fireEvent.keyDown(tabs[1], { key: "End" });
    await tick();
    expect(document.activeElement).toBe(tabs.at(-1)!);
    await fireEvent.keyDown(tabs.at(-1)!, { key: "ArrowDown" });
    await tick();
    expect(document.activeElement).toBe(tabs[0]);
    await fireEvent.keyDown(tabs[0], { key: "ArrowUp" });
    await tick();
    expect(document.activeElement).toBe(tabs.at(-1)!);
    await fireEvent.keyDown(tabs.at(-1)!, { key: "Home" });
    await tick();
    expect(document.activeElement).toBe(tabs[0]);
    await fireEvent.keyDown(tabs[0], { key: "Enter" });
    expect(screen.getByRole("tabpanel").contains(document.activeElement)).toBe(true);
  });

  it("in a narrow window the tabs are horizontal and follow Left/Right", async () => {
    let cb: ResizeObserverCallback | undefined;
    vi.stubGlobal("ResizeObserver", class {
      constructor(c: ResizeObserverCallback) { cb = c; }
      observe(el: Element) { Object.defineProperty(el, "clientWidth", { configurable: true, get: () => 400 }); cb?.([], this as unknown as ResizeObserver); }
      unobserve() {}
      disconnect() {}
    });
    try {
      render(SettingsDialog);
      app.settingsOpen = true;
      await flush();
      const list = screen.getByRole("tablist", { name: "Settings" });
      expect(list.getAttribute("aria-orientation")).toBe("horizontal");
      const tabs = within(list).getAllByRole("tab");
      tabs[0].focus();
      await fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
      await tick();
      expect(document.activeElement).toBe(tabs[1]);
      await fireEvent.keyDown(tabs[1], { key: "ArrowLeft" });
      await tick();
      expect(document.activeElement).toBe(tabs[0]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("search highlights the matching setting and Enter moves focus to it", async () => {
    render(SettingsDialog);
    const search = screen.getByRole("searchbox", { name: "Search settings" });
    await fireEvent.input(search, { target: { value: "line height" } });
    await flush();
    const hits = document.querySelectorAll(".search-hit");
    expect(hits).toHaveLength(1);
    const field = screen.getByLabelText("Line height");
    expect(hits[0].contains(field)).toBe(true);
    search.focus();
    await fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    expect(document.activeElement).toBe(search);
    await fireEvent.keyDown(search, { key: "Enter" });
    expect(document.activeElement).toBe(field);
    await fireEvent.input(search, { target: { value: "" } });
    await flush();
    expect(document.querySelectorAll(".search-hit")).toHaveLength(0);
  });

  it.each([
    ["keychain", "Security & Vault"],
    ["remember on this device", "Security & Vault"],
    ["vault folder", "Security & Vault"],
    ["clipboard history", "Security & Vault"],
    ["confirm before closing", "General"],
    ["download updates", "About & Updates"],
    ["transfer finished", "Desktop notifications"],
    ["export settings", "Backup & Restore"],
  ])("settings without a search label before are found: %j → %s", async (q, cat) => {
    render(SettingsDialog);
    await fireEvent.input(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: q } });
    await tick();
    const nav = screen.getByRole("tablist", { name: "Settings" });
    expect(within(nav).getAllByRole("tab").map((b) => b.textContent?.trim())).toContain(cat);
  });

  it("line height saves while typing, is clamped on change and has its range as help", async () => {
    render(SettingsDialog);
    await openCat("Terminal");
    const field = num("Line height");
    expect(field.getAttribute("aria-describedby")).toBe("st-line-height-help");
    expect(document.getElementById("st-line-height-help")?.textContent).toBe("1.0–2.0 × the font size");
    await fireEvent.input(field, { target: { value: "1.5" } });
    expect(settings.lineHeight).toBe(1.5);
    await fireEvent.change(field, { target: { value: "7" } });
    expect(settings.lineHeight).toBe(2);
    expect(field.value).toBe("2");
  });

  it("exports settings to a JSON file and imports them back", async () => {
    const { save } = await import("@tauri-apps/plugin-dialog");
    let written = "";
    const api = mockApi({
      fs_write_text: (a) => {
        written = a.content as string;
      },
      fs_read_text: () => written,
    });
    settings.fontSize = 21;
    vi.mocked(save).mockResolvedValueOnce("/home/u/xaxa-settings.json");
    render(SettingsDialog);
    await openCat("Backup & Restore");
    await fireEvent.click(btn("Export settings"));
    await flush();
    expect(api.argsOf("fs_write_text")[0].path).toBe("/home/u/xaxa-settings.json");
    expect(JSON.parse(written).settings.fontSize).toBe(21);
    expect(toasts.at(-1)?.message).toBe("Settings exported");

    settings.fontSize = 13;
    vi.mocked(openFile).mockResolvedValueOnce("/home/u/xaxa-settings.json");
    await fireEvent.click(btn("Import settings"));
    await flush();
    expect(settings.fontSize).toBe(13);
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Import settings" })).getByRole("button", { name: "Save" }));
    await flush();
    expect(settings.fontSize).toBe(21);
    expect(toasts.at(-1)?.message).toBe("Settings imported");

    written = '{"hosts": []}';
    vi.mocked(openFile).mockResolvedValueOnce("/home/u/other.json");
    await fireEvent.click(btn("Import settings"));
    await flush();
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "This file is not an XAXA settings export." });
  });

  it("reset to defaults asks first; Cancel keeps the settings", async () => {
    settings.fontSize = 22;
    render(SettingsDialog);
    await openCat("Backup & Restore");
    await fireEvent.click(btn("Reset to defaults"));
    await tick();
    const dlg = screen.getByRole("dialog", { name: "Reset to defaults" });
    expect(document.getElementById(dlg.getAttribute("aria-describedby") ?? "")?.textContent).toContain("Every setting, including shortcuts");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    await tick();
    expect(settings.fontSize).toBe(22);
    await fireEvent.click(btn("Reset to defaults"));
    await tick();
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Reset to defaults" })).getByRole("button", { name: "Reset to defaults" }));
    await tick();
    expect(settings.fontSize).toBe(13);
    expect(toasts.at(-1)?.message).toBe("Settings reset to defaults");
  });

  it("modified-only shows changed preferences and supports individual and category reset", async () => {
    settings.fontSize = 21;
    settings.scrollback = 20000;
    render(SettingsDialog);
    await fireEvent.click(screen.getByRole("checkbox", { name: "Modified settings only" }));
    await openCat("Terminal");
    const fontRow = btn("Font size").closest("li")!;
    expect(fontRow.textContent).toContain("21");
    expect(fontRow.textContent).toContain("13");
    await fireEvent.click(btn("Reset to default: Font size"));
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Reset to defaults" })).getByRole("button", { name: "Reset to defaults" }));
    await flush();
    expect(settings.fontSize).toBe(13);
    expect(settings.scrollback).toBe(20000);
    await fireEvent.click(btn("Reset category"));
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Reset to defaults" })).getByRole("button", { name: "Reset to defaults" }));
    await flush();
    expect(settings.scrollback).toBe(10000);
  });

  it("a field is not rewritten under the user's fingers", async () => {
    Object.assign(settings, { lineHeight: 1.2, fontFamily: "Fira Code", externalEditor: "code -w" });
    render(SettingsDialog);
    await openCat("Terminal");
    const edit = async (field: HTMLInputElement, value: string) => {
      if (document.activeElement !== field) field.focus();
      await fireEvent.input(field, { target: { value } });
      return field.value;
    };
    const line = num("Line height");
    // The first digit of a value and a value with more digits than are kept
    expect(await edit(line, "1.75")).toBe("1.75");
    expect(settings.lineHeight).toBe(1.8);
    expect(await edit(line, "15")).toBe("15");
    expect(await edit(line, "0")).toBe("0");
    expect(settings.lineHeight).toBe(1.8);
    await fireEvent.change(line);
    expect(line.value).toBe("1");
    line.blur();
    // The space belongs to the word that follows
    expect(await edit(num("Font family"), "Fira ")).toBe("Fira ");
    expect(settings.fontFamily).toBe("Fira");
    await openCat("Files & Transfers");
    expect(await edit(num("External editor"), "code ")).toBe("code ");
    expect(settings.externalEditor).toBe("code");
  });

  it("the changed settings are shown like in their fields", async () => {
    app.shells = [{ id: "zsh", name: "Z shell" }] as typeof app.shells;
    try {
      expect(formatSettingValue("osc52Clipboard", "write")).toBe("Write only (copy from remote)");
      expect(formatSettingValue("autoLogPlain", true)).not.toBe(formatSettingValue("autoLogTimestamps", true));
      expect(formatSettingValue("defaultShell", "zsh")).toBe("Z shell");
      expect(formatSettingValue("defaultShell", "gone")).toBe("Not found: gone");
      expect(formatSettingValue("defaultShell", "")).toBe("System default");
    } finally {
      app.shells = [];
    }
  });

  it("reset all also disables native autostart", async () => {
    let enabled = true;
    const io = mockApi({ "plugin:autostart|is_enabled": () => enabled, "plugin:autostart|disable": () => { enabled = false; } });
    render(SettingsDialog);
    await openCat("Backup & Restore");
    await fireEvent.click(btn("Reset to defaults"));
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Reset to defaults" })).getByRole("button", { name: "Reset to defaults" }));
    await flush();
    expect(io.called("plugin:autostart|disable")).toBe(true);
    expect(enabled).toBe(false);
  });

  it("shortcut conflict offers Replace to move an editable binding in one click", async () => {
    render(SettingsDialog);
    await openCat("Shortcuts");
    const lockBtn = document.getElementById("scb-lock") as HTMLButtonElement;
    await fireEvent.click(lockBtn);
    await fireEvent.keyDown(lockBtn, { key: "T", code: "KeyT", ctrlKey: true, shiftKey: true });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("New local terminal tab");
    await fireEvent.click(within(alert).getByRole("button", { name: "Replace" }));
    expect(settings.shortcuts.lock).toBe("Ctrl+Shift+T");
    expect(settings.shortcuts.newTab).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Security: turning clipboard history off deletes nothing; Clear clipboard history asks first, pinned only when ticked", async () => {
    const io = mockApi({ clipboard_edit: () => [] });
    render(SettingsDialog);
    await openCat("Security & Vault");
    await fireEvent.click(sw("Keep clipboard history"));
    expect(settings.clipboardHistory).toBe(false);
    expect(io.called("clipboard_edit")).toBe(false);
    await fireEvent.click(btn("Clear clipboard history…"));
    await tick();
    const dlg = screen.getByRole("dialog", { name: "Clear clipboard history" });
    await fireEvent.click(within(dlg).getByRole("checkbox", { name: "Also delete pinned entries" }));
    await fireEvent.click(within(dlg).getByRole("button", { name: "Clear" }));
    await flush();
    expect(io.argsOf("clipboard_edit")).toEqual([{ edit: { clear: true, clearPinned: true } }]);
    expect(toasts.map((t) => t.message)).toContain("Clipboard history cleared");
  });

  it("Files: keep file versions switch; Clear versions shows count and size, asks first, then deletes", async () => {
    let list = [
      { id: "1", beforeBytes: 1024 * 1024, afterBytes: 512 * 1024 },
      { id: "2", beforeBytes: 0, afterBytes: 512 * 1024 },
    ];
    const io = mockApi({
      versions_list: () => list,
      versions_clear: () => {
        list = [];
      },
    });
    render(SettingsDialog);
    await openCat("Files & Transfers");
    await flush();
    expect(sw("Keep file versions").checked).toBe(true);
    await fireEvent.click(sw("Keep file versions"));
    expect(settings.keepFileVersions).toBe(false);
    // Turning it off deletes nothing
    expect(io.called("versions_clear")).toBe(false);
    await fireEvent.click(sw("Keep file versions"));
    expect(settings.keepFileVersions).toBe(true);

    expect(document.getElementById("st-versions-stats")?.textContent).toBe("2 versions, 2.0 MiB");
    const clear = btn("Clear versions…");
    expect(clear.getAttribute("aria-describedby")).toBe("st-versions-stats");
    await fireEvent.click(clear);
    await tick();
    let dlg = screen.getByRole("dialog", { name: "Clear file versions" });
    expect(document.getElementById(dlg.getAttribute("aria-describedby") ?? "")?.textContent).toContain("2 versions, 2.0 MiB");
    // Focus starts on Cancel; Cancel deletes nothing
    expect(within(dlg).getByRole("button", { name: "Cancel" }).hasAttribute("autofocus")).toBe(true);
    await fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    await tick();
    expect(io.called("versions_clear")).toBe(false);

    await fireEvent.click(btn("Clear versions…"));
    await tick();
    dlg = screen.getByRole("dialog", { name: "Clear file versions" });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Clear" }));
    await flush();
    expect(io.argsOf("versions_clear")).toHaveLength(1);
    expect(toasts.at(-1)).toMatchObject({ kind: "success", message: "File versions cleared" });
    expect(document.getElementById("st-versions-stats")?.textContent).toBe("No versions kept");
    // Files sealed with an earlier password are not counted, but clearing removes them too
    expect(btn("Clear versions…").disabled).toBe(false);
  });

  it("Files: clearing versions also takes Restore off the history entries that pointed to them", async () => {
    mockApi({ versions_list: () => [{ id: "v1", beforeBytes: 10, afterBytes: 0 }], versions_clear: () => {} });
    history.versions = { v1: { id: "v1" } as FileVersionMeta };
    const edit = { id: "e1", at: 1, type: "file.edit" as const, label: "a.conf", restore: { kind: "fileVersion" as const, versionId: "v1" } };
    expect(canRestore(edit, [edit])).toBe(true);
    render(SettingsDialog);
    await openCat("Files & Transfers");
    await flush();
    await fireEvent.click(btn("Clear versions…"));
    await tick();
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Clear file versions" })).getByRole("button", { name: "Clear" }));
    await flush();
    expect(canRestore(edit, [edit])).toBe(false);
  });

  it("Files: a failed clear shows the error and keeps the count", async () => {
    mockApi({
      versions_list: () => [{ id: "1", beforeBytes: 10, afterBytes: 0 }],
      versions_clear: () => Promise.reject("err.vault.locked"),
    });
    render(SettingsDialog);
    await openCat("Files & Transfers");
    await flush();
    expect(document.getElementById("st-versions-stats")?.textContent).toBe("1 version, 10 B");
    await fireEvent.click(btn("Clear versions…"));
    await tick();
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Clear file versions" })).getByRole("button", { name: "Clear" }));
    await flush();
    expect(toasts.at(-1)?.kind).toBe("error");
    expect(document.getElementById("st-versions-stats")?.textContent).toBe("1 version, 10 B");
  });

  it("accessibility: controls in every category have names", async () => {
    render(SettingsDialog);
    for (const cat of ["General", "Terminal", "Connections", "Remote Desktop", "Files & Transfers", "Security & Vault", "Desktop notifications", "Shortcuts", "Backup & Restore", "About & Updates"]) {
      await openCat(cat);
      expectAccessibleNames(document.body);
    }
  });

  it("save status indicator shows saving/saved/error/corrupt states and Retry save recovers", async () => {
    const prevStatus = settingsSave.status;
    try {
      settingsSave.status = "saving";
      render(SettingsDialog);
      expect(screen.getByText("Saving settings…")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Retry save" })).toBeNull();

      settingsSave.status = "saved";
      await tick();
      expect(screen.getByText("Settings saved")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Retry save" })).toBeNull();

      settingsSave.status = "error";
      await tick();
      expect(screen.getByText("Could not save settings. Changes may be lost on restart.")).toBeTruthy();
      await fireEvent.click(btn("Retry save"));
      await flush();
      expect(settingsSave.status).toBe("saved");
      expect(screen.queryByRole("button", { name: "Retry save" })).toBeNull();

      localStorage.setItem("xaxa.settings", "{bad-json");
      settingsSave.status = "corrupt";
      await tick();
      expect(screen.getByText("Settings record is damaged. Retry saves a recovery copy before writing.")).toBeTruthy();
      await fireEvent.click(btn("Retry save"));
      await flush();
      expect(settingsSave.status).toBe("saved");
      expect(localStorage.getItem("xaxa.settings.corrupt")).toBe("{bad-json");
    } finally {
      settingsSave.status = prevStatus;
      localStorage.removeItem("xaxa.settings.corrupt");
    }
  });

  it.each([
    ["reopen closed tab", "Reopen closed tab Ctrl+Shift+Y"],
    ["multi-exec", "Toggle multi-exec Off"],
  ])("searching editable shortcut %j highlights its row and Enter focuses its button", async (query, buttonName) => {
    settings.shortcuts = {};
    render(SettingsDialog);
    const search = screen.getByRole("searchbox", { name: "Search settings" });
    await fireEvent.input(search, { target: { value: query } });
    await flush();
    const hits = document.querySelectorAll("li.search-hit");
    expect(hits).toHaveLength(1);
    const button = screen.getByRole("button", { name: buttonName });
    expect(hits[0].contains(button)).toBe(true);
    await fireEvent.keyDown(search, { key: "Enter" });
    expect(document.activeElement).toBe(button);
  });

  it("SettingsImportDialog formats macOptionSide, autoLockMinutes, desktopIdleTimeoutMin, desktopScrollSpeed and language", () => {
    render(SettingsImportDialog, {
      props: {
        preview: {
          sensitive: false,
          changes: [
            { key: "macOptionSide", before: "both", after: "left", sensitive: false },
            { key: "autoLockMinutes", before: 0, after: 15, sensitive: false },
            { key: "desktopIdleTimeoutMin", before: 0, after: 10, sensitive: false },
            { key: "desktopScrollSpeed", before: 1, after: 1.5, sensitive: false },
            { key: "language", before: "system", after: "tr", sensitive: false },
            { key: "checkUpdates", before: null, after: true, sensitive: false },
          ],
          apply: () => true,
        },
      },
    });
    const dialog = screen.getByRole("dialog", { name: "Import settings" });
    const text = dialog.textContent ?? "";
    expect(text).toContain("Both Option keys");
    expect(text).toContain("Left Option");
    expect(text).toContain("Never");
    expect(text).toContain("15 minutes");
    expect(text).toContain("Off");
    expect(text).toContain("10 min");
    expect(text).toContain("1×");
    expect(text).toContain("1.5×");
    expect(text).toContain("System (English)");
    expect(text).toContain("Türkçe");
    expect(text).not.toContain("null");
  });
});

describe("SettingsDialog — updates", () => {
  it("shows the current version", async () => {
    render(SettingsDialog);
    await openCat("About & Updates");
    expect(status().textContent).toBe(`Current version: v${version}`);
  });

  it("up to date: shows the result text, does not open the update dialog", async () => {
    vi.mocked(check).mockResolvedValueOnce(null);
    render(SettingsDialog);
    await openCat("About & Updates");
    await fireEvent.click(btn("Check now"));
    await flush();
    expect(check).toHaveBeenCalledWith({ timeout: 30_000 });
    expect(status().textContent).toContain("You are using the latest version.");
    expect(updates.dialogOpen).toBe(false);
  });

  it("new version: shows the version text and opens the update dialog", async () => {
    vi.mocked(check).mockResolvedValueOnce({ version: "9.9.9" } as Update);
    render(SettingsDialog);
    await openCat("About & Updates");
    await fireEvent.click(btn("Check now"));
    await flush();
    expect(status().textContent).toContain("New version available: v9.9.9");
    expect(updates.dialogOpen).toBe(true);
  });

  it("update awaiting restart: a newer release is not shown as the available one", async () => {
    updates.available = { version: "9.9.9" } as Update;
    updates.phase = "installed";
    vi.mocked(check).mockResolvedValueOnce({ version: "10.0.0" } as Update);
    render(SettingsDialog);
    await openCat("About & Updates");
    await fireEvent.click(btn("Check now"));
    await flush();
    expect(status().textContent).toContain(
      "Update installed. Restart to apply it. A newer version (v10.0.0) is also available; it will be offered after the restart.",
    );
    expect(status().textContent).not.toContain("New version available");
  });

  it("error: shows a toast and clears the previous result text", async () => {
    vi.mocked(check).mockResolvedValueOnce(null).mockRejectedValueOnce("no network");
    render(SettingsDialog);
    await openCat("About & Updates");
    await fireEvent.click(btn("Check now"));
    await flush();
    expect(status().textContent).toContain("the latest version");
    await fireEvent.click(btn("Check now"));
    await flush();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "Could not check for updates: no network"]]);
    expect(status().textContent).toBe(`Current version: v${version}`);
    expect(btn("Check now").disabled).toBe(false);
  });

  it("portable or package manager: the switches are off and disabled, the saved choice is kept", async () => {
    settings.checkUpdates = true;
    updates.managed = true;
    try {
      render(SettingsDialog);
      await openCat("About & Updates");
      const auto = sw("Check for updates automatically");
      expect([auto.checked, auto.disabled, btn("Check now").disabled]).toEqual([false, true, true]);
      expect(screen.getByText(/updated by the package manager/)).toBeTruthy();
      expect(settings.checkUpdates).toBe(true);
    } finally {
      updates.managed = false;
    }
  });

  it("Microsoft Store package: the Store note is shown and launch on startup is not offered", async () => {
    updates.managed = updates.store = true;
    const io = mockApi({ "plugin:autostart|is_enabled": () => true });
    try {
      render(SettingsDialog);
      await flush();
      expect(screen.queryByLabelText("Launch on system startup")).toBeNull();
      expect(io.called("plugin:autostart|is_enabled")).toBe(false);
      await openCat("About & Updates");
      expect(screen.getByText(/the Store installs updates/)).toBeTruthy();
      expect(btn("Check now").disabled).toBe(true);
    } finally {
      updates.managed = updates.store = false;
    }
  });

  it("switching the automatic check on checks right away", async () => {
    settings.checkUpdates = false;
    vi.mocked(check).mockResolvedValue(null);
    render(SettingsDialog);
    await openCat("About & Updates");
    await fireEvent.click(sw("Check for updates automatically"));
    await flush();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("the button is disabled while checking", async () => {
    let release!: (u: Update | null) => void;
    vi.mocked(check).mockReturnValueOnce(new Promise((r) => (release = r)));
    render(SettingsDialog);
    await openCat("About & Updates");
    await fireEvent.click(btn("Check now"));
    await flush();
    expect(btn("Check now").disabled).toBe(true);
    release(null);
    await flush();
    expect(btn("Check now").disabled).toBe(false);
  });
});
