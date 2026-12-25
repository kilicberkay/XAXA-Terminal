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

describe("quitting", () => {
  it("waits until the other windows have saved, and not longer than 2 s for one that does not answer", async () => {
    await a.io.emit("tab-window-state", { label: "tab-1", terms: [], transfers: 0, agents: 0, waiting: 0 });
    await settle();
    let done = false;
    void a.settleBeforeQuit().then(() => (done = true));
    await settle();
    expect(emitsTo("tab-window-settle").map((e) => e.target)).toEqual(["tab-1"]);
    expect(done).toBe(false);
    await a.io.emit("tab-window-settled", "tab-1");
    await settle();
    expect(done).toBe(true);

    vi.useFakeTimers();
    try {
      done = false;
      void a.settleBeforeQuit().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(1_900);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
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

    // A shell still starting: the sender's late open result would close the session the receiver shows
    a.openLocal(null);
    const starting = a.app.tabs.at(-1)!;
    expect(a.moveBlocker(starting)).toBe("tabs.moveBusy");
    starting.panes[0].exited = true;
    expect(a.moveBlocker(starting)).toBeNull();
    // An SSH tab whose first connection failed starts no shell (it offers a retry): it can move
    starting.panes[0].exited = false;
    starting.kind = "ssh";
    expect(a.moveBlocker(starting)).toBeNull();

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
  /** Pane actions of a mounted pane: its text and whether its output was taken back */
  function actions(paneId: string, text: string) {
    const reattached: string[] = [];
    a.paneActions.set(paneId, {
      clear() {},
      reset() {},
      jumpCommand: () => false,
      copyLastOutput() {},
      hasCommands: () => false,
      text: async () => text,
      reattach: async () => void reattached.push(paneId),
    });
    return reattached;
  }

  it("a window label announced before is not taken for the new window that got it again", async () => {
    await a.io.emit("tab-window-ready", "tab-2"); // another window's move
    a.io.handlers.tab_window_open = () => "tab-2";
    const tab = localTab("t1");
    const moving = tw.moveTabToWindow(tab);
    await settle();
    expect(emitsTo("tab-move")).toEqual([]);
    await a.io.emit("tab-window-ready", "tab-2");
    await settle();
    expect(emitsTo("tab-move")).toHaveLength(1);
    await a.io.emit("tab-move-claim", { to: "main", from: "tab-2", id: tab.id });
    await moving;
  });

  it("the new window goes again when the tab closed while it opened", async () => {
    a.io.handlers.tab_window_open = () => "tab-3";
    const tab = localTab("t1");
    const moving = tw.moveTabToWindow(tab);
    await settle();
    a.closeTab(tab.id);
    await a.io.emit("tab-window-ready", "tab-3");
    await moving;
    expect(emitsTo("tab-move")).toEqual([]);
    expect(a.io.of("tab_window_close")).toEqual([{ label: "tab-3" }]);
  });

  it("a tab that moves here does not join Multi command by itself", async () => {
    const moved = a.packTab(localTab("t1"));
    expect(moved.tab.panes[0].joined).toBe(true);
    a.app.multiExec = true;
    a.io.handlers.term_attach = () => 1;
    const finish = await a.adoptTab(moved);
    expect(a.app.tabs.at(-1)!.panes[0].joined).toBe(false);
    finish(null);
  });

  it("a production pane joined by hand in the other window stays out here until it is joined again", async () => {
    const profiles = [{ id: "tel1", name: "core", color: "red", protocol: "telnet", host: "192.0.2.1", port: 23 }] as never;
    Object.assign(a.app, { profiles, profilesStatus: "ready" });
    const tab = localTab("local");
    await a.launchInNewPane(tab, { kind: "telnet", profile: a.app.profiles[0] });
    a.setPaneTerm(tab.panes[1], "prod");
    a.setMultiExec(true);
    a.setJoined(tab.panes[1], true);
    // As it goes over to the other window
    const moved = JSON.parse(JSON.stringify(a.packTab(tab))) as import("./app.svelte").MovedTab;
    expect(moved.tab.panes[1].joined).toBe(true);

    // The new window: Multi command is off, and turned on before the profiles are loaded
    a.setMultiExec(false);
    a.app.tabs = [];
    a.app.order = [];
    Object.assign(a.app, { profiles: [], profilesStatus: "loading" });
    a.io.handlers.term_attach = () => 1;
    (await a.adoptTab(moved))({});
    const [local, prod] = a.app.tabs[0].panes;
    a.setMultiExec(true);
    a.sendInput(local, "x");
    Object.assign(a.app, { profiles, profilesStatus: "ready" });
    a.sendInput(local, "x");
    await settle();
    expect(a.io.of("term_write").map((w) => w.termId)).toEqual(["local", "local"]);
    expect(prod.joined).toBe(false);
    a.setJoined(prod, true);
    await settle();
    expect(prod.joined).toBe(true);
  });

  it("moves a tab to a new window: the sessions stay open, the text goes once the receiver took the output", async () => {
    const tab = localTab("t1");
    tab.req = { host: "192.0.2.10", port: 22, username: "u", auth: "password", keyPath: null, profileId: null,
      secret: "hunter2", saveSecret: true, jumpProfileId: null, jumpSecrets: { j: "pw" } } as never;
    const paneId = tab.panes[0].id;
    actions(paneId, "$ ls");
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
    expect(JSON.stringify(moved)).not.toMatch(/hunter2|"pw"|secret/i);
    expect(moved).not.toHaveProperty("scrollback");
    expect(a.app.tabs).toContain(tab); // not yet claimed

    // A claim from another window is refused
    await a.io.emit("tab-move-claim", { to: "main", from: "tab-2", id: tab.id });
    await settle();
    expect(emitsTo("tab-moved").at(-1)).toMatchObject({ target: "tab-2", payload: { scrollback: null } });

    await a.io.emit("tab-move-claim", { to: "main", from: "tab-1", id: tab.id });
    await moving;
    expect(emitsTo("tab-moved").at(-1)).toEqual({
      target: "tab-1",
      event: "tab-moved",
      payload: { to: "tab-1", from: "main", id: tab.id, scrollback: { [paneId]: "$ ls" } },
    });
    expect(a.app.tabs).toEqual([]);
    expect(a.movedTerms.has("t1")).toBe(true); // TerminalPane will not close it
    expect(a.io.of("term_close")).toEqual([]);
    expect(a.io.of("app_show")).toEqual([]);
  });

  it("a claim after the sender gave up is refused and the output comes back to the sender", async () => {
    vi.useFakeTimers();
    try {
      const tab = localTab("t1");
      const reattached = actions(tab.panes[0].id, "$ ls");
      const moving = tw.moveTabToWindow(tab, "tab-1");
      await vi.advanceTimersByTimeAsync(30_000);
      await moving;
      expect(a.toasts.at(-1)?.kind).toBe("error");
      expect(a.app.tabs).toContain(tab);
      expect(reattached).toHaveLength(1);

      // The receiver attached late and claims: refused, the sender takes the output back again and keeps the tab
      await a.io.emit("tab-move-claim", { to: "main", from: "tab-1", id: tab.id });
      await vi.advanceTimersByTimeAsync(0);
      expect(emitsTo("tab-moved").at(-1)?.payload).toMatchObject({ scrollback: null });
      expect(reattached).toHaveLength(2);
      a.closeTab(tab.id);
      expect(a.io.of("term_close")).toEqual([]); // TerminalPane closes it on unmount; the tab was not handed over
      expect(a.movedTerms.has("t1")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a tab handed over cannot be closed here while its text is collected", async () => {
    const tab = localTab("t1");
    let release!: (s: string) => void;
    a.paneActions.set(tab.panes[0].id, {
      clear() {},
      reset() {},
      jumpCommand: () => false,
      copyLastOutput() {},
      hasCommands: () => false,
      text: () => new Promise((r) => (release = r)),
      reattach: async () => {},
    });
    const moving = tw.moveTabToWindow(tab, "tab-1");
    await settle();
    await a.io.emit("tab-move-claim", { to: "main", from: "tab-1", id: tab.id });
    await settle();
    a.closeTab(tab.id); // e.g. the close button during the move
    expect(a.app.tabs).toContain(tab);
    release("$ ");
    await moving;
    expect(a.app.tabs).toEqual([]);
    expect(a.movedTerms.has("t1")).toBe(true);
  });

  it("adopts a tab sent to this window: new ids, output buffered until the sender's text came", async () => {
    const tab = localTab("t9");
    tab.panes[0].source = { kind: "ssh", connId: "c9", profileId: "p9", title: "db" };
    a.app.connections.c9 = { label: "db", profileId: "p9", status: "connected" };
    const oldPane = tab.panes[0].id;
    const moved = a.packTab(tab);
    a.closeTab(tab.id);
    await settle();
    expect(a.io.of("ssh_disconnect")).toHaveLength(1); // the closed original released c9
    a.io.handlers.term_attach = () => 4;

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
    // Claimed only after the attach: from then on nothing printed goes to the sender
    expect(emitsTo("tab-move-claim")).toEqual([
      { target: "tab-1", event: "tab-move-claim", payload: { to: "tab-1", from: "main", id: "7" } },
    ]);

    const out = a.takeAdopted(adopted.panes[0].id)!;
    expect(out.gen).toBe(4);
    out.push(new Uint8Array([1]));
    const got: (string | number)[] = [];
    out.attach((text) => got.push(text), (b) => got.push(...b));
    out.push(new Uint8Array([2]));
    expect(got).toEqual([]); // the sender's text is not here yet
    await a.io.emit("tab-moved", { to: "main", from: "tab-1", id: "7", scrollback: { [oldPane]: "$ top" } });
    await settle();
    out.push(new Uint8Array([3]));
    expect(got).toEqual(["$ top", 1, 2, 3]);
    expect(a.takeAdopted(adopted.panes[0].id)).toBeUndefined();
  });

  it("does not mix up accept and reject replies of tabs with the same id in two windows", async () => {
    const first = a.packTab(localTab("t1"));
    const second = a.packTab(localTab("t2"));
    a.closeAllTabs();
    a.io.handlers.term_attach = () => 1;
    await a.io.emit("tab-move", { to: "main", from: "tab-1", id: "7", moved: first });
    await a.io.emit("tab-move", { to: "main", from: "tab-2", id: "7", moved: second });
    await settle();
    expect(a.app.tabs).toHaveLength(2);
    await a.io.emit("tab-moved", { to: "main", from: "tab-1", id: "7", scrollback: null });
    await a.io.emit("tab-moved", { to: "main", from: "tab-2", id: "7", scrollback: {} });
    await settle();
    expect(a.app.tabs.map((t) => t.panes[0].termId)).toEqual(["t2"]);
  });

  it("the same tab can be moved again after a window open error", async () => {
    const tab = localTab("retry");
    a.io.handlers.tab_window_open = () => Promise.reject("window failed");
    await tw.moveTabToWindow(tab);
    expect(a.toasts.at(-1)?.message).toContain("window failed");
    const move = tw.moveTabToWindow(tab, "tab-2");
    await tw.moveTabToWindow(tab, "tab-3");
    expect(emitsTo("tab-move")).toHaveLength(1);
    await a.io.emit("tab-move-claim", { to: "main", from: "tab-2", id: tab.id });
    await move;
    expect(a.movedTerms.has("retry")).toBe(true);
  });

  it("a refused claim lets the adopted tab go without ending its sessions", async () => {
    const tab = localTab("t9");
    const moved = a.packTab(tab);
    a.closeTab(tab.id);
    await a.io.emit("tab-move", { to: "main", from: "tab-1", id: "7", moved });
    await settle();
    expect(a.app.tabs).toHaveLength(1);
    await a.io.emit("tab-moved", { to: "main", from: "tab-1", id: "7", scrollback: null });
    await settle();
    expect(a.app.tabs).toEqual([]);
    expect(a.movedTerms.has("t9")).toBe(true);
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

  it("waiting agents reported by tab windows add up until the window closes", async () => {
    await a.io.emit("tab-window-state", { label: "tab-1", live: true, work: 0, waiting: 2, projects: [{ key: "\n/w/app", name: "app" }] });
    await a.io.emit("tab-window-state", { label: "tab-2", live: true, work: 0, waiting: 1 });
    expect(a.otherWaiting()).toBe(3);
    // Its open projects come along (an older window sends none)
    expect(a.otherWindows.get("tab-1")?.projects).toEqual([{ key: "\n/w/app", name: "app" }]);
    expect(a.otherWindows.get("tab-2")?.projects).toEqual([]);
    const focused: string[] = [];
    a.io.handlers.tab_window_focus = (args) => {
      focused.push(String(args.label));
      return null;
    };
    expect(a.focusOtherWaitingWindow()).toBe(true);
    expect(a.focusOtherWaitingWindow()).toBe(true);
    await settle();
    expect(focused).toEqual(["tab-1", "tab-2"]);
    await a.io.emit("tab-window-state", { label: "tab-1", closed: true });
    expect(a.otherWaiting()).toBe(1);
    await a.io.emit("tab-window-destroyed", "tab-2");
    expect(a.otherWaiting()).toBe(0);
  });

  it("error and done counters reach agents in tab windows like waiting does", async () => {
    await a.io.emit("tab-window-state", { label: "tab-1", live: true, work: 0, waiting: 0, done: 1 });
    await a.io.emit("tab-window-state", { label: "tab-2", live: true, work: 0, waiting: 0, error: 1 });
    const focused: string[] = [];
    a.io.handlers.tab_window_focus = (args) => {
      focused.push(String(args.label));
      return null;
    };
    expect(a.focusNextAgent("error")).toBe(true);
    expect(a.focusNextAgent("done")).toBe(true);
    expect(a.focusNextAgent("working")).toBe(false);
    await settle();
    expect(focused).toEqual(["tab-2", "tab-1"]);
  });

  it.each(["blocked", "error", "done"] as const)("%s: agents here and in every other window take turns", async (state) => {
    for (let i = 0; i < 2; i++) {
      a.openLocal(null);
      a.applyStatusReport(a.app.tabs.at(-1)!.panes[0], { id: "", state, app: "codex" });
    }
    const [one, two] = a.app.tabs;
    const count = state === "blocked" ? { waiting: 1 } : { waiting: 0, [state]: 1 };
    for (const label of ["tab-1", "tab-2"]) await a.io.emit("tab-window-state", { label, live: true, work: 0, ...count });
    let shown = "";
    a.io.handlers.tab_window_focus = (args) => {
      shown = String(args.label);
      return null;
    };
    a.app.activeId = one.id;
    const visits: string[] = [];
    for (let i = 0; i < 8; i++) {
      shown = "";
      expect(a.focusNextAgent(state)).toBe(true);
      await settle();
      visits.push(shown || (a.app.activeId === one.id ? "one" : "two"));
    }
    expect(visits).toEqual(["two", "tab-1", "tab-2", "one", "two", "tab-1", "tab-2", "one"]);
    expect(a.app.tabs.map((t) => t.id)).toEqual([one.id, two.id]);
  });

  it("on start the main window asks tab windows for their state (a reloaded page knows none)", async () => {
    unlink();
    const { listen } = await import("@tauri-apps/api/event");
    const hello = vi.fn();
    await listen("main-window-ready", hello);
    unlink = tw.linkWindows();
    await settle();
    expect(hello).toHaveBeenCalledOnce();
  });

  it("a crashed tab window no longer counts when quitting", async () => {
    await a.io.emit("tab-window-state", { label: "tab-1", live: true, work: 0 });
    expect(a.otherWindows.has("tab-1")).toBe(true);
    await a.io.emit("tab-window-destroyed", "tab-1");
    expect(a.otherWindows.has("tab-1")).toBe(false);
  });

  it("a new window whose page never loads is closed", async () => {
    vi.useFakeTimers();
    try {
      const tab = localTab("t1");
      a.io.handlers.tab_window_open = () => "tab-3";
      const moving = tw.moveTabToWindow(tab);
      await vi.advanceTimersByTimeAsync(30_000);
      await moving;
      expect(a.io.of("tab_window_close")).toEqual([{ label: "tab-3" }]);
      expect(a.app.tabs).toContain(tab);
    } finally {
      vi.useRealTimers();
    }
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

describe("vault reset in another window", () => {
  const SESSION = "xaxa.session";
  /** What the backend and the resetting window do: vault-locked, vault-reset, the shared session record removed */
  async function resetElsewhere(): Promise<void> {
    localStorage.removeItem(SESSION);
    await a.io.emit("vault-locked", null);
    await a.io.emit("vault-reset", null);
    await settle();
  }

  beforeEach(async () => {
    const { onVaultLocked } = await import("./api");
    await onVaultLocked(a.vaultLocked);
    a.app.vault = "unlocked";
    await a.vaultOpened();
    await settle(); // the session restore, without which nothing is saved
    localTab("t1");
    a.flushSync();
    dispatchEvent(new Event("beforeunload"));
    expect(localStorage.getItem(SESSION)).toContain("tabs");
  });

  it("removes the old owner's tabs here too, and never saves them again", async () => {
    await resetElsewhere();
    expect(a.app.vault).toBe("setup");
    expect(a.app.tabs).toEqual([]);
    expect(a.closedTabCount()).toBe(0);
    a.flushSync();
    dispatchEvent(new Event("beforeunload"));
    expect(JSON.parse(localStorage.getItem(SESSION) ?? '{"tabs":[]}').tabs).toEqual([]);
  });

  it("follows into the new vault, without the old tabs", async () => {
    await resetElsewhere();
    a.io.handlers.vault_status = () => ({ exists: true, unlocked: true, legacyProfiles: false, id: "new" });
    await a.io.emit("vault-unlocked", null);
    await settle();
    expect(a.app.vault).toBe("unlocked");
    expect(a.app.tabs).toEqual([]);
  });

  it("a plain lock keeps the tabs", async () => {
    await a.io.emit("vault-locked", null);
    await settle();
    expect(a.app.vault).toBe("locked");
    expect(a.app.tabs).toHaveLength(1);
  });
});
