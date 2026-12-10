// Moving tabs between windows: window role parsing, move rules, the hand-off protocol and quitting with tab windows open
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { isTabWindowLabel, tabWindow, windowLabel } from "./windowRole";
import { disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

// The IPC mock does not route emitTo: targeted events are recorded here
const sent = vi.hoisted(() => [] as { target: string; event: string; payload: Record<string, unknown> }[]);
vi.mock("@tauri-apps/api/event", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/event")>()),
  emitTo: async (target: string, event: string, payload: Record<string, unknown>) => void sent.push({ target, event, payload }),
}));

let a: AppCtx;
let tw: typeof import("./tabWindows.svelte");
let unlink: () => void;

beforeEach(async () => {
  localStorage.clear();
  sent.length = 0;
  a = await loadApp();
  tw = await import("./tabWindows.svelte");
  unlink = tw.linkWindows();
  await settle();
});
afterEach(async () => {
  unlink();
  await disposeApp(a);
  clearMocks();
});

const emitsTo = (event: string) => sent.filter((c) => c.event === event);

/** A local tab whose pane runs terminal `termId` */
function localTab(termId: string) {
  a.openLocal(null);
  const tab = a.app.tabs.at(-1)!;
  a.setPaneTerm(tab.panes[0], termId);
  return tab;
}

describe("window role", () => {
  it.each([
    ["main", false],
    ["tab-1", true],
    ["tab-27", true],
    ["tab-0", false],
    ["tab-", false],
    ["tab-1x", false],
    ["xtab-1", false],
  ])("%s → tab window: %s", (label, expected) => {
    expect(isTabWindowLabel(label)).toBe(expected);
  });

  it("outside Tauri this is the main window", () => {
    expect(windowLabel()).toBe("main");
    expect(tabWindow).toBe(false);
  });
});

describe("move rules", () => {
  it("only terminal tabs whose connections are their own and idle can move", () => {
    a.openForwards();
    expect(a.moveBlocker(a.app.tabs.at(-1)!)).toBe("tabs.moveUnsupported");

    const one = localTab("t1");
    expect(a.moveBlocker(one)).toBeNull();
    one.connecting = true;
    expect(a.moveBlocker(one)).toBe("tabs.moveBusy");
    one.connecting = false;

    // Two tabs with panes on the same SSH connection: moving one would split the connection's state
    const two = localTab("t2");
    for (const p of [one.panes[0], two.panes[0]]) p.source = { kind: "ssh", connId: "c1", profileId: "p1", title: "web" };
    expect(a.moveBlocker(one)).toBe("tabs.moveShared");
  });

  it("a blocked move only explains why: no window opens", async () => {
    const tab = localTab("t1");
    tab.connecting = true;
    await tw.moveTabToWindow(tab);
    expect(a.io.of("tab_window_open")).toEqual([]);
    expect(a.toasts.at(-1)?.message).toContain("Wait until the connection is ready");
    expect(a.app.tabs).toContain(tab);
  });
});

