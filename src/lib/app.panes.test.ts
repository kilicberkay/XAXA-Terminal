// app.svelte.ts: panes, pane sources, sizing/zoom, and Projects view pane actions
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { Profile } from "./api";
import { answering, deferred, disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

let a: AppCtx;

const prof = (id: string, extra: Partial<Profile> = {}): Profile => ({
  id,
  name: `server-${id}`,
  group: null,
  host: `${id}.example`,
  port: 22,
  username: "root",
  auth: "password",
  keyPath: null,
  jumpProfileId: null,
  hasSecret: true,
  ...extra,
});

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers();
  a = await loadApp();
});
afterEach(async () => {
  await disposeApp(a);
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tab = (i = -1) => a.app.tabs.at(i)!;
const lastToast = () => a.toasts.at(-1);
/** Opens an SSH tab that returns connected */
async function sshTab(p = prof("p1"), connId = "c1") {
  a.io.handlers.ssh_connect = () => ({ status: "connected", connId });
  await a.openProfile(p, "ssh");
  return tab();
}

describe("panes", () => {
  it("splitPane: direction, focus; switches to a grid when a row of 4 is full; at most 9 panes", () => {
    a.openLocal(null);
    const t = tab();
    a.splitPane(t, "col");
    expect(t.layout).toEqual({ cols: 1, rows: 2 });
    expect(t.focusedPane).toBe(t.panes[1].id);
    a.splitPane(t);
    a.splitPane(t);
    expect(t.panes).toHaveLength(4);
    expect(t.layout).toEqual({ cols: 1, rows: 4 });
    a.splitPane(t);
    expect(t.layout).toEqual({ cols: 3, rows: 2 });
    for (let i = 0; i < 4; i++) a.splitPane(t);
    expect(t.panes).toHaveLength(9);
    expect(t.layout).toEqual({ cols: 3, rows: 3 });
    a.splitPane(t);
    expect(t.panes).toHaveLength(9);
    expect(lastToast()?.message).toBe("You can open up to 9 panes");
    expect(new Set(t.panes.map((p) => p.id)).size).toBe(9);
  });

  it("splitPane: splitting vertically in a side-by-side layout switches to the main-pane grid", () => {
    a.openLocal(null);
    const t = tab();
    a.splitPane(t, "row");
    expect(t.layout).toEqual({ cols: 2, rows: 1 });
    a.splitPane(t, "col");
    expect(t.layout).toEqual({ cols: 2, rows: 2, main: true });
    a.splitPane(t, "col");
    expect(t.layout).toEqual({ cols: 2, rows: 2 });
  });

  it("setLayout: opens missing panes, moves the focused pane to the chosen cell; a smaller layout hides, a larger brings back", () => {
    a.openLocal(null);
    const t = tab();
    const first = t.panes[0].id;
    t.sizes = { cols: [0.7, 0.3], rows: [1] };
    a.setLayout(t, { cols: 2, rows: 2, main: true }, 2);
    expect(t.panes).toHaveLength(3);
    expect(t.panes[2].id).toBe(first);
    expect(t.focusedPane).toBe(first);
    expect(t.sizes).toBeNull();
    a.setLayout(t, { cols: 3, rows: 3 });
    expect(t.panes).toHaveLength(9);
    expect(t.panes[2].id).toBe(first); // without a cell the position doesn't change
    const order = t.panes.map((p) => p.id);
    t.focusedPane = order[7];
    a.setLayout(t, { cols: 1, rows: 1 });
    expect(t.layout).toEqual({ cols: 1, rows: 1 });
    expect(t.panes).toHaveLength(9); // none closed
    expect(t.panes[0].id).toBe(order[7]); // the focused pane stayed visible
    expect(a.hiddenPanes(t)).toHaveLength(8);
    expect(a.visibleCount(t)).toBe(1);
    a.setLayout(t, { cols: 3, rows: 3 });
    expect(t.panes).toHaveLength(9); // hidden ones came back, no new shell opened
    expect(a.hiddenPanes(t)).toEqual([]);
  });

  it("showPane: a hidden pane comes to the focused cell, the focused one is hidden", () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 2 });
    a.setLayout(t, { cols: 2, rows: 1 });
    const [p1, p2, p3, p4] = t.panes;
    t.focusedPane = p2.id;
    a.showPane(t, p4);
    expect(t.panes.map((p) => p.id)).toEqual([p1.id, p4.id, p3.id, p2.id]);
    expect(t.focusedPane).toBe(p4.id);
    a.showPane(t, p1); // already visible: only focuses
    expect(t.focusedPane).toBe(p1.id);
    expect(t.panes[0]).toBe(p1);
  });

  it("closeHiddenPanes: asks for confirmation; untouched on cancel, closes only hidden ones on confirm", async () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 2 });
    a.setLayout(t, { cols: 2, rows: 1 });
    const visible = t.panes.slice(0, 2).map((p) => p.id);
    let run = a.closeHiddenPanes(t);
    expect(a.prompt.current).toMatchObject({ type: "confirm", body: "Hidden terminals: 2. Commands running in them will stop." });
    a.answer(a.prompt.current!, false);
    await run;
    expect(t.panes).toHaveLength(4);
    run = a.closeHiddenPanes(t);
    a.answer(a.prompt.current!, true);
    await run;
    expect(t.panes.map((p) => p.id)).toEqual(visible);
    expect(t.layout).toEqual({ cols: 2, rows: 1 });
    await a.closeHiddenPanes(t); // doesn't ask without hidden panes
    expect(a.prompt.current).toBeNull();
  });

  it("closeHiddenPanes closes the panes it asked about, not ones hidden meanwhile", async () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 3, rows: 1 });
    a.setLayout(t, { cols: 2, rows: 1 });
    const [p1, p2, p3] = t.panes;
    const run = a.closeHiddenPanes(t);
    a.setLayout(t, { cols: 1, rows: 1 });
    a.answer(a.prompt.current!, true);
    await run;
    expect(t.panes).not.toContain(p3);
    expect(t.panes.map((p) => p.id).sort()).toEqual([p1.id, p2.id].sort());
  });

  it("a connected remote desktop asks before its tab closes; a disconnected one does not", async () => {
    a.settings.confirmCloseTab = true;
    a.io.handlers.rdp_connect = () => ({ status: "connected", connId: "r1", width: 1280, height: 720, name: "" });
    await a.openProfile(prof("r", { protocol: "rdp", port: 3389 }));
    await settle();
    expect(await answering(a, a.confirmCloseTabs([tab()]), false)).not.toBeNull();
    a.app.connections.r1.status = "closed";
    expect(await answering(a, a.confirmCloseTabs([tab()]), false)).toBeNull();
  });

  it("disconnecting a session closes its panes in other tabs and leaves other servers' panes open", async () => {
    a.settings.confirmCloseTab = false;
    const [p1, p2] = [prof("p1"), prof("p2")];
    a.app.profiles = [p1, p2];
    const t = await sshTab(p1, "c1");
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await a.launchInNewPane(t, { kind: "ssh", profile: p2 });
    await settle();
    expect(a.profileSessions("p2")).toEqual([{ tab: t, pane: t.panes[1] }]);
    const other = t.panes[1];
    await a.disconnectProfile("p1");
    await settle();
    expect(a.app.tabs).toEqual([t]);
    expect(t.panes).toEqual([other]);
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c1" }]);
    await a.disconnectProfile("p2");
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c1" }, { connId: "c2" }]);
  });

  it("with hidden panes: the next one replaces a closed visible pane; a new pane goes before the hidden ones", () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 2 });
    a.setLayout(t, { cols: 1, rows: 1 });
    const [p1, p2] = t.panes;
    a.closePane(t, p1.id);
    expect(t.layout).toEqual({ cols: 1, rows: 1 });
    expect(t.panes[0]).toBe(p2);
    expect(t.focusedPane).toBe(p2.id);
    a.splitPane(t, "row");
    expect(t.layout).toEqual({ cols: 2, rows: 1 });
    expect(t.panes).toHaveLength(4);
    expect(t.panes[1].id).toBe(t.focusedPane); // the new pane is in a visible cell
  });

  it("focusAdjacentPane doesn't move to hidden panes", () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 2 });
    a.setLayout(t, { cols: 2, rows: 1 });
    const [p1, p2] = t.panes;
    t.focusedPane = p2.id;
    a.focusAdjacentPane(t, 1);
    expect(t.focusedPane).toBe(p1.id);
  });

  it("setLayout: no new pane opens on a disconnected SSH", async () => {
    const ssh = await sshTab();
    a.app.connections.c1.status = "closed";
    a.setLayout(ssh, { cols: 2, rows: 2 });
    expect(ssh.panes).toHaveLength(1);
    expect(ssh.layout).toEqual({ cols: 1, rows: 1 });
  });

  it("closePane: empty rows and columns are dropped; one empty cell may remain in a grid", () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 3, rows: 3 });
    for (let i = 0; i < 3; i++) a.closePane(t, t.panes[8 - i].id);
    expect(t.layout).toEqual({ cols: 3, rows: 2 });
    a.closePane(t, t.panes[0].id);
    expect(t.layout).toEqual({ cols: 3, rows: 2 }); // 5 panes, one empty cell
    a.closePane(t, t.panes[0].id);
    a.closePane(t, t.panes[0].id);
    expect(t.layout).toEqual({ cols: 3, rows: 1 });
    a.closePane(t, t.panes[0].id);
    expect(t.layout).toEqual({ cols: 2, rows: 1 });
    a.closePane(t, t.panes[0].id);
    expect(t.layout).toEqual({ cols: 1, rows: 1 });

    a.setLayout(t, { cols: 2, rows: 3, main: true });
    a.closePane(t, t.panes[3].id);
    expect(t.layout).toEqual({ cols: 2, rows: 2, main: true });
    a.closePane(t, t.panes[2].id);
    expect(t.layout).toEqual({ cols: 2, rows: 1 });
  });

  it("focusAdjacentPane: vertical moves in a grid skip a row", () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 2 });
    const ids = t.panes.map((p) => p.id);
    t.focusedPane = ids[0];
    a.focusAdjacentPane(t, 1, true);
    expect(t.focusedPane).toBe(ids[2]);
    a.focusAdjacentPane(t, 1);
    expect(t.focusedPane).toBe(ids[3]);
    a.focusAdjacentPane(t, 1, true);
    expect(t.focusedPane).toBe(ids[1]);
  });

  it("focusAdjacentPane: vertical moves stay in the column and skip empty cells", () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 2 });
    a.closePane(t, t.panes[3].id);
    expect(t.layout).toEqual({ cols: 2, rows: 2 }); // three panes, the bottom-right cell is empty
    const [topLeft, topRight, bottomLeft] = t.panes.map((p) => p.id);
    t.focusedPane = topRight;
    a.focusAdjacentPane(t, 1, true);
    expect(t.focusedPane).toBe(topRight); // nothing below it
    t.focusedPane = topLeft;
    a.focusAdjacentPane(t, -1, true);
    expect(t.focusedPane).toBe(bottomLeft); // wraps within the column
    a.focusAdjacentPane(t, 1, true);
    expect(t.focusedPane).toBe(topLeft);
  });

  it("splitPane: no effect for SFTP/forwards; a disconnected SSH can't be split", async () => {
    a.openForwards();
    a.splitPane(tab());
    expect(tab().panes).toEqual([]);
    const ssh = await sshTab();
    a.app.connections.c1.status = "closed";
    a.splitPane(ssh);
    expect(ssh.panes).toHaveLength(1);
    expect(lastToast()?.message).toBe("The connection must be open to split");
    a.app.connections.c1.status = "connected";
    a.splitPane(ssh);
    expect(ssh.panes).toHaveLength(2);
  });

  it("closePane: if the focused one closes the first pane gets focus; the last pane closes the tab", () => {
    a.openLocal(null);
    const t = tab();
    a.splitPane(t);
    a.splitPane(t);
    const [p1, p2, p3] = t.panes.map((p) => p.id);
    a.closePane(t, p2);
    expect(t.focusedPane).toBe(p3);
    a.closePane(t, p3);
    expect(t.focusedPane).toBe(p1);
    a.closePane(t, p1);
    expect(a.app.tabs).toEqual([]);
  });

  it("keeps the pane, tab and app while an agent runs, even with the global confirmation off", async () => {
    a.settings.confirmCloseTab = false;
    a.openLocal(null);
    const t = tab();
    a.splitPane(t);
    const p = t.panes[1];
    a.setPaneTerm(p, "t2");
    a.applyStatusReport(p, { id: "", state: "blocked", app: "codex" });
    a.io.handlers["plugin:dialog|message"] = () => "No";
    expect(await answering(a, a.requestClosePane(t, p.id), false)).toContain("still running");
    expect(t.panes).toHaveLength(2);
    const tabs = a.confirmCloseTabs([t]);
    expect(await answering(a, tabs, false)).toContain("still running");
    expect(await tabs).toBe(false);
    await a.requestQuit();
    expect(a.io.of("app_quit")).toHaveLength(0);
    expect(a.io.of("plugin:dialog|message")).toHaveLength(1);
    await answering(a, a.requestClosePane(t, p.id), true);
    expect(t.panes).toHaveLength(1);
  });

  it("requestClosePane: if the setting is on, asks only for a live pane; on the last pane closes with the tab confirmation; closes request focus", async () => {
    a.openLocal(null);
    const t = tab();
    a.splitPane(t);
    a.splitPane(t);
    const [p1, p2, p3] = t.panes;
    a.setPaneTerm(p1, "t1");
    a.setPaneTerm(p2, "t2");
    a.markExited(p2, 0);
    const seq = a.app.focusSeq;

    // Setting off: no question
    a.settings.confirmCloseTab = false;
    await a.requestClosePane(t, p3.id);
    expect(t.panes).toHaveLength(2);
    expect(a.app.focusSeq).toBe(seq + 1);

    a.settings.confirmCloseTab = true;
    expect(await answering(a, a.requestClosePane(t, p2.id), false)).toBeNull(); // ended: closes without asking
    expect(t.panes.map((p) => p.id)).toEqual([p1.id]);

    a.splitPane(t);
    expect(await answering(a, a.requestClosePane(t, p1.id), false)).not.toBeNull(); // live: asks, stays when declined
    expect(t.panes).toHaveLength(2);
    await answering(a, a.requestClosePane(t, p1.id), true);
    expect(t.panes).toHaveLength(1);

    a.setPaneTerm(t.panes[0], "t9");
    expect(await answering(a, a.requestClosePane(t, t.panes[0].id), true)).not.toBeNull(); // last pane: tab confirmation
    expect(a.app.tabs).toEqual([]);
    a.settings.confirmCloseTab = false;
  });

  it("closing a project terminal shows its project's next terminal, then another project's; other tabs keep the neighbor", async () => {
    a.settings.confirmCloseTab = false;
    for (const cwd of ["/w/a", "/w/b", "/w/a"]) a.openLocalIn(null, cwd);
    a.openLocal(null);
    const [a1, b1, a2, plain] = [...a.app.tabs];
    a.app.activeId = a1.id;
    await a.requestClosePane(a1, a1.panes[0].id);
    expect(a.app.activeId).toBe(a2.id);
    await a.requestClosePane(a2, a2.panes[0].id);
    expect(a.app.activeId).toBe(b1.id);
    await a.requestClosePane(b1, b1.panes[0].id);
    expect(a.app.activeId).toBe(plain.id);
  });

  it("the reopen toast brings back that terminal, not the last closed one; split panes too; plain tabs get no toast", async () => {
    a.settings.confirmCloseTab = false;
    a.openLocalIn(null, "/w/a");
    const t = tab();
    await a.requestClosePane(t, t.panes[0].id);
    const undo = lastToast()!.action!.run;
    a.openLocal(null);
    a.closeTab(tab().id);
    undo();
    expect(a.app.tabs.map((x) => x.panes[0].localCwd)).toEqual(["/w/a"]);
    expect(a.closedTabCount()).toBe(1);
    // Used up: a second run opens nothing
    undo();
    expect(a.app.tabs).toHaveLength(1);

    a.splitPane(tab(), "row", { localCwd: "/w/a" });
    await a.requestClosePane(tab(), tab().panes[1].id);
    lastToast()!.action!.run();
    expect(a.app.tabs.map((x) => x.panes[0].localCwd)).toEqual(["/w/a", "/w/a"]);

    a.toasts.length = 0;
    a.openLocal(null);
    a.splitPane(tab());
    await a.requestClosePane(tab(), tab().panes[1].id);
    expect(a.toasts).toHaveLength(0);
  });

  it("closing tabs that would cancel transfers asks even with the setting off; a connection another tab keeps doesn't count", async () => {
    a.settings.confirmCloseTab = false;
    a.io.handlers.sftp_upload = () => new Promise(() => {});
    let answer = "No";
    a.io.handlers["plugin:dialog|message"] = () => answer;
    const ssh = await sshTab();
    await a.openProfile(prof("p1"), "sftp");
    const sftp = tab();
    expect(sftp.connId).toBe("c1");
    const { enqueue } = await import("./transfers.svelte");
    enqueue({ connId: "c1", direction: "upload", from: "/l/a", to: "/r/a", name: "a" });
    enqueue({ connId: "c1", direction: "upload", from: "/l/b", to: "/r/b", name: "b" }, undefined, true);
    await settle();

    expect(await answering(a, a.confirmCloseTabs([sftp]), false)).toBeNull(); // the SSH tab keeps c1 open

    expect(await answering(a, a.confirmCloseTabs([ssh, sftp]), false)).toContain("2 unfinished transfers");

    // Quitting asks the same way and quits only when confirmed
    a.io.handlers.app_quit = () => null;
    await a.requestQuit();
    expect(a.io.of("app_quit")).toEqual([]);
    answer = "Yes";
    await a.requestQuit();
    expect(a.io.of("plugin:dialog|message")).toHaveLength(2);
    expect(a.io.of("app_quit")).toHaveLength(1);
  });

  it("a failed transfer waiting for its automatic retry counts as pending work", async () => {
    a.settings.confirmCloseTab = false;
    a.io.handlers.sftp_upload = () => Promise.reject('err.ftp.busy|{"code":450,"reply":"busy"}');
    const ssh = await sshTab();
    const { enqueue, cancelTransfer } = await import("./transfers.svelte");
    const t = enqueue({ connId: "c1", direction: "upload", from: "/l/a", to: "/r/a", name: "a" });
    await settle();
    expect(t).toMatchObject({ status: "error" });
    expect(t.retryAt).not.toBeNull();
    expect(await answering(a, a.confirmCloseTabs([ssh]), false)).toContain("1 unfinished transfer");
    await cancelTransfer(t.id); // stops the pending retry timer
  });

  it("an unsaved editor counts as pending work; quitting without any quits at once", async () => {
    a.settings.confirmCloseTab = false;
    a.io.handlers.app_quit = () => null;
    await a.requestQuit();
    expect(a.io.of("app_quit")).toHaveLength(1);
    expect(a.io.of("app_show")).toEqual([]); // nothing to ask: a window hidden in the tray stays hidden

    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await a.openProfile(prof("p1"), "sftp");
    expect(await a.confirmCloseTabs([tab()])).toBe(true);
    a.unsavedEditors.push("c1");
    expect(await answering(a, a.confirmCloseTabs([tab()]), false)).not.toBeNull();
    a.unsavedEditors.length = 0;
  });

  it("the backend is told to ask before quitting once the quit-requested listener is up", async () => {
    a.io.handlers.vault_status = () => ({ exists: false, unlocked: false, legacyProfiles: false });
    await a.initVault();
    await a.initVault(); // LockScreen retries: no second listener
    await settle();
    expect(a.io.of("set_quit_confirm")).toEqual([{ enabled: true }]);
    a.io.handlers.app_quit = () => null;
    await a.io.emit("quit-requested");
    await settle();
    expect(a.io.of("app_quit")).toHaveLength(1);
  });

  it("focus, visibility and online probe live SSH connections once at a time, skipping ones with a running transfer", async () => {
    const probe = deferred<void>();
    a.io.handlers.ssh_probe = () => probe.promise;
    await sshTab(prof("p1"), "c1");
    await sshTab(prof("p2"), "c2");
    a.io.handlers.sftp_upload = () => new Promise(() => {});
    const { enqueue } = await import("./transfers.svelte");
    enqueue({ connId: "c2", direction: "upload", from: "/l/a", to: "/r/a", name: "a" });
    await settle();

    dispatchEvent(new Event("focus"));
    dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(a.io.of("ssh_probe")).toEqual([{ connId: "c1" }]);
    probe.resolve();
    await settle();
    dispatchEvent(new Event("online"));
    expect(a.io.of("ssh_probe")).toHaveLength(2);

    // A closed connection is not probed
    a.handleSshClosed({ connId: "c1", reason: null });
    await settle();
    dispatchEvent(new Event("online"));
    expect(a.io.of("ssh_probe")).toHaveLength(2);
  });

  it("probing waits for the network, skips keepalive-off connections and runs on focus at most every 30 s", async () => {
    a.io.handlers.ssh_probe = () => undefined;
    await sshTab(prof("p1", { keepaliveSecs: 0 }), "c1");
    await sshTab(prof("p2"), "c2");
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    dispatchEvent(new Event("focus"));
    expect(a.io.of("ssh_probe")).toEqual([]);
    onLine.mockReturnValue(true);
    dispatchEvent(new Event("online"));
    await settle();
    expect(a.io.of("ssh_probe")).toEqual([{ connId: "c2" }]);
    dispatchEvent(new Event("focus"));
    expect(a.io.of("ssh_probe")).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    dispatchEvent(new Event("focus"));
    expect(a.io.of("ssh_probe")).toEqual([{ connId: "c2" }, { connId: "c2" }]);
  });

  it("probing skips a connection whose keepalive 0 comes from its group", async () => {
    a.io.handlers.ssh_probe = () => undefined;
    const p = prof("p1", { group: "lab" });
    a.io.handlers.profiles_list = () => [p];
    a.io.handlers.credentials_list = () => ({ identities: [], groupDefaults: { lab: { keepaliveSecs: 0 } } });
    await a.loadProfiles();
    await sshTab(p, "c1");
    dispatchEvent(new Event("online"));
    await settle();
    expect(a.io.of("ssh_probe")).toEqual([]);
  });

  it("kept editor text of a dropped connection counts when closing and quitting, follows the reconnect, goes with the tab", async () => {
    a.settings.confirmCloseTab = false;
    a.settings.autoReconnect = false;
    a.io.handlers["plugin:dialog|message"] = () => "No";
    a.io.handlers.app_quit = () => null;
    const t = await sshTab();
    a.handleSshClosed({ connId: "c1", reason: null });
    a.strandedEditors.push({ scope: "sftp|p1", connId: "c1", path: "/srv/app.conf", text: "new", original: "old" });
    expect(await answering(a, a.confirmCloseTabs([t]), false)).not.toBeNull();
    await a.requestQuit();
    expect(a.io.of("app_quit")).toEqual([]);

    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await a.connectTab(t);
    expect(a.strandedEditors.map((s) => s.connId)).toEqual(["c2"]);

    expect(await answering(a, a.confirmCloseTabs([t]), true)).not.toBeNull();
    a.closeTab(t.id);
    expect(a.strandedEditors).toEqual([]);
  });

  it("a second close while the question is on screen does not ask again", async () => {
    a.openLocal(null);
    const t = tab();
    a.setPaneTerm(t.panes[0], "t1");
    a.applyStatusReport(t.panes[0], { id: "", state: "working", app: "codex" });
    const first = a.confirmCloseTabs([t]);
    expect(await a.confirmCloseTabs([t])).toBe(false);
    expect(await answering(a, first, false)).not.toBeNull();
    expect(a.prompt.current).toBeNull();
    expect(await first).toBe(false);
    expect(await answering(a, a.confirmCloseTabs([t]), false)).not.toBeNull();
  });

  it("closing the focused pane focuses the one that takes its place, or the one before it", () => {
    a.openLocal(null);
    const t = tab();
    a.splitPane(t);
    a.splitPane(t);
    const [one, two, three] = t.panes.map((p) => p.id);
    t.focusedPane = two;
    a.closePane(t, two);
    expect(t.focusedPane).toBe(three);
    a.closePane(t, three);
    expect(t.focusedPane).toBe(one);
  });

  it("inputFor: pasted text and cursor keys in the receiving pane's encoding", () => {
    const plain = { bracketedPaste: false, appCursor: false };
    const vim = { bracketedPaste: true, appCursor: true };
    expect(a.inputFor(plain, "\x1b[200~a\rb\x1b[201~", true)).toBe("a\rb");
    expect(a.inputFor(vim, "a\rb", true)).toBe("\x1b[200~a\rb\x1b[201~");
    expect(a.inputFor(vim, "\x1b[A", false)).toBe("\x1bOA");
    expect(a.inputFor(plain, "\x1bOH", false)).toBe("\x1b[H");
    for (const data of ["ls\r", "\x1b[1;5C", "\x1b[3~", "\x1b"]) expect(a.inputFor(vim, data, false)).toBe(data);
  });

  it("quit: a second request while asking is ignored; offline external edit drafts of closed tabs count", async () => {
    a.settings.confirmCloseTab = false;
    const reply = deferred<string>();
    a.io.handlers["plugin:dialog|message"] = () => reply.promise;
    a.io.handlers.app_quit = () => null;
    const { externalEdits } = await import("./externalEdits.svelte");
    externalEdits.push({ editId: "e1", connId: "gone", remotePath: "/r/a", name: "a", status: "offline", message: null,
      savedAt: null, review: true, offline: true });
    const first = a.requestQuit();
    await settle();
    await a.requestQuit();
    expect(a.io.of("plugin:dialog|message")).toHaveLength(1);
    reply.resolve("Yes");
    await first;
    expect(a.io.of("app_quit")).toHaveLength(1);
    externalEdits.length = 0;
  });

  it("quit shows the window before asking; a failure to show still asks and never quits unasked", async () => {
    a.settings.confirmCloseTab = false;
    a.io.handlers["plugin:dialog|message"] = () => "No";
    a.io.handlers.app_quit = () => null;
    a.unsavedEditors.push("c1");
    await a.requestQuit();
    const order = a.io.calls.map((c) => c.cmd).filter((c) => c === "app_show" || c === "plugin:dialog|message");
    expect(order).toEqual(["app_show", "plugin:dialog|message"]);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    a.io.handlers.app_show = () => {
      throw new Error("no window");
    };
    await a.requestQuit();
    expect(a.io.of("plugin:dialog|message")).toHaveLength(2);
    expect(a.io.of("app_quit")).toEqual([]);
    expect(error).toHaveBeenCalled();

    // The dialog itself failing doesn't quit over unsaved work either
    a.io.handlers.app_show = () => null;
    a.io.handlers["plugin:dialog|message"] = () => {
      throw new Error("dialog unavailable");
    };
    await a.requestQuit();
    expect(a.io.of("app_quit")).toEqual([]);
    error.mockRestore();
    a.unsavedEditors.length = 0;
  });

  it("closing a pane or hidden panes counts the transfers of the pane's own connection", async () => {
    a.settings.confirmCloseTab = false;
    a.io.handlers.sftp_upload = () => new Promise(() => {});
    a.openLocal(null);
    const t = tab();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c9" });
    await a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    const p = t.panes[1];
    const { enqueue } = await import("./transfers.svelte");
    enqueue({ connId: "c9", direction: "upload", from: "/l/a", to: "/r/a", name: "a" });
    await settle();

    expect(await answering(a, a.requestClosePane(t, p.id), false)).toContain("1 unfinished transfer");
    expect(t.panes).toContain(p);

    a.focusPane(t, t.panes[0]);
    a.setLayout(t, { cols: 1, rows: 1 });
    expect(a.hiddenPanes(t)).toEqual([p]);
    // The transfer warning replaces the hidden-terminals prompt
    expect(await answering(a, a.closeHiddenPanes(t), false)).toContain("1 unfinished transfer");
    expect(t.panes).toContain(p);
  });

  it("Reconnect (force) and Open in this pane ask before they end a running shell; nothing running, no question", async () => {
    a.settings.confirmCloseTab = true;
    const t = await sshTab();
    a.duplicateTab(t);
    await settle();
    const twin = tab();
    twin.connId = "c1";
    a.setPaneTerm(t.panes[0], "t1");
    a.setPaneTerm(twin.panes[0], "t2");
    a.markExited(t.panes[0], 0); // the shell that runs is in the other tab
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    expect(await answering(a, a.requestReconnect(t), false)).toContain("still running");
    await settle();
    expect(t.connId).toBe("c1");
    expect(twin.panes[0].termId).toBe("t2");

    const zsh = { kind: "local" as const, shell: null };
    expect(await answering(a, a.requestOpenInPane(twin, twin.panes[0], zsh), false)).toContain("still running");
    expect(twin.panes[0]).toMatchObject({ termId: "t2" });
    expect(twin.panes[0].source).toBeUndefined();
    await answering(a, a.requestOpenInPane(twin, twin.panes[0], zsh), true);
    expect(twin.panes[0].source?.kind).toBe("local");

    expect(await answering(a, a.requestReconnect(t), false)).toBeNull();
    await settle();
    expect(t.connId).toBe("c2");
  });

  it("a tab whose own server fails stays while panes with another server are open or connecting in it", async () => {
    const first = deferred<unknown>();
    a.io.handlers.ssh_connect = ({ req }) => ((req as { profileId: string }).profileId === "p1" ? first.promise : { status: "connected", connId: "c2" });
    void a.openProfile(prof("p1"), "ssh");
    const t = tab();
    await a.launchInNewPane(t, { kind: "ssh", profile: prof("p2") });
    first.reject("err.ssh.refused");
    await settle();
    expect(a.app.tabs).toContain(t);
    expect(t.connId).toBeNull();
    expect(t.panes[1].source).toMatchObject({ connId: "c2" });
    expect(a.app.connections.c2.status).toBe("connected");
  });

  it("manual reconnect of a live connection pauses its running transfers instead of failing them", async () => {
    const t = await sshTab();
    const upload = deferred<void>();
    a.io.handlers.sftp_upload = () => upload.promise;
    const { enqueue, transfers } = await import("./transfers.svelte");
    enqueue({ connId: "c1", direction: "upload", from: "/l/a", to: "/r/a", name: "a" });
    await settle();
    expect(transfers[0].status).toBe("running");
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.io.handlers.sftp_upload = () => new Promise(() => {});
    await a.connectTab(t);
    upload.reject("connection closed"); // the old connection went away under it
    await settle();
    // It resumes on the new connection instead of failing
    expect(transfers[0]).toMatchObject({ connId: "c2", error: null, status: "running", resume: true });
    expect(a.io.of("sftp_upload").at(-1)).toMatchObject({ connId: "c2" });
  });

  it("a pause that ends after the reconnect moves the kept part to the new connection before resuming", async () => {
    const t = await sshTab();
    const upload = deferred<void>();
    a.io.handlers.sftp_upload = () => upload.promise;
    const { enqueue } = await import("./transfers.svelte");
    enqueue({ connId: "c1", direction: "upload", from: "/l/a", to: "/r/a", name: "a" });
    await settle();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.io.handlers.sftp_upload = () => new Promise(() => {});
    await a.connectTab(t);
    await settle();
    // The backend files the part under the old connection only when the upload stops, after the first rebind
    const rebind = deferred<void>();
    a.io.handlers.transfer_rebind_conn = () => rebind.promise;
    upload.reject("err.transfer.paused");
    await settle();
    expect(a.io.of("transfer_rebind_conn")).toEqual([
      { oldConnId: "c1", newConnId: "c2" },
      { oldConnId: "c1", newConnId: "c2" },
    ]);
    expect(a.io.of("sftp_upload")).toHaveLength(1);
    rebind.resolve();
    await settle();
    expect(a.io.of("sftp_upload").at(-1)).toMatchObject({ connId: "c2", resume: true });
  });

  it("restartPane: a local pane is restarted", () => {
    a.openLocal(null);
    const p = tab().panes[0];
    Object.assign(p, { termId: "t1", logging: true, cwd: "/x", localCwd: "/home/user/app" });
    a.markExited(p, 130);
    expect(p).toMatchObject({ termId: null, exited: true, exitCode: 130 });
    a.restartPane(tab(), p);
    expect(p).toMatchObject({ key: 1, termId: null, exited: false, exitCode: null, cwd: null, logging: false, localCwd: "/home/user/app" });
  });

  it("restartPane: a connected SSH pane is restarted, reconnects first if disconnected", async () => {
    const t = await sshTab();
    const p = t.panes[0];
    const key = p.key;
    a.restartPane(t, p);
    expect(p.key).toBe(key + 1);
    expect(a.io.of("ssh_connect")).toHaveLength(1);
    a.handleSshClosed({ connId: "c1", reason: null });
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.restartPane(t, p);
    await settle();
    expect(a.io.of("ssh_connect")).toHaveLength(2);
    expect(t.connId).toBe("c2");
    expect(p.key).toBe(key + 2);
  });
});

