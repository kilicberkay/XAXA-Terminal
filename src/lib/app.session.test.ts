// Tab restore (xaxa.session) and automatic reconnect
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { ConnectResult, Profile } from "./api";
import { deferred, disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

const SESSION = "xaxa.session";
let a: AppCtx;

const prof = (id: string): Profile => ({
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
const saved = () => JSON.parse(localStorage.getItem(SESSION) ?? "null");
/** Runs effects and lets the debounce time pass */
async function persist(ms = 500) {
  a.flushSync();
  await vi.advanceTimersByTimeAsync(ms);
}
/** Vault unlock: profiles load, restore finishes */
async function unlock(profiles: Profile[] = []) {
  a.io.handlers.profiles_list = () => profiles;
  await a.vaultOpened();
  await settle();
}

it("pauses only the approved transfer of the same vault on the new connection", async () => {
  const queue = await import("./transfers.svelte");
  a.io.handlers.vault_status = () => ({ id: "vault1", unlocked: true, exists: true });
  a.io.handlers["plugin:dialog|message"] = () => "Yes";
  a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "new" });
  const item = { profile: "p", protocol: "sftp", direction: "download", from: "/remote/a", to: "/local/a" };
  localStorage.setItem("xaxa.pending.vault1", JSON.stringify([item]));
  localStorage.setItem("xaxa.pending.vault2", JSON.stringify([item, item]));
  await unlock([prof("p")]);
  await persist();
  expect(queue.transfers).toMatchObject([{ connId: "new", status: "paused", resume: true }]);
  expect(a.io.of("sftp_download")).toEqual([]);
  expect(JSON.parse(localStorage.getItem("xaxa.pending.vault2")!)).toHaveLength(2);
  await queue.cancelTransfer(queue.transfers[0].id);
  await persist();
  expect(localStorage.getItem("xaxa.pending.vault1")).toBeNull();
});

it("a long queue is not written again after each finished transfer, but completely when the vault locks", async () => {
  const queue = await import("./transfers.svelte");
  a.io.handlers.vault_status = () => ({ id: "vault1", unlocked: true, exists: true });
  await unlock([prof("p")]);
  a.app.connections.c1 = { label: "p", profileId: "p", status: "connected" };
  a.io.handlers.sftp_upload = () => undefined;
  const set = vi.spyOn(Storage.prototype, "setItem");
  try {
    for (let i = 0; i < 50; i++) queue.enqueue({ connId: "c1", direction: "upload", from: `/l/${i}`, to: `/r/${i}`, name: `${i}` });
    for (let i = 0; i < 50 && queue.transfers.some((t) => t.status !== "done"); i++) await settle();
    expect(queue.transfers.every((t) => t.status === "done")).toBe(true);
    expect(set.mock.calls.filter(([k]) => k === "xaxa.pending.vault1").length).toBeLessThanOrEqual(1);
    queue.enqueue({ connId: "c1", direction: "upload", from: "/l/last", to: "/r/last", name: "last" }, undefined, true);
    a.vaultLocked();
    expect(JSON.parse(localStorage.getItem("xaxa.pending.vault1")!)).toMatchObject([{ from: "/l/last" }]);
  } finally {
    set.mockRestore();
  }
});

it("says once that the queue could not be saved", async () => {
  const queue = await import("./transfers.svelte");
  const { toasts } = await import("./toast.svelte");
  a.io.handlers.vault_status = () => ({ id: "vault1", unlocked: true, exists: true });
  await unlock([prof("p")]);
  a.app.connections.c1 = { label: "p", profileId: "p", status: "connected" };
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  try {
    for (const n of ["a", "b"]) {
      queue.enqueue({ connId: "c1", direction: "upload", from: `/l/${n}`, to: `/r/${n}`, name: n }, undefined, true);
      await persist(1000);
    }
    expect(toasts.filter((x) => x.message.startsWith("The transfer queue could not be saved"))).toHaveLength(1);
  } finally {
    set.mockRestore();
  }
});

// 2 items: the lock is seen after the loop; 3 items: at the top of the next loop turn
it.each([2, 3])("a lock in the middle of restoring the transfer queue neither duplicates nor drops transfers after unlock (%i items)", async (n) => {
  const queue = await import("./transfers.svelte");
  a.io.handlers.vault_status = () => ({ id: "vault1", unlocked: true, exists: true });
  a.io.handlers["plugin:dialog|message"] = () => "Yes";
  let calls = 0;
  a.io.handlers.ssh_connect = () => {
    if (++calls === 2) {
      a.vaultLocked();
      return Promise.reject("err.vault.locked");
    }
    return { status: "connected", connId: `c${calls}` };
  };
  const item = (profile: string, from: string) => ({ profile, protocol: "sftp", direction: "download", from, to: `/local${from}` });
  const ids = ["p", "q", "r"].slice(0, n);
  const froms = ["/remote/a", "/remote/b", "/remote/c"].slice(0, n);
  localStorage.setItem("xaxa.pending.vault1", JSON.stringify(ids.map((id, i) => item(id, froms[i]))));
  await unlock(ids.map(prof));
  await persist();
  expect(a.app.vault).toBe("locked");
  await unlock(ids.map(prof));
  await persist();
  expect(queue.transfers.map((t) => t.from).sort()).toEqual(froms);
  expect(JSON.parse(localStorage.getItem("xaxa.pending.vault1")!).map((t: { from: string }) => t.from).sort()).toEqual(froms);
});

it("previous output is stripped of control characters when the session layout matches", async () => {
  const layout = { tabs: [{ kind: "local", shell: null, panes: 1 }], active: 0 };
  localStorage.setItem(SESSION, JSON.stringify(layout));
  a.settings.restoreScrollback = true;
  a.io.handlers.scrollback_read = () => JSON.stringify({ layout: JSON.stringify(layout), output: [["a\x1b]52;c;data\x07"]] });
  await unlock();
  const id = tab().panes[0].id;
  expect(a.takePreviousOutput(id)).toBe("a]52;c;data");
  expect(a.takePreviousOutput(id)).toBeUndefined();
});

describe("a declined transfer restore", () => {
  const item = { id: "t1", profile: "p", protocol: "ftp", direction: "download", from: "/remote/a", to: "/local/a" };
  const items = [item, { ...item, id: "t2", direction: "upload", from: "/local/b", to: "/remote/b" },
    { ...item, id: "t3", protocol: "sftp", direction: "remote", profile: "x", target: "p", to: "/remote/c" }];
  const pending = () => JSON.parse(localStorage.getItem("xaxa.pending.vault1") ?? "null");
  beforeEach(() => {
    a.io.handlers.vault_status = () => ({ id: "vault1", unlocked: true, exists: true });
    a.io.handlers.transfer_discard = () => undefined;
    localStorage.setItem("xaxa.pending.vault1", JSON.stringify(items));
  });

  it("discards local parts at once and remote ones at the next connection, also after another restart", async () => {
    const ask = vi.fn(() => "No");
    a.io.handlers["plugin:dialog|message"] = ask;
    await unlock([prof("p")]);
    await persist();
    expect(a.io.of("transfer_discard")).toEqual([{ transferId: "t1" }]);
    expect(pending()).toMatchObject([{ id: "t2", discard: true }, { id: "t3", discard: true }]);

    await disposeApp(a);
    a = await loadApp();
    a.io.handlers.vault_status = () => ({ id: "vault1", unlocked: true, exists: true });
    a.io.handlers.transfer_discard = () => undefined;
    a.io.handlers["plugin:dialog|message"] = ask;
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "new" });
    await unlock([prof("p")]);
    await persist();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(a.io.of("transfer_discard")).toEqual([]);
    await a.openProfile(prof("p"), "sftp");
    await persist();
    expect(a.io.of("transfer_discard")).toEqual([{ transferId: "t2", connId: "new" }, { transferId: "t3", connId: "new" }]);
    expect(pending()).toBeNull();
  });

  it("keeps everything while the question is not answered", async () => {
    a.io.handlers["plugin:dialog|message"] = () => new Promise(() => {});
    await unlock([prof("p")]);
    await persist();
    expect(a.io.of("transfer_discard")).toEqual([]);
    expect(pending()).toEqual(items);
  });

  it("keeps everything when the vault was locked before the answer", async () => {
    const answer = deferred<string>();
    a.io.handlers["plugin:dialog|message"] = () => answer.promise;
    await unlock([prof("p")]);
    a.vaultLocked();
    answer.resolve("No");
    await persist();
    expect(a.io.of("transfer_discard")).toEqual([]);
    expect(pending()).toEqual(items);
  });
});