describe("hand-off", () => {
  it("moves a tab to a new window: the sessions stay open and the tab leaves only after the new window took over", async () => {
    const tab = localTab("t1");
    const paneId = tab.panes[0].id;
    a.paneActions.set(paneId, { clear() {}, reset() {}, text: () => "$ ls" });
    a.io.handlers.tab_window_open = () => "tab-1";

    const moving = tw.moveTabToWindow(tab);
    await settle();
    expect(a.io.of("tab_window_open")).toEqual([{ protected: false }]);
    expect(emitsTo("tab-move")).toEqual([]); // waits for the window to listen

    await a.io.emit("tab-window-ready", "tab-1");
    await settle();
    const [move] = emitsTo("tab-move");
    expect(move.target).toBe("tab-1");
    expect(move.payload).toMatchObject({ to: "tab-1", from: "main", id: tab.id });
    const moved = move.payload.moved as import("./app.svelte").MovedTab;
    expect(moved.tab.panes[0].termId).toBe("t1");
    expect(moved.scrollback[paneId]).toBe("$ ls");
    expect(a.app.tabs).toContain(tab); // not yet confirmed

    // A confirmation for another window or tab is not ours
    await a.io.emit("tab-moved", { to: "tab-2", id: tab.id });
    await settle();
    expect(a.app.tabs).toContain(tab);

    await a.io.emit("tab-moved", { to: "main", id: tab.id });
    await moving;
    expect(a.app.tabs).toEqual([]);
    expect(a.movedTerms.has("t1")).toBe(true); // TerminalPane will not close it
    expect(a.io.of("term_close")).toEqual([]);
    expect(a.io.of("app_show")).toEqual([]);
  });

  it("adopts a tab sent to this window: new ids, output redirected here and buffered until the pane takes it", async () => {
    const tab = localTab("t9");
    tab.panes[0].source = { kind: "ssh", connId: "c9", profileId: "p9", title: "db" };
    a.app.connections.c9 = { label: "db", profileId: "p9", status: "connected" };
    const moved = a.packTab(tab);
    a.closeTab(tab.id);
    expect(a.io.of("ssh_disconnect")).toHaveLength(1); // the closed original released c9

    await a.io.emit("tab-move", { to: "tab-2", from: "tab-1", id: "x", moved }); // for another window
    await settle();
    expect(a.app.tabs).toEqual([]);

    await a.io.emit("tab-move", { to: "main", from: "tab-1", id: "7", moved });
    await settle();
    const [adopted] = a.app.tabs;
    expect(adopted.id).not.toBe(moved.tab.id);
    expect(adopted.panes[0].id).not.toBe(moved.tab.panes[0].id);
    expect(adopted.focusedPane).toBe(adopted.panes[0].id);
    expect(a.app.connections.c9).toMatchObject({ label: "db", status: "connected" });
    const [attach] = a.io.of("term_attach");
    expect(attach.termId).toBe("t9");
    expect(emitsTo("tab-moved")).toEqual([{ target: "tab-1", event: "tab-moved", payload: { to: "tab-1", id: "7" } }]);

    // Output arriving before the pane mounts is kept for it
    const out = a.takeAdopted(adopted.panes[0].id)!;
    out.push(new Uint8Array([1]));
    const got: number[] = [];
    out.attach((b) => got.push(...b));
    out.push(new Uint8Array([2]));
    expect(got).toEqual([1, 2]);
    expect(a.takeAdopted(adopted.panes[0].id)).toBeUndefined();
  });

  it("a terminal that ended during the move shows as ended", async () => {
    const tab = localTab("gone");
    const moved = a.packTab(tab);
    a.closeTab(tab.id);
    a.io.handlers.term_attach = () => Promise.reject("err.term.notFound");
    await a.io.emit("tab-move", { to: "main", from: "tab-1", id: "1", moved });
    await settle();
    expect(a.app.tabs[0].panes[0]).toMatchObject({ termId: null, exited: true });
  });
});

describe("quitting with tab windows open", () => {
  it("counts the sessions and work tab windows report", async () => {
    a.settings.confirmCloseTab = true;
    a.io.handlers["plugin:dialog|message"] = () => "No";
    a.io.handlers.app_quit = () => null;
    await a.requestQuit();
    expect(a.io.of("app_quit")).toHaveLength(1); // nothing open: quits at once

    await a.io.emit("tab-window-state", { label: "tab-1", live: true, work: 2 });
    await a.requestQuit();
    expect(a.io.of("plugin:dialog|message")[0].message).toContain("2 unfinished transfers");
    expect(a.io.of("app_quit")).toHaveLength(1);

    await a.io.emit("tab-window-state", { label: "tab-1", closed: true });
    await a.requestQuit();
    expect(a.io.of("app_quit")).toHaveLength(2);
  });
});
