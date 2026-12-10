// history.svelte.ts: batching, emitters in app/settings, restore of each kind and what never gets recorded
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { Profile } from "./api";
import { disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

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
  it("flushes 2 s after the last event, in one batch", async () => {
    h.record("conn.open", "web");
    await vi.advanceTimersByTimeAsync(h.FLUSH_MS - 1);
    h.record("conn.close", "web");
    await vi.advanceTimersByTimeAsync(h.FLUSH_MS - 1);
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
    expect(h.history).toEqual({ events: [], loaded: false });
    h.record("conn.open", "web");
    await flushTimers();
    expect(a.io.of("history_append")).toEqual([]);
  });

  it("loadHistory keeps valid events from the file and the ones not written yet", async () => {
    a.io.handlers.history_get = () => [{ id: "e1", type: "conn.open", at: 1, label: "a" }, { bad: true }, null];
    h.record("conn.close", "b");
    await h.loadHistory();
    expect(h.history.events.map((e) => e.type)).toEqual(["conn.open", "conn.close"]);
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

  it("settings import is labelled as an import", async () => {
    const { importSettings } = await import("./settings.svelte");
    expect(importSettings(JSON.stringify({ format: "xaxa-terminal-settings", version: 1, settings: { scrollback: 5000 } }))).toBe(true);
    await flushTimers();
    expect(appended()).toMatchObject([{ type: "settings.import", target: "scrollback" }]);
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
    const e = ev({ kind: "profile", id: "p1" });
    await run(e);
    expect(a.io.of("profile_restore")).toEqual([{ id: "p1" }]);
    expect(a.io.of("profiles_list").length).toBeGreaterThan(0);
    const again = ev({ kind: "profile", id: "p1" });
    a.app.profiles = [prof("p1")];
    expect(h.canRestore(again, [again])).toBe(false);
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

  it("snippet: a deleted one is appended, an edited one replaced by id", async () => {
    a.app.snippets = [{ id: "s1", name: "Uptime", command: "uptime -p", execute: true }];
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
});