describe("session record (xaxa.session)", () => {
  it("not written until restore finishes (an empty list must not overwrite the previous session)", async () => {
    localStorage.setItem(SESSION, JSON.stringify({ tabs: [], active: -1, isaret: 1 }));
    a.openLocal(null);
    await persist(2000);
    expect(saved().isaret).toBe(1);
  });

  it("written with a 500 ms debounce; each change restarts the timer", async () => {
    await unlock();
    await persist();
    expect(saved()).toEqual({ tabs: [], active: -1 });
    a.openLocal(null);
    await persist(300);
    a.openLocal({ id: "/bin/zsh", name: "zsh", path: "/bin/zsh", args: [] });
    await persist(300);
    expect(saved().tabs).toHaveLength(0);
    await persist(200);
    expect(saved().tabs).toHaveLength(2);
  });

  it("caps debounce starvation at 800 ms so continuous CWD updates still flush the session", async () => {
    await unlock();
    await persist();
    a.openLocal(null);
    await persist(300);
    a.openLocal(null);
    await persist(300);
    a.setLocalCwd(a.app.tabs[0].panes[0], "/tmp/one", null);
    await persist(250);
    expect(saved().tabs).toHaveLength(2);
  });

  it("beforeunload writes the pending record at once", async () => {
    await unlock();
    await persist();
    a.openLocal(null);
    a.flushSync();
    dispatchEvent(new Event("beforeunload"));
    expect(saved().tabs).toHaveLength(1);
  });

  it("beforeunload, pagehide and hidden visibility flush fresh state even before effects run", async () => {
    await unlock();
    await persist();
    a.openLocal(null);
    dispatchEvent(new Event("beforeunload"));
    expect(saved().tabs).toHaveLength(1);

    a.openLocal(null);
    dispatchEvent(new Event("pagehide"));
    expect(saved().tabs).toHaveLength(2);

    a.openLocal(null);
    const vis = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    vis.mockRestore();
    expect(saved().tabs).toHaveLength(3);
  });

  it("requestQuit probes final local CWD and flushes session in lockstep with saved scrollback", async () => {
    await unlock();
    await persist();
    a.settings.restoreScrollback = true;
    a.openLocal(null);
    const pane = tab().panes[0];
    a.setPaneTerm(pane, "t-local");
    a.paneActions.set(pane.id, {
      clear() {},
      reset() {},
      jumpCommand: () => false,
      copyLastOutput() {},
      hasCommands: () => false,
      text: async () => "",
      recentText: () => "saved output",
      reattach: async () => {},
    });
    let writtenScrollback: string | null = null;
    a.io.handlers.local_term_cwd = () => ({ "t-local": "/home/user/fresh-dir" });
    a.io.handlers.scrollback_write = ({ text }) => {
      writtenScrollback = (text as string | null) ?? null;
    };
    a.io.handlers.app_quit = () => null;
    await a.requestQuit();
    expect(saved().tabs[0].cwds).toEqual(["/home/user/fresh-dir"]);
    expect(JSON.parse(writtenScrollback!).layout).toBe(localStorage.getItem(SESSION));
    expect(JSON.parse(writtenScrollback!).output).toEqual([["saved output"]]);
  });

  it("a scrollback write that fails does not stop quitting; the session record is still written", async () => {
    await unlock();
    await persist();
    a.settings.restoreScrollback = true;
    a.openLocal(null);
    a.io.handlers.scrollback_write = ({ text }) => (text ? Promise.reject("err.vault.write") : null);
    a.io.handlers.app_quit = () => null;
    await a.requestQuit();
    expect(a.io.of("app_quit")).toHaveLength(1);
    expect(saved().tabs).toHaveLength(1);
  });

  it("settleBeforeLock flushes the session record in lockstep with scrollback", async () => {
    await unlock();
    await persist();
    a.settings.restoreScrollback = true;
    a.openLocal(null);
    a.setLocalCwd(tab().panes[0], "/home/user/locked-dir", null);
    let writtenScrollback: string | null = null;
    a.io.handlers.scrollback_write = ({ text }) => {
      writtenScrollback = (text as string | null) ?? null;
    };
    await a.settleBeforeLock();
    expect(saved().tabs[0].cwds).toEqual(["/home/user/locked-dir"]);
    expect(JSON.parse(writtenScrollback!).layout).toBe(localStorage.getItem(SESSION));
  });

  it("a read that started before the reset does not carry the old tab and output into the new vault", async () => {
    const layout = JSON.stringify({ tabs: [{ kind: "local", shell: null, panes: 1 }], active: 0 });
    localStorage.setItem(SESSION, layout);
    const read = deferred<string>();
    a.settings.restoreScrollback = true;
    a.io.handlers.scrollback_read = () => read.promise;
    await unlock();
    expect(a.io.of("scrollback_read")).toHaveLength(1);
    a.io.handlers.vault_reset = () => null;
    await a.resetVault();
    await unlock();
    read.resolve(JSON.stringify({ layout, output: [["eski çıktı"]] }));
    await settle();
    expect(a.app.tabs).toHaveLength(0);
  });

  it("the project view and the focused pane reopen", async () => {
    await unlock();
    a.openLocalIn(null, "/work/app");
    a.splitPane(tab(), "row");
    const focused = tab().panes[1];
    tab().focusedPane = focused.id;
    await persist();
    const snapshot = saved();
    expect(snapshot.tabs[0]).toMatchObject({ projectSpace: true, focused: 1 });
    await disposeApp(a);
    localStorage.setItem(SESSION, JSON.stringify(snapshot));
    a = await loadApp();
    await unlock();
    expect(tab().projectSpace).toBe(true);
    expect(tab().focusedPane).toBe(tab().panes[1].id);
  });

  it("resetVault clears xaxa.session, cancels pending saves, and resets restore state", async () => {
    localStorage.setItem(SESSION, JSON.stringify({ tabs: [{ kind: "local", shell: null, panes: 1 }], active: 0 }));
    a.settings.restoreScrollback = true;
    a.io.handlers.scrollback_read = () =>
      JSON.stringify({ layout: localStorage.getItem(SESSION), output: [["secret-output"]] });
    await unlock();
    const paneId = tab().panes[0].id;
    a.openLocal(null);
    a.flushSync();
    a.io.handlers.vault_reset = () => null;
    await a.resetVault();
    expect(localStorage.getItem(SESSION)).toBeNull();
    expect(a.takePreviousOutput(paneId)).toBeUndefined();
    await persist(1000);
    dispatchEvent(new Event("beforeunload"));
    expect(localStorage.getItem(SESSION)).toBeNull();
    await unlock();
    a.openLocal(null);
    await persist();
    expect(saved().tabs).toHaveLength(1);
  });

  it("only the profile id and shell path are stored; quick connections are skipped; order and active tab are kept", async () => {
    await unlock([prof("p1")]);
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.openLocal({ id: "/bin/zsh", name: "zsh", path: "/bin/zsh", args: [] });
    a.splitPane(tab(), "col");
    a.toggleSidePanel(tab());
    a.quickConnect("root@secret.example");
    await settle();
    await a.openProfile(prof("p1"), "ssh");
    await a.openProfile(prof("p1"), "sftp");
    a.openForwards();
    a.moveTab(4, 0); // forwards, zsh, quick, ssh, sftp
    a.app.activeId = a.app.order[3]; // ssh
    await persist();
    expect(saved()).toEqual({
      tabs: [
        { kind: "forwards", shell: null, profileId: null, panes: 0, layout: { cols: 1, rows: 1 }, sidePanel: true },
        { kind: "local", shell: "/bin/zsh", profileId: null, panes: 2, layout: { cols: 1, rows: 2 }, sidePanel: false },
        { kind: "ssh", shell: null, profileId: "p1", panes: 1, layout: { cols: 1, rows: 1 }, sidePanel: true },
        { kind: "sftp", shell: null, profileId: "p1", panes: 0, layout: { cols: 1, rows: 1 }, sidePanel: true },
      ],
      active: 2,
    });
    const raw = localStorage.getItem(SESSION)!;
    expect(raw).not.toContain("example");
    expect(raw).not.toContain("root");
  });

  it("FTP, S3, WebDAV, VNC and RDP tabs are stored by profile id, quick ones are skipped, and they restore", async () => {
    const own = (id: string, protocol: Profile["protocol"], port: number): Profile => ({ ...prof(id), protocol, port });
    const profiles = [own("f", "ftp", 21), own("s", "s3", 443), own("w", "webdav", 80), own("v", "vnc", 5900), own("r", "rdp", 3389)];
    const desk = { width: 800, height: 600, name: "desk" };
    const handlers = () => {
      a.io.handlers.ftp_connect = () => "f1";
      a.io.handlers.s3_connect = () => ({ status: "connected", connId: "s1" });
      a.io.handlers.webdav_connect = () => ({ status: "connected", connId: "w1" });
      a.io.handlers.vnc_connect = () => ({ status: "connected", connId: "v1", ...desk });
      a.io.handlers.rdp_connect = () => ({ status: "connected", connId: "r1", ...desk });
    };
    await unlock(profiles);
    handlers();
    for (const p of profiles) await a.openProfile(p);
    a.quickConnect("vnc://192.0.2.5");
    await settle();
    await persist();
    const kinds = ["ftp", "s3", "webdav", "vnc", "rdp"];
    expect(saved().tabs.map((t: { kind: string; profileId: string }) => [t.kind, t.profileId])).toEqual(
      kinds.map((k, i) => [k, profiles[i]!.id]),
    );

    const stored = localStorage.getItem(SESSION)!;
    await disposeApp(a);
    a = await loadApp();
    localStorage.setItem(SESSION, stored);
    handlers();
    await unlock(profiles);
    expect(a.app.tabs.map((t) => [t.kind, t.title, a.tabStatus(t)])).toEqual(kinds.map((k, i) => [k, profiles[i]!.name, "connected"]));
  });

  it("active -1 if the active tab is a quick connection", async () => {
    await unlock();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.openLocal(null);
    a.quickConnect("u@h");
    await settle();
    await persist();
    expect(saved()).toMatchObject({ active: -1 });
    expect(saved().tabs).toHaveLength(1);
  });

  it("turning the setting off deletes the record and stops writing; turning it on writes again", async () => {
    await unlock();
    a.openLocal(null);
    await persist();
    expect(saved()).not.toBeNull();
    a.settings.restoreTabs = false;
    a.flushSync();
    expect(localStorage.getItem(SESSION)).toBeNull();
    a.openLocal(null);
    await persist(1000);
    dispatchEvent(new Event("beforeunload"));
    expect(localStorage.getItem(SESSION)).toBeNull();
    a.settings.restoreTabs = true;
    await persist();
    expect(saved().tabs).toHaveLength(2);
  });

  it("turning the setting off cancels the pending record too", async () => {
    await unlock();
    a.openLocal(null);
    a.flushSync();
    a.settings.restoreTabs = false;
    await persist(1000);
    dispatchEvent(new Event("beforeunload"));
    expect(localStorage.getItem(SESSION)).toBeNull();
  });
});

