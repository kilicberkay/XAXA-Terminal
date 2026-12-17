// app.svelte.ts: vault, profiles, tabs, panes, broadcast input, session recording and connection lifecycle
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { ConnectResult, Profile } from "./api";
import { OSC7_HOOK } from "./shell";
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
    await a.resetVault();
    expect(a.io.of("vault_reset")).toHaveLength(1);
    expect(a.app).toMatchObject({ vault: "setup", profiles: [], snippets: [], recent: [], settingsOpen: false, editor: null, legacyProfiles: false });
    expect(localStorage.getItem("xaxa.recent")).toBeNull();
    // The backend ended every session: no tab is left to reach them, none can be reopened
    expect(a.app.tabs).toEqual([]);
    expect(a.app.activeId).toBeNull();
    expect(a.closedTabCount()).toBe(0);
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
    await a.loadSnippets();
    expect(a.io.of("snippets_set")).toEqual([{ snippets: [s1, s2] }]);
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

  it("saveSnippets updates the list on success, keeps it on error", async () => {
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
    a.settings.defaultShell = "wsl:Ubuntu 24.04";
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

  it("sabit sekmeler önde kalır ve iki grupta da sıralama korunur", () => {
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

  it("başka pencereden gelen sabit sekmeyi sabit grubun sonuna ekler", async () => {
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
    a.syncTitle(t);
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

  it("requestClosePane: if the setting is on, asks only for a live pane; on the last pane closes with the tab confirmation; closes request focus", async () => {
    a.openLocal(null);
    const t = tab();
    a.splitPane(t);
    a.splitPane(t);
    const [p1, p2, p3] = t.panes;
    a.setPaneTerm(p1, "t1");
    a.setPaneTerm(p2, "t2");
    a.markExited(p2, 0);
    let answer = false;
    a.io.handlers["plugin:dialog|message"] = () => (answer ? "Yes" : "No");
    const seq = a.app.focusSeq;

    // Setting off: no question
    a.settings.confirmCloseTab = false;
    await a.requestClosePane(t, p3.id);
    expect(t.panes).toHaveLength(2);
    expect(a.app.focusSeq).toBe(seq + 1);

    a.settings.confirmCloseTab = true;
    await a.requestClosePane(t, p2.id); // ended: closes without asking
    expect(a.io.of("plugin:dialog|message")).toHaveLength(0);
    expect(t.panes.map((p) => p.id)).toEqual([p1.id]);

    a.splitPane(t);
    await a.requestClosePane(t, p1.id); // live: asks, stays when declined
    expect(a.io.of("plugin:dialog|message")).toHaveLength(1);
    expect(t.panes).toHaveLength(2);
    answer = true;
    await a.requestClosePane(t, p1.id);
    expect(t.panes).toHaveLength(1);

    a.setPaneTerm(t.panes[0], "t9");
    await a.requestClosePane(t, t.panes[0].id); // last pane: tab confirmation
    expect(a.io.of("plugin:dialog|message")).toHaveLength(3);
    expect(a.app.tabs).toEqual([]);
    a.settings.confirmCloseTab = false;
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

    expect(await a.confirmCloseTabs([sftp])).toBe(true); // the SSH tab keeps c1 open
    expect(a.io.of("plugin:dialog|message")).toEqual([]);

    expect(await a.confirmCloseTabs([ssh, sftp])).toBe(false);
    const [asked] = a.io.of("plugin:dialog|message");
    expect(asked.message).toContain("2 unfinished transfers");

    // Quitting asks the same way and quits only when confirmed
    a.io.handlers.app_quit = () => null;
    await a.requestQuit();
    expect(a.io.of("app_quit")).toEqual([]);
    answer = "Yes";
    await a.requestQuit();
    expect(a.io.of("plugin:dialog|message")).toHaveLength(3);
    expect(a.io.of("app_quit")).toHaveLength(1);
  });

  it("a failed transfer waiting for its automatic retry counts as pending work", async () => {
    a.settings.confirmCloseTab = false;
    a.io.handlers.sftp_upload = () => Promise.reject('err.ftp.busy|{"code":450,"reply":"busy"}');
    a.io.handlers["plugin:dialog|message"] = () => "No";
    const ssh = await sshTab();
    const { enqueue, cancelTransfer } = await import("./transfers.svelte");
    const t = enqueue({ connId: "c1", direction: "upload", from: "/l/a", to: "/r/a", name: "a" });
    await settle();
    expect(t).toMatchObject({ status: "error" });
    expect(t.retryAt).not.toBeNull();
    expect(await a.confirmCloseTabs([ssh])).toBe(false);
    expect(a.io.of("plugin:dialog|message")[0].message).toContain("1 unfinished transfer");
    await cancelTransfer(t.id); // stops the pending retry timer
  });

  it("an unsaved editor counts as pending work; quitting without any quits at once", async () => {
    a.settings.confirmCloseTab = false;
    a.io.handlers["plugin:dialog|message"] = () => "No";
    a.io.handlers.app_quit = () => null;
    await a.requestQuit();
    expect(a.io.of("app_quit")).toHaveLength(1);
    expect(a.io.of("app_show")).toEqual([]); // nothing to ask: a window hidden in the tray stays hidden

    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    await a.openProfile(prof("p1"), "sftp");
    expect(await a.confirmCloseTabs([tab()])).toBe(true);
    a.unsavedEditors.push("c1");
    expect(await a.confirmCloseTabs([tab()])).toBe(false);
    a.unsavedEditors.length = 0;
    expect(a.io.of("plugin:dialog|message")).toHaveLength(1);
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

  it("kept editor text of a dropped connection counts when closing and quitting, follows the reconnect, goes with the tab", async () => {
    a.settings.confirmCloseTab = false;
    a.settings.autoReconnect = false;
    let answer = "No";
    a.io.handlers["plugin:dialog|message"] = () => answer;
    a.io.handlers.app_quit = () => null;
    const t = await sshTab();
    a.handleSshClosed({ connId: "c1", reason: null });
    a.strandedEditors.push({ scope: "sftp|p1", connId: "c1", path: "/srv/app.conf", text: "new", original: "old" });
    expect(await a.confirmCloseTabs([t])).toBe(false);
    await a.requestQuit();
    expect(a.io.of("app_quit")).toEqual([]);

    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c2" });
    await a.connectTab(t);
    expect(a.strandedEditors.map((s) => s.connId)).toEqual(["c2"]);

    answer = "Yes";
    expect(await a.confirmCloseTabs([t])).toBe(true);
    a.closeTab(t.id);
    expect(a.strandedEditors).toEqual([]);
    expect(a.io.of("plugin:dialog|message")).toHaveLength(3);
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
    a.io.handlers["plugin:dialog|message"] = () => "No";
    a.io.handlers.sftp_upload = () => new Promise(() => {});
    a.openLocal(null);
    const t = tab();
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c9" });
    await a.launchInNewPane(t, { kind: "ssh", profile: prof("p1") });
    const p = t.panes[1];
    const { enqueue } = await import("./transfers.svelte");
    enqueue({ connId: "c9", direction: "upload", from: "/l/a", to: "/r/a", name: "a" });
    await settle();

    await a.requestClosePane(t, p.id);
    expect(t.panes).toContain(p);
    expect(a.io.of("plugin:dialog|message")[0].message).toContain("1 unfinished transfer");

    a.focusPane(t, t.panes[0]);
    a.setLayout(t, { cols: 1, rows: 1 });
    expect(a.hiddenPanes(t)).toEqual([p]);
    await a.closeHiddenPanes(t);
    expect(a.prompt.current).toBeNull(); // the transfer warning replaces the hidden-terminals prompt
    expect(a.io.of("plugin:dialog|message")).toHaveLength(2);
    expect(t.panes).toContain(p);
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

describe("broadcast input", () => {
  function threePanes() {
    a.openLocal(null);
    a.splitPane(tab());
    a.openLocal(null);
    const [p1, p2, p3] = a.app.tabs.flatMap((t) => t.panes);
    a.setPaneTerm(p1, "t1");
    a.setPaneTerm(p2, "t2");
    a.setPaneTerm(p3, "t3");
    return [p1, p2, p3];
  }
  const writes = () => a.io.of("term_write").map((x) => [x.termId, x.data]);

  it("taslak yalnız seçilen odaklara gider ve eski oturum kimliklerini reddeder", async () => {
    threePanes();
    a.broadcastAll();
    expect(a.draftTargets().map((t) => t.id)).toEqual(["t2", "t3"]);
    expect(a.sendDraft(["t2", "eski"], "pwd", true)).toBe(false);
    expect(a.sendDraft(["t3"], "pwd\n", false)).toBe(false);
    expect(a.sendDraft(["t3"], "pwd", false)).toBe(true);
    expect(a.sendDraft(["t2"], "ls", true)).toBe(true);
    await settle();
    expect(writes()).toEqual([["t3", "pwd"], ["t2", "ls\r"]]);
  });

  it("while off writes only to that pane", async () => {
    const [p1] = threePanes();
    a.sendInput(p1, "ls\r");
    await settle();
    expect(writes()).toEqual([["t1", "ls\r"]]);
  });

  it("when on, only the active tab's panes join; background tabs stay safe", async () => {
    const [p1, p2, p3] = threePanes();
    // Tab 2 (p3) active, Tab 1 (p1, p2) in the background
    a.setJoined(p3, false);
    a.setMultiExec(true);
    expect(p3.joined).toBe(true);
    expect(p1.joined).toBe(false);
    expect(p2.joined).toBe(false);
    expect(a.joinedCount()).toBe(1);

    // If the user joins background p1 manually, input goes there too
    a.setJoined(p1, true);
    expect(a.joinedCount()).toBe(2);
    a.sendInput(p1, "x");
    a.sendInput(p2, "y");
    await settle();
    expect(writes()).toEqual([["t1", "x"], ["t3", "x"], ["t2", "y"]]);
  });

  it("a pane without a terminal is skipped and not counted; a write error is ignored silently", async () => {
    const [p1, p2] = threePanes();
    // Activate the first tab (p1, p2 are here)
    a.app.activeId = a.app.tabs[0].id;
    a.markExited(p2, 0);
    a.setMultiExec(true);
    expect(a.joinedCount()).toBe(1);
    const before = a.toasts.length;
    a.io.handlers.term_write = () => Promise.reject("closed");
    a.sendInput(p1, "x");
    await settle();
    expect(writes()).toEqual([["t1", "x"]]);
    expect(a.toasts.length).toBe(before);
  });

  it("broadcast input doesn't reach hidden panes", async () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 1 });
    a.setMultiExec(true);
    const [p1, p2] = t.panes;
    a.setPaneTerm(p1, "t1");
    a.setPaneTerm(p2, "t2");
    a.setLayout(t, { cols: 1, rows: 1 });
    expect(a.joinedCount()).toBe(1);
    a.sendInput(p1, "rm -rf build\r");
    await settle();
    expect(writes()).toEqual([["t1", "rm -rf build\r"]]);
  });

  it("setMultiExec(false) doesn't change membership", () => {
    const [, , p3] = threePanes();
    a.setJoined(p3, false);
    a.setMultiExec(false);
    expect(p3.joined).toBe(false);
  });

  it("doesn't broadcast to a pane hidden while zoomed", async () => {
    a.openLocal(null);
    const t = tab();
    a.setLayout(t, { cols: 2, rows: 1 });
    const [p1, p2] = t.panes;
    a.setPaneTerm(p1, "t1");
    a.setPaneTerm(p2, "t2");
    a.setMultiExec(true);

    t.zoomed = p1.id;
    a.focusAdjacentPane(t, 1);
    expect(t.focusedPane).toBe(p1.id);
    a.sendInput(p1, "test");
    await settle();
    expect(writes()).toEqual([["t1", "test"]]);
    expect(a.joinedCount()).toBe(1);
  });

  it("runSnippet: {{variable}} values are asked; nothing is sent on cancel", async () => {
    threePanes();
    const run = a.runSnippet("systemctl restart {{svc}} && journalctl -u {{svc}}", true, "Restart");
    const p = a.prompt.current!;
    expect(p).toMatchObject({ type: "vars", name: "Restart", vars: ["svc"] });
    a.answer(p, { svc: "nginx" });
    await run;
    const cancelled = a.runSnippet("echo {{x}}", true);
    a.answer(a.prompt.current!, null);
    await cancelled;
    await settle();
    expect(writes()).toEqual([["t3", "systemctl restart nginx && journalctl -u nginx\r"]]);
  });

  it("runSnippet: warns without a terminal", () => {
    a.runSnippet("ls", true);
    expect(lastToast()?.message).toBe("Open a terminal first");
    a.openLocal(null);
    a.runSnippet("ls", true);
    expect(a.io.of("term_write")).toEqual([]);
  });

  it("runSnippet: line breaks become CR, execute adds Enter; goes to the focused pane", async () => {
    const [, , p3] = threePanes();
    a.runSnippet("a\nb\r\nc", true);
    a.runSnippet("d", false);
    await settle();
    expect(writes()).toEqual([["t3", "a\rb\rc\r"], ["t3", "d"]]);
    expect(a.focusedPane(tab())).toBe(p3);
  });

  it("runSnippet: with broadcast input goes to all joined panes of the active tab", async () => {
    threePanes();
    a.app.activeId = a.app.tabs[0].id;
    a.setMultiExec(true);
    a.runSnippet("uptime", true);
    await settle();
    expect(writes()).toEqual([["t1", "uptime\r"], ["t2", "uptime\r"]]);
  });

  it("runSnippet: broadcast false sends only to the focused pane even with multi-exec on", async () => {
    threePanes();
    a.app.activeId = a.app.tabs[0].id;
    a.setMultiExec(true);
    a.runSnippet("uptime", true, "Up", { broadcast: false });
    await settle();
    expect(writes()).toEqual([["t2", "uptime\r"]]);
  });

  it("runSnippet: if the focused pane was removed from the group the command goes only to it (same rule as sendInput)", async () => {
    const [, , p3] = threePanes();
    a.setMultiExec(true);
    a.setJoined(p3, false);
    a.runSnippet("rm -rf ./build", true);
    await settle();
    expect(writes()).toEqual([["t3", "rm -rf ./build\r"]]);
  });
});

describe("folder sync (OSC 7)", () => {
  it("enableCwdReport writes the hook to the focused terminal; an error is reported", async () => {
    a.openLocal(null);
    a.enableCwdReport(tab());
    a.setPaneTerm(tab().panes[0], "t1");
    a.enableCwdReport(tab());
    await settle();
    expect(a.io.of("term_write")).toEqual([{ termId: "t1", data: OSC7_HOOK }]);
    a.io.handlers.term_write = () => Promise.reject("closed");
    a.enableCwdReport(tab());
    await settle();
    expect(lastToast()).toMatchObject({ kind: "error", message: "closed" });
  });

  it("cdFocusedPane: doesn't write for the same folder, rejects an unsafe name, otherwise sends a safe cd", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.cdFocusedPane(tab(), "/srv");
    a.setPaneTerm(p, "t1");
    a.setPaneCwd(p, "/srv");
    a.cdFocusedPane(tab(), "/srv");
    a.cdFocusedPane(tab(), "/a\nrm -rf ~");
    expect(lastToast()).toMatchObject({ kind: "error", message: "This folder name can't be sent to the terminal" });
    a.cdFocusedPane(tab(), "/it's here");
    await settle();
    expect(a.io.of("term_write")).toEqual([{ termId: "t1", data: " cd -- '/it'\\''s here'\r" }]);
    a.io.handlers.term_write = () => Promise.reject("closed");
    a.cdFocusedPane(tab(), "/b");
    await settle();
    expect(lastToast()?.message).toBe("closed");
  });
});

describe("automatic session logs", () => {
  it("autoLogFor: only SSH/Telnet profiles with autoLog; sends the log settings and the local UTC offset", async () => {
    const web = prof("p1", { name: "web 01", autoLog: true });
    const sw = prof("t1", { protocol: "telnet", port: 23, autoLog: true });
    a.app.profiles = [web, prof("p2"), sw];
    Object.assign(a.settings, { autoLogDir: "/home/u/audit", autoLogPlain: false, autoLogTimestamps: false });
    const ssh = await sshTab(web);
    const pane = ssh.panes[0];
    expect(a.autoLogFor(ssh, pane)).toEqual({
      name: "web 01",
      dir: "/home/u/audit",
      plain: false,
      timestamps: false,
      utcOffsetMin: -new Date().getTimezoneOffset(),
    });
    // A pane with its own source follows that source's profile
    pane.source = { kind: "ssh", connId: "c2", profileId: "p2", title: "server-p2" };
    expect(a.autoLogFor(ssh, pane)).toBeUndefined();
    pane.source = { kind: "ssh", connId: "c2", profileId: "p1", title: "web 01" };
    expect(a.autoLogFor(ssh, pane)).toMatchObject({ name: "web 01" });
    pane.source = { kind: "local", shell: null, title: "sh" };
    expect(a.autoLogFor(ssh, pane)).toBeUndefined();

    await a.openProfile(sw);
    expect(tab().telnet).toEqual({ host: "t1.example", port: 23, profileId: "t1" });
    expect(a.autoLogFor(tab(), tab().panes[0])).toMatchObject({ name: "server-t1" });
    // Turning the option off applies to the next session
    a.app.profiles[2].autoLog = false;
    expect(a.autoLogFor(tab(), tab().panes[0])).toBeUndefined();
    a.openLocal(null);
    expect(a.autoLogFor(tab(), tab().panes[0])).toBeUndefined();
  });

  it("setPaneLogPath keeps the file for the tooltip; null drops the badge; another shell or a stop is ignored", () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1", true);
    a.setPaneLogPath(p, "t0", "/home/u/old.log");
    expect(p.logPath).toBeNull();
    a.setPaneLogPath(p, "t1", "/home/u/a.log");
    expect(p).toMatchObject({ logging: true, logPath: "/home/u/a.log" });
    a.setPaneLogPath(p, "t1", null);
    expect(p.logging).toBe(false);
    a.setPaneTerm(p, "t2", true);
    a.stopSessionLog(p);
    a.setPaneLogPath(p, "t2", "/home/u/b.log");
    expect(p.logging).toBe(false);
  });

  it("FTP profiles open no terminal, so nothing is logged", () => {
    void a.openProfile(prof("f1", { protocol: "ftp", port: 21, autoLog: true }));
    expect(tab().kind).toBe("ftp");
    expect(tab().panes).toEqual([]);
  });

  it("setPaneTerm(autoLogging) shows the recording; stopping and an early exit stop it like a manual recording", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1", true);
    expect(p.logging).toBe(true);
    a.stopSessionLog(p);
    expect(a.io.of("session_log_stop")).toEqual([{ termId: "t1" }]);
    expect(p.logging).toBe(false);

    a.handleTermExit({ termId: "t2", code: 0 });
    a.setPaneTerm(p, "t2", true);
    expect(p).toMatchObject({ logging: false, exited: true });
  });
});

describe("session recording", () => {
  beforeEach(() => {
    vi.setSystemTime(new Date(2026, 0, 2, 3, 4, 5));
  });

  it("warns without a terminal", async () => {
    a.openLocal(null);
    await a.startSessionLog(tab(), tab().panes[0], false);
    expect(lastToast()?.message).toBe("Terminal isn't open");
  });

  it("recording starts once a file is chosen; the file name is safe and timestamped", async () => {
    a.openLocal({ id: "/bin/sh", name: 'root@h: "x"/y', path: "/bin/sh", args: [] });
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.io.handlers["plugin:dialog|save"] = () => "/home/u/k.log";
    await a.startSessionLog(tab(), p, true);
    expect(a.io.of("plugin:dialog|save")).toEqual([
      {
        options: {
          title: "Save session",
          defaultPath: "root@h_x_y-20260102-030405.log",
          filters: [{ name: "Log file", extensions: ["log", "txt"] }],
        },
      },
    ]);
    expect(a.io.of("session_log_start")).toEqual([{ termId: "t1", path: "/home/u/k.log", plain: true }]);
    expect(p.logging).toBe(true);
  });

  it("the started recording's id is kept, so a replaced recording's late error is told apart", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1", true);
    a.io.handlers["plugin:dialog|save"] = () => "/home/u/k.log";
    a.io.handlers.session_log_start = () => 5;
    await a.startSessionLog(tab(), p, true);
    expect(p).toMatchObject({ logging: true, logId: 5 });
    // The automatic recording it replaced (no id known to the UI) fails while finishing
    a.sessionLogFailed(p, { termId: "t1", logId: 4, message: "Disk full" });
    expect(p.logging).toBe(true);
    expect(lastToast()).toMatchObject({ kind: "error", message: "Disk full" });
  });

  it("doesn't start if the dialog is cancelled or the terminal changes meanwhile", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.io.handlers["plugin:dialog|save"] = () => null;
    await a.startSessionLog(tab(), p, false);
    a.io.handlers["plugin:dialog|save"] = () => {
      a.setPaneTerm(p, "t2");
      return "/k.log";
    };
    await a.startSessionLog(tab(), p, false);
    expect(a.io.of("session_log_start")).toEqual([]);
    expect(p.logging).toBe(false);
  });

  it("a start error is reported", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.io.handlers["plugin:dialog|save"] = () => "/k.log";
    a.io.handlers.session_log_start = () => Promise.reject("permission denied");
    await a.startSessionLog(tab(), p, false);
    expect(p.logging).toBe(false);
    expect(lastToast()).toMatchObject({ kind: "error", message: "Couldn't start recording: permission denied" });
  });

  it("if the terminal changes while recording starts, the old recording is stopped", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.io.handlers["plugin:dialog|save"] = () => "/k.log";
    const pending = deferred<void>();
    a.io.handlers.session_log_start = () => pending.promise;
    const starting = a.startSessionLog(tab(), p, false);
    await settle();
    expect(a.io.of("session_log_start")).toHaveLength(1);

    a.setPaneTerm(p, "t2");
    pending.resolve();
    await starting;

    expect(p.logging).toBe(false);
    expect(a.io.of("session_log_stop")).toEqual([{ termId: "t1" }]);
  });

  it("stopSessionLog stops only while recording; an error is reported", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    a.stopSessionLog(p);
    p.logging = true;
    a.io.handlers.session_log_stop = () => Promise.reject("missing");
    a.stopSessionLog(p);
    await settle();
    expect(a.io.of("session_log_stop")).toEqual([{ termId: "t1" }]);
    expect(p.logging).toBe(false);
    expect(lastToast()?.message).toBe("missing");
  });

  it("sessionLogFailed drops the current recording and reports it", () => {
    a.openLocal(null);
    const p = tab().panes[0];
    Object.assign(p, { logging: true, logId: 3 });
    a.sessionLogFailed(p, { termId: "t1", logId: 3, message: "Disk full" });
    expect(p.logging).toBe(false);
    expect(lastToast()).toMatchObject({ kind: "error", message: "Disk full" });
  });

  it("sessionLogFailed of an automatic recording (id unknown to the UI) stops it", () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1", true);
    a.sessionLogFailed(p, { termId: "t1", logId: 9, message: "Disk full" });
    expect(p.logging).toBe(false);
  });

  it("sessionLogFailed of a stopped or replaced recording only reports it; the current one goes on", () => {
    a.openLocal(null);
    const p = tab().panes[0];
    Object.assign(p, { logging: true, logId: 3 });
    a.sessionLogFailed(p, { termId: "t1", logId: 2, message: "Couldn't write the recording file: Disk full" });
    expect(p.logging).toBe(true);
    expect(lastToast()).toMatchObject({ kind: "error", message: "Couldn't write the recording file: Disk full" });
    a.stopSessionLog(p);
    a.sessionLogFailed(p, { termId: "t1", logId: 3, message: "late" });
    expect(p.logging).toBe(false);
    expect(lastToast()?.message).toBe("late");
  });
});

