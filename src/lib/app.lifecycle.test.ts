// app.svelte.ts: launch requests, workspaces, connection lifecycle, tunnels, guards, and audit fixes
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { ActiveForward, ConnectResult, ForwardSpec, Profile } from "./api";
import { OSC7_HOOK } from "./shell";
import { type Snippet } from "./snippets";
import { deferred, disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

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

describe("launch requests (CLI & URI)", () => {
  it("opens saved profile by name (SSH or SFTP) and toasts when missing", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.app.profiles = [prof("p1", { name: "Prod Web", host: "web.example" })];
    a.applyLaunchRequest({ kind: "profile", name: "prod web", sftp: true });
    await settle();
    expect(tab()).toMatchObject({ kind: "sftp", title: "SFTP: Prod Web", req: { profileId: "p1" } });

    const before = a.app.tabs.length;
    a.applyLaunchRequest({ kind: "profile", name: "missing", sftp: false });
    expect(a.app.tabs).toHaveLength(before);
    expect(a.toasts.at(-1)?.kind).toBe("error");
  });

  it("opens sftp:// URI with initial remotePath, ftp://, telnet:// and --local", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.io.handlers.ftp_connect = () => "f1";
    a.applyLaunchRequest({
      kind: "ssh",
      host: "files.example",
      port: 2222,
      portGiven: true,
      username: "deploy",
      keyPath: null,
      sftp: true,
      remotePath: "/var/www",
    });
    await settle();
    expect(tab()).toMatchObject({
      kind: "sftp",
      title: "SFTP: deploy@files.example",
      fmPaths: { remote: "/var/www" },
      req: { host: "files.example", port: 2222, username: "deploy" },
    });

    a.applyLaunchRequest({
      kind: "ftp",
      protocol: "ftps",
      host: "ftp.example",
      port: 990,
      portGiven: false,
      username: "bob",
      remotePath: "/pub",
    });
    await settle();
    expect(tab()).toMatchObject({
      kind: "ftp",
      fmPaths: { remote: "/pub" },
      ftpReq: { protocol: "ftps", host: "ftp.example", port: 990, username: "bob" },
    });

    a.applyLaunchRequest({ kind: "telnet", host: "sw.lan", port: 2323, portGiven: true });
    expect(tab()).toMatchObject({ kind: "telnet", title: "sw.lan:2323", telnet: { host: "sw.lan", port: 2323 } });

    a.applyLaunchRequest({ kind: "local" });
    expect(tab().kind).toBe("local");
  });

  it("a link's user name matches a saved profile that inherits it from its group", async () => {
    const p = prof("p1", { group: "prod", username: "" });
    a.io.handlers.profiles_list = () => [p];
    a.io.handlers.credentials_list = () => ({ identities: [], groupDefaults: { prod: { username: "alice" } } });
    await a.loadProfiles();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.applyLaunchRequest({ kind: "ssh", host: "p1.example", port: 22, portGiven: false, username: "alice", keyPath: null, sftp: false, remotePath: null });
    await settle();
    expect(tab().req).toMatchObject({ profileId: "p1", username: "alice" });
  });

  it("drainLaunchRequests does nothing while locked and drains once unlocked", async () => {
    a.io.handlers.launch_take = () => [{ kind: "local" }];
    a.app.vault = "locked";
    await a.drainLaunchRequests();
    expect(a.io.of("launch_take")).toHaveLength(0);
    expect(a.app.tabs).toHaveLength(0);

    a.app.vault = "unlocked";
    await a.drainLaunchRequests();
    expect(a.io.of("launch_take")).toHaveLength(1);
    expect(a.app.tabs).toHaveLength(1);
    expect(tab().kind).toBe("local");
  });

  it("an ftp launch request opens the saved profile only when protocol, host, port and user match", () => {
    a.io.handlers.ftp_connect = () => new Promise(() => {});
    a.app.profiles = [prof("f1", { protocol: "ftps", host: "Ftp.example", port: 990, username: "bob" })];
    const ftp = (extra: Record<string, unknown>) =>
      a.applyLaunchRequest({ kind: "ftp", protocol: "ftps", host: "ftp.example", port: 990, portGiven: false, username: "bob", remotePath: null, ...extra } as never);

    ftp({ remotePath: "/pub" });
    expect(tab()).toMatchObject({ title: "server-f1", ftpReq: { profileId: "f1" }, fmPaths: { remote: "/pub" } });
    ftp({ username: null });
    expect(tab()).toMatchObject({ title: "server-f1" });
    expect(a.app.tabs).toHaveLength(2);

    ftp({ username: "eve" });
    expect(tab()).toMatchObject({
      title: "eve@ftp.example",
      offerSave: true,
      ftpReq: { host: "ftp.example", port: 990, protocol: "ftps", username: "eve", profileId: null, secret: null, saveSecret: false },
    });
    ftp({ protocol: "ftpes", port: 21, username: null });
    expect(a.app.editor).toEqual({ profile: null, draft: { name: "ftp.example", host: "ftp.example", port: 21, protocol: "ftpes" } });
    expect(a.app.tabs).toHaveLength(3);
  });

  it("a request for the session editor does not replace the open one: it says what was not opened", async () => {
    const link = (host: string) => ({ kind: "ssh", host, port: 22, portGiven: false, username: null, keyPath: null, sftp: false, remotePath: null });
    a.io.handlers.launch_take = () => [link("one.example.com"), link("two.example.com")];
    a.app.vault = "unlocked";
    await a.drainLaunchRequests();
    expect(a.app.editor).toMatchObject({ draft: { name: "one.example.com" } });
    expect(a.toasts.at(-1)).toMatchObject({ kind: "info", message: expect.stringContaining('"two.example.com" was not opened') });

    a.app.editor = null;
    a.applyLaunchRequest(link("two.example.com") as never);
    expect(a.app.editor).toMatchObject({ draft: { name: "two.example.com" } });
  });

  it("drainLaunchRequests logs a failed launch_take and opens nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    a.io.handlers.launch_take = () => Promise.reject("ipc down");
    a.app.vault = "unlocked";
    await a.drainLaunchRequests();
    expect(error).toHaveBeenCalledWith("Failed to take launch requests", "ipc down");
    expect(a.app.tabs).toHaveLength(0);
  });

  it("respects explicit -i key instead of hijacking a saved profile, and aborts if vault locks mid-IPC", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.app.profiles = [prof("p1", { name: "Web", host: "web.example", port: 22, username: "root", auth: "password" })];
    // Explicit -i key must not silently fall back to the password-based saved profile
    a.applyLaunchRequest({
      kind: "ssh",
      host: "web.example",
      port: 22,
      portGiven: false,
      username: "root",
      keyPath: "~/.ssh/custom_key",
      sftp: false,
      remotePath: null,
    });
    await settle();
    expect(tab().req).toMatchObject({ profileId: null, auth: "key", keyPath: "~/.ssh/custom_key" });

    // sftp://host without username matches saved SSH profile and opens SFTP with remotePath
    a.applyLaunchRequest({
      kind: "ssh",
      host: "web.example",
      port: 22,
      portGiven: false,
      username: null,
      keyPath: null,
      sftp: true,
      remotePath: "/etc/nginx",
    });
    await settle();
    expect(tab()).toMatchObject({ kind: "sftp", req: { profileId: "p1" }, fmPaths: { remote: "/etc/nginx" } });

    // ftp://host without username opens FTP draft editor
    a.applyLaunchRequest({ kind: "ftp", protocol: "ftp", host: "files.lan", port: 21, portGiven: false, username: null, remotePath: null });
    expect(a.app.editor).toMatchObject({ draft: { protocol: "ftp", host: "files.lan", port: 21 } });

    // Vault locks while launch_take IPC is in flight -> no tab opens
    let resolveTake!: (v: unknown) => void;
    a.io.handlers.launch_take = () => new Promise((r) => (resolveTake = r));
    a.app.vault = "unlocked";
    const before = a.app.tabs.length;
    const p = a.drainLaunchRequests();
    a.app.vault = "locked";
    resolveTake([{ kind: "local" }]);
    await p;
    expect(a.app.tabs).toHaveLength(before);
  });
});