describe("restore", () => {
  function store(tabs: unknown[], active = -1) {
    localStorage.setItem(SESSION, JSON.stringify({ tabs, active }));
  }

  it("tabs open in order; deleted profiles, quick connections and invalid records are skipped", async () => {
    store(
      [
        { kind: "local", shell: "/bin/zsh", panes: 1 },
        { kind: "local", shell: "/opt/fish/bin/fish", panes: 1 },
        { kind: "local", shell: "C:\\Windows\\System32\\cmd.exe" },
        { kind: "local", shell: "" },
        { kind: "ssh", profileId: "p1", panes: 3, orientation: "col", sidePanel: false },
        { kind: "ssh", profileId: "deleted", panes: 1 },
        { kind: "ssh", profileId: null, panes: 1 },
        { kind: "sftp", profileId: "p1", sidePanel: false },
        { kind: "forwards" },
        { kind: "unknown" },
        { kind: "constructor", profileId: "p1" },
        null,
        "text",
      ],
      4,
    );
    a.app.shells = [{ id: "/bin/zsh", name: "Zsh", path: "/bin/zsh", args: [] }];
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await unlock([prof("p1")]);
    expect(a.app.tabs.map((t) => [t.kind, t.title, t.shell])).toEqual([
      ["local", "Zsh", "/bin/zsh"],
      ["local", "fish", "/opt/fish/bin/fish"],
      ["local", "cmd.exe", "C:\\Windows\\System32\\cmd.exe"],
      ["local", "Local terminal", null],
      ["ssh", "server-p1", null],
      ["sftp", "SFTP: server-p1", null],
      ["forwards", "Port forwarding", null],
    ]);
    const ssh = tab(4);
    expect(ssh).toMatchObject({ layout: { cols: 1, rows: 3 }, sidePanel: false, connId: "c1" });
    expect(ssh.panes).toHaveLength(3);
    expect(tab(5)).toMatchObject({ sidePanel: false, connId: "c1" });
    expect(a.io.of("ssh_connect")).toHaveLength(1); // SFTP used the open connection
    expect(a.app.activeId).toBe(ssh.id);
  });

  it.each([
    [99, 4],
    [0, 1],
    [-3, 1],
    [2.7, 2],
    ["abc", 1],
    [null, 1],
  ])("pane count %j → %d; orientation only row/col", async (panes, n) => {
    store([{ kind: "local", shell: null, panes, orientation: "diagonal", sidePanel: "yes" }]);
    await unlock();
    expect(tab().panes).toHaveLength(n);
    expect(new Set(tab().panes.map((p) => p.id)).size).toBe(n);
    expect(tab()).toMatchObject({ layout: { cols: n, rows: 1 }, sidePanel: true });
  });

  it.each([
    [{ cols: 2, rows: 2, main: true }, 3, { cols: 2, rows: 2, main: true }, 3],
    [{ cols: 3, rows: 3 }, 9, { cols: 3, rows: 3 }, 9],
    [{ cols: 3, rows: 3 }, 4, { cols: 3, rows: 2 }, 4],
    [{ cols: 2, rows: 2 }, 7, { cols: 2, rows: 2 }, 7], // the rest hidden
    [{ cols: 1, rows: 1 }, 20, { cols: 1, rows: 1 }, 9],
    [{ cols: 5, rows: 1 }, 2, { cols: 2, rows: 1 }, 2],
    [{ cols: 3, rows: 2, main: true }, 2, { cols: 2, rows: 1 }, 2],
    [{ cols: "2", rows: 2 }, 2, { cols: 2, rows: 1 }, 2],
  ])("layout %j, %d panes → %j, %d panes", async (layout, panes, want, n) => {
    store([{ kind: "local", shell: null, panes, layout, sidePanel: true }]);
    await unlock();
    expect(tab().layout).toEqual(want);
    expect(tab().panes).toHaveLength(n);
  });

  it("a WSL distro is restored by its id; a path in an old record matches a shell without args", async () => {
    const wsl = "C:\\Windows\\System32\\wsl.exe";
    store([
      { kind: "local", shell: "wsl:Debian", panes: 1 },
      { kind: "local", shell: wsl, panes: 1 }, // old record: path only
    ]);
    a.app.shells = [
      { id: "wsl:Debian", name: "Debian", path: wsl, args: ["-d", "Debian", "--cd", "~"] },
      { id: wsl, name: "wsl", path: wsl, args: [] },
    ];
    await unlock();
    expect(a.app.tabs.map((t) => [t.title, t.shell])).toEqual([
      ["Debian", "wsl:Debian"],
      ["wsl", wsl],
    ]);
  });

  it("pane sources are stored and restored; an SSH pane connects after the tab, a deleted profile falls back to the tab's source", async () => {
    const debian = { id: "wsl:Debian", name: "Debian", path: "wsl.exe", args: [] };
    a.app.shells = [debian];
    await unlock([prof("p1")]);
    a.openLocal(null);
    a.launchInNewPane(tab(), { kind: "local", shell: debian });
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await a.launchInNewPane(tab(), { kind: "ssh", profile: prof("p1") });
    await persist();
    const raw = saved().tabs[0];
    expect(raw.sources).toEqual([null, { kind: "local", shell: "wsl:Debian" }, { kind: "ssh", profileId: "p1" }]);
    expect(JSON.stringify(raw)).not.toContain("example");

    await disposeApp(a);
    a = await loadApp();
    store([{ ...raw, sources: [null, { kind: "local", shell: "wsl:Debian" }, { kind: "ssh", profileId: "p1" }, { kind: "ssh", profileId: "missing" }], panes: 4, layout: { cols: 2, rows: 2 } }]);
    a.app.shells = [debian];
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await unlock([prof("p1")]);
    const t = tab();
    expect(t.panes.map((p) => p.source?.kind ?? null)).toEqual([null, "local", "ssh", null]);
    expect(t.panes[2]).toMatchObject({ connecting: false, source: { connId: "c2", profileId: "p1" } });
  });

  it("local panes' folders are stored (never an SSH pane's) and restored; a UNC or relative folder is dropped", async () => {
    const debian = { id: "wsl:Debian", name: "Debian", path: "wsl.exe", args: [] };
    a.app.shells = [debian];
    await unlock([prof("p1")]);
    a.openLocal(null);
    a.launchInNewPane(tab(), { kind: "local", shell: debian });
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await a.launchInNewPane(tab(), { kind: "ssh", profile: prof("p1") });
    const [native, wsl, ssh] = tab().panes;
    a.setLocalCwd(native, "C:\\Users\\user\\app", null);
    a.setLocalCwd(wsl, "/home/user/api", null);
    a.setPaneCwd(ssh, "/srv/www");
    ssh.localCwd = "/srv/www"; // not a local pane: never stored
    await persist();
    const raw = saved().tabs[0];
    expect(raw.cwds).toEqual(["C:\\Users\\user\\app", "/home/user/api", null]);

    await disposeApp(a);
    a = await loadApp();
    const cwds = ["C:\\Users\\user\\app", "/home/user/api", "/srv/www", "\\\\host\\share"];
    store([{ ...raw, sources: [...raw.sources, { kind: "ssh", profileId: "missing" }], cwds, panes: 4, layout: { cols: 2, rows: 2 } }]);
    a.app.shells = [debian];
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await unlock([prof("p1")]);
    expect(tab().panes.map((p) => p.localCwd ?? null)).toEqual(["C:\\Users\\user\\app", "/home/user/api", null, null]);
    await disposeApp(a);
    a = await loadApp();
    store([{ kind: "local", shell: null, panes: 2, layout: { cols: 2, rows: 1 }, cwds: ["relative/dir", 7] }]);
    await unlock();
    expect(tab().panes.map((p) => p.localCwd ?? null)).toEqual([null, null]);
  });

  it("a local pane with a folder where Claude Code runs is marked for resume (nothing else of the agent), restored as an offer", async () => {
    await unlock();
    a.openLocal(null);
    a.splitPane(tab(), "row");
    a.splitPane(tab(), "row");
    const [claude, codex, noFolder] = tab().panes;
    a.setLocalCwd(claude, "/home/user/app", null);
    a.setLocalCwd(codex, "/home/user/api", null);
    await persist();
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    a.applyStatusReport(claude, { id: "", state: "working", app: "claude-code", msg: "Editing main.rs" });
    a.applyStatusReport(codex, { id: "", state: "working", app: "codex" });
    a.applyStatusReport(noFolder, { id: "", state: "working", app: "claude-code" });
    await persist();
    const raw = saved().tabs[0];
    expect(raw.resume).toEqual(["claude-code", null, null]);
    expect(JSON.stringify(raw)).not.toMatch(/working|Editing|codex/);
    // A state change that keeps the record the same writes nothing
    setItem.mockClear();
    a.applyStatusReport(claude, { id: "", state: "blocked", app: "claude-code" });
    await persist();
    expect(setItem.mock.calls.filter(([key]) => key === SESSION)).toEqual([]);

    await disposeApp(a);
    a = await loadApp();
    store([raw, { ...raw, resume: ["codex", "claude-code"], cwds: [null, "/x"] }]);
    await unlock();
    expect(a.app.tabs.map((t) => t.panes.map((p) => p.resumeAgent ?? null))).toEqual([
      ["claude-code", null, null],
      [null, "claude-code", null],
    ]);
    // Not resumed yet: still offered after the next restart
    await persist();
    expect(saved().tabs[0].resume).toEqual(["claude-code", null, null]);
  });

  it("no folders without a report; restoreTabs off stores nothing", async () => {
    await unlock();
    a.openLocal(null);
    await persist();
    expect(saved().tabs[0]).not.toHaveProperty("cwds");
    a.setLocalCwd(tab().panes[0], "/home/user/app", null);
    a.settings.restoreTabs = false;
    await persist();
    expect(localStorage.getItem(SESSION)).toBeNull();
  });

  it("New tab in this folder: a local tab with the same shell, opened in the folder", async () => {
    const debian = { id: "wsl:Debian", name: "Debian", path: "wsl.exe", args: [] };
    a.app.shells = [debian];
    await unlock();
    a.openLocalIn("wsl:Debian", "/home/user/api");
    expect(tab()).toMatchObject({ kind: "local", shell: "wsl:Debian", title: "Debian" });
    expect(tab().panes[0].localCwd).toBe("/home/user/api");
  });

  it("a Telnet pane source is stored by profile and restored from it; a non-Telnet or missing profile falls back", async () => {
    const tel: Profile = { ...prof("t1"), protocol: "telnet", port: 23 };
    await unlock([tel, prof("p1")]);
    a.openLocal(null);
    await a.launchInNewPane(tab(), { kind: "telnet", profile: tel });
    await persist();
    const raw = saved().tabs[0];
    expect(raw.sources).toEqual([null, { kind: "telnet", profileId: "t1" }]);

    await disposeApp(a);
    a = await loadApp();
    store([{ ...raw, sources: [null, { kind: "telnet", profileId: "t1" }, { kind: "telnet", profileId: "p1" }, { kind: "telnet", profileId: "missing" }], panes: 4, layout: { cols: 2, rows: 2 } }]);
    await unlock([{ ...tel, port: 2323 }, prof("p1")]);
    const t = tab();
    expect(t.panes.map((p) => p.source?.kind ?? null)).toEqual([null, "telnet", null, null]);
    // The current profile is used: an edited port applies after restore
    expect(t.panes[1].source).toMatchObject({ host: "t1.example", port: 2323, title: "server-t1" });
    expect(t.panes[1].connecting).toBeFalsy();
    expect(a.io.of("ssh_connect")).toEqual([]);
  });

  it("a renamed tab's name is stored and restored; not stored if not renamed", async () => {
    await unlock([prof("p1")]);
    a.openLocal(null);
    a.openLocal(null);
    a.renameTab(tab(0).id, "  build  ");
    await persist();
    const raw = saved().tabs;
    expect(raw[0].title).toBe("build");
    expect(raw[1]).not.toHaveProperty("title");

    await disposeApp(a);
    a = await loadApp();
    store([...raw, { kind: "local", shell: null, panes: 1, title: 42 }, { kind: "local", shell: null, panes: 1, title: "   " }]);
    await unlock();
    expect(a.app.tabs.map((t) => [t.title === "build", !!t.renamed])).toEqual([
      [true, true],
      [false, false],
      [false, false],
      [false, false],
    ]);
  });

  it("a tab's own color and pane names are stored and restored; unknown values are dropped", async () => {
    await unlock();
    a.openLocal(null);
    const t = tab();
    a.splitPane(t);
    a.setTabColor(t, "purple");
    a.renamePane(t.panes[1], "logs");
    await persist();
    const raw = saved().tabs[0];
    expect(raw).toMatchObject({ color: "purple", paneNames: [null, "logs"] });

    await disposeApp(a);
    a = await loadApp();
    store([raw, { ...raw, color: "toString", paneNames: [7, "x".repeat(300)] }]);
    await unlock();
    expect(tab(0).color).toBe("purple");
    expect(tab(0).panes.map((p) => p.name ?? null)).toEqual([null, "logs"]);
    expect(tab(1).color).toBeUndefined();
    expect(tab(1).panes.map((p) => p.name?.length ?? null)).toEqual([null, 200]);
  });

  it("pinned tabs are stored and restored at the front; records without the flag stay unpinned", async () => {
    await unlock();
    for (const name of ["x", "y", "z"]) {
      a.openLocal(null);
      a.renameTab(tab().id, name);
    }
    a.toggleTabPin(tab().id);
    await persist();
    const raw = saved().tabs;
    expect(raw.map((t: { title: string; pinned?: boolean }) => [t.title, t.pinned ?? false])).toEqual([
      ["z", true],
      ["x", false],
      ["y", false],
    ]);
    expect(raw[1]).not.toHaveProperty("pinned");

    await disposeApp(a);
    a = await loadApp();
    // A pinned record after an unpinned one still lands in the pinned group; a non-boolean flag is ignored
    store([raw[1], raw[0], { ...raw[2], pinned: "yes" }, { ...raw[1], title: "w", pinned: true }]);
    await unlock();
    const titles = (ids: string[]) => ids.map((id) => a.app.tabs.find((t) => t.id === id)!.title);
    expect(titles(a.app.order)).toEqual(["z", "w", "x", "y"]);
    expect(titles(a.app.tabs.filter((t) => t.pinned).map((t) => t.id))).toEqual(["z", "w"]);
  });

  it("a corrupt source record is ignored", async () => {
    store([{ kind: "local", shell: null, panes: 2, layout: { cols: 2, rows: 1 }, sources: [{ kind: "ssh" }, "x"] }]);
    await unlock();
    expect(tab().panes.map((p) => p.source ?? null)).toEqual([null, null]);
  });

  it("a serial port tab is stored with device and baud rate; comes back ended if the device isn't plugged in", async () => {
    await unlock();
    a.openSerial("/dev/ttyUSB0", 115200);
    await persist();
    expect(saved().tabs).toEqual([
      expect.objectContaining({ kind: "serial", serial: expect.objectContaining({ port: "/dev/ttyUSB0", baud: 115200 }) }),
    ]);

    // Whether the device is there is found out by opening it: the pane then says so and offers Restart
    await disposeApp(a);
    a = await loadApp();
    const view = { reopen: true, hex: "x", echo: true, lineEnd: "LF" };
    localStorage.setItem(
      SESSION,
      JSON.stringify({ tabs: [{ kind: "serial", shell: null, profileId: null, panes: 1, orientation: "row", sidePanel: true, serial: { port: "/dev/ttyUSB0", baud: 9600, view } }], active: 0 }),
    );
    a.io.handlers.serial_ports = () => [];
    await unlock();
    expect(a.app.tabs.map((t) => [t.kind, t.serial?.baud])).toEqual([["serial", 9600]]);
    expect(tab().serial?.view).toEqual({ ...view, hex: false });
  });

  it("serial line settings are stored and restored; older or invalid records get 8N1 without flow control", async () => {
    await unlock();
    const line = { dataBits: 7, parity: "even", stopBits: 2, flowControl: "hardware" } as const;
    a.openSerial("/dev/ttyUSB0", 115200, line);
    await persist();
    expect(saved().tabs[0].serial).toEqual({ port: "/dev/ttyUSB0", baud: 115200, ...line });

    const defaults = { dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" };
    for (const [record, expected] of [
      [{ ...line }, line],
      [{}, defaults],
      [{ parity: "mark" }, { ...defaults, parity: "mark" }],
      [{ dataBits: 9, parity: "other", stopBits: "2", flowControl: null }, defaults],
      [{ dataBits: 5, flowControl: "software" }, { ...defaults, dataBits: 5, flowControl: "software" }],
    ] as const) {
      await disposeApp(a);
      a = await loadApp();
      const serial = { port: "/dev/ttyUSB0", baud: 9600, ...record };
      localStorage.setItem(SESSION, JSON.stringify({ tabs: [{ kind: "serial", shell: null, profileId: null, panes: 1, sidePanel: true, serial }], active: 0 }));
      await unlock();
      expect(a.app.tabs.map((t) => t.serial)).toEqual([{ port: "/dev/ttyUSB0", baud: 9600, ...expected }]);
    }
  });

  it("a telnet profile tab keeps its profile id through save and restore (automatic logging)", async () => {
    const sw = { ...prof("t1"), name: "Switch", protocol: "telnet" as const, port: 23, autoLog: true };
    await unlock([sw]);
    await a.openProfile(sw);
    await persist();
    expect(saved().tabs[0].telnet).toEqual({ host: "t1.example", port: 23, profileId: "t1" });

    await disposeApp(a);
    a = await loadApp();
    localStorage.setItem(
      SESSION,
      JSON.stringify({ tabs: [{ kind: "telnet", shell: null, profileId: null, panes: 1, sidePanel: true, telnet: { host: "t1.example", port: 23, profileId: "t1" } }], active: 0 }),
    );
    await unlock([sw]);
    expect(tab().telnet).toEqual({ host: "t1.example", port: 23, profileId: "t1" });
    expect(a.autoLogFor(tab(), tab().panes[0])).toMatchObject({ name: "Switch" });
  });

  it.each(["session", "workspace"])("a red server pane of a restored %s stays out of Multi-exec, also when it was turned on while connecting", async (from) => {
    const saved = [{ kind: "local", profileId: null, panes: 2, layout: { cols: 2, rows: 1 }, sources: [null, { kind: "ssh", profileId: "p1" }] }];
    const connecting = deferred<ConnectResult>();
    a.io.handlers.ssh_connect = () => connecting.promise;
    if (from === "session") store(saved);
    await unlock([{ ...prof("p1"), color: "red" }]);
    if (from === "workspace") {
      a.workspaces.push({ id: "w1", name: "Ops", session: { tabs: saved, active: 0 } } as never);
      void a.openWorkspace("w1");
      await settle();
    }
    const [local, server] = tab().panes;
    expect(server.connecting).toBe(true);
    a.setMultiExec(true);
    a.setPaneTerm(local, "local");
    connecting.resolve({ status: "connected", connId: "c1" });
    await settle();
    expect(server.source).toMatchObject({ kind: "ssh", connId: "c1" });
    a.setPaneTerm(server, "prod");
    a.sendInput(local, "x");
    await settle();
    expect(a.io.of("term_write").map((w) => w.termId)).toEqual(["local"]);
    expect(server.joined).toBe(false);
  });

  it("connections are made in order: the next dialog/connection doesn't start before the previous finishes", async () => {
    store([
      { kind: "ssh", profileId: "p1", panes: 1 },
      { kind: "ssh", profileId: "p2", panes: 1 },
    ]);
    const pending: ReturnType<typeof deferred<ConnectResult>>[] = [];
    a.io.handlers.ssh_connect = () => {
      const d = deferred<ConnectResult>();
      pending.push(d);
      return d.promise;
    };
    await unlock([prof("p1"), prof("p2")]);
    expect(pending).toHaveLength(1);
    expect(a.io.of("ssh_connect")[0].req).toMatchObject({ profileId: "p1" });
    pending[0].resolve({ status: "connected", connId: "c1" });
    await settle();
    expect(pending).toHaveLength(2);
    expect(a.io.of("ssh_connect")[1].req).toMatchObject({ profileId: "p2" });
    pending[1].resolve({ status: "connected", connId: "c2" });
    await settle();
    expect(a.app.tabs.map((t) => t.connId)).toEqual(["c1", "c2"]);
  });

  it("a cancelled connection's tab closes, continues with the next; the active tab doesn't change if it closed", async () => {
    store(
      [
        { kind: "ssh", profileId: "p1", panes: 1 },
        { kind: "local", shell: null, panes: 1 },
      ],
      0,
    );
    a.io.handlers.ssh_connect = () => ({ status: "needSecret", kind: "password", hop: "target" });
    await unlock([prof("p1")]);
    expect(a.prompt.current).toMatchObject({ type: "secret" });
    expect(a.app.tabs).toHaveLength(1);
    a.answer(a.prompt.current!, null);
    await settle();
    expect(a.app.tabs.map((t) => t.kind)).toEqual(["local"]);
    expect(a.app.activeId).toBe(tab().id);
  });

  it("a tab whose server cannot be reached stays, keeps its place in the record and connects on retry", async () => {
    store([
      { kind: "ssh", profileId: "p1", panes: 1 },
      { kind: "ftp", profileId: "f1", panes: 1 },
      { kind: "local", shell: null, panes: 1 },
    ]);
    a.io.handlers.ssh_connect = () => Promise.reject("Network unreachable");
    a.io.handlers.ftp_connect = () => Promise.reject("Network unreachable");
    await unlock([prof("p1"), { ...prof("f1"), protocol: "ftp", port: 21 }]);
    expect(a.app.tabs.map((t) => [t.kind, t.connId, t.lastError])).toEqual([
      ["ssh", null, "Network unreachable"],
      ["ftp", null, "Network unreachable"],
      ["local", null, undefined],
    ]);
    await persist();
    expect(saved().tabs.map((t: { kind: string }) => t.kind)).toEqual(["ssh", "ftp", "local"]);

    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await a.connectTab(a.app.tabs[0]);
    expect(a.app.tabs[0]).toMatchObject({ connId: "c1", lastError: null });
  });

  it("a server that does not answer keeps the next tabs waiting for a few seconds only", async () => {
    store([
      { kind: "ssh", profileId: "p1", panes: 1 },
      { kind: "ssh", profileId: "p2", panes: 1 },
    ]);
    const slow = deferred<ConnectResult>();
    a.io.handlers.ssh_connect = ({ req }) =>
      (req as { profileId: string }).profileId === "p1" ? slow.promise : { status: "connected", connId: "c2" };
    await unlock([prof("p1"), prof("p2")]);
    expect(a.app.tabs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(a.app.tabs.map((t) => t.connId)).toEqual([null, "c2"]);
    slow.resolve({ status: "connected", connId: "c1" });
    await settle();
    expect(a.app.tabs.map((t) => t.connId)).toEqual(["c1", "c2"]);
  });

  it("a pane whose server does not answer keeps the next tabs waiting for a few seconds only", async () => {
    store([
      { kind: "local", shell: null, panes: 2, sources: [null, { kind: "ssh", profileId: "p1" }] },
      { kind: "ssh", profileId: "p2", panes: 1 },
    ]);
    const slow = deferred<ConnectResult>();
    a.io.handlers.ssh_connect = ({ req }) =>
      (req as { profileId: string }).profileId === "p1" ? slow.promise : { status: "connected", connId: "c2" };
    await unlock([prof("p1"), prof("p2")]);
    expect(a.app.tabs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(a.app.tabs.map((t) => t.connId)).toEqual([null, "c2"]);
    slow.resolve({ status: "connected", connId: "c1" });
    await settle();
    expect(a.app.tabs[0].panes[1]).toMatchObject({ connecting: false, source: { kind: "ssh", connId: "c1" } });
  });

  it("the tabs of other windows are saved too, also while quitting closes those windows", async () => {
    await unlock();
    a.openLocal(null);
    const other = { live: true, work: 0, waiting: 0, tabs: [{ kind: "ssh", shell: null, profileId: "p1", panes: 1, layout: a.app.tabs[0].layout, sidePanel: false }] };
    a.otherWindows.set("tab-1", other as never);
    await persist();
    expect(saved().tabs.map((t: { kind: string }) => t.kind)).toEqual(["local", "ssh"]);
    a.io.handlers["plugin:dialog|message"] = () => "Yes";
    a.io.handlers.app_quit = () => {
      a.otherWindows.delete("tab-1");
      return null;
    };
    await a.requestQuit();
    await persist(2000);
    expect(a.io.of("app_quit")).toHaveLength(1);
    expect(saved().tabs.map((t: { kind: string }) => t.kind)).toEqual(["local", "ssh"]);
  });

  it("a serial tab keeps its profile (automatic logging and expect rules)", async () => {
    const serial = { ...prof("s1"), name: "Console", protocol: "serial" as const, host: "/dev/ttyUSB0", port: 115200, autoLog: true };
    store([{ kind: "serial", profileId: null, panes: 1, serial: { port: "/dev/ttyUSB0", baud: 115200, profileId: "s1" } }]);
    await unlock([serial as Profile]);
    expect(tab()).toMatchObject({ kind: "serial", title: "Console" });
    expect(tab().serial).toMatchObject({ port: "/dev/ttyUSB0", baud: 115200, profileId: "s1" });
  });

  it("a restore interrupted by a lock continues on unlock where it left off; opened tabs are not duplicated", async () => {
    store([
      { kind: "ssh", profileId: "p1", panes: 1 },
      { kind: "local", shell: null, panes: 1 },
    ]);
    const d = deferred<ConnectResult>();
    a.io.handlers.ssh_connect = () => d.promise;
    await unlock([prof("p1")]);
    a.vaultLocked();
    d.resolve({ status: "connected", connId: "c1" });
    await settle();
    expect(a.app.tabs.map((t) => t.kind)).toEqual(["ssh"]);
    await unlock([prof("p1")]);
    expect(a.app.tabs.map((t) => t.kind)).toEqual(["ssh", "local"]);
    expect(a.io.of("ssh_connect")).toHaveLength(1);
  });

  it("on unlock, connects half-open SSH panes without duplicating the tab", async () => {
    store([{
      kind: "local", shell: null, panes: 3,
      sources: [null, { kind: "ssh", profileId: "p1" }, { kind: "ssh", profileId: "p2" }],
    }]);
    a.io.handlers.ssh_connect = () => ({ status: "needSecret", kind: "password", hop: "target" });
    await unlock([prof("p1"), prof("p2")]);
    expect(a.prompt.current).toMatchObject({ type: "secret" });
    const id = tab().id;
    a.vaultLocked();
    await settle();
    a.io.handlers.ssh_connect = ({ req }) => ({ status: "connected", connId: (req as { profileId: string }).profileId });
    await unlock([prof("p1"), prof("p2")]);
    expect(a.app.tabs.map((t) => t.id)).toEqual([id]);
    expect(tab().panes.map((p) => p.source?.kind)).toEqual([undefined, "ssh", "ssh"]);
    expect(tab().panes.every((p) => !p.connecting)).toBe(true);
  });

  it("a vault lock cancelling an SSH prompt retries that tab on unlock and preserves the earlier active tab", async () => {
    store(
      [
        { kind: "local", shell: null, panes: 1 },
        { kind: "ssh", profileId: "p1", panes: 1 },
        { kind: "forwards" },
      ],
      0,
    );
    a.io.handlers.ssh_connect = () => ({ status: "needSecret", kind: "password", hop: "target" });
    await unlock([prof("p1")]);
    expect(a.app.tabs.map((t) => t.kind)).toEqual(["local", "ssh"]);
    const firstId = a.app.tabs[0].id;
    expect(a.prompt.current).toMatchObject({ type: "secret" });

    a.vaultLocked();
    await settle();
    expect(a.app.tabs.map((t) => t.kind)).toEqual(["local"]);

    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await unlock([prof("p1")]);
    expect(a.app.tabs.map((t) => t.kind)).toEqual(["local", "ssh", "forwards"]);
    expect(a.app.activeId).toBe(firstId);
  });

  it("a vault lock during the last tab's prompt does not wipe xaxa.session and retries on unlock", async () => {
    store([{ kind: "ssh", profileId: "p1", panes: 1 }], 0);
    a.io.handlers.ssh_connect = () => ({ status: "needSecret", kind: "password", hop: "target" });
    await unlock([prof("p1")]);
    a.vaultLocked();
    await settle();
    await persist(1000);
    expect(saved().tabs).toHaveLength(1);

    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await unlock([prof("p1")]);
    expect(a.app.tabs.map((t) => [t.kind, t.connId])).toEqual([["ssh", "c1"]]);
  });

  it("a vault lock while waiting for shells or scrollback does not toast or lose the session", async () => {
    const shells = deferred<{ id: string; name: string; path: string; args: string[] }[]>();
    a.io.handlers.local_shells = () => shells.promise;
    void a.loadShells();
    a.settings.restoreScrollback = true;
    store([{ kind: "local", shell: null, panes: 1 }], 0);
    a.io.handlers.scrollback_read = () => Promise.reject("err.vault.locked");

    await unlock();
    a.vaultLocked();
    shells.resolve([]);
    await settle();
    await persist(1000);
    expect(a.toasts).toEqual([]);
    expect(saved().tabs).toHaveLength(1);
    expect(a.app.tabs).toHaveLength(0);

    a.io.handlers.scrollback_read = () => null;
    await unlock();
    expect(a.app.tabs).toHaveLength(1);
  });

  it("restore waits for the shell list (default/WSL shell names don't resolve against an empty list)", async () => {
    const debian = { id: "wsl:Debian", name: "Debian", path: "wsl.exe", args: ["-d", "Debian"] };
    const d = deferred<(typeof debian)[]>();
    a.io.handlers.local_shells = () => d.promise;
    void a.loadShells();
    store([{ kind: "local", shell: "wsl:Debian", panes: 1 }]);
    await unlock();
    expect(a.app.tabs).toHaveLength(0);
    d.resolve([debian]);
    await settle();
    expect(tab()).toMatchObject({ title: "Debian", shell: "wsl:Debian" });
  });

  it("only on the first unlock in this run", async () => {
    store([{ kind: "local", shell: null, panes: 1 }]);
    await unlock();
    expect(a.app.tabs).toHaveLength(1);
    a.vaultLocked();
    store([{ kind: "local", shell: null, panes: 1 }, { kind: "forwards" }]);
    await unlock();
    expect(a.app.tabs).toHaveLength(1);
  });

  it("not restored if the setting is off, and the record is deleted", async () => {
    localStorage.setItem("xaxa.settings", JSON.stringify({ restoreTabs: false }));
    store([{ kind: "local", shell: null, panes: 1 }]);
    a = await loadApp();
    await unlock();
    a.flushSync();
    expect(a.app.tabs).toEqual([]);
    expect(localStorage.getItem(SESSION)).toBeNull();
  });

  it.each([["{corrupt"], ['{"tabs": 5}'], ["null"], ['"text"']])("corrupt record %s: nothing opens, the record starts over", async (raw) => {
    localStorage.setItem(SESSION, raw);
    await unlock();
    expect(a.app.tabs).toEqual([]);
    a.openLocal(null);
    await persist();
    expect(saved().tabs).toHaveLength(1);
  });

  it("profiles failing to load at unlock keep the record; the restore runs once a later load (Retry) works", async () => {
    store([{ kind: "ssh", profileId: "p1", panes: 1 }, { kind: "local", shell: null, panes: 1 }], 0);
    a.io.handlers.profiles_list = () => Promise.reject("busy");
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await a.vaultOpened();
    await settle();
    expect(a.app.tabs).toEqual([]);
    a.openLocal(null);
    await persist(2000);
    expect(saved().tabs.map((t: { kind: string }) => t.kind)).toEqual(["ssh", "local"]);
    a.io.handlers.profiles_list = () => [prof("p1")];
    await a.loadProfiles();
    await settle();
    expect(a.app.tabs.map((t) => t.kind)).toEqual(["local", "ssh", "local"]);
    expect(a.app.activeId).toBe(tab(1).id);
    await a.loadProfiles(); // only once
    await settle();
    expect(a.app.tabs).toHaveLength(3);
    await persist();
    expect(saved().tabs).toHaveLength(3);
  });

  it("an invalid active index is ignored", async () => {
    store([{ kind: "local", shell: null }, { kind: "forwards" }], 7);
    await unlock();
    expect(a.app.activeId).toBe(tab().id); // the last opened
  });
});

describe("automatic reconnect", () => {
  const BACKOFF = [2, 5, 10, 20, 30, 30];

  /** Connected SSH tab; later ssh_connect calls are answered with `next` */
  async function connectedTab(next: () => unknown = () => Promise.reject("network error")) {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await a.openProfile(prof("p1"), "ssh");
    const t = tab();
    t.panes.forEach((p, i) => a.setPaneTerm(p, `t${i}`));
    a.io.handlers.ssh_connect = next;
    return t;
  }
  const attempts = () => a.io.of("ssh_connect").length - 1;

  it("a duplicated SSH tab shares the connection: no new login, and both reopen their shells after a reconnect", async () => {
    const t = await connectedTab(() => ({ status: "connected", connId: "c2" }));
    a.duplicateTab(t);
    const copy = tab();
    expect(copy).not.toBe(t);
    expect(copy).toMatchObject({ kind: "ssh", connId: "c1" });
    expect(attempts()).toBe(0);
    a.setPaneTerm(copy.panes[0], "t9");
    // Reconnecting the original moves the copy to the new connection with a fresh shell
    a.handleSshClosed({ connId: "c1", reason: "Connection reset" });
    a.reconnectTab(t);
    await settle();
    expect([t.connId, copy.connId]).toEqual(["c2", "c2"]);
    expect(copy.panes[0].termId).toBeNull();
    // The shared connection closes with its last tab
    a.closeTab(t.id);
    await settle();
    expect(a.io.of("ssh_disconnect")).toEqual([]);
    a.closeTab(copy.id);
    await settle();
    expect(a.io.of("ssh_disconnect").map((x) => x.connId)).toEqual(["c2"]);
  });

  it("a duplicate of an SSH tab without a live connection logs in again", async () => {
    const t = await connectedTab(() => ({ status: "connected", connId: "c2" }));
    a.handleSshClosed({ connId: "c1", reason: "Connection reset" });
    a.duplicateTab(t);
    await settle();
    expect(attempts()).toBeGreaterThanOrEqual(1);
    expect(tab().connId).toBe("c2");
  });

  it("a dropped FTP tab reconnects by itself; a server that wants a password ends the attempts", async () => {
    a.io.handlers.ftp_connect = () => "f1";
    a.io.handlers.ftp_disconnect = () => null;
    await a.openProfile({ ...prof("p1"), protocol: "ftp" });
    const t = tab();
    a.io.handlers.ftp_connect = () => Promise.reject("err.ftp.connectFailed");
    a.handleFtpClosed({ connId: "f1", reason: "err.sftp.timeout" });
    expect(t.reconnect).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(t).toMatchObject({ connId: "f1", reconnect: { attempt: 2 } });
    a.io.handlers.ftp_connect = () => "f2";
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(t).toMatchObject({ connId: "f2", reconnect: null, lastError: null });
    expect(a.toasts.filter((x) => x.kind === "error")).toEqual([]);

    // A server that wants encryption now, and a wrong password (retrying could lock the account)
    for (const refusal of ["err.ftp.tlsRequired|{}", "err.ftp.auth"]) {
      a.io.handlers.ftp_connect = () => Promise.reject(refusal);
      a.handleFtpClosed({ connId: "f2", reason: "err.sftp.timeout" });
      await vi.advanceTimersByTimeAsync(2_000);
      await settle();
      expect(t).toMatchObject({ connId: "f2", reconnect: null });
    }
    expect(a.prompt.current).toBeNull();
    expect(a.tabStatus(t)).toBe("closed");
  });

  it("closing the tab that retries hands the reconnect to another tab on the connection", async () => {
    const t = await connectedTab();
    await a.openProfile(prof("p1"), "sftp");
    const sftp = tab();
    expect(sftp).toMatchObject({ kind: "sftp", connId: "c1" });
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.handleSshClosed({ connId: "c1", reason: "Connection reset" });
    expect(t.reconnect).not.toBeNull();
    a.closeTab(t.id);
    expect(sftp.reconnect).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(sftp.connId).toBe("c2");
    expect(a.toasts.filter((x) => x.kind === "error")).toEqual([]); // the loss is taken back too
  });

  it("closing the tab that retries hands the reconnect to a pane on the connection", async () => {
    const t = await connectedTab();
    a.app.profiles = [prof("p1")];
    a.openLocal(null);
    await a.launchInNewPane(tab(), { kind: "ssh", profile: prof("p1") });
    const pane = tab().panes[1];
    expect(pane.source).toMatchObject({ connId: "c1" });
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.handleSshClosed({ connId: "c1", reason: "Connection reset" });
    a.closeTab(t.id);
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(pane.source).toMatchObject({ connId: "c2" });
  });

  it("a reconnect the user cancelled is not handed over when its tab closes", async () => {
    const t = await connectedTab();
    await a.openProfile(prof("p1"), "sftp");
    const sftp = tab();
    a.handleSshClosed({ connId: "c1", reason: "Connection reset" });
    a.cancelReconnect(t);
    a.closeTab(t.id);
    await vi.advanceTimersByTimeAsync(130_000);
    expect(sftp).toMatchObject({ connId: "c1", reconnect: null });
    expect(attempts()).toBe(0);
  });

  it("tries 6 times at 2/5/10/20/30/30 s intervals, then gives up", async () => {
    vi.setSystemTime(0);
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "Connection reset" });
    expect(a.RECONNECT_TRIES).toBe(6);
    let now = 0;
    for (const [i, sec] of BACKOFF.entries()) {
      expect(t.reconnect).toEqual({ attempt: i + 1, at: now + sec * 1000, offline: false });
      await vi.advanceTimersByTimeAsync(sec * 1000 - 1);
      expect(attempts()).toBe(i);
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      now += sec * 1000;
      expect(attempts()).toBe(i + 1);
    }
    expect(t.reconnect).toBeNull();
    expect(t.connecting).toBe(false);
    expect(a.app.tabs).toHaveLength(1); // "Connection lost / Reconnect" shows
    expect(a.tabStatus(t)).toBe("closed");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempts()).toBe(6);
  });

  it("on reconnect the notice goes away at once; on failure the tab stays closed and the notice times out", async () => {
    const lost = () => a.toasts.filter((x) => x.kind === "error" && x.message.includes("connection lost"));
    const t = await connectedTab(() => ({ status: "connected", connId: "c2" }));
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(lost()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(t.connId).toBe("c2");
    expect(lost()).toHaveLength(0);

    // Even after the toast goes, the lost connection shows in its terminal.
    a.io.handlers.ssh_connect = () => Promise.reject("network error");
    a.handleSshClosed({ connId: "c2", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(7999);
    expect(lost()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(lost()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(112_000);
    await settle();
    expect(t.reconnect).toBeNull();
    expect(a.tabStatus(t)).toBe("closed");
  });

  it("drops less than 3 s apart share one error toast; a reconnect that works takes its connection out", async () => {
    const errors = () => a.toasts.filter((x) => x.kind === "error").map((x) => x.message);
    for (const [id, connId] of [["p1", "c1"], ["p2", "c2"], ["p3", "c3"]]) {
      a.io.handlers.ssh_connect = () => ({ status: "connected", connId });
      await a.openProfile(prof(id), "ssh");
    }
    // Only p1 comes back
    a.io.handlers.ssh_connect = (x) =>
      (x.req as { profileId: string }).profileId === "p1" ? { status: "connected", connId: "c9" } : Promise.reject("network error");
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    a.handleSshClosed({ connId: "c2", reason: "EOF" });
    expect(errors()).toEqual(["2 connections lost: server-p1, server-p2"]);
    // Each drop extends the burst: c3 is 1.5 s after c2
    await vi.advanceTimersByTimeAsync(1500);
    a.handleSshClosed({ connId: "c3", reason: "EOF" });
    expect(errors()).toEqual(["3 connections lost: server-p1, server-p2, server-p3"]);
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(a.app.tabs[0].connId).toBe("c9");
    expect(errors()).toEqual(["2 connections lost: server-p2, server-p3"]);
    // A drop after the burst gets its own toast
    await vi.advanceTimersByTimeAsync(5000);
    a.handleSshClosed({ connId: "c9", reason: "EOF" });
    expect(errors()).toEqual(["2 connections lost: server-p2, server-p3", "server-p1: connection lost (EOF)"]);
  });

  it("attempts are dialog-free: no secrets are sent", async () => {
    await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(a.io.of("ssh_connect")[1].req).toMatchObject({ profileId: "p1", secret: null, saveSecret: false, jumpSecrets: {} });
    expect(a.prompt.current).toBeNull();
  });

  it("shared SSH and SFTP tabs reconnect once at the same time", async () => {
    const pending = deferred<ConnectResult>();
    const sshTab = await connectedTab(() => pending.promise);
    await a.openProfile(prof("p1"), "sftp");
    const filesTab = tab();
    expect(filesTab.connId).toBe(sshTab.connId);
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(sshTab.connecting).toBe(true);

    const manual = a.connectTab(filesTab);
    await settle();
    expect(attempts()).toBe(1);
    pending.resolve({ status: "connected", connId: "c2" });
    await manual;
    await settle();
    expect(sshTab.connId).toBe("c2");
    expect(filesTab.connId).toBe("c2");
    expect(a.io.of("ssh_disconnect")).not.toContainEqual({ connId: "c2" });
  });

  it("after a session that closes early while reconnecting, moves on to the next attempt", async () => {
    const pending = deferred<ConnectResult>();
    const t = await connectedTab(() => pending.promise);
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    a.handleSshClosed({ connId: "c2", reason: "EOF" });
    pending.resolve({ status: "connected", connId: "c2" });
    await settle();
    expect(t.connId).toBe("c1");
    expect(t.reconnect?.attempt).toBe(2);

    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c3" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.connId).toBe("c3");
    expect(t.reconnect).toBeNull();
  });

  it("connecting while an attempt runs; panes reopen on success", async () => {
    const d = deferred<ConnectResult>();
    const t = await connectedTab(() => d.promise);
    const keys = t.panes.map((p) => p.key);
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.connecting).toBe(true);
    expect(a.tabStatus(t)).toBe("connecting");
    expect(t.reconnect).toMatchObject({ attempt: 1, at: null, offline: false });
    d.resolve({ status: "connected", connId: "c2" });
    await settle();
    expect(t).toMatchObject({ connId: "c2", connecting: false, reconnect: null });
    expect(t.panes.map((p) => [p.key, p.termId])).toEqual(keys.map((k) => [k + 1, null]));
    expect(a.app.connections).toEqual({ c2: { label: "server-p1", profileId: "p1", status: "connected", address: expect.any(String) } });
    expect(a.io.of("ssh_disconnect")).toEqual([]); // the old connection was already closed
  });

  it("success on the second attempt", async () => {
    let n = 0;
    const t = await connectedTab(() => (++n === 1 ? Promise.reject("network") : { status: "connected", connId: "c2" }));
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(t.reconnect).toMatchObject({ attempt: 2 });
    await vi.advanceTimersByTimeAsync(5000);
    await settle();
    expect(t).toMatchObject({ connId: "c2", reconnect: null });
  });

  it.each([
    ["needSecret", { status: "needSecret", kind: "password", hop: "target" }],
    ["authFailed", { status: "authFailed", message: "x", hop: "target" }],
    ["hostKeyChanged", { status: "hostKeyChanged", host: "h", port: 22, algorithm: "a", fingerprint: "f", previousFingerprint: "e" }],
    ["hostKeyUnknown", { status: "hostKeyUnknown", host: "h", port: 22, algorithm: "a", fingerprint: "f" }],
  ])("stops when user input is needed (%s), no dialog opens", async (_, res) => {
    const t = await connectedTab(() => res);
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(t.reconnect).toBeNull();
    expect(a.prompt.current).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempts()).toBe(1);
  });

  it("on a server asking for 2FA the pending session is cancelled and it stops", async () => {
    const t = await connectedTab(() => ({ status: "needInteractive", pendingId: "pd", hop: "target", name: "", instructions: "", prompts: [] }));
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(a.io.of("ssh_auth_cancel")).toEqual([{ pendingId: "pd" }]);
    expect(t.reconnect).toBeNull();
  });

  it("Try now ends the wait; the next wait continues from the next interval", async () => {
    vi.setSystemTime(0);
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(100);
    a.reconnectNow(t);
    await settle();
    expect(attempts()).toBe(1);
    expect(t.reconnect).toEqual({ attempt: 2, at: 100 + 5000, offline: false });
    a.reconnectNow(t);
    await settle();
    expect(attempts()).toBe(2);
  });

  it("turning the setting off stops the pending attempts of tabs and panes", async () => {
    const t = await connectedTab();
    a.app.profiles = [prof("p1")];
    a.openLocal(null);
    await a.launchInNewPane(tab(), { kind: "ssh", profile: prof("p1") });
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(t.reconnect).not.toBeNull();
    a.closeTab(t.id);
    a.settings.autoReconnect = false;
    a.flushSync();
    a.settings.autoReconnect = true;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempts()).toBe(0);
  });

  it("automatic reconnect turned off in another window does not wait for the server's answer", async () => {
    const d = deferred<ConnectResult>();
    const t = await connectedTab(() => d.promise);
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(a.io.of("ssh_connect")[1].req).toMatchObject({ automaticReconnect: true });
    localStorage.setItem("xaxa.settings", JSON.stringify({ autoReconnect: false }));
    dispatchEvent(new StorageEvent("storage", { key: "xaxa.settings" }));
    a.flushSync();
    expect(t.reconnect).toBeNull();
    expect(a.io.of("ssh_cancel_auto_reconnects")).toHaveLength(1);
    a.settings.autoReconnect = true;
    d.resolve({ status: "connected", connId: "late" });
    await settle();
    expect(a.io.of("ssh_disconnect")).toContainEqual({ connId: "late" });
    expect(t.connId).toBe("c1");
  });

  it("Cancel: no attempt is made, the state is cleared", async () => {
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    a.cancelReconnect(t);
    expect(t.reconnect).toBeNull();
    await vi.advanceTimersByTimeAsync(200_000);
    expect(attempts()).toBe(0);
    a.reconnectNow(t); // no wait: no effect
  });

  it("no attempt is made if the tab closes while waiting", async () => {
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    a.closeTab(t.id);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(attempts()).toBe(0);
  });

  it("if the tab closes or is cancelled while an attempt runs, the incoming connection is closed", async () => {
    for (const stop of ["close", "cancel"] as const) {
      const d = deferred<ConnectResult>();
      const t = await connectedTab(() => d.promise);
      a.handleSshClosed({ connId: "c1", reason: "EOF" });
      await vi.advanceTimersByTimeAsync(2000);
      if (stop === "close") a.closeTab(t.id);
      else a.cancelReconnect(t);
      d.resolve({ status: "connected", connId: `new-${stop}` });
      await settle();
      expect(a.io.of("ssh_disconnect")).toContainEqual({ connId: `new-${stop}` });
      expect(a.app.connections[`new-${stop}`]).toBeUndefined();
      a.closeTab(t.id);
    }
  });

  it("Cancel while an attempt runs frees the tab at once; the late result touches neither it nor a newer attempt", async () => {
    const old = deferred<ConnectResult>();
    const newer = deferred<ConnectResult>();
    const t = await connectedTab(() => old.promise);
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.connecting).toBe(true);
    a.cancelReconnect(t);
    expect(t).toMatchObject({ connecting: false, reconnect: null });
    expect(a.tabStatus(t)).toBe("closed");
    a.io.handlers.ssh_connect = () => newer.promise;
    a.reconnectTab(t);
    expect(attempts()).toBe(2);
    old.resolve({ status: "connected", connId: "late" });
    await settle();
    expect(a.io.of("ssh_disconnect")).toContainEqual({ connId: "late" });
    expect(t).toMatchObject({ connecting: true, connId: "c1" });
    newer.resolve({ status: "connected", connId: "c2" });
    await settle();
    expect(t).toMatchObject({ connecting: false, connId: "c2" });
    expect(a.io.of("ssh_disconnect")).not.toContainEqual({ connId: "c2" });
  });

  it("waits for the network while offline, tries at once on the online event", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "Network unreachable" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.reconnect).toEqual({ attempt: 1, at: null, offline: true });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(attempts()).toBe(0);
    // Try now: still offline → back to waiting
    a.reconnectNow(t);
    await settle();
    expect(attempts()).toBe(0);
    expect(t.reconnect).toMatchObject({ offline: true });
    online.mockReturnValue(true);
    dispatchEvent(new Event("online"));
    await settle();
    expect(attempts()).toBe(1);
    expect(t.reconnect).toMatchObject({ attempt: 2, offline: false });
  });

  it("stops if cancelled while waiting offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    await vi.advanceTimersByTimeAsync(2000);
    a.cancelReconnect(t);
    dispatchEvent(new Event("online"));
    await settle();
    expect(attempts()).toBe(0);
    expect(t.reconnect).toBeNull();
  });

  it("doesn't start if the user closed it (reason null) or the setting is off", async () => {
    const t = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: null });
    expect(t.reconnect).toBeNull();
    a.closeTab(t.id);
    a.settings.autoReconnect = false;
    const t2 = await connectedTab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(t2.reconnect).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.io.of("ssh_connect")).toHaveLength(2); // only the two first connections
  });

  it("SSH tabs only; an SFTP tab using the same connection doesn't try itself", async () => {
    const t = await connectedTab();
    await a.openProfile(prof("p1"), "sftp");
    const sftp = tab();
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(t.reconnect).not.toBeNull();
    expect(sftp.reconnect).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect(attempts()).toBe(1);
  });

  it("doesn't start for a tab that is already connecting", async () => {
    const t = await connectedTab();
    t.connecting = true;
    a.handleSshClosed({ connId: "c1", reason: "EOF" });
    expect(t.reconnect).toBeNull();
  });
});