describe("pane sources", () => {
  const debian = { id: "wsl:Debian", name: "Debian", path: "wsl.exe", args: ["-d", "Debian"] };

  it("another shell in a local tab: becomes the pane's own source, no connection", () => {
    a.openLocal(null);
    const t = tab();
    a.launchInNewPane(t, { kind: "local", shell: debian });
    expect(t.panes).toHaveLength(2);
    expect(t.panes[1].source).toEqual({ kind: "local", shell: "wsl:Debian", title: "Debian" });
    expect(t.focusedPane).toBe(t.panes[1].id);
    expect(a.paneConnId(t, t.panes[1])).toBeNull();
  });

  it("SSH pane in a local tab: connects, the connection is released when the pane closes", async () => {
    a.app.profiles = [prof("p1")];
    a.openLocal(null);
    const t = tab();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c9" });
    const done = a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    expect(t.panes[1].connecting).toBe(true);
    await done;
    const p = t.panes[1];
    expect(p).toMatchObject({ connecting: false, source: { kind: "ssh", connId: "c9", profileId: "p1", title: "server-p1" } });
    expect(a.paneConnId(t, p)).toBe("c9");
    expect(a.app.connections.c9).toMatchObject({ profileId: "p1", status: "connected" });
    a.closePane(t, p.id);
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c9" }]);
  });

  it("doesn't reconnect if the same profile is open; the connection closes with its last user", async () => {
    const t = await sshTab();
    await a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    expect(a.io.of("ssh_connect")).toHaveLength(1);
    expect(t.panes[1].source).toMatchObject({ kind: "ssh", connId: "c1" });
    a.closePane(t, t.panes[0].id);
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([]);
    a.closeTab(t.id);
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c1" }]);
  });

  it("a pane's connection question closes with the last pane that waits for it", async () => {
    a.openLocal(null);
    const one = tab();
    a.openLocal(null);
    const two = tab();
    a.io.handlers.ssh_connect = () => ({ status: "needSecret", hop: "target", kind: "password" });
    void a.launchInNewPane(one, { kind: "ssh", profile: prof("p1") });
    void a.launchInNewPane(two, { kind: "ssh", profile: prof("p1") });
    await settle();
    expect(a.prompt.current).toMatchObject({ type: "secret" });
    a.closePane(one, one.panes[1].id);
    await settle();
    expect(a.prompt.current).toMatchObject({ type: "secret" }); // the other pane still waits
    a.closeTab(two.id);
    await settle();
    expect(a.prompt.current).toBeNull();
    expect(a.io.of("ssh_connect")).toHaveLength(1);
  });

  it("a server that asks only after the waiting pane closed gets no dialog; the profile connects again later", async () => {
    a.openLocal(null);
    const t = tab();
    const d = deferred<unknown>();
    a.io.handlers.ssh_connect = () => d.promise;
    void a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    await settle();
    a.closePane(t, t.panes[1].id);
    d.resolve({ status: "needSecret", hop: "target", kind: "password" });
    await settle();
    expect(a.prompt.current).toBeNull();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c9" });
    await a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    expect(t.panes[1].source).toMatchObject({ connId: "c9" });
  });

  it("if the connection fails the new pane closes and an error is reported", async () => {
    a.openLocal(null);
    const t = tab();
    a.io.handlers.ssh_connect = () => {
      throw "refused";
    };
    await a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    expect(t.panes).toHaveLength(1);
    expect(lastToast()?.kind).toBe("error");
  });

  it("another source in a pane: the shell reopens, the old connection is released", async () => {
    a.openLocal(null);
    const t = tab();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c9" });
    await a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    const p = t.panes[1];
    const key = p.key;
    await a.openInPane(t, p, { kind: "local", shell: debian });
    await settle();
    expect(p.key).toBe(key + 1);
    expect(p.source).toMatchObject({ kind: "local", shell: "wsl:Debian" });
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c9" }]);
  });

  it("restartPane: reconnects with the profile on a dropped SSH source", async () => {
    a.app.profiles = [prof("p1")];
    a.openLocal(null);
    const t = tab();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c9" });
    await a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    a.app.connections.c9.status = "closed";
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c10" });
    a.restartPane(t, t.panes[1]);
    await settle();
    expect(t.panes[1].source).toMatchObject({ kind: "ssh", connId: "c10" });
  });

  it("Telnet pane: its own session, no SSH connection; restart reopens it and broadcast reaches it", async () => {
    const tel = prof("t1", { protocol: "telnet", port: 23, autoLog: true });
    a.app.profiles = [tel];
    a.openLocal(null);
    const t = tab();
    await a.launchInNewPane(t, { kind: "telnet", profile: tel });
    const p = t.panes[1];
    expect(p.source).toEqual({ kind: "telnet", host: "t1.example", port: 23, profileId: "t1", title: "server-t1" });
    expect(p.connecting).toBeFalsy();
    expect(a.io.of("ssh_connect")).toEqual([]);
    expect(a.paneConnId(t, p)).toBeNull();
    // Automatic logging follows the Telnet profile, as in a Telnet tab
    expect(a.autoLogFor(t, p)).toMatchObject({ name: "server-t1" });

    a.markExited(p, 0);
    const key = p.key;
    a.restartPane(t, p);
    expect(p).toMatchObject({ exited: false, key: key + 1, source: { kind: "telnet" } });

    a.setPaneTerm(t.panes[0], "term-0");
    a.setPaneTerm(p, "term-1");
    a.setMultiExec(true);
    a.sendInput(t.panes[0], "ls\r");
    await settle();
    expect(a.io.of("term_write").map((w) => w.termId).sort()).toEqual(["term-0", "term-1"]);
    a.splitPane(t);
    expect(t.panes).toHaveLength(3);
    expect(t.panes[2].source ?? null).toBeNull();
  });
});

