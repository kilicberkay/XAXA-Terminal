// versions.svelte.ts: what reaches versions_put, the setting, the size limit and saves kept over a vault lock
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { FileVersionInput } from "./api";
import { deferred, disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

let a: AppCtx;
let v: typeof import("./versions.svelte");
let vaultIdNow = "vault-a";

const save = (sessionId: string, before: string, after: string, extra: Partial<FileVersionInput> = {}): FileVersionInput => ({
  sessionId,
  profileId: "profile-1",
  protocol: "sftp",
  host: "user@192.0.2.10:22",
  path: "/etc/app.conf",
  before,
  after,
  sudo: false,
  eol: "lf",
  bom: false,
  ...extra,
});

const puts = () => a.io.of("versions_put").map((x) => x.version as FileVersionInput);

async function open(id: string): Promise<void> {
  vaultIdNow = id;
  await a.vaultOpened();
  await settle();
}

beforeEach(async () => {
  localStorage.clear();
  a = await loadApp();
  v = await import("./versions.svelte");
  a.io.handlers.vault_status = () => ({ exists: true, unlocked: true, legacyProfiles: false, id: vaultIdNow });
  a.io.handlers.versions_put = ({ version }) => ({ ...(version as object), id: "v-1", added: 1, removed: 1 });
  await open("vault-a");
});
afterEach(async () => {
  await disposeApp(a);
  clearMocks();
  vi.restoreAllMocks();
});

describe("recordVersion", () => {
  it("sends the save to versions_put and returns the stored version", async () => {
    const got = await v.recordVersion(save("s1", "port=1\n", "port=2\n"));
    expect(puts()).toEqual([save("s1", "port=1\n", "port=2\n")]);
    expect(got).toMatchObject({ id: "v-1", sessionId: "s1", added: 1, removed: 1 });
  });

  it("records nothing while keepFileVersions is off", async () => {
    a.settings.keepFileVersions = false;
    expect(await v.recordVersion(save("s1", "a", "b"))).toBeNull();
    a.vaultLocked();
    expect(await v.recordVersion(save("s2", "a", "b"))).toBeNull();
    await open("vault-a");
    expect(puts()).toEqual([]);
    a.settings.keepFileVersions = true;
  });

  it("skips a side over 5 MiB (UTF-8 bytes, not characters)", async () => {
    const max = "x".repeat(v.VERSION_MAX_BYTES);
    const wide = "ü".repeat(v.VERSION_MAX_BYTES / 2 + 1);
    expect(await v.recordVersion(save("s1", max + "x", ""))).toBeNull();
    expect(await v.recordVersion(save("s1", "", wide))).toBeNull();
    expect(puts()).toEqual([]);
    expect(await v.recordVersion(save("s1", max, max))).not.toBeNull();
    expect(puts()).toHaveLength(1);
  });

  it.each(["versions_clear", "history_clear"])("%s runs after the saves already queued, so none comes back", async (cmd) => {
    void v.recordVersion(save("s1", "a", "b"));
    void v.recordVersion(save("s2", "a", "b"));
    await (cmd === "versions_clear" ? v.clearVersions() : (await import("./history.svelte")).clearHistory());
    expect(a.io.calls.map((c) => c.cmd).filter((c) => c === "versions_put" || c === cmd)).toEqual(["versions_put", "versions_put", cmd]);
  });

  it("a backend error is reported, not thrown, and the save is not kept", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    a.io.handlers.versions_put = () => Promise.reject("err.versions.invalid");
    expect(await v.recordVersion(save("s1", "a", "b"))).toBeNull();
    expect(warn).toHaveBeenCalled();
    a.io.handlers.versions_put = () => ({ id: "v-2" });
    a.vaultLocked();
    await open("vault-a");
    expect(puts()).toHaveLength(1);
  });
});

