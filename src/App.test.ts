import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";
import { clearMocks, flush, mockApi } from "./components/test-utils";

// jsdom does not provide matchMedia; settings.svelte calls it while the module loads
vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

// Actions called by shortcuts are spied on; state (app) stays real.
vi.mock("./lib/app.svelte", async (orig) => {
  const m = await orig<typeof import("./lib/app.svelte")>();
  return {
    ...m,
    initVault: vi.fn(async () => {}),
    loadShells: vi.fn(async () => {}),
    cycleTab: vi.fn(),
    openLocal: vi.fn(),
    openLocalIn: vi.fn(),
    closeTab: vi.fn(),
    closePane: vi.fn(),
    requestClosePane: vi.fn(async () => {}),
    splitPane: vi.fn(),
    focusAdjacentPane: vi.fn(),
    lockVault: vi.fn(),
    liveSessions: vi.fn((...args: Parameters<typeof m.liveSessions>) => m.liveSessions(...args)),
    disconnectSession: vi.fn((...args: Parameters<typeof m.disconnectSession>) => m.disconnectSession(...args)),
    handleDesktopClosed: vi.fn(),
    focusNextAgent: vi.fn(),
    jumpBack: vi.fn(),
  };
});

// Tracks event listeners being set up and removed.
const removeSign = vi.hoisted(() => vi.fn());
const unlisten = vi.hoisted(() => ({ count: 0 }));
vi.mock("./lib/api", async (orig) => {
  const m = await orig<typeof import("./lib/api")>();
  const on = () => vi.fn(async () => () => void unlisten.count++);
  return { ...m, onTermExit: on(), onTermEcho: on(), onSshClosed: on(), onSshWarning: on(), onSshSign: vi.fn(async () => removeSign), onFtpClosed: on(), onVncClosed: on(), onRdpClosed: on(), onRdpNativeFailed: on(), onVaultLocked: on() };
});

import * as apiMod from "./lib/api";
import * as appMod from "./lib/app.svelte";
import { app } from "./lib/app.svelte";
import { platformState, settings, settingsSave, termFontSize, zoomFont } from "./lib/settings.svelte";
import { toasts } from "./lib/toast.svelte";
import { drawer } from "./lib/drawer.svelte";
import { version } from "../package.json";
import App from "./App.svelte";

const key = (init: KeyboardEventInit, target: EventTarget = window) => {
  const ev = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(ev);
  return ev;
};

let ipc: ReturnType<typeof mockApi>;

beforeEach(() => {
  vi.clearAllMocks();
  app.paletteOpen = app.sshImportOpen = app.knownHostsOpen = false;
  ipc = mockApi({ set_content_protection: () => null, set_close_to_tray: () => true, forward_list: () => [] });
  app.vault = "unlocked";
  app.sidebarOpen = true;
  app.settingsOpen = false;
  app.tabs = [];
  app.order = [];
  app.activeId = null;
  app.profiles = [];
  app.snippets = [];
  settings.fontSize = 13;
  zoomFont(0);
  settings.autoLockMinutes = 15;
  settings.contentProtection = false;
});

afterEach(() => {
  drawer.open = null;
  cleanup();
  vi.useRealTimers();
  clearMocks();
});