describe("agent status (session only)", () => {
  const report = (state: "working" | "blocked" | "done" | "error", app = "claude") => ({ id: "", state, app });

  it("is never saved, and a change alone does not schedule a session write", async () => {
    await unlock();
    a.openLocal(null);
    await persist();
    const before = localStorage.getItem(SESSION);
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    a.applyStatusReport(tab().panes[0], report("blocked"));
    a.applyStatusReport(tab().panes[0], report("working", "codex"));
    a.setCommandResult(tab().panes[0], 1);
    await persist(2000);
    expect(setItem.mock.calls.filter(([key]) => key === SESSION)).toEqual([]);
    expect(localStorage.getItem(SESSION)).toBe(before);
    a.openLocal(null);
    await persist();
    expect(localStorage.getItem(SESSION)).not.toMatch(/agent|codex|working/);
  });

  it("done/error stay while the pane is on screen; only input (markAgentSeen) or a new report ends them", async () => {
    await unlock();
    a.openLocal(null);
    const pane = tab().panes[0];
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    dispatchEvent(new Event("focus"));
    a.applyStatusReport(pane, report("done"));
    await persist(60_000);
    expect(pane.agent?.state).toBe("done");
    a.markAgentSeen(pane);
    expect(pane.agent).toMatchObject({ state: "idle", app: "claude" });
    // A new report replaces done without input
    a.applyStatusReport(pane, report("error"));
    a.applyStatusReport(pane, report("working"));
    expect(pane.agent?.state).toBe("working");
    // Input while working changes nothing
    a.markAgentSeen(pane);
    expect(pane.agent?.state).toBe("working");
    a.setCommandResult(pane, 0); // the program still reports its status: no command result
    expect(pane.agent?.state).toBe("working");
    a.applyStatusReport(pane, { id: "", state: "clear", app: null });
    a.setCommandResult(pane, 1);
    await persist(60_000);
    expect(pane.agent).toMatchObject({ state: "error", source: "command" });
    a.markAgentSeen(pane);
    expect(pane.agent).toBeNull();
  });

  it("a repeat of the result the user answered does not bring it back; a different report does", async () => {
    await unlock();
    a.openLocal(null);
    const pane = tab().panes[0];
    const done = { id: "", state: "done" as const, app: "claude", msg: "Fixed the tests" };
    a.applyStatusReport(pane, done);
    a.markAgentSeen(pane);
    a.applyStatusReport(pane, { ...done });
    expect(pane.agent).toMatchObject({ state: "idle", app: "claude" });
    // Another message is news
    a.applyStatusReport(pane, { ...done, msg: "Fixed the build" });
    expect(pane.agent).toMatchObject({ state: "done", msg: "Fixed the build" });
    a.markAgentSeen(pane);
    // A new turn ends the answered one: the same result after it is shown again
    a.applyStatusReport(pane, report("working"));
    a.applyStatusReport(pane, { ...done, msg: "Fixed the build" });
    expect(pane.agent?.state).toBe("done");
  });

  it("a cleared result does not come back when the agent repeats its last report", async () => {
    await unlock();
    a.openLocal(null);
    const pane = tab().panes[0];
    const done = { id: "", state: "done" as const, app: "claude", msg: "Fixed the tests" };
    a.applyStatusReport(pane, done);
    pane.unread = true;
    a.clearAgentStatus(pane);
    expect(pane.agent).toBeNull();
    a.applyStatusReport(pane, { ...done });
    expect(pane.agent?.state).not.toBe("done");
    expect(pane.unread).toBe(false);
    // A stuck working status is dropped entirely
    a.applyStatusReport(pane, report("working"));
    a.clearAgentStatus(pane);
    expect(pane.agent).toBeNull();
  });

  it("focusNextAgent walks tabs in bar order and panes in order, wrapping; jump back toggles", async () => {
    await unlock();
    a.openLocal(null);
    const first = tab();
    a.openLocal(null);
    const second = tab();
    a.splitPane(second, "row");
    a.openLocal(null);
    const third = tab();
    a.applyStatusReport(first.panes[0], report("blocked"));
    a.applyStatusReport(second.panes[1], report("blocked", "codex"));
    a.applyStatusReport(third.panes[0], report("error"));
    const at = () => [a.app.activeId, a.activeTab()?.focusedPane];
    a.app.activeId = third.id;
    expect(a.canJumpBack()).toBe(false);
    expect(a.focusNextAgent("blocked")).toBe(true);
    expect(at()).toEqual([first.id, first.panes[0].id]);
    expect(a.focusNextAgent("blocked")).toBe(true);
    expect(at()).toEqual([second.id, second.panes[1].id]);
    expect(a.focusNextAgent("blocked")).toBe(true);
    expect(at()).toEqual([first.id, first.panes[0].id]);
    expect(a.focusNextAgent("done")).toBe(false);
    expect(a.jumpBack()).toBe(true);
    expect(at()).toEqual([second.id, second.panes[1].id]);
    expect(a.jumpBack()).toBe(true);
    expect(at()).toEqual([first.id, first.panes[0].id]);
    // The bar order counts, not the creation order
    a.moveTab(2, 0);
    expect(a.focusNextAgent("error")).toBe(true);
    expect(at()).toEqual([third.id, third.panes[0].id]);
  });

  it("jumpToPane (Projects view) shows the pane and records where it came from for jump back", async () => {
    await unlock();
    a.openLocal(null);
    const first = tab();
    a.openLocal(null);
    const second = tab();
    a.splitPane(second, "row");
    a.jumpToPane(first, first.panes[0]);
    expect([a.app.activeId, first.focusedPane]).toEqual([first.id, first.panes[0].id]);
    expect(a.jumpBack()).toBe(true);
    expect([a.app.activeId, second.focusedPane]).toEqual([second.id, second.panes[1].id]);
  });

  it("no waiting agent here but one in another window: focuses that window (and falls back to toast on error)", async () => {
    await unlock();
    a.openLocal(null);
    expect(a.focusNextAgent("blocked")).toBe(false);
    expect(a.toasts).toEqual([]);
    const focused: string[] = [];
    a.io.handlers.tab_window_focus = (args) => {
      focused.push(String(args.label));
      return null;
    };
    a.otherWindows.set("tab-1", { live: true, work: 0, waiting: 1 });
    expect(a.focusNextAgent("blocked")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(focused).toEqual(["tab-1"]);
    expect(a.toasts).toEqual([]);
    // On failure, falls back to toast
    a.io.handlers.tab_window_focus = () => Promise.reject(new Error("no window"));
    expect(a.focusNextAgent("blocked")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(a.toasts.map((x) => x.message)).toEqual(["An agent is waiting for you in another window"]);
  });

  it("a new prompt drops the records of an agent that exited without clearing; an unseen done/error stays until input", async () => {
    await unlock();
    a.openLocal(null);
    const pane = tab().panes[0];
    for (const state of ["idle", "working", "blocked"] as const) {
      a.applyStatusReport(pane, { id: "", state, app: "claude" });
      a.endAgentWork(pane);
      expect(pane.agent).toBeNull();
    }
    // Records gone: a long command's result shows again
    a.setCommandResult(pane, 0);
    expect(pane.agent).toMatchObject({ state: "done", source: "command" });
    a.markAgentSeen(pane);
    for (const state of ["done", "error"] as const) {
      a.applyStatusReport(pane, { id: "", state, app: "claude" });
      a.applyStatusReport(pane, { id: "sub", state: "working", app: null });
      expect(pane.agent?.ended).toBeUndefined();
      a.endAgentWork(pane);
      // ...marked as outliving its program (no review note may be typed into the shell now)
      expect(pane.agent).toMatchObject({ state, ended: true });
      a.markAgentSeen(pane);
      expect(pane.agent?.state).toBe("idle");
      a.endAgentWork(pane);
      expect(pane.agent).toBeNull();
    }
    // The program's next report is live again
    a.applyStatusReport(pane, { id: "", state: "done", app: "claude" });
    a.endAgentWork(pane);
    a.applyStatusReport(pane, { id: "", state: "working", app: "claude" });
    expect(pane.agent?.ended).toBeUndefined();
  });

  it("a tab moved to another window keeps its agent state, and input and prompts still end it there", async () => {
    await unlock();
    a.io.handlers.term_attach = () => 1;
    const move = async (state: "working" | "blocked" | "done" | "error") => {
      a.openLocal(null);
      const src = tab();
      a.applyStatusReport(src.panes[0], { id: "", state, app: "claude", ...(state === "blocked" ? { kind: "question" as const, msg: "Proceed?" } : {}) });
      const moved = a.packTab(src);
      a.closeTab(src.id);
      a.forgetAgent(src.panes[0].id); // what the old window's TerminalPane does
      await a.adoptTab(moved);
      return tab().panes[0];
    };
    for (const state of ["working", "blocked"] as const) {
      const pane = await move(state);
      expect(pane.agent).toMatchObject({ state, app: "claude", source: "osc7501" });
      if (state === "blocked") expect(pane.agent).toMatchObject({ kind: "question", msg: "Proceed?" });
      a.markAgentSeen(pane);
      expect(pane.agent?.state).toBe(state);
      a.endAgentWork(pane);
      expect(pane.agent).toBeNull();
    }
    for (const state of ["done", "error"] as const) {
      const pane = await move(state);
      expect(pane.agent).toMatchObject({ state, app: "claude" });
      a.endAgentWork(pane);
      expect(pane.agent?.state).toBe(state);
      a.markAgentSeen(pane);
      expect(pane.agent).toMatchObject({ state: "idle", app: "claude" });
      // The program's next report replaces the seeded record
      a.applyStatusReport(pane, { id: "", state: "working", app: "claude" });
      expect(pane.agent?.state).toBe("working");
    }
    // A long command's result is not an OSC 7501 record: input still ends it without one
    a.openLocal(null);
    a.setCommandResult(tab().panes[0], 1);
    const moved = a.packTab(tab());
    a.closeTab(tab().id);
    await a.adoptTab(moved);
    a.markAgentSeen(tab().panes[0]);
    expect(tab().panes[0].agent).toBeNull();
  });

  it("typed, pasted or snippet input ends done/error in every pane it reaches; terminal replies do not", async () => {
    await unlock();
    a.openLocal(null);
    const first = tab();
    a.splitPane(first, "row");
    const [p1, p2] = first.panes;
    a.openLocal(null);
    const p3 = tab().panes[0];
    for (const [i, p] of [p1, p2, p3].entries()) p.termId = `t${i + 1}`;
    a.app.activeId = first.id;
    // A new turn each time: a repeat of an answered result alone is ignored
    const finish = () => {
      for (const p of [p1, p2, p3]) for (const state of ["working", "done"] as const) a.applyStatusReport(p, { id: "", state, app: "claude" });
    };
    finish();
    a.sendInput(p1, "\x1b[?1;2c", false);
    expect([p1, p2, p3].map((p) => p.agent?.state)).toEqual(["done", "done", "done"]);
    a.setMultiExec(true);
    for (const p of [p1, p2, p3]) p.joined = true;
    p3.joined = false;
    a.sendInput(p1, "y", true, true);
    expect([p1, p2, p3].map((p) => p.agent?.state)).toEqual(["idle", "idle", "done"]);
    finish();
    first.focusedPane = p2.id;
    await a.runSnippet("uptime", true);
    expect([p1, p2, p3].map((p) => p.agent?.state)).toEqual(["idle", "idle", "done"]);
    finish();
    await a.runSnippet("uptime", true, "", { broadcast: false });
    expect([p1, p2, p3].map((p) => p.agent?.state)).toEqual(["done", "idle", "done"]);
  });
});

describe("split of a local pane", () => {
  it("opens the new pane in the source pane's folder with the same shell; unknown folder keeps the old behavior", async () => {
    await unlock();
    a.openLocal(null);
    const local = tab();
    a.splitPane(local, "row");
    expect(local.panes[1].localCwd ?? null).toBeNull();
    local.panes[1].localCwd = "/home/alice/project";
    a.splitPane(local, "col");
    expect(local.panes[2]).toMatchObject({ localCwd: "/home/alice/project" });
    expect(local.panes[2].source ?? null).toBeNull();
    // A pane with its own local shell passes on that shell
    const own = { kind: "local" as const, shell: "wsl-ubuntu", title: "Ubuntu" };
    a.splitPane(local, "row", { source: own });
    local.panes[3].localCwd = "/srv/app";
    a.splitPane(local, "row");
    expect(local.panes[4]).toMatchObject({ localCwd: "/srv/app", source: own });
    expect(local.panes[4].source).not.toBe(local.panes[3].source);
    // An explicit source (launch in new pane) is not changed
    a.splitPane(local, "row", { source: { kind: "local", shell: null, title: "Local" } });
    expect(local.panes.at(-1)!.localCwd ?? null).toBeNull();
  });
});

describe("per-pane mute persistence and unread tracking", () => {
  it("per-pane mute state is persisted in session storage and restored on restart", async () => {
    await unlock();
    a.settings.restoreTabs = true;
    a.openLocal(null);
    const t = tab();
    a.splitPane(t, "row");
    a.setPaneMuted(t.panes[0], true);
    a.setPaneMuted(t.panes[1], false);
    await persist(600);
    const snapshot = saved();
    expect(snapshot.tabs[0].muted).toEqual([true, false]);
    // Simulate app restart by reloading the module with the saved session
    await disposeApp(a);
    localStorage.setItem(SESSION, JSON.stringify(snapshot));
    a = await loadApp();
    a.settings.restoreTabs = true;
    await unlock();
    expect(a.app.tabs[0].panes.map((p) => !!p.muted)).toEqual([true, false]);
  });

  it("marks unfocused panes unread on agent activity/completion and clears unread when focused", async () => {
    await unlock();
    a.openLocal(null);
    const first = tab();
    a.openLocal(null);
    tab();
    // Active tab is `second`; `first` is unfocused
    a.applyStatusReport(first.panes[0], { id: "", state: "done", app: "claude-code" });
    expect(first.panes[0].unread).toBe(true);
    // Focusing `first` clears unread
    a.jumpToPane(first, first.panes[0]);
    expect(first.panes[0].unread).toBe(false);
    // Focusing another pane in the same tab marks the unfocused sibling unread when its agent reports
    const sibling = a.splitPane(first, "row")!;
    a.focusPane(first, first.panes[0]);
    a.applyStatusReport(sibling, { id: "", state: "blocked", app: "codex" });
    expect(sibling.unread).toBe(true);
    a.focusPane(first, sibling);
    expect(sibling.unread).toBe(false);
  });

  it("enforces agent source precedence across OSC 7501, signal, process, and command fallbacks", async () => {
    await unlock();
    a.openLocal(null);
    const pane = tab().panes[0];

    // applySignalAgent is a no-op when no process/signal agent is running
    expect(a.applySignalAgent(pane, "blocked", "needs approval")).toBe(false);
    expect(pane.agent ?? null).toBeNull();

    // setProcessAgent sets a low-confidence idle state (a running process may wait for input) and blocks setCommandResult from clobbering it
    a.setProcessAgent(pane, "opencode");
    expect(pane.agent).toMatchObject({ app: "opencode", state: "idle", source: "process" });
    a.setCommandResult(pane, 1);
    expect(pane.agent).toMatchObject({ app: "opencode", state: "idle", source: "process" });

    // applySignalAgent upgrades to signal and caps msg at 120 chars; repeated setProcessAgent(sameApp) does NOT downgrade it
    const longMsg = "x".repeat(200);
    expect(a.applySignalAgent(pane, "blocked", longMsg)).toBe(true);
    expect(pane.agent).toMatchObject({ app: "opencode", state: "blocked", source: "signal", msg: "x".repeat(120) });
    a.setProcessAgent(pane, "opencode");
    expect(pane.agent).toMatchObject({ app: "opencode", state: "blocked", source: "signal" });

    // endAgentWork clears working/blocked signal, but marks done/error signal as ended:true
    a.endAgentWork(pane);
    expect(pane.agent).toBeNull();

    a.setProcessAgent(pane, "pi");
    a.applySignalAgent(pane, "done", "finished");
    // Live signal done -> markAgentSeen transitions to idle
    a.markAgentSeen(pane);
    expect(pane.agent).toMatchObject({ app: "pi", state: "idle", source: "signal" });

    // Signal done followed by endAgentWork -> ended:true, then markAgentSeen clears it completely
    a.applySignalAgent(pane, "error", "failed");
    a.endAgentWork(pane);
    expect(pane.agent).toMatchObject({ app: "pi", state: "error", source: "signal", ended: true });
    // The poll that finds no process anymore keeps the unseen result
    a.setProcessAgent(pane, null);
    expect(pane.agent).toMatchObject({ app: "pi", state: "error", ended: true });
    // A new process poll for the same app replaces an ended signal cleanly
    a.setProcessAgent(pane, "pi");
    expect(pane.agent).toMatchObject({ app: "pi", state: "idle", source: "process" });

    a.applySignalAgent(pane, "done");
    a.endAgentWork(pane);
    a.markAgentSeen(pane);
    expect(pane.agent).toBeNull();

    // setProcessAgent(pane, null) clears process/signal, but preserves command and osc7501
    a.setCommandResult(pane, 0);
    expect(pane.agent).toMatchObject({ source: "command", state: "done" });
    a.setProcessAgent(pane, null);
    expect(pane.agent).toMatchObject({ source: "command", state: "done" });

    // Native OSC 7501 can never be overwritten or cleared by setProcessAgent or applySignalAgent
    a.applyStatusReport(pane, { id: "", state: "working", app: "claude-code" });
    a.setProcessAgent(pane, "opencode");
    expect(pane.agent).toMatchObject({ app: "claude-code", source: "osc7501", state: "working" });
    expect(a.applySignalAgent(pane, "error", "ignored")).toBe(false);
    a.setProcessAgent(pane, null);
    expect(pane.agent).toMatchObject({ app: "claude-code", source: "osc7501", state: "working" });
  });
});