describe("saves over a vault lock", () => {
  it("a save while locked waits and is written after unlocking the same vault, one per session with its first before", async () => {
    a.vaultLocked();
    expect(await v.recordVersion(save("s1", "v0", "v1"))).toBeNull();
    expect(await v.recordVersion(save("s1", "v1", "v2", { sudo: true }))).toBeNull();
    expect(await v.recordVersion(save("s2", "b0", "b1", { path: "/srv/b" }))).toBeNull();
    expect(puts()).toEqual([]);
    await open("vault-a");
    expect(puts()).toEqual([save("s1", "v0", "v2", { sudo: true }), save("s2", "b0", "b1", { path: "/srv/b" })]);
    // Written once only
    a.vaultLocked();
    await open("vault-a");
    expect(puts()).toHaveLength(2);
  });

  it("a save the backend refuses as locked (locked elsewhere meanwhile) waits too", async () => {
    a.io.handlers.versions_put = () => Promise.reject("err.vault.locked");
    expect(await v.recordVersion(save("s1", "v0", "v1"))).toBeNull();
    a.vaultLocked();
    a.io.handlers.versions_put = ({ version }) => ({ ...(version as object), id: "v-1" });
    await open("vault-a");
    expect(puts().at(-1)).toEqual(save("s1", "v0", "v1"));
    expect(puts()).toHaveLength(2);
  });

  it("another vault (location switched, reset) gets nothing: the kept saves are dropped", async () => {
    a.vaultLocked();
    await v.recordVersion(save("s1", "v0", "v1"));
    await open("vault-b");
    expect(puts()).toEqual([]);
    a.vaultLocked();
    await open("vault-a");
    expect(puts()).toEqual([]);
  });

  it("an unknown vault id drops them as well", async () => {
    a.vaultLocked();
    await v.recordVersion(save("s1", "v0", "v1"));
    a.io.handlers.vault_status = () => Promise.reject("err");
    await a.vaultOpened();
    await settle();
    expect(puts()).toEqual([]);
  });

  it("locked again while the kept saves are written: the rest waits for the next unlock of the same vault", async () => {
    a.vaultLocked();
    await v.recordVersion(save("s1", "a0", "a1"));
    await v.recordVersion(save("s2", "b0", "b1", { path: "/srv/b" }));
    await v.recordVersion(save("s3", "c0", "c1", { path: "/srv/c" }));
    let n = 0;
    a.io.handlers.versions_put = ({ version }) => (++n === 2 ? Promise.reject("err.vault.locked") : { ...(version as object), id: `v-${n}` });
    await open("vault-a");
    expect(puts().map((p) => p.sessionId)).toEqual(["s1", "s2"]);
    a.vaultLocked();
    await open("vault-a");
    // s2 is retried with its texts, s3 follows; s1 is not written twice
    expect(puts().map((p) => p.sessionId)).toEqual(["s1", "s2", "s2", "s3"]);
    expect(puts()[2]).toEqual(save("s2", "b0", "b1", { path: "/srv/b" }));
  });

  it("a kept save the backend rejects (not locked) is reported and skipped; the others are still written", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    a.vaultLocked();
    await v.recordVersion(save("s1", "a0", "a1"));
    await v.recordVersion(save("s2", "b0", "b1", { path: "/srv/b" }));
    let n = 0;
    a.io.handlers.versions_put = ({ version }) => (++n === 1 ? Promise.reject("err.versions.invalid") : { ...(version as object), id: `v-${n}` });
    await open("vault-a");
    expect(puts().map((p) => p.sessionId)).toEqual(["s1", "s2"]);
    expect(warn).toHaveBeenCalledTimes(1);
    a.vaultLocked();
    await open("vault-a");
    expect(puts()).toHaveLength(2);
  });

  it("a save right after unlocking is stored after the session's kept save, never overtaken by it", async () => {
    a.vaultLocked();
    await v.recordVersion(save("s1", "v0", "v1"));
    // The backend applies each put when it answers; the kept save answers slowly
    const stored = new Map<string, string>();
    const slow = deferred<void>();
    let n = 0;
    a.io.handlers.versions_put = async ({ version }) => {
      const input = version as FileVersionInput;
      if (++n === 1) await slow.promise;
      stored.set(input.sessionId, input.after);
      return { ...input, id: "v-1" };
    };
    await open("vault-a");
    const later = v.recordVersion(save("s1", "v0", "v2"));
    await settle();
    expect(puts().map((p) => p.after)).toEqual(["v1"]);
    slow.resolve();
    await later;
    expect(puts().map((p) => p.after)).toEqual(["v1", "v2"]);
    expect(stored.get("s1")).toBe("v2");
  });

  it("a save before the unlocked vault is known replaces the session's kept save (its first before and sudo stay)", async () => {
    a.vaultLocked();
    await v.recordVersion(save("s1", "v0", "v1", { sudo: true }));
    await v.recordVersion(save("s2", "b0", "b1", { path: "/srv/b" }));
    const status = deferred<unknown>();
    a.io.handlers.vault_status = () => status.promise;
    const opening = a.vaultOpened();
    await v.recordVersion(save("s1", "v1", "v2"));
    status.resolve({ exists: true, unlocked: true, legacyProfiles: false, id: "vault-a" });
    await opening;
    await settle();
    expect(puts()).toEqual([save("s1", "v0", "v2", { sudo: true }), save("s2", "b0", "b1", { path: "/srv/b" })]);
  });

  it("a vault reset drops them", async () => {
    a.vaultLocked();
    await v.recordVersion(save("s1", "v0", "v1"));
    await a.resetVault();
    await open("vault-a");
    expect(puts()).toEqual([]);
  });

  it("clearing the history drops them (the backend deletes the versions with it)", async () => {
    const h = await import("./history.svelte");
    a.vaultLocked();
    await v.recordVersion(save("s1", "v0", "v1"));
    await h.clearHistory();
    expect(a.io.of("history_clear")).toHaveLength(1);
    await open("vault-a");
    expect(puts()).toEqual([]);
  });
});

describe("stats and clear", () => {
  it("versionStats counts versions and sums both sides; clearVersions deletes them", async () => {
    a.io.handlers.versions_list = () => [
      { id: "1", beforeBytes: 10, afterBytes: 20 },
      { id: "2", beforeBytes: 1024, afterBytes: 0 },
    ];
    expect(await v.versionStats()).toEqual({ count: 2, bytes: 1054 });
    await v.clearVersions();
    expect(a.io.of("versions_clear")).toHaveLength(1);
  });

  it("clearVersions drops saves waiting for an unlock", async () => {
    a.vaultLocked();
    await v.recordVersion(save("s1", "v0", "v1"));
    await v.clearVersions();
    await open("vault-a");
    expect(puts()).toEqual([]);
  });
});
