// @ts-expect-error vitest runs in Node; the project has no Node types
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, flush, mockApi } from "./test-utils";

// jsdom does not provide matchMedia; settings.svelte calls it while the module loads
vi.hoisted(() => {
  window.matchMedia ??= ((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })) as never;
});
vi.mock("@xterm/xterm", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-fit", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-search", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-webgl", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-web-links", () => import("./terminal-fakes"));
// The vault stays as the test sets it
vi.mock("../lib/app.svelte", async (orig) => ({
  ...(await orig<typeof import("../lib/app.svelte")>()),
  initVault: vi.fn(async () => {}),
  loadShells: vi.fn(async () => {}),
}));

import App from "../App.svelte";
import { activeTab, app, ask, openLocal } from "../lib/app.svelte";
import { drawer } from "../lib/drawer.svelte";
import { resetHeads } from "../lib/projects.svelte";
import { settings } from "../lib/settings.svelte";
import { toast, toasts } from "../lib/toast.svelte";
import { resetFakes } from "./terminal-fakes";

const menu = () => document.querySelector<HTMLDialogElement>("dialog.key-menu")!;
const entries = () => within(menu()).queryAllByRole("menuitem", { hidden: true }).map((b) => b.querySelector(".kbd")!.textContent);
const focused = () => document.activeElement as HTMLElement;

/** Presses a key where the focus is; reached: a listener on the element itself (a shell, a field) got it */
function press(key: string, init: KeyboardEventInit = {}, target: Element = document.activeElement ?? document.body) {
  const letter = /^[a-z]$/i.test(key);
  const e = new KeyboardEvent("keydown", {
    key,
    code: letter ? `Key${key.toUpperCase()}` : key,
    shiftKey: letter && key !== key.toLowerCase(),
    bubbles: true,
    cancelable: true,
    ...init,
  });
  let reached = false;
  const seen = () => void (reached = true);
  target.addEventListener("keydown", seen);
  target.dispatchEvent(e);
  target.removeEventListener("keydown", seen);
  return { reached, prevented: e.defaultPrevented };
}
const chord = (key: string, init: KeyboardEventInit = {}, target?: Element) => press(key, { ctrlKey: true, shiftKey: true, ...init }, target);
const leader = async () => {
  chord("K");
  await flush();
};
const type = async (...keys: string[]) => {
  for (const k of keys) {
    press(k);
    await flush();
  }
};

let ipc: ReturnType<typeof mockApi>;

/** Terminals in the repository /r, the first one focused */
async function start(tabs = 1): Promise<void> {
  render(App);
  for (let i = 0; i < tabs; i++) openLocal(null);
  await waitFor(() => expect(document.querySelectorAll(".xterm textarea, textarea").length).toBeGreaterThanOrEqual(tabs), { timeout: 5000 });
  for (const tab of app.tabs) tab.panes[0].localCwd = "/r";
  app.activeId = app.order[0];
  app.focusSeq++;
  await flush();
}

beforeEach(() => {
  resetFakes();
  resetHeads();
  let n = 0;
  ipc = mockApi({
    set_content_protection: () => null,
    set_close_to_tray: () => true,
    local_open: () => `t${++n}`,
    git_head: ({ path }) => (path === "/r" ? { root: "/r", branch: "main", sha: null, ahead: 1, behind: 0 } : null),
    git_change_summary: () => ({ root: "/r", files: 1, untracked: 0, insertions: 1, deletions: 0, worktree: false }),
    git_changed_files: () => ({ root: "/r", files: [], truncated: false }),
    git_worktrees: () => [],
    git_sync: () => null,
    fs_home: () => "/home/me",
    fs_list: () => [],
    sftp_home: () => "/srv",
    sftp_list: () => [],
  });
  app.vault = "unlocked";
  app.tabs = [];
  app.order = [];
  app.activeId = null;
  app.sidebarOpen = true;
  app.settingsOpen = app.paletteOpen = false;
  settings.shortcuts = {};
  settings.language = "en";
  toasts.length = 0;
});

afterEach(async () => {
  drawer.open = null;
  cleanup();
  await flush();
  settings.shortcuts = {};
  settings.language = "en";
  vi.restoreAllMocks();
  clearMocks();
});