describe("pane size and zoom", () => {
  it("resizePanes changes neighboring columns, the total is kept and each stays at least 10%", () => {
    a.openLocal(null);
    a.splitPane(tab());
    a.splitPane(tab());
    a.resizePanes(tab(), "cols", 0, 0.1);
    const s = tab().sizes!.cols;
    expect(s[0]).toBeCloseTo(1 / 3 + 0.1);
    expect(s[1]).toBeCloseTo(1 / 3 - 0.1);
    expect(s[2]).toBeCloseTo(1 / 3);
    expect(tab().sizes!.rows).toEqual([1]);
    a.resizePanes(tab(), "cols", 0, 5);
    expect(tab().sizes!.cols[1]).toBeCloseTo(0.1);
    a.resizePanes(tab(), "cols", 2, 0.1); // no divider right of the last column
    expect(tab().sizes!.cols[1]).toBeCloseTo(0.1);
    a.resizePanes(tab(), "rows", 0, 0.1); // no divider in a single row
    expect(tab().sizes!.rows).toEqual([1]);
  });

  it("resizePanes changes rows independently of columns in a grid", () => {
    a.openLocal(null);
    a.setLayout(tab(), { cols: 2, rows: 2 });
    a.resizePanes(tab(), "rows", 0, -0.2);
    expect(tab().sizes!.rows[0]).toBeCloseTo(0.3);
    expect(tab().sizes!.cols).toEqual([0.5, 0.5]);
    a.resetPaneSizes(tab());
    expect(a.trackSizes(tab(), "rows")).toEqual([0.5, 0.5]);
  });

  it("toggleZoom maximizes the focused pane; zoom ends when a pane closes and on a new pane", () => {
    a.openLocal(null);
    a.toggleZoom(tab()); // no effect with a single pane
    expect(tab().zoomed ?? null).toBeNull();
    a.splitPane(tab());
    a.toggleZoom(tab());
    expect(tab().zoomed).toBe(tab().focusedPane);
    a.closePane(tab(), tab().focusedPane);
    expect(tab().zoomed).toBeNull();
    a.splitPane(tab());
    a.toggleZoom(tab());
    a.splitPane(tab());
    expect(tab().zoomed).toBeNull();
  });
});

