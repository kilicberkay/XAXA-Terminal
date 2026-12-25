// app.svelte.ts: vault, profiles, snippets, recently used, and tabs
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { Profile } from "./api";
import { LEGACY_SNIPPETS_KEY, type Snippet } from "./snippets";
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

describe("vault", () => {
  it.each([
    [{ exists: false, unlocked: false, legacyProfiles: true }, "setup", true],
    [{ exists: true, unlocked: false, legacyProfiles: false }, "locked", false],
  ])("initVault %j → %s", async (status, mode, legacy) => {
    a.io.handlers.vault_status = () => status;
    await a.initVault();
    expect(a.app.vault).toBe(mode);
    expect(a.app.legacyProfiles).toBe(legacy);
    expect(a.io.of("profiles_list")).toEqual([]);
  });

  it("initVault: profiles and snippets load in an unlocked vault", async () => {
    a.io.handlers.vault_status = () => ({ exists: true, unlocked: true, legacyProfiles: false });
    a.io.handlers.profiles_list = () => [prof("p1")];
    a.io.handlers.snippets_get = () => [{ id: "s", name: "n", command: "ls", execute: false }];
    await a.initVault();
    expect(a.app.vault).toBe("unlocked");
    expect(a.app.profiles.map((p) => p.id)).toEqual(["p1"]);
    expect(a.app.snippets).toHaveLength(1);
  });

  it("remember: unlocks with the keychain on startup; if the key is invalid the flag clears and the lock screen stays", async () => {
    a.io.handlers.vault_remember = () => undefined;
    await a.setRemember(true);
    expect(a.io.of("vault_remember")).toEqual([{ enabled: true }]);
    expect(localStorage.getItem("xaxa.vaultRemembered")).toBe("1");

    a.io.handlers.vault_status = () => ({ exists: true, unlocked: false, legacyProfiles: false });
    a.io.handlers.vault_unlock_remembered = () => undefined;
    await a.initVault();
    expect(a.app.vault).toBe("unlocked");

    // After a lock within the session the keychain doesn't unlock automatically: the master password is required
    a.vaultLocked();
    expect(a.remember.lockedInSession).toBe(true);
    await a.initVault();
    expect(a.app.vault).toBe("locked");
    expect(a.io.of("vault_unlock_remembered")).toHaveLength(1);

    a.remember.lockedInSession = false; // like a fresh app start
    a.io.handlers.vault_unlock_remembered = () => Promise.reject("err.vault.rememberStale");
    await a.initVault();
    expect(a.app.vault).toBe("locked");
    expect(a.remember.on).toBe(false);
    expect(localStorage.getItem("xaxa.vaultRemembered")).toBeNull();
    expect(a.io.of("vault_unlock_remembered")).toHaveLength(2);

    // Not tried without the flag; if the keychain has a temporary error the flag stays
    await a.initVault();
    expect(a.io.of("vault_unlock_remembered")).toHaveLength(2);
    await a.setRemember(true);
    a.io.handlers.vault_unlock_remembered = () => Promise.reject("err.vault.keychain|{\"error\":\"dbus\"}");
    expect(await a.unlockRemembered()).toBe(false);
    expect(a.remember.on).toBe(true);
  });

  it("resetVault clears the remember flag", async () => {
    a.io.handlers.vault_remember = () => undefined;
    a.io.handlers.vault_reset = () => undefined;
    await a.setRemember(true);
    await a.resetVault();
    expect(a.remember.on).toBe(false);
  });

  it("initVault: if the status can't be read the error text shows, cleared on retry", async () => {
    a.io.handlers.vault_status = () => Promise.reject("no IPC");
    await a.initVault();
    expect(a.app.vaultError).toBe("no IPC");
    expect(a.app.vault).toBe("loading");
    a.io.handlers.vault_status = () => ({ exists: false, unlocked: false, legacyProfiles: false });
    await a.initVault();
    expect(a.app.vaultError).toBeNull();
  });

  it("lockVault: locks, removes profiles and snippets from memory; open tabs keep running", async () => {
    await a.vaultOpened();
    a.app.profiles = [prof("p1")];
    a.app.snippets = [{ id: "s", name: "n", command: "ls", execute: false }];
    a.openLocal(null);
    a.lockVault();
    await settle();
    expect(a.io.of("vault_lock")).toHaveLength(1);
    expect(a.app.vault).toBe("locked");
    expect(a.app.profiles).toEqual([]);
    expect(a.app.snippets).toEqual([]);
    expect(a.app.tabs).toHaveLength(1);
  });

  it("lockVault: an error is reported, the vault stays unlocked; no command is sent while locked", async () => {
    await a.vaultOpened();
    a.io.handlers.vault_lock = () => Promise.reject("busy");
    a.lockVault();
    await settle();
    expect(a.app.vault).toBe("unlocked");
    expect(lastToast()).toMatchObject({ kind: "error", message: "Couldn't lock the vault: busy" });
    a.app.vault = "locked";
    a.lockVault();
    expect(a.io.of("vault_lock")).toHaveLength(1);
  });

  it("lockVault: a save that never ends delays the lock by 5 s at most; a second request sends nothing more", async () => {
    vi.useFakeTimers();
    try {
      await a.vaultOpened();
      const { record } = await import("./history.svelte");
      const stalled = deferred<void>();
      a.io.handlers.history_append = () => stalled.promise;
      record("conn.open", "web");
      a.lockVault();
      a.lockVault();
      await vi.advanceTimersByTimeAsync(4_900);
      expect(a.io.of("vault_lock")).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(a.io.of("vault_lock")).toHaveLength(1);
      expect(a.app.vault).toBe("locked");
      stalled.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the remembered flag follows the other windows", () => {
    a.setRememberFlag(false);
    dispatchEvent(new StorageEvent("storage", { key: "xaxa.vaultRemembered", newValue: "1" }));
    expect(a.remember.on).toBe(true);
    dispatchEvent(new StorageEvent("storage", { key: "xaxa.vaultRemembered", newValue: null }));
    expect(a.remember.on).toBe(false);
  });

  it("revealPane ignores a tab that was closed meanwhile", () => {
    a.openLocal(null);
    a.openLocal(null);
    const [first, second] = [...a.app.tabs];
    a.closeTab(first.id, false);
    a.revealPane(first, first.panes[0]);
    expect(a.app.activeId).toBe(second.id);
  });

  it("vaultLocked: profile editor, settings and connection prompts close; no prompt opens while locked", async () => {
    await a.vaultOpened();
    a.app.editor = { profile: prof("p1") };
    a.app.settingsOpen = true;
    a.io.handlers.ssh_connect = () => ({ status: "hostKeyUnknown", host: "h", port: 22, keyType: "ssh-ed25519", fingerprint: "SHA256:x" });
    const pending = a.connectSsh({ host: "h", port: 22, username: "u", auth: "password" } as never, "u@h");
    await settle();
    expect(a.prompt.current?.type).toBe("hostKeyUnknown");
    a.vaultLocked();
    expect(a.app.editor).toBeNull();
    expect(a.app.settingsOpen).toBe(false);
    expect(a.prompt.current).toBeNull();
    expect(await pending).toBeNull();
    // A new prompt arriving while locked is never shown
    const again = a.connectSsh({ host: "h", port: 22, username: "u", auth: "password" } as never, "u@h");
    await settle();
    expect(a.prompt.current).toBeNull();
    expect(await again).toBeNull();
  });

  it("the vaultLocked event is handled only with an unlocked vault", () => {
    a.app.vault = "setup";
    a.app.profiles = [prof("p1")];
    a.vaultLocked();
    expect(a.app.vault).toBe("setup");
    expect(a.app.profiles).toHaveLength(1);
  });

  it("after unlocking, the focus from before the lock comes back", async () => {
    const input = document.createElement("input");
    document.body.append(input);
    await a.vaultOpened();
    input.focus();
    a.vaultLocked();
    input.blur();
    await a.vaultOpened();
    await settle();
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it("resetVault: clears everything and returns to the setup screen", async () => {
    await a.vaultOpened();
    await sshTab();
    Object.assign(a.app, { settingsOpen: true, editor: { profile: null }, legacyProfiles: true, profiles: [prof("p1")] });
    const { agentNotices } = await import("./notify");
    agentNotices.set(1, { tabId: "t", paneId: "p", app: "Codex", tab: "api-gateway", state: "done", at: 0 });
    await a.resetVault();
    expect(agentNotices.size).toBe(0);
    expect(a.io.of("vault_reset")).toHaveLength(1);
    expect(a.app).toMatchObject({ vault: "setup", profiles: [], snippets: [], recent: [], settingsOpen: false, editor: null, legacyProfiles: false });
    expect(localStorage.getItem("xaxa.recent")).toBeNull();
    // The backend ended every session: no tab is left to reach them, none can be reopened
    expect(a.app.tabs).toEqual([]);
    expect(a.app.activeId).toBeNull();
    expect(a.closedTabCount()).toBe(0);
  });

  it("resetVault empties the transfer log and the saved workspaces, also for a transfer that ends later", async () => {
    await a.vaultOpened();
    await sshTab();
    const { enqueue, transferLog } = await import("./transfers.svelte");
    enqueue({ connId: "c1", direction: "upload", from: "/l/old", to: "/r/old", name: "old" });
    await settle();
    const running = deferred<void>();
    a.io.handlers.sftp_upload = () => running.promise;
    enqueue({ connId: "c1", direction: "upload", from: "/l/late", to: "/r/late", name: "late" });
    await settle();
    expect(transferLog).toHaveLength(1);
    expect(a.saveWorkspace("work")).not.toBeNull();
    await a.resetVault();
    running.reject("err.transfer.cancelled");
    await settle();
    expect(transferLog).toEqual([]);
    expect(a.workspaces).toEqual([]);
    expect(localStorage.getItem("xaxa.transferLog")).toBeNull();
    expect(localStorage.getItem("xaxa.workspaces.v1")).toBeNull();
  });

  it("resetVault cancels open prompts, holds the transfer queue and drops kept editor text", async () => {
    await a.vaultOpened();
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 2 });
    a.setLayout(t, { cols: 2, rows: 1 });
    const asked = a.closeHiddenPanes(t);
    expect(a.prompt.current).not.toBeNull();
    a.strandedEditors.push({ scope: "sftp|p1", connId: "c1", path: "/srv/a", text: "new", original: "old" });
    await a.resetVault();
    await asked;
    expect(a.prompt.current).toBeNull();
    expect(t.panes).toHaveLength(4);
    expect(a.strandedEditors).toEqual([]);
    const { enqueue } = await import("./transfers.svelte");
    enqueue({ connId: "c1", direction: "upload", from: "/l/a", to: "/r/a", name: "a" });
    await settle();
    expect(a.io.of("sftp_upload")).toEqual([]); // the backend would reject it without a vault
  });

  it("a resetVault error is thrown, the state doesn't change", async () => {
    await a.vaultOpened();
    a.app.profiles = [prof("p1")];
    a.io.handlers.vault_reset = () => Promise.reject("permission denied");
    await expect(a.resetVault()).rejects.toBe("permission denied");
    expect(a.app.vault).toBe("unlocked");
    expect(a.app.profiles).toHaveLength(1);
  });
});

describe("profiles, shells, snippets", () => {
  it("a loadProfiles / loadShells error empties the list and is reported", async () => {
    a.app.profiles = [prof("p1")];
    expect(a.app.profilesStatus).toBe("loading");
    a.io.handlers.profiles_list = () => Promise.reject("locked");
    await a.loadProfiles();
    expect(a.app.profiles).toEqual([]);
    expect(a.app.profilesStatus).toBe("error");
    expect(lastToast()?.message).toBe("Couldn't load sessions: locked");
    a.io.handlers.profiles_list = () => [prof("p1")];
    await a.loadProfiles();
    expect(a.app.profilesStatus).toBe("ready");

    a.io.handlers.local_shells = () => [{ id: "/bin/bash", name: "bash", path: "/bin/bash", args: [] }];
    await a.loadShells();
    expect(a.app.shells).toEqual([{ id: "/bin/bash", name: "bash", path: "/bin/bash", args: [] }]);
    a.io.handlers.local_shells = () => Promise.reject("missing");
    await a.loadShells();
    expect(a.app.shells).toEqual([]);
    expect(lastToast()?.message).toBe("Couldn't get local shells: missing");
  });

  const s1 = { id: "1", name: "a", command: "ls", execute: false };
  const s2 = { id: "2", name: "b", command: "df", execute: true };

  it("old localStorage snippets are moved into the vault once and deleted", async () => {
    localStorage.setItem(LEGACY_SNIPPETS_KEY, JSON.stringify([{ ...s1, name: "old" }, s2]));
    a.io.handlers.snippets_get = () => [s1];
    a.io.handlers.snippets_set = (x) => x.snippets;
    await a.loadSnippets();
    expect(a.io.of("snippets_set")).toEqual([{ snippets: [s1, s2], base: [s1] }]);
    expect(a.app.snippets).toEqual([s1, s2]);
    expect(localStorage.getItem(LEGACY_SNIPPETS_KEY)).toBeNull();
    await a.loadSnippets();
    expect(a.io.of("snippets_set")).toHaveLength(1);
  });

  it("if the migration can't be saved, the old record is kept", async () => {
    localStorage.setItem(LEGACY_SNIPPETS_KEY, JSON.stringify([s2]));
    a.io.handlers.snippets_get = () => [s1];
    a.io.handlers.snippets_set = () => Promise.reject("disk");
    await a.loadSnippets();
    expect(a.app.snippets).toEqual([s1]);
    expect(localStorage.getItem(LEGACY_SNIPPETS_KEY)).not.toBeNull();
    expect(lastToast()?.message).toBe("Couldn't save snippets: disk");
  });

  it("if snippets can't be read the list empties, no migration is attempted", async () => {
    localStorage.setItem(LEGACY_SNIPPETS_KEY, JSON.stringify([s2]));
    a.app.snippets = [s1];
    a.io.handlers.snippets_get = () => Promise.reject("locked");
    await a.loadSnippets();
    expect(a.app.snippets).toEqual([]);
    expect(a.io.of("snippets_set")).toEqual([]);
    expect(lastToast()?.message).toBe("Couldn't load snippets: locked");
  });

  it("saveSnippets shows what the vault answered: snippets another window added stay", async () => {
    const other = { id: "9", name: "other", command: "uptime", execute: false };
    a.app.snippets = [s1];
    a.io.handlers.snippets_set = () => [s1, other, s2];
    expect(await a.saveSnippets([s1, s2])).toBe(true);
    expect(a.io.of("snippets_set")).toEqual([{ snippets: [s1, s2], base: [s1] }]);
    expect(a.app.snippets).toEqual([s1, other, s2]);
  });

  it("saveSnippets updates the list on success, keeps it on error", async () => {
    a.io.handlers.snippets_set = (x) => x.snippets;
    expect(await a.saveSnippets([s1])).toBe(true);
    expect(a.app.snippets).toEqual([s1]);
    a.io.handlers.snippets_set = () => Promise.reject("x");
    expect(await a.saveSnippets([s2])).toBe(false);
    expect(a.app.snippets).toEqual([s1]);
  });
});

describe("recently used", () => {
  it.each([
    ['["a", 1, "b", null]', ["a", "b"]],
    ["{corrupt", []],
    ['{"a":1}', []],
    ["null", []],
  ])("record %s → %j", async (raw, expected) => {
    localStorage.setItem("xaxa.recent", raw);
    a = await loadApp();
    expect(a.app.recent).toEqual(expected);
  });

  it("an opened profile moves to the front, no duplicates, at most 8; forgetRecent removes", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c" });
    for (let i = 1; i <= 9; i++) await a.openProfile(prof(`p${i}`), "ssh");
    await a.openProfile(prof("p5"), "ssh");
    const expected = ["p5", "p9", "p8", "p7", "p6", "p4", "p3", "p2"];
    expect(a.app.recent).toEqual(expected);
    expect(JSON.parse(localStorage.getItem("xaxa.recent")!)).toEqual(expected);
    a.forgetRecent("p9");
    expect(JSON.parse(localStorage.getItem("xaxa.recent")!)).toEqual(expected.filter((x) => x !== "p9"));
  });
});