describe("key menu", () => {
  it("opens over the terminal, runs an action with two keys, and none of the keys reaches the terminal", async () => {
    await start();
    const shell = focused();
    expect(shell.tagName).toBe("TEXTAREA");
    expect(chord("K").reached).toBe(false);
    await flush();
    expect(menu().open).toBe(true);
    expect(entries()).toEqual(expect.arrayContaining(["G", "T", "W", "P", "L", "Space"]));
    expect(press("g", {}, shell).reached).toBe(false);
    await flush();
    expect(menu().textContent).toContain("Git");
    expect(menu().querySelector("[data-key-menu-project]")?.textContent).toBe("r");
    expect(entries()).toEqual(expect.arrayContaining(["G", "P", "Shift+P", "N"]));
    expect(press("P", {}, shell).reached).toBe(false);
    await flush();
    expect(menu().open).toBe(false);
    expect(ipc.argsOf("git_sync")).toEqual([{ path: "/r", distro: null, op: "push" }]);
    expect(focused()).toBe(shell);
    // Closed again: keys are the terminal's
    expect(press("p", {}, shell)).toEqual({ reached: true, prevented: false });
  });

  it("a password question that opens above it gets the keys: the menu closes and none of them runs an action", async () => {
    await start(2);
    await leader();
    await type("T");
    const answer = ask({ type: "secret", kind: "password", hop: "target", target: "web", error: null, canSave: false });
    await flush();
    const field = document.querySelector<HTMLInputElement>("dialog[open]:not(.key-menu) input")!;
    field.focus();
    expect(press("x", {}, field)).toEqual({ reached: true, prevented: false });
    await flush();
    expect(menu().open).toBe(false);
    expect(app.tabs).toHaveLength(2);
    expect(press("l", {}, field)).toEqual({ reached: true, prevented: false });
    expect(app.vault).toBe("unlocked");
    await fireEvent.click(within(field.closest("dialog")!).getByRole("button", { name: "Cancel" }));
    await answer;
  });

  it("an unknown key is swallowed and the menu stays; Backspace goes back, Esc and the leader close it", async () => {
    await start();
    const shell = focused();
    await leader();
    for (const init of [{}, { ctrlKey: true }, { altKey: true }]) expect(press("z", init, shell)).toEqual({ reached: false, prevented: true });
    expect(menu().open).toBe(true);
    await type("t");
    expect(entries()).toContain("X");
    await type("Backspace");
    expect(entries()).toContain("G");
    await type("Escape");
    expect(menu().open).toBe(false);
    expect(focused()).toBe(shell);
    await leader();
    // The held leader neither closes nor reopens it
    chord("K", { repeat: true });
    expect(menu().open).toBe(true);
    chord("K");
    await flush();
    expect(menu().open).toBe(false);
    expect(ipc.called("git_sync")).toBe(false);
  });

  it("with the leader's Ctrl+Shift still held, P is neither pull nor push", async () => {
    await start();
    await leader();
    chord("G");
    await flush();
    chord("P");
    await flush();
    expect(menu().open).toBe(true);
    expect(ipc.called("git_sync")).toBe(false);
  });

  it("works with the mouse and with Tab and Enter; a click beside it closes it", async () => {
    await start();
    await leader();
    await fireEvent.click(within(menu()).getByRole("menuitem", { name: /^T/ }));
    await fireEvent.click(within(menu()).getByRole("menuitem", { name: /^N/ }));
    await flush();
    expect(app.tabs).toHaveLength(2);
    await leader();
    await type("Tab", "Enter");
    // The first group that is not empty: the new tab is in no repository
    expect(entries()).toContain("X");
    await fireEvent.mouseDown(menu());
    expect(menu().open).toBe(false);
  });

  it("outside a repository the git group says why; the direct shortcut says it in a toast", async () => {
    await start();
    app.tabs[0].panes[0].localCwd = "/tmp";
    await flush();
    await leader();
    const git = within(menu()).getByRole("menuitem", { name: /^G/ }) as HTMLButtonElement;
    expect(git.disabled).toBe(true);
    const reason = git.title;
    await type("g");
    expect(menu().open).toBe(true);
    await type("Escape");
    chord("G");
    await flush();
    expect(toasts.map((x) => x.message)).toEqual([reason]);
  });

  it("Ctrl+Shift+G opens the changes of the focused terminal's repository", async () => {
    await start();
    chord("G");
    await waitFor(() => expect(ipc.argsOf("git_changed_files")[0]).toMatchObject({ path: "/r" }));
    press("Escape");
    await flush();
  });

  it("Z runs the last message's action, S F and S Q open the sidebar at their fields", async () => {
    await start();
    const undo = vi.fn();
    toast("Deleted web-1", "info", 6000, { label: "Undo", run: undo });
    toast("Copied");
    await leader();
    await type("z");
    expect(undo).toHaveBeenCalledOnce();
    expect(toasts.map((x) => x.message)).toEqual(["Copied"]);
    await leader();
    expect(entries()).not.toContain("Z");
    app.sidebarOpen = false;
    app.sidebarView = "projects";
    await type("s", "f");
    expect(focused().id).toBe("sessions-search");
    await leader();
    await type("s", "q");
    expect(focused().id).toBe("quick-connect");
  });

  it("G N asks for the new branch", async () => {
    await start();
    await leader();
    await type("g", "n");
    await fireEvent.click(within(await screen.findByRole("dialog", { name: "New branch" })).getByRole("button", { name: "Cancel" }));
    await flush();
  });

  it("stays shut behind a dialog, during an IME composition, while locked, recording a shortcut and in a captured remote screen", async () => {
    await start();
    const shell = focused();
    const tryLeader = async (target: Element, init: KeyboardEventInit = {}) => {
      chord("K", init, target);
      await flush();
      return menu().open;
    };
    const dialog = document.createElement("dialog");
    dialog.open = true;
    document.body.append(dialog);
    expect(await tryLeader(dialog)).toBe(false);
    dialog.remove();
    expect(await tryLeader(shell, { isComposing: true })).toBe(false);
    for (const mark of ["shortcutRecorder", "desktopCapture"]) {
      const el = document.createElement("button");
      el.dataset[mark] = "";
      document.body.append(el);
      expect(await tryLeader(el), mark).toBe(false);
      expect(chord("G", {}, el).reached, mark).toBe(true);
      el.remove();
    }
    app.vault = "locked";
    await flush();
    expect(await tryLeader(shell)).toBe(false);
  });

  it("locking and leaving the window close it", async () => {
    await start();
    await leader();
    await fireEvent.blur(window);
    expect(menu().open).toBe(false);
    await leader();
    app.vault = "locked";
    await flush();
    expect(menu().open).toBe(false);
  });

  it("text typed with AltGr stays text", async () => {
    await start();
    const shell = focused();
    // Turkish Q: AltGr+Q = @, AltGr+7 = {; German: AltGr+Q = @, AltGr+E = €; French: AltGr+à = @, AltGr+( = {
    for (const [key, code] of [["@", "KeyQ"], ["{", "Digit7"], ["€", "KeyE"], ["@", "Digit0"], ["{", "Digit4"], ["₺", "KeyT"]])
      expect(press(key, { code, ctrlKey: true, altKey: true }, shell), key).toEqual({ reached: true, prevented: false });
    expect(menu().open).toBe(false);
  });

  it("someone who already bound the menu's keys keeps the binding", async () => {
    settings.shortcuts = { leader: "", gitChanges: "", tabLeft: "", newTab: "Ctrl+Shift+K", toggleSidebar: "Ctrl+Shift+ArrowLeft" };
    await start(2);
    chord("K");
    await flush();
    expect(menu().open).toBe(false);
    expect(app.tabs).toHaveLength(3);
    const at = app.activeId;
    chord("ArrowLeft");
    expect(app.sidebarOpen).toBe(false);
    expect(app.activeId).toBe(at);
  });
});

