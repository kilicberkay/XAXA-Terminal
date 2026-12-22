// history.svelte.ts: batching, emitters in app/settings, restore of each kind and what never gets recorded
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { Profile } from "./api";
import { deferred, disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

let a: AppCtx;
let h: typeof import("./history.svelte");

const prof = (id: string, extra: Partial<Profile> = {}): Profile => ({
  id,
  name: `server-${id}`,
  group: null,
  host: "192.0.2.10",
  port: 22,
  username: "root",
  auth: "password",
  keyPath: null,
  jumpProfileId: null,
  hasSecret: true,
  ...extra,
});

/** Every event sent to the backend so far */
const appended = (): Record<string, unknown>[] =>
  a.io.of("history_append").flatMap((x) => x.events as Record<string, unknown>[]);
const types = () => appended().map((e) => e.type);

async function flushTimers(): Promise<void> {
  a.flushSync();
  await vi.advanceTimersByTimeAsync(h.FLUSH_MS);
  await vi.advanceTimersByTimeAsync(h.FLUSH_MS);
  await settle();
}

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers();
  a = await loadApp();
  h = await import("./history.svelte");
  a.io.handlers.versions_list = () => [];
  a.app.vault = "unlocked";
  a.flushSync();
  await vi.advanceTimersByTimeAsync(h.FLUSH_MS); // the settings baseline settles
});
afterEach(async () => {
  await disposeApp(a);
  clearMocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("queue", () => {
  it("flushes 2 s after the first event, in one batch: steady events must not put it off", async () => {
    h.record("conn.open", "web");
    await vi.advanceTimersByTimeAsync(h.FLUSH_MS - 1);
    h.record("conn.close", "web");
    expect(a.io.of("history_append")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(a.io.of("history_append")).toHaveLength(1);
    expect(types()).toEqual(["conn.open", "conn.close"]);
  });

  it("lockVault writes the queue before locking", async () => {
    h.record("conn.open", "web");
    a.lockVault();
    await settle();
    const order = a.io.calls.map((c) => c.cmd).filter((c) => c === "history_append" || c === "vault_lock");
    expect(order).toEqual(["history_append", "vault_lock"]);
    expect(types()).toEqual(["conn.open", "vault.lock"]);
  });

  it("nothing is recorded while locked, and a lock clears what is in memory", async () => {
    h.history.loaded = true;
    h.record("conn.open", "web");
    expect(h.history.events).toHaveLength(1);
    a.vaultLocked();
    expect(h.history).toEqual({ events: [], loaded: false, trash: [], versions: {} });
    h.record("conn.open", "web");
    await flushTimers();
    expect(a.io.of("history_append")).toEqual([]);
  });

  it("quitting writes the queue and a settings change still in its debounce", async () => {
    h.record("conn.open", "web");
    a.settings.cursorStyle = "bar";
    a.flushSync();
    await a.requestQuit();
    const order = a.io.calls.map((c) => c.cmd).filter((c) => c === "history_append" || c === "app_quit");
    expect(order[order.length - 1]).toBe("app_quit");
    expect(types()).toEqual(["conn.open", "settings.change"]);
  });

  it("locking records a settings change still in its debounce (a locked vault drops it)", async () => {
    a.settings.cursorStyle = "bar";
    a.flushSync();
    a.lockVault();
    await settle();
    await flushTimers();
    expect(types()).toEqual(["settings.change", "vault.lock"]);
  });

  it("overlapping flushes send each event once, in order", async () => {
    const gate = deferred<void>();
    a.io.handlers.history_append = () => gate.promise;
    h.record("conn.open", "a");
    const first = h.flushHistory();
    h.record("conn.close", "b");
    const second = h.flushHistory();
    await settle();
    expect(a.io.of("history_append")).toHaveLength(1);
    gate.resolve();
    await Promise.all([first, second]);
    expect(types()).toEqual(["conn.open", "conn.close"]);
  });

  it("a batch written while another window locks the vault is not written again after unlock", async () => {
    const gate = deferred<void>();
    a.io.handlers.history_append = () => gate.promise;
    h.historyVaultOpened("v1");
    h.record("conn.open", "a");
    const flushing = h.flushHistory();
    await settle();
    a.vaultLocked(); // vault-locked event from elsewhere while the append is in flight
    gate.resolve();
    await flushing;
    a.io.handlers.history_append = () => undefined;
    a.app.vault = "unlocked";
    h.historyVaultOpened("v1");
    await flushTimers();
    expect(types()).toEqual(["conn.open"]);
  });

  it("a batch written while the vault locks and unlocks again is not written twice", async () => {
    const gate = deferred<void>();
    a.io.handlers.history_append = () => gate.promise;
    h.historyVaultOpened("v1");
    h.record("conn.open", "a");
    const flushing = h.flushHistory();
    await settle();
    // Lock and unlock while the append is in flight: the kept batch is back in the queue
    a.vaultLocked();
    a.app.vault = "unlocked";
    h.historyVaultOpened("v1");
    a.io.handlers.history_append = () => undefined;
    gate.resolve();
    await flushing;
    await flushTimers();
    expect(types()).toEqual(["conn.open"]);
  });

  it("a failed write stays queued for the next flush", async () => {
    let fail = true;
    a.io.handlers.history_append = () => {
      if (fail) throw "err.vault.write";
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    h.record("conn.open", "a");
    await h.flushHistory();
    fail = false;
    await h.flushHistory();
    const sent = a.io.of("history_append").map((x) => (x.events as { type: string }[]).map((e) => e.type));
    expect(sent).toEqual([["conn.open"], ["conn.open"]]);
  });

  it("measures the event size in UTF-8 bytes, like the backend", async () => {
    // 6000 UTF-16 chars, 18000 bytes: over the limit only when counted in bytes
    const snippet = { id: "s1", name: "big", command: "€".repeat(6000), execute: false };
    h.record("snippet.delete", "big", { restore: { kind: "snippet", snippet } });
    await flushTimers();
    expect(appended()[0]).not.toHaveProperty("restore");
    expect(new TextEncoder().encode(JSON.stringify(appended()[0])).length).toBeLessThan(16 * 1024);
  });

  it("a lock from elsewhere keeps the queue and writes it after unlocking the same vault", async () => {
    let id = "vault-a";
    a.io.handlers.vault_status = () => ({ exists: true, unlocked: true, legacyProfiles: false, id });
    await a.vaultOpened();
    await settle();
    h.record("conn.open", "web");
    a.vaultLocked(); // vault-locked event: this window did not flush first
    await flushTimers();
    expect(a.io.of("history_append")).toEqual([]);
    await a.vaultOpened();
    await settle();
    expect(types()).toEqual(["conn.open"]);

    // Another vault (location switched, reset): the kept events are dropped, not written into it
    h.record("conn.close", "web");
    a.vaultLocked();
    id = "vault-b";
    await a.vaultOpened();
    await flushTimers();
    expect(types()).toEqual(["conn.open"]);
  });

  it("lockVault runs the beforeLock hooks before writing the history and locking", async () => {
    const order: string[] = [];
    const hook = async () => {
      order.push("hook");
      h.record("profile.delete", "web");
    };
    a.beforeLock.add(hook);
    a.io.handlers.history_append = () => void order.push("history_append");
    a.io.handlers.vault_lock = () => void order.push("vault_lock");
    a.lockVault();
    await settle();
    a.beforeLock.delete(hook);
    expect(order).toEqual(["hook", "history_append", "vault_lock"]);
    expect(types()).toEqual(["vault.lock", "profile.delete"]);
  });

  it("loadHistory keeps valid events from the file and the ones not written yet", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    a.io.handlers.history_append = () => Promise.reject("disk full");
    a.io.handlers.history_get = () => [{ id: "e1", type: "conn.open", at: 1, label: "a" }, { bad: true }, null];
    h.record("conn.close", "b");
    await h.loadHistory();
    expect(h.history.events.map((e) => e.type)).toEqual(["conn.open", "conn.close"]);
  });

  it("loadHistory writes the waiting events before it reads, and unloadHistory keeps nothing in memory", async () => {
    const order: string[] = [];
    a.io.handlers.history_append = () => void order.push("append");
    a.io.handlers.history_get = () => (order.push("get"), [{ id: "e1", type: "conn.open", at: 1, label: "a" }]);
    h.record("conn.open", "a");
    await h.loadHistory();
    expect(order).toEqual(["append", "get"]);
    expect(h.history.events).toHaveLength(1);
    h.unloadHistory();
    expect([h.history.loaded, h.history.events.length, h.history.trash.length]).toEqual([false, 0, 0]);
  });

  it("clearHistory deletes the file and empties the trash", async () => {
    h.record("conn.open", "web");
    await h.clearHistory();
    await flushTimers();
    expect(a.io.of("history_clear")).toHaveLength(1);
    expect(a.io.of("trash_empty")).toHaveLength(1);
    expect(a.io.of("history_append")).toEqual([]);
  });

  it("error toasts are kept as alerts", async () => {
    a.toasts.length = 0;
    const { toast } = await import("./toast.svelte");
    toast("Disk full", "error");
    toast("Saved", "success");
    await flushTimers();
    expect(appended()).toMatchObject([{ type: "alert", label: "Disk full" }]);
  });
});

describe("emitters", () => {
  it("saveSnippets: create, edit and delete events from the list diff", async () => {
    a.app.snippets = [
      { id: "s1", name: "Uptime", command: "uptime", execute: true },
      { id: "s2", name: "Disk", command: "df -h", execute: true },
    ];
    await a.saveSnippets([
      { id: "s1", name: "Uptime", command: "uptime -p", execute: true },
      { id: "s3", name: "Mem", command: "free -m", execute: false },
    ]);
    await flushTimers();
    expect(appended()).toMatchObject([
      { type: "snippet.edit", label: "Uptime", restore: { kind: "snippetEdit", before: { id: "s1", command: "uptime" } } },
      { type: "snippet.create", label: "Mem" },
      { type: "snippet.delete", label: "Disk", restore: { kind: "snippet", snippet: { id: "s2", command: "df -h" } } },
    ]);
  });

  it("settings: changes within 2 s become one event; frequent ones are ignored", async () => {
    const theme = a.settings.theme;
    a.settings.theme = "dark";
    a.flushSync();
    await vi.advanceTimersByTimeAsync(1000);
    a.settings.cursorStyle = "bar";
    a.settings.fontSize = 18;
    a.settings.sidePanelWidth = 400;
    await flushTimers();
    expect(appended()).toMatchObject([
      { type: "settings.change", target: "theme, cursorStyle", count: 2, restore: { kind: "settings", before: { theme } } },
    ]);
    a.settings.fontSize = 19;
    await flushTimers();
    expect(appended()).toHaveLength(1);
  });

  it("a change that could not be written enters the history only after a successful retry", async () => {
    const m = await import("./settings.svelte");
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try {
      a.settings.cursorStyle = "bar";
      await flushTimers();
      expect(m.settingsSave.status).toBe("error");
      expect(appended()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(await m.retrySettingsSave()).toBe(true);
    await flushTimers();
    expect(appended()).toMatchObject([
      { type: "settings.change", target: "cursorStyle", restore: { kind: "settings", before: { cursorStyle: "block" } } },
    ]);
  });

  it("a settings change from another window is recorded only there", async () => {
    const next = { ...JSON.parse(JSON.stringify(a.settings)), cursorStyle: "bar" };
    localStorage.setItem("xaxa.settings", JSON.stringify(next));
    dispatchEvent(new StorageEvent("storage", { key: "xaxa.settings", newValue: JSON.stringify(next) }));
    await flushTimers();
    expect(a.settings.cursorStyle).toBe("bar");
    expect(appended().map((e) => [e.type, e.target])).toEqual([]);
    // A later local change is recorded against the synced state
    a.settings.cursorStyle = "underline";
    await flushTimers();
    expect(appended()).toMatchObject([{ type: "settings.change", target: "cursorStyle" }]);
  });

  it("local changes before and after a remote one are kept, and an undo affects only its own field", async () => {
    a.settings.theme = "dark";
    a.flushSync();
    const next = JSON.stringify({ ...a.settings, cursorStyle: "bar" });
    localStorage.setItem("xaxa.settings", next);
    dispatchEvent(new StorageEvent("storage", { key: "xaxa.settings", newValue: next }));
    a.settings.fontFamily = "Mono";
    await flushTimers();
    expect(appended().map((e) => e.target)).toEqual(["theme", "fontFamily"]);
    const first = appended()[0] as unknown as import("./history.svelte").HistoryEvent;
    expect(first.restore).toEqual({ kind: "settings", before: { theme: "system" } });
    await h.restore(first);
    expect(a.settings).toMatchObject({ theme: "system", cursorStyle: "bar", fontFamily: "Mono" });
  });

  it("settings import is labelled as an import", async () => {
    const { importSettings } = await import("./settings.svelte");
    expect(importSettings(JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: { scrollback: 5000 } }))).toBe(true);
    await flushTimers();
    expect(appended()).toMatchObject([{ type: "settings.import", target: "scrollback" }]);
  });

  it("settingsSource.imported does not bleed across the 2 s debounce window into or from manual edits", async () => {
    const { importSettings } = await import("./settings.svelte");
    // Manual edit followed by import within FLUSH_MS
    a.settings.theme = "dark";
    a.flushSync();
    await vi.advanceTimersByTimeAsync(500);
    expect(importSettings(JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: { scrollback: 5000 } }))).toBe(true);
    // Followed by another manual edit within FLUSH_MS
    await vi.advanceTimersByTimeAsync(500);
    a.settings.cursorStyle = "bar";
    await flushTimers();
    expect(appended().map((e) => [e.type, e.target])).toEqual([
      ["settings.change", "theme"],
      ["settings.import", "scrollback"],
      ["settings.change", "cursorStyle"],
    ]);
  });
});

describe("restore", () => {
  const ev = (restore: import("./history.svelte").Restore, type: import("./history.svelte").HistoryType = "profile.delete") => ({
    id: crypto.randomUUID(),
    at: Date.now(),
    type,
    label: "x",
    restore,
  });

  async function run(e: import("./history.svelte").HistoryEvent): Promise<void> {
    h.history.events = [e];
    h.history.loaded = true;
    expect(h.canRestore(e, h.history.events)).toBe(true);
    await h.restore(e);
    await settle();
    expect(h.isRestored(e, h.history.events)).toBe(true);
    expect(h.canRestore(e, h.history.events)).toBe(false);
  }

  it("profile: restored from the trash; disabled once it is back", async () => {
    a.io.handlers.profile_restore = () => prof("p1");
    a.io.handlers.profile_trash_ids = () => [];
    h.history.trash = ["p1"];
    const e = ev({ kind: "profile", id: "p1" });
    await run(e);
    expect(a.io.of("profile_restore")).toEqual([{ id: "p1" }]);
    expect(a.io.of("profiles_list").length).toBeGreaterThan(0);
    const again = ev({ kind: "profile", id: "p1" });
    a.app.profiles = [prof("p1")];
    expect(h.canRestore(again, [again])).toBe(false);
  });

  it("profile: a lock while the trash list is read leaves the locked state empty", async () => {
    const trash = deferred<string[]>();
    a.io.handlers.profile_restore = () => prof("p1");
    a.io.handlers.profile_trash_ids = () => trash.promise;
    h.history.trash = ["p1", "p2"];
    h.history.events = [ev({ kind: "profile", id: "p1" })];
    const restoring = h.restore(h.history.events[0]);
    await settle();
    a.lockVault();
    await settle();
    trash.resolve(["p2"]);
    await restoring;
    expect(h.history.trash).toEqual([]);
  });

  it("profile: not offered once the trash dropped it (the trash keeps less than the history)", async () => {
    a.io.handlers.history_get = () => [ev({ kind: "profile", id: "old" }), ev({ kind: "profile", id: "p2" })];
    a.io.handlers.profile_trash_ids = () => ["p2"];
    await h.loadHistory();
    expect(h.history.events.map((e) => h.canRestore(e, h.history.events))).toEqual([false, true]);
    // Deleted after the panel read the trash
    h.record("profile.delete", "web", { restore: { kind: "profile", id: "p3" } });
    expect(h.canRestore(h.history.events.at(-1)!, h.history.events)).toBe(true);
  });

  it("profileEdit: saves the old version; disabled if the profile was deleted", async () => {
    a.app.profiles = [prof("p1", { name: "new" })];
    const { hasSecret: _, ...before } = prof("p1", { name: "old" });
    await run(ev({ kind: "profileEdit", before }, "profile.edit"));
    expect(a.io.of("profile_save")).toEqual([{ profile: before }]);
    a.app.profiles = [];
    const gone = ev({ kind: "profileEdit", before }, "profile.edit");
    expect(h.canRestore(gone, [gone])).toBe(false);
  });

  it("groups: each profile gets its old group back", async () => {
    a.app.profiles = [prof("p1", { group: "Prod" }), prof("p2", { group: "Prod" })];
    a.io.handlers.profiles_list = () => a.app.profiles;
    await run(ev({ kind: "groups", moves: [{ id: "p1", group: "Web" }, { id: "p2", group: null }] }, "group.move"));
    expect(a.io.of("profile_save").map((x) => (x.profile as Profile).group)).toEqual(["Web", null]);
    expect(a.io.of("profile_save").every((x) => !("hasSecret" in (x.profile as object)))).toBe(true);
  });

  describe("groups: undoing a rename brings the group defaults back", () => {
    const rename = { kind: "groups" as const, moves: [{ id: "p1", group: "Prod/DB" }], defaults: { from: "Prod", to: "Live" } };
    const defaults = { Live: { username: "deploy", jumpProfileId: "j1" }, "Live/DB": { keepaliveSecs: 30 }, Lively: { username: "x" } };
    beforeEach(async () => {
      const credentials = await import("./credentials.svelte");
      credentials.setCredentials({ identities: [], groupDefaults: defaults });
      a.app.profiles = [prof("p1", { group: "Live/DB" }), prof("p3", { group: "Lively" })];
      a.io.handlers.profiles_list = () => a.app.profiles;
    });

    it("moves them back before the sessions", async () => {
      await run(ev(rename, "group.rename"));
      expect(a.io.of("group_defaults_move")).toEqual([{ from: "Live", to: "Prod" }]);
      const order = a.io.calls.map((c) => c.cmd).filter((c) => c === "group_defaults_move" || c === "profile_save");
      expect(order).toEqual(["group_defaults_move", "profile_save"]);
    });

    it("a session added to the renamed group since keeps them: they are copied", async () => {
      a.app.profiles.push(prof("p2", { group: " Live / Web" }));
      await run(ev(rename, "group.rename"));
      expect(a.io.of("group_defaults_move")).toEqual([]);
      expect(a.io.of("group_defaults_set")).toEqual([
        { group: "Prod", defaults: defaults.Live },
        { group: "Prod/DB", defaults: defaults["Live/DB"] },
      ]);
    });

    it("an older event without them restores the groups only", async () => {
      await run(ev({ kind: "groups", moves: rename.moves }, "group.rename"));
      expect(a.io.of("group_defaults_move")).toEqual([]);
      expect(a.io.of("profile_save")).toHaveLength(1);
    });
  });

  it("groups: the defaults copied on leaving go again if the group still gives the same values", async () => {
    const credentials = await import("./credentials.svelte");
    credentials.setCredentials({ identities: [], groupDefaults: { Prod: { username: "deploy", keepaliveSecs: 30 } } });
    const moved = prof("p1", { username: "deploy", keepaliveSecs: 30 });
    a.app.profiles = [moved, prof("p2", { username: "deploy", keepaliveSecs: 30 })];
    a.io.handlers.profiles_list = () => a.app.profiles;
    const before = { username: "", keepaliveSecs: null };
    await run(ev({ kind: "groups", moves: [{ id: "p1", group: "Prod", before }, { id: "p2", group: "Web", before }] }, "group.move"));
    const saved = a.io.of("profile_save").map((x) => x.profile as Profile);
    expect(saved.map((p) => [p.group, p.username, p.keepaliveSecs])).toEqual([
      ["Prod", "", null],
      // Web has no defaults: the copies stay so the login still works
      ["Web", "deploy", 30],
    ]);
  });

  it("snippet: a deleted one is appended, an edited one replaced by id", async () => {
    a.app.snippets = [{ id: "s1", name: "Uptime", command: "uptime -p", execute: true }];
    a.io.handlers.snippets_set = (x) => x.snippets;
    await run(ev({ kind: "snippet", snippet: { id: "s2", name: "Disk", command: "df -h", execute: true } }, "snippet.delete"));
    expect(a.app.snippets.map((s) => s.id)).toEqual(["s1", "s2"]);
    await run(ev({ kind: "snippetEdit", before: { id: "s1", name: "Uptime", command: "uptime", execute: true } }, "snippet.edit"));
    expect(a.app.snippets[0].command).toBe("uptime");
  });

  it("settings: the old values come back through the validator; the restore can be undone too", async () => {
    a.settings.theme = "dark";
    await flushTimers();
    const before = { ...JSON.parse(JSON.stringify(a.settings)), theme: "light" as const, scrollback: -5 };
    await run(ev({ kind: "settings", before }, "settings.change"));
    expect(a.settings.theme).toBe("light");
    expect(a.settings.scrollback).toBe(1000);
    await flushTimers();
    expect(types()).toContain("history.restore");
    expect(appended().at(-1)).toMatchObject({ type: "settings.change", restore: { before: { theme: "dark" } } });
  });

  it("settings: restore succeeds and preserves unrelated remote changes from another window", async () => {
    a.settings.theme = "dark";
    await flushTimers();
    const remote = { ...JSON.parse(JSON.stringify(a.settings)), cursorStyle: "underline" };
    localStorage.setItem("xaxa.settings", JSON.stringify(remote));
    await run(ev({ kind: "settings", before: { theme: "system" } }, "settings.change"));
    expect(a.settings.theme).toBe("system");
    expect(a.settings.cursorStyle).toBe("underline");
  });

  it("tab: a closed SSH tab reopens from its snapshot without secrets", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.quickConnect("ssh root@192.0.2.10");
    await settle();
    const t = a.app.tabs.at(-1)!;
    a.closeTab(t.id);
    await flushTimers();
    const closed = appended().find((e) => e.type === "tab.close") as unknown as import("./history.svelte").HistoryEvent;
    expect(closed).toMatchObject({ label: "root@192.0.2.10", target: "root@192.0.2.10:22", restore: { kind: "tab" } });
    await run(closed);
    await settle();
    expect(a.app.tabs.at(-1)).toMatchObject({ kind: "ssh", req: { host: "192.0.2.10", secret: null, saveSecret: false } });
  });
});

