// A window holding moved tabs (label tab-N): what it reports to the main window
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockWindows } from "@tauri-apps/api/mocks";
import { deferred, disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

// The IPC mock does not route emitTo: targeted events are recorded here
const sent = vi.hoisted(() => [] as { target: string; event: string; payload: Record<string, unknown> }[]);
vi.mock("@tauri-apps/api/event", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/event")>()),
  emitTo: async (target: string, event: string, payload: Record<string, unknown>) => void sent.push({ target, event, payload }),
}));
vi.mock("./windowRole", async (orig) => ({
  ...(await orig<typeof import("./windowRole")>()),
  windowLabel: () => "tab-1",
  tabWindow: true,
}));

let a: AppCtx;
let unlink: () => void;

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  sent.length = 0;
  a = await loadApp();
  mockWindows("tab-1");
  unlink = (await import("./tabWindows.svelte")).linkWindows();
  await settle();
});
afterEach(async () => {
  unlink();
  await disposeApp(a);
  clearMocks();
  vi.useRealTimers();
});

describe("tab window state", () => {
  it("the empty-window timeout does not close a local tab opened by the user", async () => {
    a.openLocal(null);
    a.setPaneTerm(a.app.tabs[0].panes[0], "term1");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(a.io.of("term_close")).toEqual([]);
    expect(a.io.of("tab_window_close")).toEqual([]);
    expect(a.app.tabs).toHaveLength(1);
  });

  it("sends its waiting agents again when the main window (re)loads, though they did not change", async () => {
    a.openLocal(null);
    a.applyStatusReport(a.app.tabs[0].panes[0], { id: "", state: "blocked", app: "claude" });
    a.flushSync();
    await settle();
    const states = () => sent.filter((c) => c.event === "tab-window-state").map((c) => [c.target, c.payload.waiting]);
    expect(states().at(-1)).toEqual(["main", 1]);
    const before = states().length;
    await a.io.emit("main-window-ready");
    await settle();
    expect(states().length).toBe(before + 1);
    expect(states().at(-1)).toEqual(["main", 1]);
  });

  it("reports its open projects, one per folder, so the main window can list them", async () => {
    a.io.handlers.git_head = () => null;
    a.openLocal(null);
    a.app.tabs[0].panes[0].localCwd = "/home/user/app";
    a.openLocal(null);
    a.app.tabs[1].panes[0].localCwd = "/home/user/app";
    a.flushSync();
    await settle();
    const last = sent.filter((c) => c.event === "tab-window-state").at(-1);
    expect(last?.payload.projects).toEqual([{ key: "\n/home/user/app", name: "app", path: "/home/user/app" }]);
  });

  it("closing the window while a tab is handed to the main window ends only the sessions that stay here", async () => {
    const tw = await import("./tabWindows.svelte");
    a.settings.confirmCloseTab = false;
    a.openLocal(null);
    const leaving = a.app.tabs[0];
    a.setPaneTerm(leaving.panes[0], "term-leaving");
    leaving.panes[0].source = { kind: "ssh", connId: "c-leaving", profileId: "p1", title: "web" };
    a.app.connections["c-leaving"] = { label: "web", profileId: "p1", status: "connected" };
    a.openLocal(null);
    a.setPaneTerm(a.app.tabs[1].panes[0], "term-staying");
    // Its text is still being collected (up to a few seconds)
    a.paneActions.set(leaving.panes[0].id, {
      clear() {},
      reset() {},
      jumpCommand: () => false,
      copyLastOutput() {},
      hasCommands: () => false,
      text: () => new Promise(() => {}),
      reattach: async () => {},
    });
    void tw.moveTabToWindow(leaving, "main");
    await settle();
    await a.io.emit("tab-move-claim", { to: "tab-1", from: "main", id: leaving.id });
    await settle();
    await a.io.emit("tauri://close-requested");
    await settle();
    expect(a.io.of("tab_window_close")).toHaveLength(1);
    expect(a.io.of("term_close")).toEqual([{ termId: "term-staying" }]);
    expect(a.io.of("ssh_disconnect")).toEqual([]);
  });

  it("closing the window during a connection attempt waits for it, so the new connection is not left open", async () => {
    a.settings.confirmCloseTab = false;
    a.io.handlers["plugin:dialog|message"] = () => "Yes";
    const attempt = deferred<unknown>();
    a.io.handlers.ssh_connect = () => attempt.promise;
    void a.openProfile({ id: "p1", name: "web", group: null, host: "192.0.2.10", port: 22, username: "alice", auth: "agent", keyPath: null, jumpProfileId: null, hasSecret: false });
    await settle();
    await a.io.emit("tauri://close-requested");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(a.app.tabs).toEqual([]);
    expect(a.io.of("tab_window_close")).toEqual([]);
    attempt.resolve({ status: "connected", connId: "c1" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(a.io.calls.map((c) => c.cmd).filter((c) => c === "ssh_disconnect" || c === "tab_window_close")).toEqual(["ssh_disconnect", "tab_window_close"]);
  });

  it("a connection attempt that never ends does not keep the window open", async () => {
    a.settings.confirmCloseTab = false;
    a.io.handlers["plugin:dialog|message"] = () => "Yes";
    a.io.handlers.ssh_connect = () => new Promise(() => {});
    void a.openProfile({ id: "p1", name: "web", group: null, host: "192.0.2.10", port: 22, username: "alice", auth: "agent", keyPath: null, jumpProfileId: null, hasSecret: false });
    await settle();
    await a.io.emit("tauri://close-requested");
    await vi.advanceTimersByTimeAsync(16_000);
    expect(a.io.of("tab_window_close")).toHaveLength(1);
  });
});