describe("tabs", () => {
  it("openLocal: default and selected shell; one pane, becomes the active tab", () => {
    a.openLocal(null);
    expect(tab()).toMatchObject({ kind: "local", title: "Local terminal", shell: null, layout: { cols: 1, rows: 1 }, sidePanel: true, follow: true });
    expect(tab().panes).toHaveLength(1);
    expect(tab().focusedPane).toBe(tab().panes[0].id);
    a.openLocal({ id: "/bin/zsh", name: "zsh", path: "/bin/zsh", args: [] });
    expect(tab()).toMatchObject({ title: "zsh", shell: "/bin/zsh" });
    expect(a.app.activeId).toBe(tab().id);
    expect(a.app.order).toEqual(a.app.tabs.map((t) => t.id));
    expect(a.activeTab()).toBe(tab());
  });

  it("openLocal(null) uses the default shell from settings; leaves it to the backend if the shell no longer exists", () => {
    const ubuntu = { id: "wsl:Ubuntu 24.04", name: "Ubuntu 24.04", path: "C:\\Windows\\System32\\wsl.exe", args: ["-d", "Ubuntu 24.04"] };
    a.app.shells = [{ id: "/bin/bash", name: "bash", path: "/bin/bash", args: [] }, ubuntu];
    a.openLocal(null);
    const running = tab();
    a.settings.defaultShell = "wsl:Ubuntu 24.04";
    expect(a.effectivePaneShell(running, running.panes[0])).toBe("/bin/bash");
    a.openLocal(null);
    expect(tab()).toMatchObject({ title: "Ubuntu 24.04", shell: "wsl:Ubuntu 24.04" });
    a.settings.defaultShell = "wsl:Deleted";
    a.openLocal(null);
    expect(tab()).toMatchObject({ title: "Local terminal", shell: null });
    a.settings.defaultShell = "";
    a.app.shells = [];
  });

  it("openForwards is a singleton: a second call activates the existing tab", () => {
    a.openForwards();
    const id = tab().id;
    expect(tab()).toMatchObject({ kind: "forwards", title: "Port forwarding", panes: [], focusedPane: "" });
    a.openLocal(null);
    a.openForwards();
    expect(a.app.tabs).toHaveLength(2);
    expect(a.app.activeId).toBe(id);
  });

  it("closeTab: when the active tab closes, the tab at the same position (else the last) becomes active", () => {
    for (let i = 0; i < 3; i++) a.openLocal(null);
    const [x, y, z] = a.app.order;
    a.app.activeId = y;
    a.closeTab(y);
    expect(a.app.activeId).toBe(z);
    a.closeTab(z);
    expect(a.app.activeId).toBe(x);
    a.closeTab("missing");
    expect(a.app.order).toEqual([x]);
    a.closeTab(x);
    expect(a.app.activeId).toBeNull();
    expect(a.app.tabs).toEqual([]);
  });

  it("closeTab: closing an inactive tab doesn't change the active tab", () => {
    a.openLocal(null);
    a.openLocal(null);
    const [x, y] = a.app.order;
    a.closeTab(x);
    expect(a.app.activeId).toBe(y);
  });

  it("cycleTab cycles both ways in visible order; no effect without tabs", () => {
    a.cycleTab(1);
    expect(a.app.activeId).toBeNull();
    for (let i = 0; i < 3; i++) a.openLocal(null);
    const [x, y, z] = a.app.order;
    a.cycleTab(1);
    expect(a.app.activeId).toBe(x);
    a.cycleTab(-1);
    expect(a.app.activeId).toBe(z);
    a.moveTab(2, 0); // z, x, y
    a.cycleTab(1);
    expect(a.app.activeId).toBe(x);
  });

  it("without an active tab, backward goes to the last tab", () => {
    for (let i = 0; i < 3; i++) a.openLocal(null);
    a.app.activeId = null;
    a.cycleTab(-1);
    expect(a.app.activeId).toBe(a.app.order[2]);
  });

  it("pinned tabs stay in front and the order is kept in both groups", () => {
    for (let i = 0; i < 4; i++) a.openLocal(null);
    const [x, y, z, w] = a.app.order;
    a.toggleTabPin(y);
    a.toggleTabPin(z);
    expect(a.app.order).toEqual([y, z, x, w]);
    expect(a.app.activeId).toBe(w);
    a.moveTab(3, 0);
    expect(a.app.order).toEqual([y, z, w, x]);
    a.moveActiveTab(-1);
    expect(a.app.order).toEqual([y, z, w, x]);
    a.moveTab(0, 3);
    expect(a.app.order).toEqual([z, y, w, x]);
    a.toggleTabPin(z);
    expect(a.app.order).toEqual([y, z, w, x]);
    a.closeTab(y);
    a.moveTab(1, 0);
    expect(a.app.order).toEqual([w, z, x]);
    expect(a.app.tabs.map(t => t.id)).toEqual([x, z, w]);
  });

  it("bulk close keeps pinned tabs; closing the whole window does not", async () => {
    for (let i = 0; i < 5; i++) a.openLocal(null);
    const [v, w, x, y, z] = a.app.order;
    a.toggleTabPin(x);
    a.toggleTabPin(y);
    expect(a.app.order).toEqual([x, y, v, w, z]);
    await a.requestCloseUnpinned(a.app.tabs.filter((tab) => a.app.order.indexOf(tab.id) > a.app.order.indexOf(x)));
    expect(a.app.order).toEqual([x, y]);
    a.openLocal(null);
    const u = a.app.order.at(-1)!;
    await a.requestCloseUnpinned(a.app.tabs.filter((tab) => tab.id !== u));
    expect(a.app.order).toEqual([x, y, u]);
    a.closeAllTabs(true);
    expect(a.app.order).toEqual([x, y]);
    a.closeAllTabs();
    expect(a.app.order).toEqual([]);
  });

  it("appends a pinned tab from another window to the end of the pinned group", async () => {
    for (let i = 0; i < 3; i++) a.openLocal(null);
    const [x, y, z] = a.app.order;
    a.toggleTabPin(x);
    a.toggleTabPin(z);
    const moved = a.packTab(tab());
    a.closeTab(z);
    const finish = await a.adoptTab(moved);
    finish({});
    expect(tab().pinned).toBe(true);
    expect(a.app.order).toEqual([x, tab().id, y]);
  });

  it("moveTab changes only the visible order", () => {
    for (let i = 0; i < 3; i++) a.openLocal(null);
    const ids = [...a.app.order];
    a.moveTab(0, 2);
    expect(a.app.order).toEqual([ids[1], ids[2], ids[0]]);
    expect(a.app.tabs.map((t) => t.id)).toEqual(ids);
  });

  it("tabStatus", async () => {
    a.openForwards();
    expect(a.tabStatus(tab())).toBeNull();
    a.openLocal(null);
    const local = tab();
    expect(a.tabStatus(local)).toBe("connected");
    a.splitPane(local);
    a.markExited(local.panes[0], 0);
    expect(a.tabStatus(local)).toBe("connected");
    a.markExited(local.panes[1], 1);
    expect(a.tabStatus(local)).toBe("closed");
    const ssh = await sshTab();
    expect(a.tabStatus(ssh)).toBe("connected");
    ssh.connecting = true;
    expect(a.tabStatus(ssh)).toBe("connecting");
    ssh.connecting = false;
    a.app.connections.c1.status = "closed";
    expect(a.tabStatus(ssh)).toBe("closed");
  });

  it("the follow preference carries over to new tabs", () => {
    a.openLocal(null);
    a.toggleFollow(tab());
    expect(tab().follow).toBe(false);
    expect(localStorage.getItem("xaxa.follow")).toBe("0");
    a.openLocal(null);
    expect(tab().follow).toBe(false);
    a.toggleFollow(tab());
    expect(localStorage.getItem("xaxa.follow")).toBe("1");
  });

  it("small state helpers", async () => {
    a.openLocal(null);
    const t = tab();
    const p = t.panes[0];
    a.setPaneTerm(p, "t1");
    a.setJoined(p, false);
    a.setPaneCwd(p, "/srv");
    a.openSearch(p);
    a.toggleSidePanel(t);
    t.offerSave = true;
    a.dismissSaveOffer(t);
    expect(p).toMatchObject({ termId: "t1", joined: false, cwd: "/srv", searchSeq: 1 });
    expect(t).toMatchObject({ sidePanel: false, offerSave: false });

    // renameTab, focusAdjacentPane, bell, closeAllTabs
    a.renameTab(t.id, "  Production  ");
    expect(t).toMatchObject({ title: "Production", renamed: true });
    // An empty name gives the automatic name back
    a.renameTab(t.id, "   ");
    expect(t).toMatchObject({ title: "Local terminal", renamed: false });

    a.splitPane(t);
    const [p1, p2] = t.panes;
    expect(t.focusedPane).toBe(p2.id);
    a.focusAdjacentPane(t, 1);
    expect(t.focusedPane).toBe(p1.id);
    a.focusAdjacentPane(t, -1);
    expect(t.focusedPane).toBe(p2.id);

    a.openLocal(null);
    const t2 = tab();
    a.setTabBell(t, true);
    expect(t.bell).toBe(true);
    a.app.activeId = t.id;
    await settle();
    expect(t.bell).toBe(false);

    a.closeAllTabs();
    expect(a.app.tabs).toEqual([]);
    expect(t2.id).toBeTruthy();
  });
});