describe("privacy", () => {
  it("recorded JSON never holds passwords, secrets or typed snippet values", async () => {
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c1" });
    a.io.handlers.profile_restore = () => prof("p1");
    a.quickConnect("ssh root@192.0.2.10");
    await settle();
    const t = a.app.tabs.at(-1)!;
    // Even if a request ever kept typed secrets, the snapshot leaves them out
    Object.assign(t.req!, { secret: "hunter2-pass", jumpSecrets: { j1: "jump-pass" }, proxySecret: "proxy-pass", saveSecret: true });
    a.setPaneTerm(t.panes[0], "t1");
    const run = a.runSnippet("mysql -p{{password}}", true, "DB login");
    a.answer(a.prompt.current!, { password: "typed-value-123" });
    await run;
    a.closeTab(t.id);
    a.lockVault();
    await settle();
    const json = JSON.stringify(a.io.of("history_append"));
    expect(json).toContain("DB login");
    expect(json).not.toMatch(/"(password|passphrase|secret|jumpSecrets|proxySecret|saveSecret)"\s*:/);
    for (const s of ["hunter2-pass", "jump-pass", "proxy-pass", "typed-value-123", "mysql"]) expect(json).not.toContain(s);
  });

  it("an in-flight loadHistory does not repopulate state after the vault locks", async () => {
    let resolveGet!: (v: unknown[]) => void;
    a.io.handlers.history_get = () => new Promise((r) => (resolveGet = r));
    const pending = h.loadHistory();
    a.lockVault();
    await settle();
    resolveGet([{ id: "e1", at: Date.now(), type: "conn.open", label: "prod" }]);
    await pending;
    expect(h.history.events).toEqual([]);
    expect(h.history.loaded).toBe(false);
  });
});