describe("moving between tabs with the arrow keys", () => {
  it("reduced motion turns transitions off: a tiny duration made a shown tab visible too late for the focus", () => {
    const css = readFileSync("src/app.css", "utf8");
    const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce) {\n  *,"));
    expect(block.slice(0, block.indexOf("\n}"))).toMatch(/transition: none !important/);
  });

  const right = (init: KeyboardEventInit = {}) => chord("ArrowRight", init);
  const at = () => app.order.indexOf(app.activeId!);

  it("goes to the neighbor, wraps around, and the focus lands in its terminal", async () => {
    await start(3);
    const first = focused();
    expect(right()).toEqual({ reached: false, prevented: true });
    await flush();
    expect(at()).toBe(1);
    expect(focused().tagName).toBe("TEXTAREA");
    expect(focused()).not.toBe(first);
    expect(focused().closest("[data-tab-panel]")?.getAttribute("data-tab-panel")).toBe(app.activeId);
    right();
    right();
    await flush();
    expect(at()).toBe(0);
    expect(focused()).toBe(first);
    chord("ArrowLeft");
    expect(at()).toBe(2);
  });

  it("goes the way of the strip in RTL", async () => {
    settings.language = "ar";
    await start(3);
    await waitFor(() => expect(document.documentElement.dir).toBe("rtl"));
    right();
    expect(at()).toBe(2);
    chord("ArrowLeft");
    chord("ArrowLeft");
    expect(at()).toBe(1);
  });

  it("the focus lands in the file list, and on a remote screen's tab without giving it the keyboard", async () => {
    await start();
    const base = { shell: null, req: null, connecting: false, panes: [], layout: { cols: 1, rows: 1 }, focusedPane: "", sidePanel: false, follow: false, offerSave: false, reconnect: null };
    app.tabs.push({ ...base, id: "files", kind: "sftp", title: "files", connId: "c1" }, { ...base, id: "screen", kind: "vnc", title: "screen", connId: null });
    app.order.push("files", "screen");
    app.connections = { c1: { status: "connected" } } as never;
    await waitFor(() => expect(document.querySelector("table[role=grid]")).toBeTruthy());
    right();
    await flush();
    expect(app.activeId).toBe("files");
    expect(focused().matches("table[role=grid]")).toBe(true);
    right();
    await flush();
    expect(app.activeId).toBe("screen");
    expect(focused().getAttribute("data-tab-panel")).toBe("screen");
    // So the next press moves on
    right();
    await flush();
    expect(at()).toBe(0);
    expect(focused().tagName).toBe("TEXTAREA");
  });

  it("a connected remote screen on the way does not take the keyboard", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    await start();
    app.tabs.push({ shell: null, req: null, connecting: false, panes: [], layout: { cols: 1, rows: 1 }, focusedPane: "", sidePanel: false, follow: false, offerSave: false, reconnect: null, id: "screen", kind: "vnc", title: "screen", connId: "v1", vncMeta: { width: 800, height: 600, name: "screen" } });
    app.order.push("screen");
    app.connections = { v1: { label: "screen", profileId: null, status: "connected" } };
    await waitFor(() => expect(document.querySelector('[data-tab-panel="screen"] canvas')).toBeTruthy());
    right();
    await flush();
    expect(app.activeId).toBe("screen");
    expect(focused().getAttribute("data-tab-panel")).toBe("screen");
    // The next press is the app's, not the remote computer's
    expect(right().reached).toBe(false);
    await flush();
    expect(at()).toBe(0);
  });

  it("held down: one tab per frame, nothing after the release, and quick single presses all count", async () => {
    let next: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => ((next = cb), 1));
    await start(5);
    next?.(0);
    right();
    for (let i = 0; i < 4; i++) right({ repeat: true });
    expect(at()).toBe(1);
    next?.(0);
    right({ repeat: true });
    expect(at()).toBe(2);
    next?.(0);
    // A repeat that waited behind slow work, handled after the key was released
    const late = new KeyboardEvent("keydown", { key: "ArrowRight", code: "ArrowRight", ctrlKey: true, shiftKey: true, repeat: true, bubbles: true });
    Object.defineProperty(late, "timeStamp", { value: performance.now() - 400 });
    focused().dispatchEvent(late);
    await flush();
    expect(at()).toBe(2);
    right();
    right();
    expect(at()).toBe(4);
    next?.(0);
  });

  it("a view-only remote screen takes no keys: the app's work on it, its hidden field included", async () => {
    await start(2);
    for (const tag of ["textarea", "canvas"]) {
      const el = document.createElement(tag);
      el.dataset.desktopViewOnly = "";
      document.body.append(el);
      expect(chord("ArrowRight", {}, el).prevented, tag).toBe(true);
      el.remove();
    }
    expect(at()).toBe(0);
  });

  it("text fields keep selecting, a remote screen keeps the keys", async () => {
    await start(2);
    for (const tag of ["input", "textarea", "canvas"]) {
      const el = document.createElement(tag);
      document.body.append(el);
      expect(chord("ArrowRight", {}, el), tag).toEqual({ reached: true, prevented: false });
      el.remove();
    }
    expect(at()).toBe(0);
  });

  it("in the key menu T keeps open for the arrows: they walk and move tabs, Enter ends in the terminal, another entry runs and closes", async () => {
    await start(3);
    const [a, b, c] = app.order;
    await leader();
    await type("t", "ArrowRight", "ArrowRight");
    expect(menu().open).toBe(true);
    expect(app.activeId).toBe(c);
    press("ArrowLeft", { shiftKey: true });
    await flush();
    expect(app.order).toEqual([a, c, b]);
    expect(menu().open).toBe(true);
    await type("Enter");
    expect(menu().open).toBe(false);
    expect(focused().closest("[data-tab-panel]")?.getAttribute("data-tab-panel")).toBe(app.activeId);
    expect(focused().tagName).toBe("TEXTAREA");
    await leader();
    await type("t", "ArrowLeft", "r");
    expect(menu().open).toBe(false);
    expect(app.activeId).toBe(a);
    // The terminal walked to does not take the focus from the name
    expect(focused().getAttribute("aria-label")).toBe("Rename tab");
  });

  it("W and the arrows walk through the panes and resize them", async () => {
    await start();
    chord("D");
    await flush();
    const tab = activeTab()!;
    const [left, second] = tab.panes.map((p) => p.id);
    expect(tab.focusedPane).toBe(second);
    await leader();
    await type("w", "ArrowLeft");
    expect(tab.focusedPane).toBe(left);
    expect(menu().open).toBe(true);
    const before = JSON.stringify(tab.sizes);
    press("ArrowRight", { shiftKey: true });
    await flush();
    expect(JSON.stringify(tab.sizes)).not.toBe(before);
    await type("Escape");
    expect(menu().open).toBe(false);
    expect(tab.focusedPane).toBe(left);
  });
});