describe("production guardrails", () => {
  it("excludes red-tagged (production) panes from auto-join in setMultiExec and broadcastAll", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    const prod = prof("prod1", { name: "Prod DB", color: "red" });
    const dev = prof("dev1", { name: "Dev Web", color: "green" });
    a.app.profiles = [prod, dev];
    await a.openProfile(prod, "ssh");
    const prodTab = tab();
    await a.openProfile(dev, "ssh");
    const devTab = tab();

    a.app.activeId = prodTab.id;
    a.setMultiExec(true);
    expect(prodTab.panes[0].joined).toBe(false);

    a.broadcastAll();
    expect(prodTab.panes[0].joined).toBe(false);
    expect(devTab.panes[0].joined).toBe(true);

    // Explicit opt-in still works
    a.setJoined(prodTab.panes[0], true);
    expect(prodTab.panes[0].joined).toBe(true);

    // Mixed split-pane tab: dev pane joins, red/prod pane inside the same tab stays excluded
    a.app.activeId = devTab.id;
    a.splitPane(devTab, "row");
    devTab.panes[1].source = { kind: "ssh", connId: "c1", profileId: prod.id, title: prod.name };
    a.setMultiExec(true);
    expect(devTab.panes[0].joined).toBe(true);
    expect(devTab.panes[1].joined).toBe(false);
  });

  /** A local tab with one running pane and Multi-exec on; prod is a red SSH profile, telnet and serial are red too */
  const prod = prof("prod1", { color: "red" });
  const telnet = prof("tel1", { color: "red", protocol: "telnet", port: 23 });
  const serial = prof("ser1", { color: "red", protocol: "serial", host: "/dev/ttyUSB0", serial: { baud: 9600, dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" } });
  const dev = prof("dev1", { color: "green" });
  function broadcasting() {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.app.profiles = [prod, telnet, serial, dev];
    a.app.profilesStatus = "ready";
    a.openLocal(null);
    const t = tab();
    a.setPaneTerm(t.panes[0], "local");
    a.setMultiExec(true);
    return t;
  }
  const typed = async (from: ReturnType<typeof tab>["panes"][number]) => {
    const before = a.io.of("term_write").length;
    a.sendInput(from, "rm -rf build\r");
    await settle();
    return a.io.of("term_write").slice(before).map((w) => w.termId);
  };

  it("a red server opened in an empty cell or in a joined pane does not join by itself", async () => {
    const t = broadcasting();
    await a.launchInNewPane(t, { kind: "ssh", profile: prod });
    a.setPaneTerm(t.panes[1], "prod");
    expect(await typed(t.panes[0])).toEqual(["local"]);
    expect(t.panes[1].joined).toBe(false);

    a.focusPane(t, t.panes[0]);
    const other = a.splitPane(t, "row")!;
    expect(other.joined).toBe(true);
    await a.openInPane(t, other, { kind: "telnet", profile: telnet });
    a.setPaneTerm(other, "prod2");
    // Before anything is redrawn too
    expect(await typed(t.panes[0])).toEqual(["local"]);
    expect(other.joined).toBe(false);
  });

  it("a split from a joined pane in a red tab and a pane moved into one stay out", async () => {
    const local = broadcasting();
    await a.openProfile(prod, "ssh");
    const t = tab();
    a.setPaneTerm(t.panes[0], "prod");
    await a.launchInNewPane(t, { kind: "ssh", profile: dev });
    a.setJoined(t.panes[1], true);
    await settle();
    expect(t.panes[1].joined).toBe(true); // a green server in a red tab is not production
    const split = a.splitPane(t, "row")!;
    await settle();
    expect(split.joined).toBe(false);

    a.openLocal(null);
    const red = tab();
    a.setTabColor(red, "red");
    a.setPaneTerm(red.panes[0], "red");
    a.io.handlers.term_attach = () => 1;
    await a.movePaneToTab(local.panes[0], local, red);
    await settle();
    expect(red.panes).toHaveLength(2);
    expect(red.panes.map((p) => p.joined)).toEqual([false, false]);
  });

  it("red Telnet and serial sessions are production in a tab and in a pane", async () => {
    const t = broadcasting();
    await a.launchInNewPane(t, { kind: "telnet", profile: telnet });
    await a.openProfile(telnet, "ssh");
    const tel = tab();
    await a.openProfile(serial, "ssh");
    const ser = tab();
    expect(a.isProdPane(t, t.panes[1])).toBe(true);
    expect(a.isProdPane(tel, tel.panes[0])).toBe(true);
    expect(a.isProdPane(ser, ser.panes[0])).toBe(true);
    a.broadcastAll();
    expect([t.panes[0], t.panes[1], tel.panes[0], ser.panes[0]].map((p) => p.joined)).toEqual([true, false, false, false]);
  });

  it("a session or tab that turns red leaves; turned green and red again it leaves again", async () => {
    const t = broadcasting();
    await a.launchInNewPane(t, { kind: "ssh", profile: dev });
    const pane = t.panes[1];
    const paint = async (color: Profile["color"]) => {
      a.app.profiles = a.app.profiles.map((p) => (p.id === dev.id ? { ...p, color } : p));
      await settle();
    };
    expect(pane.joined).toBe(true);
    await paint("red");
    expect(pane.joined).toBe(false);
    a.setJoined(pane, true);
    await settle();
    expect(pane.joined).toBe(true);
    await paint("green");
    expect(pane.joined).toBe(true);
    await paint("red");
    expect(pane.joined).toBe(false);

    a.setTabColor(t, "red");
    await settle();
    expect(t.panes[0].joined).toBe(false);
  });

  it("a red pane joined by hand stays joined through a reconnect, a layout change and a lock, but not on another server", async () => {
    const t = broadcasting();
    await a.launchInNewPane(t, { kind: "ssh", profile: prod });
    const pane = t.panes[1];
    a.setPaneTerm(pane, "prod");
    a.setJoined(pane, true);
    expect((await typed(t.panes[0])).sort()).toEqual(["local", "prod"]);

    a.restartPane(t, pane);
    a.setLayout(t, { cols: 1, rows: 2 });
    a.resizePanes(t, "rows", 0, 0.1);
    a.handleSshClosed({ connId: "c1", reason: null });
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.restartPane(t, pane);
    await settle();
    expect(pane.source).toMatchObject({ connId: "c2" });
    const profiles = a.app.profiles;
    Object.assign(a.app, { profiles: [], profilesStatus: "loading" });
    await settle();
    Object.assign(a.app, { profiles, profilesStatus: "ready" });
    await settle();
    expect(pane.joined).toBe(true);

    const prod2 = prof("prod2", { color: "red" });
    a.app.profiles = [...profiles, prod2];
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c3" });
    await a.openInPane(t, pane, { kind: "ssh", profile: prod2 });
    await settle();
    expect(pane.joined).toBe(false);
  });

  it.each(["loading", "error"] as const)("profiles %s: a pane with a profile joins only by hand, and nothing joins when they are ready", async (profilesStatus) => {
    const t = broadcasting();
    await a.openProfile(prod, "ssh");
    const ssh = tab();
    a.setPaneTerm(ssh.panes[0], "ssh");
    a.app.activeId = t.id;
    await a.launchInNewPane(t, { kind: "ssh", profile: dev });
    await a.launchInNewPane(t, { kind: "ssh", profile: prod });
    const [local, green, red] = t.panes;
    a.setPaneTerm(green, "dev");
    a.setPaneTerm(red, "prod");
    a.setMultiExec(false);
    const profiles = a.app.profiles;
    Object.assign(a.app, { profiles: [], profilesStatus });
    await settle();

    const joined = () => [local, green, red, ssh.panes[0]].map((p) => p.joined);
    a.setMultiExec(true);
    expect(joined()).toEqual([true, false, false, false]);
    expect(await typed(local)).toEqual(["local"]);
    a.broadcastAll();
    expect(joined()).toEqual([true, false, false, false]);
    // A split takes over the joined state of the pane beside it, not the choice made for that one
    a.setJoined(ssh.panes[0], true);
    a.app.activeId = ssh.id;
    const beside = a.splitPane(ssh, "row")!;
    a.setPaneTerm(beside, "beside");
    a.focusPane(t, local);
    expect(beside.joined).toBe(true);
    expect(await typed(local)).not.toContain("beside");
    expect(beside.joined).toBe(false);
    a.setJoined(red, true);
    await settle();
    expect(joined()).toEqual([true, false, true, true]);

    Object.assign(a.app, { profiles, profilesStatus: "ready" });
    await settle();
    expect(joined()).toEqual([true, false, true, true]);
    // A deleted profile is not production
    a.app.profiles = profiles.filter((p) => p.id !== prod.id);
    a.setMultiExec(true);
    a.broadcastAll();
    await settle();
    expect(red.joined).toBe(true);
  });

  it("joined panes keep their state while the vault is locked; one that turned red meanwhile leaves", async () => {
    const t = broadcasting();
    await a.launchInNewPane(t, { kind: "ssh", profile: dev });
    await a.launchInNewPane(t, { kind: "ssh", profile: prod });
    const [, green, red] = t.panes;
    a.setJoined(green, true);
    a.setJoined(red, true);
    // A red tab of its own color with a profile too
    await a.openProfile(telnet, "ssh");
    const tel = tab();
    a.setTabColor(tel, "red");
    a.setJoined(tel.panes[0], true);
    await settle();
    const joined = () => [green, red, tel.panes[0]].map((p) => p.joined);
    const profiles = a.app.profiles;
    Object.assign(a.app, { profiles: [], profilesStatus: "loading" });
    await settle();
    expect(joined()).toEqual([true, true, true]);
    Object.assign(a.app, { profiles, profilesStatus: "ready" });
    await settle();
    expect(joined()).toEqual([true, true, true]);
    Object.assign(a.app, { profiles: [], profilesStatus: "loading" });
    await settle();
    Object.assign(a.app, { profiles: profiles.map((p) => ({ ...p, color: "red" as const })), profilesStatus: "ready" });
    await settle();
    expect(joined()).toEqual([false, true, true]);
  });

  it("a closed or saved red tab comes back out of Multi-exec", async () => {
    broadcasting();
    await a.openProfile(telnet, "ssh");
    a.setJoined(tab().panes[0], true);
    a.closeTab(tab().id);
    a.reopenClosedTab();
    await settle();
    expect(tab().kind).toBe("telnet");
    expect(tab().panes[0].joined).toBe(false);
  });
});

describe("saved workspaces", () => {
  it("saves, reopens and deletes named workspaces with split layouts", async () => {
    a.app.vault = "unlocked";
    a.openLocal(null);
    const t0 = tab();
    a.splitPane(t0, "row");
    const saved = a.saveWorkspace("Daily Grid");
    expect(saved).not.toBeNull();
    const ws = saved!.ws;
    expect(saved!.dropped).toBeNull();
    expect(ws.session.tabs).toHaveLength(1);
    expect(ws.session.tabs[0].panes).toBe(2);

    a.closeTab(t0.id);
    expect(a.app.tabs).toHaveLength(0);

    expect(await a.openWorkspace(ws.id)).toBe(true);
    expect(a.app.tabs).toHaveLength(1);
    expect(tab().panes).toHaveLength(2);

    a.deleteWorkspace(ws.id);
    expect(a.workspaces.some((w) => w.id === ws.id)).toBe(false);

    // Edge cases: empty name / 0 tabs return null; a taken name (any case) gets a number; missing profile doesn't crash
    expect(a.saveWorkspace("   ")).toBeNull();
    a.closeTab(tab().id);
    expect(a.saveWorkspace("Empty")).toBeNull();

    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    const p = prof("p-ws", { name: "Temp Server" });
    a.app.profiles = [p];
    await a.openProfile(p, "ssh");
    const ws1 = a.saveWorkspace("Ops")!.ws;
    const ws2 = a.saveWorkspace("ops")!.ws;
    const ws3 = a.saveWorkspace("OPS")!.ws;
    expect(ws1.id).not.toBe(ws2.id);
    expect([ws1.name, ws2.name, ws3.name]).toEqual(["Ops", "ops (2)", "OPS (3)"]);
    expect(a.workspaces.filter((w) => w.name.toLowerCase().startsWith("ops"))).toHaveLength(3);

    // Delete the profile and reopen the workspace: skips missing profile without throwing, and says so
    a.closeTab(tab().id);
    a.app.profiles = [];
    expect(await a.openWorkspace(ws2.id)).toBe(true);
    expect(a.app.tabs).toHaveLength(0);
    expect(lastToast()?.message).toBe("ops (2): 1 tab was not opened (deleted session or locked vault).");
    a.deleteWorkspace(ws2.id);
  });

  it("counts the quick connections a saved workspace leaves out; a lock while it opens is reported", async () => {
    a.app.vault = "unlocked";
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.openLocal(null);
    a.openLocal(null);
    a.quickConnect("root@srv.example.com");
    await settle();
    const saved = a.saveWorkspace("Mixed")!;
    expect(saved.ws.session.tabs).toHaveLength(2);
    expect(saved.skipped).toBe(1);

    a.app.vault = "locked";
    const id = saved.ws.id;
    expect(await a.openWorkspace(id)).toBe(false);
    a.app.vault = "unlocked";
    const before = a.app.tabs.length;
    const opening = a.openWorkspace(id);
    a.app.vault = "locked";
    expect(await opening).toBe(false);
    expect(a.app.tabs).toHaveLength(before);
    expect(lastToast()?.message).toContain("Mixed: 2 tabs were not opened");
  });

  it("a workspace saved in another window is picked up, so a delete from here keeps it", () => {
    a.openLocal(null);
    const mine = a.saveWorkspace("Mine")!.ws;
    const KEY = "xaxa.workspaces.v1";
    const theirs = { id: "ws-other", name: "Theirs", savedAt: 1, session: { tabs: [{ kind: "local", shell: null, panes: 1 }], active: 0 } };
    const value = JSON.stringify([theirs, ...JSON.parse(localStorage.getItem(KEY)!)]);
    localStorage.setItem(KEY, value);
    dispatchEvent(new StorageEvent("storage", { key: KEY, newValue: value }));
    expect(a.workspaces.map((w) => w.name)).toEqual(["Theirs", "Mine"]);
    a.deleteWorkspace(mine.id);
    expect(JSON.parse(localStorage.getItem(KEY)!).map((w: { name: string }) => w.name)).toEqual(["Theirs"]);
  });

  it("a FreeRDP tab that opens no tab does not write its saved state into the previous tab", async () => {
    a.app.vault = "unlocked";
    const rdp = prof("r", { name: "Desk", protocol: "rdp", host: "192.0.2.30", port: 3389 });
    a.app.profiles = [rdp];
    a.openLocal(null);
    a.splitPane(tab(), "row");
    a.renameTab(tab().id, "Grid");
    a.io.handlers.rdp_connect = () => ({ status: "connected", connId: "r1", width: 1280, height: 720, name: "rdp" });
    await a.openProfile(rdp);
    const ws = a.saveWorkspace("Mixed")!.ws;
    for (const t of [...a.app.tabs]) a.closeTab(t.id);

    a.app.profiles = [{ ...rdp, rdpEngine: "freerdp" }];
    a.io.handlers.rdp_native_launch = () => ({ status: "launched", binary: "/usr/bin/xfreerdp3" });
    expect(await a.openWorkspace(ws.id)).toBe(true);
    expect(a.app.tabs).toHaveLength(1);
    expect(tab()).toMatchObject({ kind: "local", title: "Grid", layout: { cols: 2, rows: 1 } });
    expect(tab().panes).toHaveLength(2);
  });

  it("at the limit the oldest is dropped and reported; undo takes the save back and restores it", () => {
    a.openLocal(null);
    const saved = Array.from({ length: 20 }, (_, i) => a.saveWorkspace(`ws${i}`)!);
    expect(saved.every((s) => s.dropped === null)).toBe(true);
    const over = a.saveWorkspace("one more")!;
    expect(over.dropped?.name).toBe("ws0");
    expect(a.workspaces).toHaveLength(20);
    expect(a.workspaces.some((w) => w.name === "ws0")).toBe(false);

    over.undo();
    expect(a.workspaces).toHaveLength(20);
    expect(a.workspaces.some((w) => w.id === over.ws.id)).toBe(false);
    expect(a.workspaces.at(-1)?.name).toBe("ws0");
    expect(JSON.parse(localStorage.getItem("xaxa.workspaces.v1")!).at(-1).name).toBe("ws0");
  });

  it("delete returns an undo that puts the workspace back in its place", () => {
    a.openLocal(null);
    const [x, y, z] = ["x", "y", "z"].map((n) => a.saveWorkspace(n)!.ws);
    const undo = a.deleteWorkspace(y.id)!;
    expect(a.workspaces.map((w) => w.name)).toEqual(["z", "x"]);
    expect(JSON.parse(localStorage.getItem("xaxa.workspaces.v1")!)).toHaveLength(2);
    undo();
    expect(a.workspaces.map((w) => w.id)).toEqual([z.id, y.id, x.id]);
    // A second undo does not add it twice
    undo();
    expect(a.workspaces).toHaveLength(3);
    expect(a.deleteWorkspace("missing")).toBeNull();
  });
});

describe("connection lifecycle", () => {
  it("openProfile: the profile request is built without secrets, recorded once connected", async () => {
    const t = await sshTab(prof("p1", { auth: "key", keyPath: "/k", jumpProfileId: "j" }));
    expect(a.io.of("ssh_connect")[0].req).toEqual({
      host: "p1.example",
      port: 22,
      username: "root",
      auth: "key",
      keyPath: "/k",
      profileId: "p1",
      secret: null,
      saveSecret: false,
      jumpProfileId: "j",
      jumpSecrets: {},
    });
    expect(t).toMatchObject({ title: "server-p1", connId: "c1", connecting: false });
    expect(a.app.connections.c1).toEqual({ label: "server-p1", profileId: "p1", status: "connected", address: expect.any(String) });
    expect(a.liveConnections()).toEqual([{ connId: "c1", label: "server-p1" }]);
  });

  it("SFTP uses the same profile's open connection; the connection closes with the last tab", async () => {
    const ssh = await sshTab();
    await a.openProfile(prof("p1"), "sftp");
    const sftp = tab();
    expect(sftp).toMatchObject({ kind: "sftp", title: "SFTP: server-p1", connId: "c1", connecting: false, panes: [] });
    expect(a.io.of("ssh_connect")).toHaveLength(1);
    a.closeTab(ssh.id);
    expect(a.io.of("ssh_disconnect")).toEqual([]);
    expect(a.app.connections.c1).toBeDefined();
    a.closeTab(sftp.id);
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c1" }]);
    expect(a.app.connections).toEqual({});
  });

  it("SFTP: a new connection is made if there is no open (or a dropped) connection", async () => {
    await sshTab();
    a.app.connections.c1.status = "closed";
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await a.openProfile(prof("p1"), "sftp");
    expect(tab().connId).toBe("c2");
  });

  it("closing the tab of a dropped connection doesn't send ssh_disconnect; an error is reported", async () => {
    const t = await sshTab();
    a.app.connections.c1.status = "closed";
    a.closeTab(t.id);
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([]);
    const t2 = await sshTab(prof("p2"), "c2");
    a.io.handlers.ssh_disconnect = () => Promise.reject("already gone");
    a.closeTab(t2.id);
    await settle();
    expect(lastToast()).toMatchObject({ kind: "error", message: "already gone" });
  });

  it("the tab closes if the first connection fails", async () => {
    a.io.handlers.ssh_connect = () => Promise.reject("Connection refused");
    await a.openProfile(prof("p1"), "ssh");
    expect(a.app.tabs).toEqual([]);
    expect(lastToast()).toMatchObject({ kind: "error", message: "server-p1: Connection refused" });
  });

  it("if reconnecting fails the tab and old connection stay", async () => {
    const t = await sshTab();
    a.handleSshClosed({ connId: "c1", reason: null });
    a.io.handlers.ssh_connect = () => Promise.reject("timeout");
    await a.connectTab(t);
    expect(a.app.tabs).toHaveLength(1);
    expect(t.connId).toBe("c1");
    expect(a.tabStatus(t)).toBe("closed");
  });

  it("if the tab closes while connecting, the incoming connection is closed", async () => {
    const d = deferred<unknown>();
    a.io.handlers.ssh_connect = () => d.promise;
    const done = a.openProfile(prof("p1"), "ssh");
    await settle();
    expect(a.tabStatus(tab())).toBe("connecting");
    a.closeTab(tab().id);
    d.resolve({ status: "connected", connId: "c9" });
    await done;
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c9" }]);
    expect(a.app.connections).toEqual({});
  });

  it("on reconnect panes are restarted, the old open connection is released", async () => {
    const t = await sshTab();
    a.splitPane(t);
    t.panes.forEach((p, i) => a.setPaneTerm(p, `t${i}`));
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await a.connectTab(t);
    await settle();
    expect(t.connId).toBe("c2");
    expect(t.panes.map((p) => [p.key, p.termId])).toEqual([[2, null], [1, null]]);
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c1" }]);
    expect(Object.keys(a.app.connections)).toEqual(["c2"]);
  });

  it("pasted images are deleted from the server before the connection closes with its last tab", async () => {
    const t = await sshTab();
    a.trackPastedImage("c1", "/tmp/xaxa-paste-1.png");
    a.trackPastedImage("c1", "/tmp/xaxa-paste-2.png");
    a.closeTab(t.id);
    await settle();
    expect(a.io.of("sftp_remove")).toEqual([
      { connId: "c1", path: "/tmp/xaxa-paste-1.png", recursive: false },
      { connId: "c1", path: "/tmp/xaxa-paste-2.png", recursive: false },
    ]);
    // Deleted over the connection, so it closes only afterwards
    expect(a.io.calls.map((c) => c.cmd).filter((c) => c === "sftp_remove" || c === "ssh_disconnect")).toEqual([
      "sftp_remove",
      "sftp_remove",
      "ssh_disconnect",
    ]);
  });

  it("a failed image delete is ignored; the connection still closes", async () => {
    const t = await sshTab();
    a.trackPastedImage("c1", "/tmp/xaxa-paste-1.png");
    a.io.handlers.sftp_remove = () => Promise.reject("err.sftp.noSuchFile");
    const before = a.toasts.length;
    a.closeTab(t.id);
    await settle();
    expect(a.io.of("sftp_remove")).toHaveLength(1);
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c1" }]);
    expect(a.toasts.length).toBe(before);
  });

  it("closing a tab on a closed connection waits for its transfer cleanup", async () => {
    const t = await sshTab();
    const { enqueue } = await import("./transfers.svelte");
    const job = enqueue({ connId: "c1", direction: "upload", from: "/local/a", to: "/remote/a", name: "a" }, undefined, true);
    const discarded = deferred<void>();
    a.io.handlers.transfer_discard = () => discarded.promise;
    a.app.connections.c1.status = "closed";
    a.closeTab(t.id);
    let flushed = false;
    const pending = a.flushConnCloses().then(() => {
      flushed = true;
    });
    await settle();
    expect(a.io.of("transfer_discard")).toEqual([{ transferId: job.id }]);
    expect(flushed).toBe(false);
    discarded.resolve();
    await pending;
    expect(flushed).toBe(true);
    expect(a.io.of("ssh_disconnect")).toEqual([]);
  });

  it("a reconnect moves the images to the new connection; a dropped connection's are forgotten on close", async () => {
    const t = await sshTab();
    a.trackPastedImage("c1", "/tmp/xaxa-paste-1.png");
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await a.connectTab(t);
    await settle();
    expect(a.io.of("sftp_remove")).toEqual([]);
    a.closeTab(t.id);
    await settle();
    expect(a.io.of("sftp_remove")).toEqual([{ connId: "c2", path: "/tmp/xaxa-paste-1.png", recursive: false }]);

    const t2 = await sshTab(prof("p2"), "c3");
    a.trackPastedImage("c3", "/tmp/xaxa-paste-3.png");
    a.handleSshClosed({ connId: "c3", reason: "EOF" });
    a.closeTab(t2.id);
    await settle();
    expect(a.io.of("sftp_remove")).toHaveLength(1);
  });

  it("disconnecting an SSH session deletes its pasted images first", async () => {
    await sshTab();
    a.trackPastedImage("c1", "/tmp/xaxa-paste-1.png");
    a.disconnectSession(a.liveSessions().find((s) => s.protocol === "ssh")!);
    await settle();
    expect(a.io.of("sftp_remove")).toEqual([{ connId: "c1", path: "/tmp/xaxa-paste-1.png", recursive: false }]);
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c1" }]);
  });

  it("connectTab has no effect on a tab without a request", async () => {
    a.openLocal(null);
    await a.connectTab(tab());
    expect(a.io.of("ssh_connect")).toEqual([]);
  });

  it("liveConnections returns only open connections", async () => {
    await sshTab(prof("p1"), "c1");
    await sshTab(prof("p2"), "c2");
    a.handleSshClosed({ connId: "c1", reason: null });
    expect(a.liveConnections()).toEqual([{ connId: "c2", label: "server-p2" }]);
  });
});

describe("saved tunnels", () => {
  it("the profile's tunnels start when it connects, also in an SFTP tab; failures share one toast", async () => {
    const tunnels = [
      { kind: "local" as const, bindHost: "127.0.0.1", bindPort: 8080, destHost: "db.example", destPort: 5432 },
      { kind: "remote" as const, bindHost: "127.0.0.1", bindPort: 9000, destHost: "localhost", destPort: 3000 },
      { kind: "local" as const, bindHost: "127.0.0.1", bindPort: 9001, destHost: "localhost", destPort: 3001 },
    ];
    const p = prof("p1", { tunnels });
    a.app.profiles = [p];
    a.io.handlers.forward_start = (x) => {
      if ((x.spec as { bindPort: number }).bindPort >= 9000) throw "Address in use";
      return "f1";
    };
    await sshTab(p, "c1");
    await settle();
    expect(a.io.of("forward_start")).toEqual(tunnels.map((spec) => ({ connId: "c1", spec })));
    expect(a.toasts.filter((t) => t.kind === "error").map((t) => t.message)).toEqual([
      "Saved tunnels on ports 9000, 9001 could not start: Address in use",
    ]);

    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    const p2 = prof("p2", { tunnels });
    a.app.profiles = [p, p2];
    await a.openProfile(p2, "sftp");
    await settle();
    expect(a.io.of("forward_start").slice(3).map((x) => x.connId)).toEqual(["c2", "c2", "c2"]);
  });

  /** forward_start and forward_list like the backend: a bound port is refused, a closed connection drops its tunnels */
  function tunnelBackend() {
    let open: { id: string; connId: string; spec: ForwardSpec }[] = [];
    let n = 0;
    a.io.handlers.forward_list = () => open;
    a.io.handlers.forward_start = (x) => {
      const f = x as { connId: string; spec: ForwardSpec };
      if (open.some((o) => o.spec.bindPort === f.spec.bindPort)) throw "err.forward.inUse";
      open = [...open, { ...f, id: `f${++n}` }];
      return `f${n}`;
    };
    a.io.handlers.forward_stop = (x) => void (open = open.filter((o) => o.id !== x.forwardId));
    return { drop: (connId: string) => void (open = open.filter((o) => o.connId !== connId)), on: () => open.map((o) => [o.connId, o.spec.bindPort]) };
  }
  const local = (bindPort: number): ForwardSpec => ({ kind: "local", bindHost: "localhost", bindPort, destHost: "db", destPort: 5432 });

  it("a second connection of the profile doesn't open the same tunnel again, and takes it over when the first one closes", async () => {
    const be = tunnelBackend();
    const p = prof("p1", { tunnels: [local(8080)] });
    a.app.profiles = [p];
    const first = await sshTab(p, "c1");
    await sshTab(p, "c2");
    await settle();
    expect(be.on()).toEqual([["c1", 8080]]);
    expect(a.toasts.filter((t) => t.kind === "error")).toEqual([]);
    a.io.handlers.ssh_disconnect = (x) => be.drop(x.connId as string);
    a.closeTab(first.id);
    await settle();
    expect(be.on()).toEqual([["c2", 8080]]);
  });

  it("a reconnect brings back tunnels opened by hand, but not the ones the user stopped", async () => {
    const be = tunnelBackend();
    const { startForward, stopForward } = await import("./forwards.svelte");
    const p = prof("p1", { tunnels: [local(8080), local(8081)] });
    a.app.profiles = [p];
    await sshTab(p, "c1");
    await settle();
    await startForward("c1", local(9090));
    await stopForward((await a.io.handlers.forward_list({}) as ActiveForward[])[1]);
    expect(be.on()).toEqual([["c1", 8080], ["c1", 9090]]);
    be.drop("c1");
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.handleSshClosed({ connId: "c1", reason: "err.ssh.lost" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(be.on()).toEqual([["c2", 8080], ["c2", 9090]]);
  });

  it("a -R port still held by the old session is tried again before an error is shown", async () => {
    const spec: ForwardSpec = { kind: "remote", bindHost: "127.0.0.1", bindPort: 9000, destHost: "localhost", destPort: 3000 };
    const p = prof("p1", { tunnels: [spec] });
    a.app.profiles = [p];
    await sshTab(p, "c1");
    await settle();
    let held = true;
    a.io.handlers.forward_start = () => {
      if (held) throw "err.forward.listen";
      return "f2";
    };
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.handleSshClosed({ connId: "c1", reason: "err.ssh.lost" });
    await vi.advanceTimersByTimeAsync(3000);
    const tried = a.io.of("forward_start").length;
    const errors = () => a.toasts.filter((t) => t.message.includes("9000"));
    expect(errors()).toEqual([]);
    held = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.io.of("forward_start")).toHaveLength(tried + 1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(a.io.of("forward_start")).toHaveLength(tried + 1);
    expect(errors()).toEqual([]);
  });

  it("connections sharing a TOTP secret reconnect with a code each", async () => {
    a.app.profiles = [prof("p1", { hasTotp: true })];
    await sshTab(a.app.profiles[0], "c1");
    await sshTab(a.app.profiles[0], "c2");
    // Like a server that accepts every code once
    const used = new Set<number>();
    let n = 2;
    a.io.handlers.ssh_connect = () => {
      const step = Math.floor(Date.now() / 30_000);
      if (used.has(step)) return { status: "authFailed", message: "err.ssh.kiRejected", hop: "target" };
      used.add(step);
      return { status: "connected", connId: `c${++n}` };
    };
    a.handleSshClosed({ connId: "c1", reason: "err.ssh.lost" });
    a.handleSshClosed({ connId: "c2", reason: "err.ssh.lost" });
    await vi.advanceTimersByTimeAsync(65_000);
    expect(a.app.tabs.map((t) => a.tabStatus(t))).toEqual(["connected", "connected"]);
  });

  it("a forced reconnect starts them once the old connection is gone: it still holds their ports", async () => {
    const spec = { kind: "local" as const, bindHost: "127.0.0.1", bindPort: 5432, destHost: "db.example", destPort: 5432 };
    const p = prof("p1", { tunnels: [spec] });
    a.app.profiles = [p];
    const t = await sshTab(p, "c1");
    await settle();
    const gone = deferred<void>();
    let held = true;
    a.io.handlers.ssh_disconnect = () => gone.promise;
    a.io.handlers.forward_start = () => {
      if (held) throw "err.forward.inUse";
      return "f2";
    };
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.reconnectTab(t);
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([{ connId: "c1" }]);
    held = false;
    gone.resolve();
    await settle();
    expect(a.io.of("forward_start").at(-1)).toEqual({ connId: "c2", spec });
    expect(a.toasts.filter((x) => x.kind === "error")).toEqual([]);
  });
});

describe("startup command", () => {
  it("runs once per connection; opening a pane doesn't repeat it; runs again on a new connection", async () => {
    const p = prof("p1", { startupCommand: "tmux attach" });
    a.app.profiles = [p];
    const t = await sshTab(p, "c1");
    a.runStartupCommand(t, "s1");
    a.runStartupCommand(t, "s2"); // pane
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await a.connectTab(t);
    a.runStartupCommand(t, "s3");
    await settle();
    expect(a.io.of("term_write").map((x) => [x.termId, x.data])).toEqual([
      ["s1", "tmux attach\r"],
      ["s3", "tmux attach\r"],
    ]);
  });

  it("a tab moved to another window doesn't repeat it there; its pasted images are still removed", async () => {
    const p = prof("p1", { startupCommand: "tmux attach" });
    a.app.profiles = [p];
    const t = await sshTab(p, "c1");
    a.setPaneTerm(t.panes[0], "s1");
    a.runStartupCommand(t, "s1");
    a.trackPastedImage("c1", "/tmp/xaxa-paste-1.png");
    const moved = structuredClone(a.packTab(t));
    a.releaseMovedTab(t.id);
    (await a.adoptTab(moved))({});
    a.runStartupCommand(tab(), "s2"); // pane
    await settle();
    expect(a.io.of("term_write").map((x) => x.termId)).toEqual(["s1"]);
    a.closeTab(tab().id);
    await settle();
    expect(a.io.of("sftp_remove")).toMatchObject([{ connId: "c1", path: "/tmp/xaxa-paste-1.png" }]);
  });
});

describe("sidebar state", () => {
  it("visibility and view are saved and read back on the next start", async () => {
    expect(a.app.sidebarOpen).toBe(true);
    expect(a.app.sidebarView).toBe("connections");
    a.app.sidebarOpen = false;
    a.app.sidebarView = "projects";
    a.flushSync();
    expect(localStorage.getItem("xaxa.sidebarOpen")).toBe("0");
    expect(localStorage.getItem("xaxa.sidebarView")).toBe("projects");
    await disposeApp(a);
    a = await loadApp();
    expect(a.app.sidebarOpen).toBe(false);
    expect(a.app.sidebarView).toBe("projects");
  });

  it("an unknown stored view falls back to Connections", async () => {
    localStorage.setItem("xaxa.sidebarView", "spaces");
    await disposeApp(a);
    a = await loadApp();
    expect(a.app.sidebarView).toBe("connections");
  });

  it("showProjects opens the sidebar on Projects", () => {
    a.app.sidebarOpen = false;
    a.showProjects();
    expect(a.app.sidebarOpen).toBe(true);
    expect(a.app.sidebarView).toBe("projects");
  });
});

describe("tab notify state", () => {
  it("closing a tab drops its watches", async () => {
    const { toggleWatch, watching } = await import("./notify");
    a.openLocal(null);
    const id = tab().id;
    toggleWatch(id, "silence");
    a.closeTab(id);
    expect(watching(id, "silence")).toBe(false);
  });
});

describe("follow the terminal folder automatically", () => {
  it("writes the hook into each new shell of an opted-in SSH profile, never into other or already reporting shells", async () => {
    const on = prof("p1", { followCwd: true });
    const off = prof("p2");
    a.app.profiles = [on, off];
    const t = await sshTab(on, "c1");
    const pane = t.panes[0];
    a.autoCwdReport(t, pane, "s1");
    // A pane opened on another profile's connection follows that profile's choice
    pane.source = { kind: "ssh", connId: "c2", profileId: "p2", title: "x" };
    a.autoCwdReport(t, pane, "s2");
    pane.source = { kind: "telnet", host: "192.0.2.1", port: 23, profileId: "p1", title: "x" };
    a.autoCwdReport(t, pane, "s3");
    pane.source = undefined;
    a.setPaneCwd(pane, "/srv");
    a.autoCwdReport(t, pane, "s4");
    a.openLocal(null);
    a.autoCwdReport(tab(), tab().panes[0], "s5");
    await settle();
    expect(a.io.of("term_write")).toEqual([{ termId: "s1", data: OSC7_HOOK }]);
  });
});

describe("ssh-closed", () => {
  it("the connection is marked closed, toast with the reason; a repeated event is ignored", async () => {
    a.settings.autoReconnect = false;
    await sshTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(a.app.connections.c1.status).toBe("closed");
    expect(lastToast()).toMatchObject({ kind: "error", message: "server-p1: connection lost (EOF)" });
    const n = a.toasts.length;
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    a.handleSshClosed({ connId: "missing", reason: "EOF" });
    expect(a.toasts.length).toBe(n);
  });

  it("no parentheses in the toast without a reason (user closed)", async () => {
    await sshTab();
    a.handleSshClosed({ connId: "c1", reason: null });
    expect(lastToast()?.message).toBe("server-p1: connection lost");
    expect(tab().reconnect).toBeNull();
  });
});

describe("concurrency and defensive guards", () => {
  it("a second call while connectTab runs is ignored; an active autoReconnect is cancelled", async () => {
    const t = await sshTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(t.reconnect).not.toBeNull();
    const d = deferred<unknown>();
    a.io.handlers.ssh_connect = () => d.promise;
    const first = a.connectTab(t);
    expect(t.reconnect).toBeNull();
    expect(t.connecting).toBe(true);
    const second = a.connectTab(t);
    await second;
    expect(a.io.of("ssh_connect")).toHaveLength(2); // first connection + 1 reconnect
    d.resolve({ status: "connected", connId: "c2" });
    await first;
    expect(t.connId).toBe("c2");
  });

  it("if the vault locks while loading, late profile/snippet data is not written to memory", async () => {
    const dp = deferred<Profile[]>();
    const ds = deferred<Snippet[]>();
    a.io.handlers.profiles_list = () => dp.promise;
    a.io.handlers.snippets_get = () => ds.promise;
    const opening = a.vaultOpened();
    a.vaultLocked();
    dp.resolve([prof("p1")]);
    ds.resolve([{ id: "s1", name: "ls", command: "ls", execute: true }]);
    await opening;
    expect(a.app.vault).toBe("locked");
    expect(a.app.profiles).toEqual([]);
    expect(a.app.snippets).toEqual([]);
  });

  it("closeTab doesn't accidentally remove the last tab if the id is not in order", () => {
    a.openLocal(null);
    a.openLocal(null);
    const [t1, t2] = a.app.tabs;
    a.app.order.splice(a.app.order.indexOf(t1.id), 1);
    a.closeTab(t1.id);
    expect(a.app.order).toEqual([t2.id]);
    expect(a.app.tabs.map((t) => t.id)).toEqual([t2.id]);
  });
});

describe("audit fixes", () => {
  it("if one of two panes connecting concurrently to the same profile closes, the shared connection isn't closed", async () => {
    a.openLocal(null);
    const t = tab();
    const d = deferred<ConnectResult>();
    a.io.handlers.ssh_connect = () => d.promise;
    const pA = a.splitPane(t)!;
    const pB = a.splitPane(t)!;
    const A = a.openInPane(t, pA, { kind: "ssh", profile: prof("p1") });
    const B = a.openInPane(t, pB, { kind: "ssh", profile: prof("p1") });
    a.closePane(t, pA.id);
    d.resolve({ status: "connected", connId: "c1" });
    expect(await A).toBe(false);
    expect(await B).toBe(true);
    await settle();
    expect(a.io.of("ssh_connect")).toHaveLength(1);
    expect(a.io.of("ssh_disconnect")).toEqual([]);
    expect(pB.source).toMatchObject({ kind: "ssh", connId: "c1" });
  });

  it("when an SSH tab reconnects, an SFTP tab sharing the same connection moves to the new connection too", async () => {
    const t = await sshTab();
    await a.openProfile(prof("p1"), "sftp");
    const s = tab();
    expect(s.connId).toBe("c1");
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(t.connId).toBe("c2");
    expect(s.connId).toBe("c2");
    expect(a.app.connections.c1).toBeUndefined();
  });

  it("connects the shared SSH and SFTP session once after consecutive timeouts and resumes the upload", async () => {
    const ssh = await sshTab();
    await a.openProfile(prof("p1"), "sftp");
    const sftp = tab();
    const { enqueue, transfers } = await import("./transfers.svelte");
    let upload = deferred<void>();
    a.io.handlers.sftp_upload = () => upload.promise;
    enqueue({ connId: "c1", direction: "upload", from: "/l/a", to: "/r/a", name: "a" });
    await settle();

    for (let i = 1; i <= 20; i++) {
      const next = `c${i + 1}`;
      a.io.handlers.ssh_connect = () => ({ status: "connected", connId: next });
      const loss = { connId: `c${i}`, reason: "err.ssh.timeout" };
      a.handleSshClosed(loss);
      a.handleSshClosed(loss);
      upload.reject("connection closed");
      upload = deferred<void>();
      await vi.advanceTimersByTimeAsync(2000);
      await settle();
      expect(Object.keys(a.app.connections)).toEqual([next]);
      expect(ssh).toMatchObject({ connId: next, reconnect: null });
      expect(sftp.connId).toBe(next);
      expect(transfers[0]).toMatchObject({ connId: next, status: "running", resume: true, error: null });
    }
    upload.resolve();
    await settle();
    expect(transfers[0].status).toBe("done");
    expect(a.io.of("ssh_connect")).toHaveLength(21);
    expect(a.io.of("sftp_upload")).toHaveLength(21);
    expect([ssh.lastError, sftp.lastError]).toEqual([null, null]);
  });

  it("a standalone SFTP tab reconnects by itself when it drops", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await a.openProfile(prof("p1"), "sftp");
    const s = tab();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(s.reconnect).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(s.connId).toBe("c2");
  });

  it("no attempt is used up if the vault is locked while a tab reconnects", async () => {
    const t = await sshTab();
    a.io.handlers.ssh_connect = () => Promise.reject("network error");
    a.app.vault = "locked";
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(a.io.of("ssh_connect")).toHaveLength(1);
    expect(t.reconnect).toMatchObject({ attempt: 1 });
    a.app.vault = "unlocked";
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(t.connId).toBe("c2");
  });

  describe("re-establishing a pane connection", () => {
    async function paneOnConn() {
      a.app.profiles = [prof("p1")];
      a.openLocal(null);
      const t = tab();
      a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c9" });
      await a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
      a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c10" });
      return { t, p: t.panes[1] };
    }

    it("waits while the vault is locked (doesn't give up even if profiles empty); connects on unlock", async () => {
      const { p } = await paneOnConn();
      a.handleSshClosed({ connId: "c9", reason: "EOF" });
      a.app.vault = "locked";
      a.app.profiles = [];
      await vi.advanceTimersByTimeAsync(120_000);
      expect(a.io.of("ssh_connect")).toHaveLength(1);
      a.app.vault = "unlocked";
      await vi.advanceTimersByTimeAsync(5000);
      await settle();
      expect(p.source).toMatchObject({ kind: "ssh", connId: "c10" });
    });

    it("restartPane starts the pending attempt at once, doesn't open a second connection", async () => {
      const { t, p } = await paneOnConn();
      a.handleSshClosed({ connId: "c9", reason: "EOF" });
      a.restartPane(t, p);
      await settle();
      expect(a.io.of("ssh_connect")).toHaveLength(2);
      expect(p.source).toMatchObject({ kind: "ssh", connId: "c10" });
    });
  });

  it("if the tab closes while connecting, the open password dialog is cancelled", async () => {
    a.app.vault = "unlocked";
    a.io.handlers.ssh_connect = () => ({ status: "needSecret", kind: "password", hop: "target" });
    const done = a.openProfile(prof("p1"), "ssh");
    await settle();
    expect(a.prompt.current).toMatchObject({ type: "secret" });
    a.closeTab(tab().id);
    expect(a.prompt.current).toBeNull();
    await done;
    expect(a.io.of("ssh_connect")).toHaveLength(1);
  });

  it("if localStorage can't be written, opening tabs and the follow setting don't break", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const t = await sshTab();
    expect(() => a.toggleFollow(t)).not.toThrow();
    expect(a.app.recent).toEqual(["p1"]);
  });

  it("moveTab ignores out-of-range indexes", () => {
    a.openLocal(null);
    a.openLocal(null);
    const order = [...a.app.order];
    a.moveTab(5, 0);
    a.moveTab(0, 5);
    a.moveTab(-1, 0);
    expect(a.app.order).toEqual(order);
  });
});