describe("Projects view: show only, move panes between tabs, new terminal in a folder", () => {
  /** A local tab with n running panes (term ids t<tab>-<i>), each with an xterm that holds "text of <id>" */
  function running(n: number, shell: string | null = null) {
    a.openLocal(shell ? { id: shell, name: shell, path: shell, args: [] } : null);
    const t = tab();
    while (t.panes.length < n) a.splitPane(t, "row");
    for (const [i, p] of t.panes.entries()) {
      p.termId = `t${t.id}-${i + 1}`;
      a.paneActions.set(p.id, { text: async () => `text of ${p.termId}`, reattach: vi.fn(async () => {}) } as never);
    }
    return t;
  }

  it("jumpToPane zoom: true shows the pane alone (not in a one-pane tab), false the whole tab; jump back still returns", () => {
    const one = running(1);
    const two = running(3);
    a.jumpToPane(two, two.panes[1], true);
    expect([a.app.activeId, two.focusedPane, two.zoomed]).toEqual([two.id, two.panes[1].id, two.panes[1].id]);
    a.jumpToPane(one, one.panes[0], true);
    expect(one.zoomed ?? null).toBeNull();
    expect(a.jumpBack()).toBe(true);
    expect([a.app.activeId, two.zoomed]).toEqual([two.id, two.panes[1].id]);
    // Another pane of the zoomed tab: its zoom moves there; false unzooms; no argument leaves it
    a.jumpToPane(two, two.panes[2], true);
    expect(two.zoomed).toBe(two.panes[2].id);
    a.jumpToPane(two, two.panes[0]);
    expect(two.zoomed ?? null).toBeNull();
    a.toggleZoom(two);
    a.jumpToPane(two, two.panes[0], false);
    expect(two.zoomed).toBeNull();
    // Hidden panes don't count as shown: a one-cell layout with a hidden pane stays unzoomed
    a.setLayout(two, { cols: 1, rows: 1 });
    a.jumpToPane(two, two.panes[0], true);
    expect(two.zoomed).toBeNull();
  });

  it("movePaneToTab: the shell moves without closing; its text comes first, then what was printed meanwhile; the grid grows beside the target", async () => {
    a.io.handlers.term_attach = () => 7;
    const from = running(2);
    const to = running(2);
    const pane = from.panes[1];
    a.applyStatusReport(pane, { id: "", state: "working", app: "claude" });
    const dest = await a.movePaneToTab(pane, from, to, { after: to.panes[0], dir: "row" });
    expect(dest).toBe(to);
    expect(a.io.of("term_attach")).toEqual([expect.objectContaining({ termId: `t${from.id}-2` })]);
    expect(a.io.of("term_close")).toEqual([]);
    expect(from.panes).toHaveLength(1);
    expect(from.layout).toEqual({ cols: 1, rows: 1 });
    expect(to.layout).toEqual({ cols: 3, rows: 1 });
    expect(to.panes.map((p) => p.termId)).toEqual([`t${to.id}-1`, `t${from.id}-2`, `t${to.id}-2`]);
    const moved = to.panes[1];
    expect(moved.id).not.toBe(pane.id);
    expect([a.app.activeId, to.focusedPane, to.zoomed]).toEqual([to.id, moved.id, null]);
    expect(a.movedTerms.has(`t${from.id}-2`)).toBe(true);
    // The agent's records came along: a prompt still ends its work there
    expect(moved.agent?.state).toBe("working");
    a.endAgentWork(moved);
    expect(moved.agent).toBeNull();
    // The new TerminalPane takes the output over: the old text, then the buffered output
    const out = a.takeAdopted(moved.id)!;
    const written: string[] = [];
    out.push(new Uint8Array([33]));
    out.attach((text) => written.push(text), (b) => written.push(String.fromCharCode(...b)));
    expect(written).toEqual([`text of t${from.id}-2`, "!"]);
  });

  it("movePaneToTab: the last pane closes its tab (not offered to reopen); null opens a new tab with the pane's shell", async () => {
    a.io.handlers.term_attach = () => 1;
    const from = running(1, "/bin/zsh");
    const to = running(1);
    const closed = a.closedTabCount();
    await a.movePaneToTab(from.panes[0], from, to);
    expect(a.app.tabs.includes(from)).toBe(false);
    expect(a.closedTabCount()).toBe(closed);
    // The pane ran the zsh tab's shell: in a tab with another shell it keeps zsh as its own source
    expect(to.panes[1].source).toMatchObject({ kind: "local", shell: "/bin/zsh" });
    expect(to.layout).toEqual({ cols: 2, rows: 1 });

    const dest = await a.movePaneToTab(to.panes[1], to, null);
    expect(dest).toBe(tab());
    expect(dest!.kind).toBe("local");
    expect(dest!.panes.map((p) => p.termId)).toEqual([`t${from.id}-1`]);
    expect(a.app.activeId).toBe(dest!.id);
    expect(to.panes).toHaveLength(1);
  });

  it("movePaneToTab: same tab reorders; nothing moves for a pane not running, into a full or non-local tab, or a failed attach", async () => {
    const t = running(3);
    const [p1, p2, p3] = t.panes;
    expect(await a.movePaneToTab(p1, t, t, { after: p3, dir: "col" })).toBe(t);
    expect(t.panes.map((p) => p.id)).toEqual([p2.id, p3.id, p1.id]);
    expect(t.focusedPane).toBe(p1.id);

    const other = running(1);
    other.panes[0].exited = true;
    expect(await a.movePaneToTab(other.panes[0], other, t)).toBeUndefined();
    const full = running(9);
    expect(await a.movePaneToTab(p1, t, full)).toBeUndefined();
    expect(lastToast()?.message).toBe("You can open up to 9 panes");
    a.io.handlers.term_attach = () => Promise.reject("err.term.notFound");
    expect(await a.movePaneToTab(p1, t, other)).toBeUndefined();
    expect(t.panes).toHaveLength(3);
    expect(a.io.of("term_attach")).toHaveLength(1);
  });

  it("movePaneToTab: a second move of the same pane waits; the destination gone meanwhile gives the output back", async () => {
    const attach = deferred<number>();
    a.io.handlers.term_attach = () => attach.promise;
    const from = running(2);
    const to = running(1);
    const pane = from.panes[1];
    const reattach = (a.paneActions.get(pane.id) as unknown as { reattach: () => Promise<void> }).reattach;
    const moving = a.movePaneToTab(pane, from, to);
    // A second move of the same pane waits for the first
    expect(await a.movePaneToTab(pane, from, to)).toBeUndefined();
    a.closeTab(to.id);
    attach.resolve(1);
    expect(await moving).toBeUndefined();
    expect(from.panes).toHaveLength(2);
    expect(reattach).toHaveBeenCalledOnce();
  });

  it("a new project terminal does not split the layout, and the session survives detaching a single pane", async () => {
    a.openLocalIn(null, "/work/api");
    const first = tab();
    a.setPaneTerm(first.panes[0], "eski");
    a.openTerminalIn(first, null, "/work/api");
    const second = tab();
    expect(first.panes).toHaveLength(1);
    expect(second.id).not.toBe(first.id);
    expect(a.tabStrip().tabs).toHaveLength(1);
    a.setPaneTerm(second.panes[0], "yeni");
    await a.detachProjectPane(second, second.panes[0]);
    expect(a.tabStrip().tabs).toHaveLength(2);
    expect(second.panes[0].termId).toBe("yeni");
    expect(first.panes[0].termId).toBe("eski");
    expect(a.io.of("term_close")).toHaveLength(0);
    expect(a.io.of("term_attach")).toHaveLength(0);
  });

  it("openTerminalIn: a split in the folder (beside a drop target, unzoomed); full or missing tab: a new tab; the command runs once the shell opens", () => {
    const t = running(2);
    a.toggleZoom(t);
    a.openTerminalIn(t, null, "/w/app", { at: { after: t.panes[0], dir: "row" }, command: "claude" });
    expect(t.panes).toHaveLength(3);
    const p = t.panes[1];
    expect([p.localCwd, p.source ?? null, t.focusedPane, t.zoomed]).toEqual(["/w/app", null, p.id, null]);
    a.setPaneTerm(p, "new-1");
    a.notifyPaneReady(p, "prompt");
    a.setPaneTerm(p, "new-2"); // a restart does not run it again
    expect(a.io.of("term_write")).toEqual([{ termId: "new-1", data: "claude\r" }]);
    // Another shell than the tab's: the pane gets its own
    a.openTerminalIn(t, "/bin/zsh", "/w/app");
    expect(t.panes[3].source).toMatchObject({ kind: "local", shell: "/bin/zsh" });

    const full = running(9);
    const tabs = a.app.tabs.length;
    a.openTerminalIn(full, "/bin/zsh", "/w/lib", { command: "claude" });
    expect(a.app.tabs).toHaveLength(tabs + 1);
    expect(lastToast()).toBeUndefined();
    expect(tab()).toMatchObject({ kind: "local", shell: "/bin/zsh" });
    expect(tab().panes[0].localCwd).toBe("/w/lib");
    a.openTerminalIn(undefined, null, "/w/x");
    expect(tab().panes[0].localCwd).toBe("/w/x");
  });
});