describe("term-exit", () => {
  it("the pane ends; recording is stopped first (before termId is cleared)", async () => {
    a.openLocal(null);
    const p = tab().panes[0];
    a.setPaneTerm(p, "t1");
    p.logging = true;
    a.handleTermExit({ termId: "t1", code: 2 });
    await settle();
    expect(a.io.of("session_log_stop")).toEqual([{ termId: "t1" }]);
    expect(p).toMatchObject({ termId: null, exited: true, exitCode: 2, logging: false });
  });

  it("an unknown terminal is ignored", () => {
    a.openLocal(null);
    a.setPaneTerm(tab().panes[0], "t1");
    a.handleTermExit({ termId: "t9", code: null });
    expect(tab().panes[0].exited).toBe(false);
  });
});

describe("quick connect", () => {
  it.each([
    ["root@example.com", "root", "example.com", 22],
    ["  admin@192.0.2.1:2222 ", "admin", "192.0.2.1", 2222],
    ["u@[::1]:2200", "u", "::1", 2200],
    ["u@[2001:db8::1]", "u", "2001:db8::1", 22],
    ["u@h:65535", "u", "h", 65535],
    ["u@h:1", "u", "h", 1],
    ["ssh user@host -p 2222", "user", "host", 2222],
    ["ssh -p 2222 user@host", "user", "host", 2222],
    ["ssh -p2222 user@host", "user", "host", 2222],
    ["ssh user@host", "user", "host", 22],
    ["ssh user@[::1] -p 2200", "user", "::1", 2200],
    ["ssh -l user -p 2222 host", "user", "host", 2222],
    ["ssh -luser host:2200", "user", "host", 2200],
  ])("%s", async (text, username, host, port) => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    expect(a.quickConnect(text)).toBe(true);
    expect(tab()).toMatchObject({ kind: "ssh", title: `${username}@${host}`, offerSave: true, connecting: true });
    expect(tab().req).toEqual({
      host,
      port,
      username,
      auth: "agent",
      keyPath: null,
      profileId: null,
      secret: null,
      saveSecret: false,
      jumpProfileId: null,
    });
    await settle();
    expect(tab()).toMatchObject({ connecting: false, connId: "c1" });
    expect(a.app.recent).toEqual([]); // not a saved profile
  });

  it.each([
    "",
    "u@",
    "@h",
    "u@h:0",
    "u@h:65536",
    "u@h:123456",
    "u @h",
    "u@h:abc",
    "u@h@x",
    "u@::1",
    "u@[::1",
    "ssh",
    "ssh user@host -p 0",
    "ssh user@host -p abc",
    "ssh -p 2222",
    "ssh -l a b@h",
    "ssh -x u@h",
    "ssh u@h -i",
    "ssh a@h b@h",
  ])(
    "invalid: %j",
    (text) => {
      expect(a.quickConnect(text)).toBe(false);
      expect(a.app.tabs).toEqual([]);
    },
  );

  it("-i uses a key file", () => {
    a.io.handlers.ssh_connect = () => new Promise(() => {});
    expect(a.quickConnect("ssh -i ~/.ssh/id_ed25519 -p 2200 root@h")).toBe(true);
    expect(tab().req).toMatchObject({ host: "h", port: 2200, username: "root", auth: "key", keyPath: "~/.ssh/id_ed25519" });
  });

  it("supports URI schemes for sftp, ftp, ftps, ftpes, and telnet", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c-sftp" });
    a.io.handlers.ftp_connect = () => "c-ftp";

    expect(a.quickConnect("sftp://deploy@prod.example:2222/var/www")).toBe(true);
    expect(tab()).toMatchObject({ kind: "sftp", title: "SFTP: deploy@prod.example", fmPaths: { remote: "/var/www" } });
    await settle();

    expect(a.quickConnect("ftps://ops@nas.example/backups")).toBe(true);
    expect(tab()).toMatchObject({
      kind: "ftp",
      title: "ops@nas.example",
      ftpReq: { host: "nas.example", port: 990, protocol: "ftps", username: "ops" },
      fmPaths: { remote: "/backups" },
    });
    await settle();

    expect(a.quickConnect("telnet://switch.local:2323")).toBe(true);
    expect(tab()).toMatchObject({ kind: "telnet", title: "switch.local:2323", telnet: { host: "switch.local", port: 2323 } });
  });

  it("IPv6 telnet, VNC and RDP titles bracket the address before a port", () => {
    a.io.handlers.vnc_connect = () => new Promise(() => {});
    a.io.handlers.rdp_connect = () => new Promise(() => {});
    expect(a.quickConnect("telnet://[::1]:2323")).toBe(true);
    expect(tab()).toMatchObject({ title: "[::1]:2323", telnet: { host: "::1", port: 2323 } });
    a.applyLaunchRequest({ kind: "telnet", host: "2001:db8::7", port: 2323, portGiven: true });
    expect(tab().title).toBe("[2001:db8::7]:2323");
    void a.openVnc({ host: "::1", port: 5901, profileId: null, secret: null, saveSecret: false });
    expect(tab().title).toBe("[::1]:5901");
    void a.openRdp({ host: "::1", port: 3390, username: "admin", profileId: null, secret: null, saveSecret: false });
    expect(tab().title).toBe("admin@[::1]:3390");
    void a.openRdp({ host: "::1", port: 3389, username: "", profileId: null, secret: null, saveSecret: false });
    expect(tab().title).toBe("::1");
  });

  it.each([
    [
      "s3://AKIDEXAMPLE@s3.example.com/my-bucket/dir",
      {
        kind: "s3",
        title: "s3.example.com/my-bucket",
        s3Req: { endpoint: "https://s3.example.com", region: "us-east-1", bucket: "my-bucket", pathStyle: false, accessKey: "AKIDEXAMPLE", profileId: null, secret: null, saveSecret: false },
      },
    ],
    ["s3://key@minio.lan:9000", { kind: "s3", title: "minio.lan", s3Req: { endpoint: "https://minio.lan:9000", bucket: null } }],
    [
      "webdavs://ann@dav.example/remote.php",
      {
        kind: "webdav",
        title: "ann@dav.example",
        webdavReq: { host: "dav.example", port: 443, tls: true, basePath: "/remote.php", username: "ann", profileId: null, secret: null, saveSecret: false },
      },
    ],
    ["webdav://ann@dav.example:8080", { kind: "webdav", title: "ann@dav.example", webdavReq: { port: 8080, tls: false, basePath: null } }],
    [
      "vnc://192.0.2.5:5901",
      { kind: "vnc", title: "192.0.2.5:5901", vncReq: { host: "192.0.2.5", port: 5901, profileId: null, secret: null, saveSecret: false, jumpProfileId: null } },
    ],
    ["vnc://192.0.2.5", { kind: "vnc", title: "192.0.2.5", vncReq: { port: 5900 } }],
    [
      "rdp://admin@192.0.2.6:3390",
      {
        kind: "rdp",
        title: "admin@192.0.2.6:3390",
        rdpReq: { host: "192.0.2.6", port: 3390, username: "admin", domain: null, profileId: null, secret: null, saveSecret: false, jumpProfileId: null },
      },
    ],
    ["rdp://admin@192.0.2.6", { kind: "rdp", title: "admin@192.0.2.6", rdpReq: { port: 3389 } }],
    ["s3://key@[::1]:9000/b", { kind: "s3", title: "::1/b", s3Req: { endpoint: "https://[::1]:9000", bucket: "b" } }],
    ["s3://key@[::1]", { kind: "s3", title: "::1", s3Req: { endpoint: "https://[::1]" } }],
    ["vnc://[::1]:5901", { kind: "vnc", title: "[::1]:5901", vncReq: { host: "::1", port: 5901 } }],
    ["vnc://[::1]", { kind: "vnc", title: "::1", vncReq: { host: "::1", port: 5900 } }],
    ["rdp://admin@[2001:db8::5]:3390", { kind: "rdp", title: "admin@[2001:db8::5]:3390", rdpReq: { host: "2001:db8::5" } }],
  ])("%s opens an unsaved tab", (text, expected) => {
    for (const cmd of ["s3_connect", "webdav_connect", "vnc_connect", "rdp_connect"]) a.io.handlers[cmd] = () => new Promise(() => {});
    expect(a.quickConnect(text)).toBe(true);
    expect(tab()).toMatchObject({ offerSave: true, connecting: true, ...expected });
  });

  it("without a user name s3, webdav, vnc, rdp, ftp and telnet open the matching saved profile, otherwise a draft", () => {
    for (const cmd of ["s3_connect", "webdav_connect", "vnc_connect", "rdp_connect", "ftp_connect"]) a.io.handlers[cmd] = () => new Promise(() => {});
    a.app.profiles = [
      prof("s3", { protocol: "s3", host: "", port: 443, s3: { endpoint: "https://S3.example.com", region: "eu-west-1", bucket: null, pathStyle: false } }),
      prof("dav", { protocol: "webdav", host: "Dav.lan", port: 80 }),
      prof("vnc", { protocol: "vnc", host: "vnc.lan", port: 5900 }),
      prof("rdp", { protocol: "rdp", host: "win.lan", port: 3389 }),
      prof("ftp", { protocol: "ftp", host: "files.lan", port: 21 }),
      prof("tel", { protocol: "telnet", host: "sw.lan", port: 23 }),
    ];
    const opens = (text: string, id: string, extra: Record<string, unknown> = {}) => {
      const n = a.app.tabs.length;
      expect(a.quickConnect(text)).toBe(true);
      expect(a.app.tabs).toHaveLength(n + 1);
      expect(tab()).toMatchObject({ title: `server-${id}`, ...extra });
    };
    opens("s3://s3.example.com/b", "s3", { kind: "s3", fmPaths: { remote: "/b" } });
    opens("webdav://dav.lan/docs", "dav", { kind: "webdav", fmPaths: { remote: "/docs" } });
    opens("vnc://vnc.lan", "vnc", { kind: "vnc" });
    opens("rdp://win.lan", "rdp", { kind: "rdp" });
    opens("ftp://files.lan/pub", "ftp", { kind: "ftp", fmPaths: { remote: "/pub" } });
    opens("telnet://sw.lan", "tel", { kind: "telnet" });
    expect(a.app.editor).toBeNull();

    const n = a.app.tabs.length;
    const draft = (text: string, d: Record<string, unknown>) => {
      expect(a.quickConnect(text)).toBe(true);
      expect(a.app.editor).toEqual({ profile: null, draft: d });
    };
    draft("s3://other.example/bkt", {
      name: "other.example",
      protocol: "s3",
      host: "other.example",
      port: 443,
      s3: { endpoint: "https://other.example", region: "us-east-1", bucket: "bkt", pathStyle: false },
    });
    draft("webdav://dav.lan:8080/docs", { name: "dav.lan", protocol: "webdav", host: "dav.lan", port: 8080, webdavPath: "/docs" });
    draft("webdavs://dav.lan", { name: "dav.lan", protocol: "webdavs", host: "dav.lan", port: 443 });
    draft("rdp://win.lan:3390", { name: "win.lan", protocol: "rdp", host: "win.lan", port: 3390 });
    draft("ftpes://files.lan", { name: "files.lan", protocol: "ftpes", host: "files.lan", port: 21 });
    expect(a.app.tabs).toHaveLength(n);
  });

  it("liveSessions includes SSH, FTP/FTPS, Serial, and Telnet and disconnectSession closes each cleanly", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c-ssh" });
    a.io.handlers.ssh_disconnect = () => null;
    a.io.handlers.ftp_connect = () => "c-ftp";
    a.io.handlers.ftp_disconnect = () => null;

    await a.openProfile(prof("p-ssh", { host: "ssh.example", username: "root" }));
    await a.openProfile(prof("p-ftp", { host: "nas.example", username: "ops", protocol: "ftps", port: 990 }));
    a.openSerial("/dev/ttyUSB0", 115200);
    await a.openProfile(prof("p-tel", { host: "router.local", username: "", protocol: "telnet", port: 23 }));

    const sessions = a.liveSessions();
    expect(sessions.map((s) => s.protocol)).toEqual(["ssh", "ftps", "serial", "telnet"]);

    // Disconnect FTP marks it closed and calls ftp_disconnect
    const ftpSession = sessions.find((s) => s.protocol === "ftps")!;
    a.disconnectSession(ftpSession);
    expect(a.app.connections["c-ftp"].status).toBe("closed");
    expect(a.io.of("ftp_disconnect")).toHaveLength(1);

    // Disconnect Serial closes its tab
    const serialSession = sessions.find((s) => s.protocol === "serial")!;
    a.disconnectSession(serialSession);
    expect(a.app.tabs.some((t) => t.id === serialSession.tabId)).toBe(false);

    // Disconnect SSH calls ssh_disconnect
    const sshSession = sessions.find((s) => s.protocol === "ssh")!;
    a.disconnectSession(sshSession);
    expect(a.io.of("ssh_disconnect")).toHaveLength(1);
  });

  it("when the agent rejects, a password is asked; the tab request switches to password", async () => {
    const results: ConnectResult[] = [
      { status: "authFailed", message: "err.ssh.agentConnect", hop: "target" },
      { status: "connected", connId: "c1" },
    ];
    a.io.handlers.ssh_connect = () => results.shift();
    a.quickConnect("root@h");
    await settle();
    expect(a.prompt.current).toMatchObject({ type: "secret", kind: "password", hop: "target", error: null });
    a.answer(a.prompt.current!, { secret: "pw", save: false });
    await settle();
    expect(a.io.of("ssh_connect").map((x) => x.req as { auth: string; secret: string | null }).map((r) => [r.auth, r.secret])).toEqual([
      ["agent", null],
      ["password", "pw"],
    ]);
    expect(tab()).toMatchObject({ connId: "c1", req: { auth: "password", secret: null } });
  });

  it("an agent rejection of a saved profile doesn't fall back to password", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "authFailed", message: "err.ssh.keyRejected", hop: "target" });
    await a.openProfile(prof("p1", { auth: "agent" }), "ssh");
    expect(a.prompt.current).toBeNull();
    expect(a.io.of("ssh_connect")).toHaveLength(1);
  });

  it("if the input is a saved profile name, the profile opens", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.app.profiles = [prof("p1", { name: "web 1", host: "w" })];
    expect(a.quickConnect(" web 1 ")).toBe(true);
    await settle();
    expect(tab()).toMatchObject({ title: "web 1", req: { profileId: "p1" } });
  });

  it("without a user name the same server's profile opens, otherwise the draft editor", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.app.profiles = [prof("p1", { host: "Web.example", port: 22 })];
    expect(a.quickConnect("web.example")).toBe(true);
    await settle();
    expect(tab().req).toMatchObject({ profileId: "p1" });
    expect(a.app.editor).toBeNull();

    const n = a.app.tabs.length;
    expect(a.quickConnect("web.example:2222")).toBe(true);
    expect(a.app.tabs).toHaveLength(n);
    expect(a.app.editor).toEqual({ profile: null, draft: { name: "web.example", host: "web.example", port: 2222 } });
  });

  it("saveTabAsProfile: the draft is filled; once saved the tab and connection are linked to the profile", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.quickConnect("root@h:2222");
    await settle();
    const t = tab();
    a.saveTabAsProfile(t);
    expect(a.app.editor).toMatchObject({
      profile: null,
      draft: { name: "root@h", host: "h", port: 2222, username: "root", auth: "agent", keyPath: null },
    });
    const p = prof("p7", { name: "New", host: "h", port: 2222 });
    a.app.editor!.onSaved!(p);
    expect(t).toMatchObject({ offerSave: false, title: "New" });
    expect(t.req).toMatchObject({ profileId: "p7", host: "h", port: 2222, secret: null });
    expect(a.app.connections.c1).toMatchObject({ profileId: "p7", label: "New" });
    expect(a.app.recent).toEqual(["p7"]);
  });

  it("saveTabAsProfile: the dialog closes when the tab closes; another tab closing has no effect", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.quickConnect("root@h:2222");
    await settle();
    const t = tab();
    a.openLocal(null);
    const other = a.app.tabs.find((x) => x.id !== t.id)!;
    a.saveTabAsProfile(t);
    a.closeTab(other.id);
    expect(a.app.editor).not.toBeNull();
    a.closeTab(t.id);
    expect(a.app.editor).toBeNull();
  });

  it("saveTabAsProfile: no effect on a tab without a request", () => {
    a.openLocal(null);
    a.saveTabAsProfile(tab());
    expect(a.app.editor).toBeNull();
  });
});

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

    // Delete the profile and reopen the workspace: skips missing profile without throwing
    a.closeTab(tab().id);
    a.app.profiles = [];
    expect(await a.openWorkspace(ws2.id)).toBe(true);
    expect(a.app.tabs).toHaveLength(0);
    a.deleteWorkspace(ws2.id);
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
    expect(a.app.connections.c1).toEqual({ label: "server-p1", profileId: "p1", status: "connected" });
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
  it("the profile's tunnels start when an SSH tab connects; not in an SFTP tab; failures share one toast", async () => {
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
    expect(a.io.of("forward_start")).toHaveLength(3);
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

  it("ardışık zaman aşımlarında ortak SSH ve SFTP oturumu tek kez bağlanır ve yüklemeyi sürdürür", async () => {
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