describe("App", () => {
  it("loads the settings and profile editor on first open", async () => {
    render(App);
    expect(document.querySelector('dialog[aria-label="Settings"]')).toBeNull();
    app.settingsOpen = true;
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    app.settingsOpen = false;
    await flush();
    expect(dialog.hasAttribute("open")).toBe(false);
    app.settingsOpen = true;
    expect(await screen.findByRole("dialog", { name: "Settings" })).toBe(dialog);
    app.settingsOpen = false;
    app.editor = { profile: null };
    try {
      expect(await screen.findByRole("dialog", { name: "New SSH session" })).toBeTruthy();
    } finally {
      app.editor = null;
    }
  });

  it("on startup loads vault status and shells, sets up event listeners and removes them on unmount", async () => {
    const { unmount } = render(App);
    await flush();
    expect(appMod.initVault).toHaveBeenCalledOnce();
    expect(appMod.loadShells).toHaveBeenCalledOnce();
    expect(apiMod.onTermExit).toHaveBeenCalledWith(appMod.handleTermExit);
    expect(apiMod.onTermEcho).toHaveBeenCalledWith(appMod.handleTermEcho);
    expect(apiMod.onSshClosed).toHaveBeenCalledWith(appMod.handleSshClosed);
    expect(apiMod.onSshSign).toHaveBeenCalledWith(appMod.handleSshSign);
    expect(apiMod.onSshWarning).toHaveBeenCalledWith(appMod.handleSshWarning);
    expect(apiMod.onFtpClosed).toHaveBeenCalledWith(appMod.handleFtpClosed);
    expect(apiMod.onVaultLocked).toHaveBeenCalledWith(appMod.vaultLocked);
    const closed = { connId: "x1", reason: null };
    vi.mocked(apiMod.onVncClosed).mock.calls[0]![0](closed);
    expect(appMod.handleDesktopClosed).toHaveBeenLastCalledWith("vnc", closed);
    vi.mocked(apiMod.onRdpClosed).mock.calls[0]![0](closed);
    expect(appMod.handleDesktopClosed).toHaveBeenLastCalledWith("rdp", closed);
    expect(apiMod.onRdpNativeFailed).toHaveBeenCalledWith(appMod.handleNativeRdpFailed);
    removeSign.mockClear();
    unlisten.count = 0;
    unmount();
    expect(removeSign).toHaveBeenCalledTimes(1);
    expect(unlisten.count).toBe(9);
  });

  it("if the component unmounts before listeners are set up, late-resolving listeners are cleaned up at once", async () => {
    let resolveTerm!: (fn: () => void) => void;
    const lateUnlisten = vi.fn();
    vi.mocked(apiMod.onTermExit).mockImplementationOnce(
      () => new Promise((r) => (resolveTerm = r)),
    );
    const { unmount } = render(App);
    unmount();
    resolveTerm(lateUnlisten);
    await flush();
    expect(lateUnlisten).toHaveBeenCalledOnce();
  });

  it("even if one event listener fails, the others are set up and cleaned up on unmount", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(apiMod.onSshClosed).mockRejectedValueOnce(new Error("listen failed"));
    const { unmount } = render(App);
    await flush();
    removeSign.mockClear();
    unlisten.count = 0;
    unmount();
    expect(removeSign).toHaveBeenCalledTimes(1);
    expect(unlisten.count).toBe(8);
    errSpy.mockRestore();
  });

  it("app shortcuts call the right action and consume the event", async () => {
    render(App);
    await flush();
    expect(key({ key: "Tab", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(appMod.cycleTab).toHaveBeenLastCalledWith(1);
    key({ key: "Tab", ctrlKey: true, shiftKey: true });
    expect(appMod.cycleTab).toHaveBeenLastCalledWith(-1);
    key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true });
    expect(appMod.openLocal).toHaveBeenCalledWith(null);
    key({ key: "L", code: "KeyL", ctrlKey: true, shiftKey: true });
    expect(appMod.lockVault).toHaveBeenCalledOnce();
  });

  it("agent shortcuts: Ctrl+Shift+A goes to the next waiting agent, Ctrl+Shift+Backspace jumps back", async () => {
    render(App);
    await flush();
    expect(key({ key: "A", code: "KeyA", ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    expect(appMod.focusNextAgent).toHaveBeenCalledWith("blocked");
    key({ key: "Backspace", code: "Backspace", ctrlKey: true, shiftKey: true });
    expect(appMod.jumpBack).toHaveBeenCalledOnce();
  });

  it("the status region announces only agents that start waiting, merged over 3 s", async () => {
    const agentTab = (id: string, title: string) =>
      ({ id, title, kind: "sftp", connId: null, connecting: false, panes: [{ id: `${id}-p`, agent: null }], focusedPane: `${id}-p` }) as unknown as (typeof app.tabs)[number];
    app.tabs = [agentTab("t1", "api-gateway"), agentTab("t2", "db-01")];
    app.order = ["t1", "t2"];
    render(App);
    await flush();
    vi.useFakeTimers();
    const region = () => screen.getAllByRole("status").find((el) => el.classList.contains("sr-only") && el.textContent?.includes("claude"));
    const [p1, p2] = app.tabs.map((t) => t.panes[0]);
    p1.agent = { app: "claude", state: "working", since: 0, source: "osc7501" };
    await vi.advanceTimersByTimeAsync(3000);
    expect(region()).toBeUndefined();
    p1.agent = { app: "claude", state: "blocked", kind: "permission", since: 0, source: "osc7501" };
    await vi.advanceTimersByTimeAsync(1000);
    p2.agent = { app: null, state: "blocked", since: 0, source: "osc7501" };
    await vi.advanceTimersByTimeAsync(1999);
    expect(region()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(region()?.textContent).toBe("claude, api-gateway: Needs approval. An agent, db-01: Waiting");
    // The same message again is read again: the region empties, then gets the text on the next tick
    const el = region()!;
    p2.agent = null;
    p1.agent = { app: "claude", state: "working", since: 0, source: "osc7501" };
    await vi.advanceTimersByTimeAsync(0);
    p1.agent = { app: "claude", state: "blocked", kind: "permission", since: 0, source: "osc7501" };
    await vi.advanceTimersByTimeAsync(0);
    vi.advanceTimersByTime(3000);
    flushSync();
    expect(el.textContent).toBe("");
    await vi.advanceTimersByTimeAsync(0);
    expect(el.textContent).toBe("claude, api-gateway: Needs approval");
  });

  it("the WebView context menu opens only in text fields", async () => {
    render(App);
    await flush();
    const menu = (el: Element) => {
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    const input = document.body.appendChild(document.createElement("input"));
    const term = document.body.appendChild(document.createElement("div"));
    term.className = "xterm";
    const termInput = term.appendChild(document.createElement("textarea"));
    expect(menu(document.body)).toBe(true);
    expect(menu(input)).toBe(false);
    expect(menu(termInput)).toBe(true);
    input.remove();
    term.remove();
  });

  it("while a modal is open app shortcuts don't run behind it; browser shortcuts are still blocked, lock works", async () => {
    render(App);
    await flush();
    const dlg = document.createElement("dialog");
    dlg.setAttribute("open", "");
    document.body.append(dlg);
    try {
      expect(key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
      key({ key: "Tab", ctrlKey: true });
      key({ key: ",", code: "Comma", ctrlKey: true });
      expect(appMod.openLocal).not.toHaveBeenCalled();
      expect(appMod.cycleTab).not.toHaveBeenCalled();
      expect(app.settingsOpen).toBe(false);
      expect(key({ key: "s", code: "KeyS", ctrlKey: true }).defaultPrevented).toBe(true);
      key({ key: "L", code: "KeyL", ctrlKey: true, shiftKey: true });
      expect(appMod.lockVault).toHaveBeenCalledOnce();
    } finally {
      dlg.remove();
    }
  });

  it("a paste question in a pane out of view does not block shortcuts; one in the focused pane does", async () => {
    render(App);
    await flush();
    app.tabs = [{ id: "a", kind: "forwards", panes: [], focusedPane: "p-front" }] as unknown as typeof app.tabs;
    app.activeId = "a";
    await flush();
    const pane = document.createElement("div");
    pane.dataset.pane = "p-hidden";
    pane.innerHTML = '<div role="alertdialog" aria-modal="true"></div>';
    document.body.append(pane);
    try {
      key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true });
      expect(appMod.openLocal).toHaveBeenCalledOnce();
      pane.dataset.pane = "p-front";
      key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true });
      expect(appMod.openLocal).toHaveBeenCalledOnce();
    } finally {
      pane.remove();
    }
  });

  it("Ctrl+Shift+W / D do nothing without tabs", async () => {
    render(App);
    await flush();
    key({ key: "W", code: "KeyW", ctrlKey: true, shiftKey: true });
    key({ key: "D", code: "KeyD", ctrlKey: true, shiftKey: true });
    expect(appMod.closeTab).not.toHaveBeenCalled();
    expect(appMod.splitPane).not.toHaveBeenCalled();
  });

  it("Ctrl+B toggles the sidebar outside the terminal; inside the terminal only Ctrl+Shift+B", async () => {
    render(App);
    await flush();
    key({ key: "b", code: "KeyB", ctrlKey: true });
    expect(app.sidebarOpen).toBe(false);

    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const inner = document.createElement("textarea");
    xterm.append(inner);
    document.body.append(xterm);
    const plain = key({ key: "b", code: "KeyB", ctrlKey: true }, inner);
    expect(plain.defaultPrevented).toBe(false);
    expect(app.sidebarOpen).toBe(false);
    key({ key: "B", code: "KeyB", ctrlKey: true, shiftKey: true }, inner);
    expect(app.sidebarOpen).toBe(true);
    xterm.remove();
  });

  it("on macOS Cmd+B and Cmd+K work inside the terminal (Cmd never reaches the shell); IME composition keys are ignored", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    render(App);
    await flush();
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const inner = document.createElement("textarea");
    xterm.append(inner);
    document.body.append(xterm);
    try {
      expect(key({ key: "b", code: "KeyB", metaKey: true }, inner).defaultPrevented).toBe(true);
      expect(app.sidebarOpen).toBe(false);
      expect(key({ key: "b", code: "KeyB", ctrlKey: true }, inner).defaultPrevented).toBe(false);
      expect(app.sidebarOpen).toBe(false);
      expect(key({ key: "b", code: "KeyB", metaKey: true, isComposing: true }).defaultPrevented).toBe(false);
      expect(app.sidebarOpen).toBe(false);
      expect(key({ key: "¡", code: "Digit1", metaKey: true, altKey: true }, inner).defaultPrevented).toBe(true);
      expect(key({ key: "ArrowUp", code: "ArrowUp", metaKey: true, altKey: true }, inner).defaultPrevented).toBe(true);
      key({ key: "k", code: "KeyK", metaKey: true }, inner);
      await flush();
      expect(document.querySelector('[role="combobox"]')).not.toBeNull();
    } finally {
      xterm.remove();
      platform.mockRestore();
    }
  });

  it("terminal shortcuts (Ctrl+C, Alt/Meta combos) are not captured", async () => {
    render(App);
    await flush();
    expect(key({ key: "c", code: "KeyC", ctrlKey: true }).defaultPrevented).toBe(false);
    expect(key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true, altKey: true }).defaultPrevented).toBe(false);
    expect(key({ key: "Tab", ctrlKey: true, metaKey: true }).defaultPrevented).toBe(false);
    expect(appMod.openLocal).not.toHaveBeenCalled();
    expect(appMod.cycleTab).not.toHaveBeenCalled();
  });

  it("Ctrl+Alt+Shift+V toggles the clipboard history, in the terminal too; AltGr+Shift+V types instead", async () => {
    ipc = mockApi({ set_content_protection: () => null, clipboard_get: () => [] });
    render(App);
    await flush();
    const combo = { key: "V", code: "KeyV", ctrlKey: true, altKey: true, shiftKey: true };
    expect(key(combo).defaultPrevented).toBe(true);
    expect(drawer.open).toBe("clipboard");
    await flush();
    expect(document.getElementById("app-drawer")!.textContent).toContain("Clipboard history");
    const term = document.body.appendChild(document.createElement("div"));
    term.className = "xterm";
    const input = term.appendChild(document.createElement("textarea"));
    expect(key(combo, input).defaultPrevented).toBe(true);
    expect(drawer.open).toBeNull();
    const altGr = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...combo });
    vi.spyOn(altGr, "getModifierState").mockImplementation((k) => k === "AltGraph");
    input.dispatchEvent(altGr);
    expect(altGr.defaultPrevented).toBe(false);
    expect(drawer.open).toBeNull();
    term.remove();
  });

  it("Snippets live in the footer drawer (not the sidebar); the drawer sits after <main> and closes on lock", async () => {
    const { container, getByRole, queryByRole } = render(App);
    await flush();
    expect(queryByRole("button", { name: "New snippet" })).toBeNull();
    const toggle = getByRole("button", { name: "Snippets" });
    await fireEvent.click(toggle);
    const aside = document.getElementById("app-drawer")!;
    expect(container.querySelector("main")!.nextElementSibling).toBe(aside);
    expect(aside.contains(getByRole("button", { name: "New snippet" }))).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    app.vault = "locked";
    await flush();
    expect(document.getElementById("app-drawer")).toBeNull();
  });

  it("after an update, the saved release notes open once in the What's new drawer", async () => {
    localStorage.setItem(
      "xaxa.whatsNew",
      JSON.stringify({ version, notes: "## Fixes\n- Fixed <b>things</b> in **SFTP** ([#12](https://example.com/12))\n* `ls` works" }),
    );
    render(App);
    await flush();
    const aside = document.getElementById("app-drawer")!;
    expect(aside.textContent).toContain(`What's new in v${version}`);
    // Markdown is stripped; HTML is shown as text, not interpreted
    expect(aside.querySelector("pre")!.textContent).toBe("Fixes\n• Fixed <b>things</b> in SFTP (#12)\n• ls works");
    await fireEvent.click(screen.getByRole("button", { name: "View release notes" }));
    expect(ipc.argsOf("open_external_url")).toEqual([{ url: `https://github.com/kilicberkay/xaxa-terminal/releases/tag/v${version}` }]);
    expect(localStorage.getItem("xaxa.whatsNew")).toBeNull();
  });

  it("connections drawer: the disconnect confirm takes focus on Cancel; focus comes back to the row afterwards", async () => {
    app.connections["c9"] = { label: "ops@192.0.2.20:22", profileId: null, status: "connected" };
    try {
      drawer.open = "connections";
      render(App);
      await flush();
      const disc = screen.getByRole("button", { name: "Disconnect ops@192.0.2.20:22" });
      await fireEvent.click(disc);
      await flush();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
      await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await flush();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Disconnect ops@192.0.2.20:22" }));
      expect(ipc.called("ssh_disconnect")).toBe(false);
    } finally {
      delete app.connections["c9"];
    }
  });

  it("connections drawer: after Disconnect the focus is on the next row", async () => {
    app.connections["c8"] = { label: "one", profileId: null, status: "connected" };
    app.connections["c9"] = { label: "two", profileId: null, status: "connected" };
    vi.mocked(appMod.disconnectSession).mockImplementationOnce(() => void delete app.connections["c8"]);
    try {
      drawer.open = "connections";
      render(App);
      await flush();
      await fireEvent.click(screen.getByRole("button", { name: "Disconnect one" }));
      await flush();
      await fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
      await flush();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Disconnect two" }));
    } finally {
      delete app.connections["c8"];
      delete app.connections["c9"];
    }
  });

  it("connections drawer lists SSH, FTP, Serial, and Telnet live sessions with protocol badges", async () => {
    vi.mocked(appMod.liveSessions).mockReturnValue([
      { id: "c-ssh", protocol: "ssh", label: "ops@192.0.2.20:22", connId: "c-ssh" },
      { id: "c-ftp", protocol: "ftps", label: "ftp@files.example:990", connId: "c-ftp", tabId: "t-ftp" },
      { id: "t-ser", protocol: "serial", label: "COM3 @ 115200", tabId: "t-ser" },
      { id: "t-tel", protocol: "telnet", label: "router.local:23", tabId: "t-tel" },
    ]);
    try {
      drawer.open = "connections";
      render(App);
      await flush();
      const aside = document.getElementById("app-drawer")!;
      expect(aside.textContent).toContain("SSH");
      expect(aside.textContent).toContain("FTPS");
      expect(aside.textContent).toContain("SERIAL");
      expect(aside.textContent).toContain("TELNET");
      expect(aside.textContent).toContain("COM3 @ 115200");
      expect(aside.textContent).toContain("router.local:23");

      await fireEvent.click(screen.getByRole("button", { name: "Disconnect COM3 @ 115200" }));
      await flush();
      await fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
      await flush();
      expect(appMod.disconnectSession).toHaveBeenCalledWith({
        id: "t-ser",
        protocol: "serial",
        label: "COM3 @ 115200",
        tabId: "t-ser",
      });
    } finally {
      vi.mocked(appMod.liveSessions).mockReset();
      const real = await vi.importActual<typeof import("./lib/app.svelte")>("./lib/app.svelte");
      vi.mocked(appMod.liveSessions).mockImplementation(() => real.liveSessions());
    }
  });

  it("while locked shortcuts don't work, the app is hidden and inert, the lock screen is visible", async () => {
    app.vault = "locked";
    const { container } = render(App);
    await flush();
    expect(key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(appMod.openLocal).not.toHaveBeenCalled();
    const shell = container.querySelector("div.h-screen") as HTMLElement;
    expect(shell.inert).toBe(true);
    expect(shell.classList.contains("invisible")).toBe(true);
    expect(document.querySelector("input[type=password]")).not.toBeNull();
  });

  // The backend does this when the page of a shown window renders nothing (show.rs)
  it.each(["locked", "unlocked"] as const)("switching the webview off and on keeps the vault %s and the focus", async (vault) => {
    vi.useFakeTimers();
    app.vault = vault;
    app.paletteOpen = vault === "unlocked";
    render(App);
    await vi.advanceTimersByTimeAsync(1000);
    const focused = document.activeElement as HTMLInputElement;
    expect(focused.tagName).toBe("INPUT");
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      window.dispatchEvent(new Event("blur"));
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(50);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(20_000);
    } finally {
      visibility.mockRestore();
    }
    expect(document.activeElement).toBe(focused);
    expect(app.vault).toBe(vault);
    expect(appMod.lockVault).not.toHaveBeenCalled();
  });

  it("on Windows the native background follows the theme", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const before = settings.theme;
    try {
      settings.theme = "dark";
      render(App);
      await flush();
      expect(ipc.argsOf("set_window_background")).toEqual([{ dark: true }]);
      settings.theme = "light";
      await flush();
      expect(ipc.argsOf("set_window_background").at(-1)).toEqual({ dark: false });
    } finally {
      settings.theme = before;
      platform.mockRestore();
    }
  });

  it("locks automatically when idle; activity resets the timer; 0 minutes is off", async () => {
    vi.useFakeTimers();
    settings.autoLockMinutes = 5;
    render(App);
    await vi.advanceTimersByTimeAsync(290_000);
    fireEvent.mouseDown(window);
    await vi.advanceTimersByTimeAsync(290_000);
    expect(appMod.lockVault).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(appMod.lockVault).toHaveBeenCalled();

    vi.mocked(appMod.lockVault).mockClear();
    settings.autoLockMinutes = 0;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(appMod.lockVault).not.toHaveBeenCalled();
  });

  it("locks after the OS slept (a timer tick arrives minutes late) unless auto-lock is off", async () => {
    vi.useFakeTimers();
    settings.autoLockMinutes = 60;
    render(App);
    await vi.advanceTimersByTimeAsync(10_000);
    fireEvent.mouseDown(window);
    // Suspended for 5 minutes: the clock moves on, the interval does not fire meanwhile
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(appMod.lockVault).toHaveBeenCalledOnce();

    vi.mocked(appMod.lockVault).mockClear();
    settings.autoLockMinutes = 0;
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(appMod.lockVault).not.toHaveBeenCalled();
  });

  it("a sleep that ended while locked does not lock the vault again after the unlock", async () => {
    vi.useFakeTimers();
    settings.autoLockMinutes = 60;
    render(App);
    await vi.advanceTimersByTimeAsync(10_000);
    app.vault = "locked";
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 5 * 60_000);
    app.vault = "unlocked";
    await vi.advanceTimersByTimeAsync(10_000);
    expect(appMod.lockVault).not.toHaveBeenCalled();
  });

  it.each(["sftp", "ftp"] as const)(
    "a disconnected %s tab shows the last error with Reconnect and Edit profile",
    async (kind) => {
      const profile = { id: "p1", name: "web", group: null, host: "192.0.2.10", port: 22, username: "u", auth: "password" as const, keyPath: null, jumpProfileId: null, hasSecret: false };
      app.profiles = [profile];
      const req = { profileId: "p1" } as never;
      app.tabs = [
        {
          id: "t1", kind, title: "web", shell: null, req: kind === "sftp" ? req : null, ftpReq: kind === "ftp" ? req : null,
          connId: null, connecting: false, panes: [], layout: { cols: 1, rows: 1 }, focusedPane: "", sidePanel: false,
          follow: false, offerSave: false, reconnect: null, lastError: "Connection reset by 192.0.2.10",
        },
      ];
      app.order = ["t1"];
      app.activeId = "t1";
      const { getByText, getByRole } = render(App);
      await flush();
      expect(getByText("Connection reset by 192.0.2.10")).toBeTruthy();
      expect(getByRole("button", { name: "Reconnect" })).toBeTruthy();
      await fireEvent.click(getByRole("button", { name: "Edit profile" }));
      expect(app.editor?.profile).toEqual(profile);
      app.editor = null;
    },
  );

  it("reports a settings save error once until a save succeeds", async () => {
    render(App);
    await flush();
    const errors = () => toasts.filter((item) => item.message.startsWith("Could not save settings"));
    try {
      settingsSave.status = "error";
      await flush();
      expect(errors()).toHaveLength(1);
      toasts.splice(toasts.indexOf(errors()[0]), 1);
      settingsSave.status = "saving";
      await flush();
      settingsSave.status = "error";
      await flush();
      expect(errors()).toHaveLength(0);
      settingsSave.status = "saved";
      await flush();
      settingsSave.status = "error";
      await flush();
      expect(errors()).toHaveLength(1);
    } finally {
      settingsSave.status = "saved";
    }
  });

  it("applies a change of the screenshot protection to an open RDP side monitor", async () => {
    const original = location.href;
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    history.replaceState(null, "", "?rdpMonitor=1&connId=r&idx=1&vw=1024&vh=768");
    try {
      render(App);
      await flush();
      expect(ipc.called("rdp_add_mirror")).toBe(true);
      settings.contentProtection = true;
      await flush();
      settings.contentProtection = false;
      await flush();
      expect(ipc.argsOf("set_content_protection")).toEqual([{ enabled: false }, { enabled: true }, { enabled: false }]);
    } finally {
      platform.mockRestore();
      history.replaceState(null, "", original);
    }
  });

  it("the screenshot protection setting is passed to the backend; an error is reported if it can't be enabled", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    try {
      settings.contentProtection = true;
      render(App);
      await flush();
      expect(ipc.argsOf("set_content_protection").at(-1)).toEqual({ enabled: true });

      clearMocks();
      mockApi({
        set_content_protection: () => {
          throw "unsupported";
        },
      });
      settings.contentProtection = false;
      await flush();
      expect(toasts.some((t) => t.message.includes("protection"))).toBe(false);
      settings.contentProtection = true;
      await flush();
      expect(toasts.some((t) => t.kind === "error" && t.message.includes("unsupported"))).toBe(true);
    } finally {
      platform.mockRestore();
    }
  });

  it("skips set_content_protection on Linux", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
    try {
      settings.contentProtection = true;
      render(App);
      await flush();
      settings.contentProtection = false;
      await flush();
      expect(ipc.called("set_content_protection")).toBe(false);
    } finally {
      platform.mockRestore();
      ua.mockRestore();
    }
  });

  it("outside the terminal Ctrl+S, Ctrl+P, Ctrl+R and F5 browser shortcuts are blocked; inside the terminal they are not", async () => {
    render(App);
    await flush();
    expect(key({ key: "s", code: "KeyS", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(key({ key: "s", code: "KeyS", metaKey: true }).defaultPrevented).toBe(true);
    expect(key({ key: "p", code: "KeyP", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(key({ key: "r", code: "KeyR", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(key({ key: "F5", code: "F5" }).defaultPrevented).toBe(true);
    // macOS Option types characters (Option+S = ß, Option+R = ®, Option+P = π): unbound Alt combos pass through
    expect(key({ key: "ß", code: "KeyS", altKey: true }).defaultPrevented).toBe(false);
    expect(key({ key: "®", code: "KeyR", altKey: true }).defaultPrevented).toBe(false);
    expect(key({ key: "∏", code: "KeyP", altKey: true, shiftKey: true }).defaultPrevented).toBe(false);

    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const inner = document.createElement("textarea");
    xterm.append(inner);
    document.body.append(xterm);
    expect(key({ key: "s", code: "KeyS", ctrlKey: true }, inner).defaultPrevented).toBe(false);
    expect(key({ key: "r", code: "KeyR", ctrlKey: true }, inner).defaultPrevented).toBe(false);
    xterm.remove();
  });

  it("macOS Cmd support, Ctrl+, settings, Ctrl+1..9 tab switching and font size shortcuts work", async () => {
    app.tabs = [
      { id: "t1", kind: "local", title: "one", shell: null, req: null, connId: null, connecting: false, panes: [], layout: { cols: 1, rows: 1 }, focusedPane: "", sidePanel: true, follow: true, offerSave: false, reconnect: null },
      { id: "t2", kind: "local", title: "two", shell: null, req: null, connId: null, connecting: false, panes: [], layout: { cols: 1, rows: 1 }, focusedPane: "", sidePanel: true, follow: true, offerSave: false, reconnect: null },
    ];
    app.order = ["t1", "t2"];
    app.activeId = "t1";
    render(App);
    await flush();

    // macOS Cmd+Shift+T
    key({ key: "T", code: "KeyT", metaKey: true, shiftKey: true });
    expect(appMod.openLocal).toHaveBeenCalledWith(null);

    // Ctrl+, -> settings
    key({ key: ",", code: "Comma", ctrlKey: true });
    expect(app.settingsOpen).toBe(true);

    // Ctrl+2 -> 2nd tab
    key({ key: "2", code: "Digit2", ctrlKey: true });
    expect(app.activeId).toBe("t2");
    key({ key: "9", code: "Digit9", ctrlKey: true });
    expect(app.activeId).toBe("t2");

    // Zoom (+1, -1, reset to the saved size, 10..36 range; Ctrl++ zooms in too); the saved size is untouched
    settings.fontSize = 35;
    key({ key: "=", code: "Equal", ctrlKey: true });
    expect(termFontSize()).toBe(36);
    key({ key: "+", code: "Equal", ctrlKey: true, shiftKey: true });
    expect(termFontSize()).toBe(36);
    key({ key: "-", code: "Minus", ctrlKey: true });
    key({ key: "-", code: "Minus", ctrlKey: true });
    expect(termFontSize()).toBe(34);
    key({ key: "0", code: "Digit0", ctrlKey: true });
    expect(termFontSize()).toBe(35);
    expect(settings.fontSize).toBe(35);

    // Turkish Q: "-" sits on the US "=" key and "*" on the US "-" key; the produced character decides
    settings.fontSize = 13;
    key({ key: "-", code: "Equal", ctrlKey: true });
    expect(termFontSize()).toBe(12);
    key({ key: "*", code: "Minus", ctrlKey: true });
    key({ key: "*", code: "Minus", ctrlKey: true });
    expect(termFontSize()).toBe(14);
    expect(settings.fontSize).toBe(13);
    key({ key: ",", code: "Backslash", ctrlKey: true });
    expect(app.settingsOpen).toBe(true);
  });

  it("an assigned Ctrl+F5 also works outside the terminal and does not reload the page", async () => {
    const prev = settings.shortcuts.newTab;
    try {
      settings.shortcuts.newTab = "Ctrl+F5";
      render(App);
      await flush();
      expect(key({ code: "F5", key: "F5", ctrlKey: true }).defaultPrevented).toBe(true);
      expect(appMod.openLocal).toHaveBeenCalledWith(null);
    } finally {
      if (prev === undefined) delete settings.shortcuts.newTab;
      else settings.shortcuts.newTab = prev;
    }
  });

  // The Linux panel may start after the app at login. The backend opens the window when there is no tray.
  it("a tray that is missing at this start does not change the setting for the next login; a write error is reported", async () => {
    const before = { startMinimized: settings.startMinimized, closeToTray: settings.closeToTray };
    try {
      Object.assign(settings, { startMinimized: true, closeToTray: true });
      ipc = mockApi({ set_close_to_tray: () => false, set_start_minimized: () => Promise.reject("denied") });
      render(App);
      await flush();
      expect(ipc.argsOf("set_start_minimized")).toEqual([{ enabled: true }]);
      expect(platformState.trayAvailable).toBe(false);
      expect(platformState.startMinimizedError).toBe(true);
    } finally {
      Object.assign(settings, before);
    }
  });

  it("starts minimized only when closing goes to the tray: without its icon the window could not be opened", async () => {
    const before = { startMinimized: settings.startMinimized, closeToTray: settings.closeToTray };
    try {
      Object.assign(settings, { startMinimized: true, closeToTray: false });
      render(App);
      await flush();
      expect(ipc.argsOf("set_start_minimized")).toEqual([{ enabled: false }]);
      settings.closeToTray = true;
      await flush();
      expect(ipc.argsOf("set_start_minimized").at(-1)).toEqual({ enabled: true });
    } finally {
      Object.assign(settings, before);
    }
  });

  it("re-checks tray availability when Settings opens, not redundantly when Settings closes", async () => {
    const before = { closeToTray: settings.closeToTray };
    try {
      render(App);
      await flush();
      const initialCalls = ipc.argsOf("set_close_to_tray").length;
      expect(initialCalls).toBe(1);

      app.settingsOpen = true;
      await flush();
      expect(ipc.argsOf("set_close_to_tray").length).toBe(initialCalls + 1);

      app.settingsOpen = false;
      await flush();
      expect(ipc.argsOf("set_close_to_tray").length).toBe(initialCalls + 1);

      settings.closeToTray = !settings.closeToTray;
      await flush();
      expect(ipc.argsOf("set_close_to_tray").length).toBe(initialCalls + 2);
    } finally {
      app.settingsOpen = false;
      settings.closeToTray = before.closeToTray;
    }
  });

  it("Ctrl+Shift+X closes the focused pane, Ctrl+Shift+W the whole tab; Ctrl+Alt+Arrow moves between panes", async () => {
    const p1 = { id: "p1", key: 0, termId: null, exited: false, exitCode: null, joined: true, cwd: null, logging: false, searchSeq: 0 };
    const p2 = { id: "p2", key: 0, termId: null, exited: false, exitCode: null, joined: true, cwd: null, logging: false, searchSeq: 0 };
    const tab = {
      id: "t1", kind: "sftp" as const, title: "one", shell: null, req: null, connId: null, connecting: false,
      panes: [p1, p2], layout: { cols: 2, rows: 1 }, focusedPane: "p2", sidePanel: true, follow: true, offerSave: false, reconnect: null,
    };
    app.tabs = [tab];
    app.order = ["t1"];
    app.activeId = "t1";
    render(App);
    await flush();

    key({ key: "ArrowRight", code: "ArrowRight", ctrlKey: true, altKey: true });
    expect(appMod.focusAdjacentPane).toHaveBeenLastCalledWith(app.tabs[0], 1, false);
    key({ key: "ArrowLeft", code: "ArrowLeft", ctrlKey: true, altKey: true });
    expect(appMod.focusAdjacentPane).toHaveBeenLastCalledWith(app.tabs[0], -1, false);
    key({ key: "ArrowUp", code: "ArrowUp", ctrlKey: true, altKey: true });
    expect(appMod.focusAdjacentPane).toHaveBeenLastCalledWith(app.tabs[0], -1, true);
    key({ key: "ArrowDown", code: "ArrowDown", ctrlKey: true, altKey: true });
    expect(appMod.focusAdjacentPane).toHaveBeenLastCalledWith(app.tabs[0], 1, true);

    const dialog = document.createElement("dialog");
    dialog.open = true;
    document.body.append(dialog);
    try {
      key({ key: "ArrowRight", code: "ArrowRight", ctrlKey: true, altKey: true });
      expect(appMod.focusAdjacentPane).toHaveBeenCalledTimes(4);
    } finally {
      dialog.remove();
    }

    // Confirmation (if enabled) and closing the tab on the last pane are in requestClosePane
    key({ key: "X", code: "KeyX", ctrlKey: true, shiftKey: true });
    expect(appMod.requestClosePane).toHaveBeenCalledWith(app.tabs[0], "p2");
    key({ key: "W", code: "KeyW", ctrlKey: true, shiftKey: true });
    await flush();
    expect(appMod.closeTab).toHaveBeenCalledWith("t1");
  });

  it("new shortcuts: split down, move tab, reopen, rename, multi-exec, Alt combos and the shortcut list", async () => {
    const t = (id: string) => ({
      id, kind: "local" as const, title: id, shell: null, req: null, connId: null, connecting: false, panes: [],
      layout: { cols: 1, rows: 1 }, focusedPane: "", sidePanel: true, follow: true, offerSave: false, reconnect: null,
    });
    app.tabs = [t("t1"), t("t2")];
    app.order = ["t1", "t2"];
    app.activeId = "t1";
    settings.shortcuts = { toggleBroadcast: "Alt+M", renameTab: "Ctrl+Alt+R" };
    try {
      render(App);
      await flush();
      key({ key: "O", code: "KeyO", ctrlKey: true, shiftKey: true });
      expect(appMod.splitPane).toHaveBeenLastCalledWith(app.tabs[0], "col");
      key({ key: "D", code: "KeyD", ctrlKey: true, shiftKey: true });
      expect(appMod.splitPane).toHaveBeenLastCalledWith(app.tabs[0], "row");
      expect(key({ key: "PageDown", code: "PageDown", ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
      expect(app.order).toEqual(["t2", "t1"]);
      key({ key: "PageUp", code: "PageUp", ctrlKey: true, shiftKey: true });
      expect(app.order).toEqual(["t1", "t2"]);
      // Custom Alt and Ctrl+Alt combos
      key({ key: "m", code: "KeyM", altKey: true });
      expect(app.multiExec).toBe(true);
      key({ key: "m", code: "KeyM", altKey: true });
      expect(app.multiExec).toBe(false);
      key({ key: "r", code: "KeyR", ctrlKey: true, altKey: true });
      expect(app.renameId).toBe("t1");
      app.renameId = null;
      // An unbound Alt key stays with the program
      expect(key({ key: "b", code: "KeyB", altKey: true }).defaultPrevented).toBe(false);
      // In the terminal an Alt+letter the user bound still works; an unbound one (readline Alt+B) goes to the shell
      const xterm = document.createElement("div");
      xterm.className = "xterm";
      document.body.append(xterm);
      expect(key({ key: "m", code: "KeyM", altKey: true }, xterm).defaultPrevented).toBe(true);
      expect(app.multiExec).toBe(true);
      key({ key: "m", code: "KeyM", altKey: true }, xterm);
      expect(key({ key: "b", code: "KeyB", altKey: true }, xterm).defaultPrevented).toBe(false);
      xterm.remove();
      // Ctrl+Shift+H opens the shortcut list; Ctrl+Shift+P switches it to the commands
      key({ key: "H", code: "KeyH", ctrlKey: true, shiftKey: true });
      await flush();
      expect(document.querySelector('[role="combobox"]')?.getAttribute("placeholder")).toBe("Search shortcuts…");
      key({ key: "P", code: "KeyP", ctrlKey: true, shiftKey: true });
      await flush();
      expect(document.querySelector('[role="combobox"]')?.getAttribute("placeholder")).toMatch(/^Type a command/);
    } finally {
      settings.shortcuts = {};
    }
  });

  it("in the terminal Ctrl+1..9 stay with the shell, Ctrl+Alt+1..9 switch tabs; an AltGr character goes to the terminal", async () => {
    app.tabs = [
      { id: "t1", kind: "local", title: "one", shell: null, req: null, connId: null, connecting: false, panes: [], layout: { cols: 1, rows: 1 }, focusedPane: "", sidePanel: true, follow: true, offerSave: false, reconnect: null },
      { id: "t2", kind: "local", title: "two", shell: null, req: null, connId: null, connecting: false, panes: [], layout: { cols: 1, rows: 1 }, focusedPane: "", sidePanel: true, follow: true, offerSave: false, reconnect: null },
    ];
    app.order = ["t1", "t2"];
    app.activeId = "t1";
    render(App);
    await flush();
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const inner = document.createElement("textarea");
    xterm.append(inner);
    document.body.append(xterm);
    try {
      expect(key({ key: "2", code: "Digit2", ctrlKey: true }, inner).defaultPrevented).toBe(false);
      expect(app.activeId).toBe("t1");
      // On Turkish Q, AltGr+7 = "{" (arrives as Ctrl+Alt)
      expect(key({ key: "{", code: "Digit7", ctrlKey: true, altKey: true }, inner).defaultPrevented).toBe(false);
      expect(key({ key: "2", code: "Digit2", ctrlKey: true, altKey: true }, inner).defaultPrevented).toBe(true);
      expect(app.activeId).toBe("t2");
      // Alt+digit stays with the program in the terminal (tmux, herdr, readline use it)
      expect(key({ key: "1", code: "Digit1", altKey: true }, inner).defaultPrevented).toBe(false);
      expect(app.activeId).toBe("t2");
    } finally {
      xterm.remove();
    }
  });

  it("a custom shortcut replaces the default; app shortcuts don't run while a shortcut is being recorded", async () => {
    settings.shortcuts = { newTab: "Ctrl+Shift+N" };
    try {
      render(App);
      await flush();
      key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true });
      expect(appMod.openLocal).not.toHaveBeenCalled();
      key({ key: "N", code: "KeyN", ctrlKey: true, shiftKey: true });
      expect(appMod.openLocal).toHaveBeenCalledWith(null);

      const rec = document.createElement("button");
      rec.dataset.shortcutRecorder = "";
      document.body.append(rec);
      key({ key: "L", code: "KeyL", ctrlKey: true, shiftKey: true }, rec);
      expect(appMod.lockVault).not.toHaveBeenCalled();
      rec.remove();
    } finally {
      settings.shortcuts = {};
    }
  });

  it("the Home checklist's palette step opens the command palette", async () => {
    Object.assign(settings.checklist, { palette: false, theme: false, hidden: false });
    const { getByRole } = render(App);
    await flush();
    await fireEvent.click(getByRole("button", { name: "Open Ctrl+K" }));
    await flush();
    expect(document.querySelector('[role="combobox"]')).not.toBeNull();
    settings.checklist.palette = false;
  });

  it("the shared flags open the ssh config import and trusted host keys dialogs", async () => {
    mockApi({ set_content_protection: () => null, ssh_config_hosts: () => [], known_hosts_list: () => [] });
    render(App);
    await flush();
    app.sshImportOpen = true;
    app.knownHostsOpen = true;
    await flush();
    expect(screen.getByRole("dialog", { name: "Import ~/.ssh/config" })).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Trusted host keys" })).toBeTruthy();
  });

  it("Ctrl+K and Ctrl+Shift+P open and close the command palette; search and keyboard run a command", async () => {
    render(App);
    await flush();
    expect(document.querySelector('[role="combobox"]')).toBeNull();

    key({ key: "k", code: "KeyK", ctrlKey: true });
    await flush();
    const input = document.querySelector('[role="combobox"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();

    await fireEvent.input(input, { target: { value: "New local" } });
    await flush();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(appMod.openLocal).toHaveBeenCalledWith(null);
    expect(document.querySelector('[role="combobox"]')).toBeNull();

    // Ctrl+Shift+P opens the palette inside the terminal too
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const inner = document.createElement("textarea");
    xterm.append(inner);
    document.body.append(xterm);
    key({ key: "P", code: "KeyP", ctrlKey: true, shiftKey: true }, inner);
    await flush();
    expect(document.querySelector('[role="combobox"]')).not.toBeNull();
    await fireEvent.keyDown(document.querySelector('[role="combobox"]')!, { key: "Escape" });
    await flush();
    expect(document.querySelector('[role="combobox"]')).toBeNull();
    xterm.remove();
  });

  it("Alt+1..9 jumps to pinned projects outside the terminal, ignores inputs, and passes through when fewer than N are pinned", async () => {
    const { pinProject, resetProjectPins } = await import("./lib/projectPins.svelte");
    localStorage.clear();
    resetProjectPins();
    pinProject({ path: "/work/pin-one", name: "pin-one" });

    render(App);
    await flush();

    // Fewer than N pinned: Alt+2 passes through without preventing default
    expect(key({ key: "2", code: "Digit2", altKey: true }).defaultPrevented).toBe(false);
    expect(appMod.openLocalIn).not.toHaveBeenCalled();

    // Typing inside a normal input: Alt+1 passes through
    const input = document.body.appendChild(document.createElement("input"));
    try {
      expect(key({ key: "1", code: "Digit1", altKey: true }, input).defaultPrevented).toBe(false);
      expect(appMod.openLocalIn).not.toHaveBeenCalled();
    } finally {
      input.remove();
    }

    // Outside inputs and the terminal: Alt+1 jumps to pinned project #1
    expect(key({ key: "1", code: "Digit1", altKey: true }).defaultPrevented).toBe(true);
    expect(appMod.openLocalIn).toHaveBeenCalledWith(null, "/work/pin-one");

    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const inner = document.createElement("textarea");
    xterm.append(inner);
    document.body.append(xterm);
    try {
      // In the terminal Alt+1 is the shell's (readline digit argument)
      vi.mocked(appMod.openLocalIn).mockClear();
      expect(key({ key: "1", code: "Digit1", altKey: true }, inner).defaultPrevented).toBe(false);
      expect(appMod.openLocalIn).not.toHaveBeenCalled();
      // ...unless the user bound it to an action
      const open = app.sidebarOpen;
      settings.shortcuts = { toggleSidebar: "Alt+1" };
      expect(key({ key: "1", code: "Digit1", altKey: true }, inner).defaultPrevented).toBe(true);
      expect(app.sidebarOpen).toBe(!open);
      expect(appMod.openLocalIn).not.toHaveBeenCalled();
    } finally {
      settings.shortcuts = {};
      xterm.remove();
      localStorage.clear();
      resetProjectPins();
    }
  });
});