describe("tab extras", () => {
  it("OSC title is only a tooltip by default; when allowed it names a tab the user didn't rename; it follows the focused pane", () => {
    a.openLocal(null);
    const t = tab();
    const p1 = t.panes[0];
    a.setPaneTitle(t, p1, "vim notes.txt");
    expect(t.title).toBe("Local terminal");
    expect(a.paneLabel(t, p1)).toBe("Local terminal #1");
    a.settings.programTabTitle = true;
    a.flushSync();
    expect(t.title).toBe("vim notes.txt");
    const p2 = a.splitPane(t)!;
    a.focusPane(t, p2);
    expect(t.title).toBe("Local terminal");
    a.setPaneTitle(t, p1, "htop");
    expect(t.title).toBe("Local terminal");
    a.focusPane(t, p1);
    expect(t.title).toBe("htop");
    expect(a.paneLabel(t, p1)).toBe("htop #1");
    expect(a.paneLabel(t, p2)).toBe("Local terminal #2");
    a.renamePane(p2, "  logs ");
    expect(a.paneLabel(t, p2)).toBe("logs");
    a.renamePane(p2, "");
    expect(a.paneLabel(t, p2)).toBe("Local terminal #2");
    // A renamed tab keeps its name; clearing it brings the program title back
    a.renameTab(t.id, "Build");
    a.setPaneTitle(t, p1, "make");
    expect(t.title).toBe("Build");
    a.renameTab(t.id, "");
    expect(t.title).toBe("make");
    a.settings.programTabTitle = false;
    a.flushSync();
    expect(t.title).toBe("Local terminal");
  });

  it("reopens the last closed tabs (at most 10) with their name and color; nothing left shows a note", () => {
    a.openLocal(null);
    const t = tab();
    a.renameTab(t.id, "Build");
    a.setTabColor(t, "green");
    a.closeTab(t.id);
    expect(a.closedTabCount()).toBe(1);
    a.reopenClosedTab();
    expect(tab()).toMatchObject({ kind: "local", title: "Build", renamed: true, color: "green" });
    expect(a.closedTabCount()).toBe(0);
    for (let i = 0; i < 12; i++) a.openLocal(null);
    a.closeAllTabs();
    expect(a.closedTabCount()).toBe(10);
    // Port forwarding is not remembered
    a.openForwards();
    a.closeTab(tab().id);
    expect(a.closedTabCount()).toBe(10);
    for (let i = 0; i < 10; i++) a.reopenClosedTab();
    expect(a.closedTabCount()).toBe(0);
    const before = a.app.tabs.length;
    a.reopenClosedTab();
    expect(a.app.tabs.length).toBe(before);
  });

  it("a reopened tab that never connects is offered again", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    const p = prof("p1");
    a.app.profiles = [p];
    a.openLocal(null);
    a.closeTab(tab().id);
    await a.openProfile(p);
    a.closeTab(tab().id);
    a.io.handlers.ssh_connect = () => Promise.reject("unreachable");
    a.reopenClosedTab();
    await settle();
    expect(a.app.tabs).toEqual([]);
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    a.reopenClosedTab();
    await settle();
    expect(tab()).toMatchObject({ kind: "ssh", connId: "c2" });
    expect(a.closedTabCount()).toBe(1);
  });

  it("a reopened FTP tab that never connects is offered again", async () => {
    a.io.handlers.ftp_connect = () => "ftp1";
    a.openLocal(null);
    a.closeTab(tab().id);
    await a.openProfile(prof("p1", { protocol: "ftp", port: 21 }));
    a.closeTab(tab().id);
    a.io.handlers.ftp_connect = () => Promise.reject("unreachable");
    a.reopenClosedTab();
    await settle();
    expect(a.app.tabs).toEqual([]);
    a.io.handlers.ftp_connect = () => "ftp2";
    a.reopenClosedTab();
    await settle();
    expect(tab()).toMatchObject({ kind: "ftp", connId: "ftp2" });
  });

  it("serial tabs reopen but are not duplicated; tab color falls back to the profile", () => {
    a.openSerial("/dev/ttyUSB0", 9600);
    const s = tab();
    a.duplicateTab(s);
    expect(a.app.tabs).toHaveLength(1);
    a.closeTab(s.id);
    a.reopenClosedTab();
    expect(tab()).toMatchObject({ kind: "serial", serial: { port: "/dev/ttyUSB0", baud: 9600 } });
    expect(a.tabColor(tab())).toBeUndefined();
    a.setTabColor(tab(), "red");
    expect(a.tabColor(tab())).toBe("red");
  });

  it("SSH/SFTP tabs reopen from their saved profile, else from the request; telnet from its target", async () => {
    let n = 0;
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: `c${++n}` });
    const p = prof("p1");
    a.app.profiles = [p];
    await a.openProfile(p, "sftp");
    a.closeTab(tab().id);
    a.app.profiles = [{ ...p, host: "moved.example" }];
    a.reopenClosedTab();
    await settle();
    expect(tab()).toMatchObject({ kind: "sftp", title: "SFTP: server-p1", req: { profileId: "p1", host: "moved.example" } });

    a.quickConnect("root@192.0.2.9:2222");
    await settle();
    a.duplicateTab(tab());
    await settle();
    expect(tab()).toMatchObject({ kind: "ssh", title: "root@192.0.2.9", offerSave: true, req: { host: "192.0.2.9", port: 2222, profileId: null, secret: null } });

    a.quickConnect("telnet://sw.lan:2323");
    a.closeTab(tab().id);
    a.reopenClosedTab();
    expect(tab()).toMatchObject({ kind: "telnet", title: "sw.lan:2323", telnet: { host: "sw.lan", port: 2323 } });
  });

  it("moveActiveTab moves one place without wrapping", () => {
    a.openLocal(null);
    const first = tab().id;
    a.openLocal(null);
    const second = tab().id;
    a.moveActiveTab(1);
    expect(a.app.order).toEqual([first, second]);
    a.moveActiveTab(-1);
    expect(a.app.order).toEqual([second, first]);
    a.moveActiveTab(-1);
    expect(a.app.order).toEqual([second, first]);
  });

  it("broadcast scope: join all, leave all; hidden joined panes are counted apart", () => {
    a.openLocal(null);
    const t1 = tab();
    a.splitPane(t1);
    a.openLocal(null);
    const t2 = tab();
    for (const [i, p] of [...t1.panes, ...t2.panes].entries()) a.setPaneTerm(p, `term${i}`);
    a.broadcastAll();
    expect(a.app.multiExec).toBe(true);
    expect(a.broadcastScope()).toEqual({ panes: 3, tabs: 2, hidden: 0 });
    a.toggleZoom(t1);
    expect(a.broadcastScope()).toEqual({ panes: 2, tabs: 2, hidden: 1 });
    a.broadcastNone();
    expect(a.broadcastScope()).toEqual({ panes: 0, tabs: 0, hidden: 0 });
    expect(a.app.multiExec).toBe(true);
  });

  it("reconnectState and reconnectTab: terminal tabs restart ended panes only", () => {
    a.openLocal(null);
    const t = tab();
    const p = t.panes[0];
    a.setPaneTerm(p, "term1");
    expect(a.reconnectState(t)).toBeNull();
    a.markExited(p, 0);
    expect(a.reconnectState(t)).toBe("reconnect");
    a.reconnectTab(t);
    expect(p).toMatchObject({ exited: false, key: 1 });
  });
});

