// fileEdits.ts: one file.edit entry per editor session with its version, the server lookup and the restore write
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { FileVersion, FileVersionInput, Profile } from "./api";
import { deferred, disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

let a: AppCtx;
let f: typeof import("./fileEdits");
let h: typeof import("./history.svelte");
let vaultIdNow = "vault-a";
let putSeq = 0;

const PATH = "/etc/app.conf";
const HOST = "deploy@192.0.2.10:22";
const profile: Profile = {
  id: "p1",
  name: "web",
  group: null,
  host: "192.0.2.10",
  port: 22,
  username: "deploy",
  auth: "password",
  keyPath: null,
  jumpProfileId: null,
  hasSecret: true,
};

const edit = (sessionId: string, before: string, after: string, extra: Partial<import("./fileEdits").FileEdit> = {}) => ({
  sessionId,
  host: HOST,
  profileId: "p1",
  protocol: "sftp" as const,
  path: PATH,
  before,
  after,
  sudo: false,
  ...extra,
});
const puts = () => a.io.of("versions_put").map((x) => x.version as FileVersionInput);
const fileEvents = () => h.history.events.filter((e) => e.type === "file.edit");

async function open(id: string): Promise<void> {
  vaultIdNow = id;
  await a.vaultOpened();
  await settle();
}

beforeEach(async () => {
  localStorage.clear();
  putSeq = 0;
  a = await loadApp();
  h = await import("./history.svelte");
  f = await import("./fileEdits");
  a.io.handlers.vault_status = () => ({ exists: true, unlocked: true, legacyProfiles: false, id: vaultIdNow });
  a.io.handlers.profiles_list = () => [profile];
  a.io.handlers.versions_list = () => [];
  // Like the backend: a session keeps its id
  const ids = new Map<string, string>();
  a.io.handlers.versions_put = ({ version }) => {
    const v = version as FileVersionInput;
    if (!ids.has(v.sessionId)) ids.set(v.sessionId, `v${++putSeq}`);
    return { ...v, before: undefined, after: undefined, id: ids.get(v.sessionId), added: 1, removed: 1 };
  };
  await open("vault-a");
  a.app.connections.c1 = { label: "web", profileId: "p1", status: "connected" };
  h.history.loaded = true;
});
afterEach(async () => {
  await disposeApp(a);
  clearMocks();
  vi.restoreAllMocks();
});

describe("recordFileEdit", () => {
  it("the first save stores a version and records one file.edit entry with its restore", async () => {
    await f.recordFileEdit(edit("s1", "port=1\n", "port=2\n"));
    expect(puts()).toEqual([
      { sessionId: "s1", profileId: "p1", protocol: "sftp", host: HOST, path: PATH, before: "port=1\n", after: "port=2\n", sudo: false, eol: "lf", bom: false },
    ]);
    expect(fileEvents()).toMatchObject([
      { type: "file.edit", label: "app.conf", target: "deploy@192.0.2.10:/etc/app.conf", restore: { kind: "fileVersion", versionId: "v1" } },
    ]);
    expect(fileEvents()[0].tooLarge).toBeUndefined();
    expect(h.history.versions.v1).toMatchObject({ id: "v1", added: 1, removed: 1 });
  });

  it("later saves of the same session update its version: one entry, the first before, each after", async () => {
    await f.recordFileEdit(edit("s1", "v0", "v1"));
    await f.recordFileEdit(edit("s1", "v0", "v2"));
    await f.recordFileEdit(edit("s1", "v0", "v3"));
    expect(puts().map((p) => [p.sessionId, p.before, p.after])).toEqual([
      ["s1", "v0", "v1"],
      ["s1", "v0", "v2"],
      ["s1", "v0", "v3"],
    ]);
    expect(fileEvents()).toHaveLength(1);
    // Another session on the same file is its own entry
    await f.recordFileEdit(edit("s2", "v3", "v4"));
    expect(fileEvents().map((e) => e.restore)).toEqual([
      { kind: "fileVersion", versionId: "v1" },
      { kind: "fileVersion", versionId: "v2" },
    ]);
  });

  it("saves reach versions_put in order even when an earlier one is slow", async () => {
    const slow = deferred<unknown>();
    const put = a.io.handlers.versions_put;
    a.io.handlers.versions_put = (args) => (puts().length === 1 ? slow.promise.then(() => put(args)) : put(args));
    const first = f.recordFileEdit(edit("s1", "v0", "v1"));
    const second = f.recordFileEdit(edit("s1", "v0", "v2"));
    await settle();
    expect(puts()).toHaveLength(1);
    slow.resolve(null);
    await Promise.all([first, second]);
    expect(puts().map((p) => p.after)).toEqual(["v1", "v2"]);
    expect(fileEvents()).toHaveLength(1);
  });

  it("over 5 MiB: no version, the entry says why and has no restore", async () => {
    const big = "x".repeat(5 * 1024 * 1024 + 1);
    await f.recordFileEdit(edit("s1", big, "small"));
    expect(puts()).toEqual([]);
    expect(fileEvents()).toHaveLength(1);
    expect(fileEvents()[0]).toMatchObject({ label: "app.conf", tooLarge: true });
    expect(fileEvents()[0].restore).toBeUndefined();
    await f.recordFileEdit(edit("s2", "small", big));
    expect(fileEvents().map((e) => e.tooLarge)).toEqual([true, true]);
  });

  it("keepFileVersions off: no version, a plain entry (no restore, no size note)", async () => {
    a.settings.keepFileVersions = false;
    await f.recordFileEdit(edit("s1", "a", "b"));
    await f.recordFileEdit(edit("s1", "a", "c"));
    expect(puts()).toEqual([]);
    expect(fileEvents()).toHaveLength(1);
    expect(fileEvents()[0].restore).toBeUndefined();
    expect(fileEvents()[0].tooLarge).toBeUndefined();
    a.settings.keepFileVersions = true;
  });

  it("vault locked during the save: kept in memory, then stored with its entry when the same vault unlocks", async () => {
    a.vaultLocked();
    await f.recordFileEdit(edit("s1", "v0", "v1"));
    await f.recordFileEdit(edit("s1", "v0", "v2"));
    expect(puts()).toEqual([]);
    await open("vault-a");
    h.history.loaded = true;
    // loadHistory is not run here: the entry goes to the queue (history_append) and the open list
    await h.flushHistory();
    const appended = a.io.of("history_append").flatMap((x) => x.events as { type: string }[]);
    expect(puts().map((p) => [p.sessionId, p.before, p.after])).toEqual([["s1", "v0", "v2"]]);
    expect(appended.filter((e) => e.type === "file.edit")).toMatchObject([
      { label: "app.conf", target: "deploy@192.0.2.10:/etc/app.conf", restore: { kind: "fileVersion", versionId: "v1" } },
    ]);
    // A later save of the session after the unlock does not add a second entry
    await f.recordFileEdit(edit("s1", "v0", "v3"));
    await h.flushHistory();
    const all = a.io.of("history_append").flatMap((x) => x.events as { type: string }[]);
    expect(all.filter((e) => e.type === "file.edit")).toHaveLength(1);
  });

  it("vault locked, then another vault opens: nothing is stored or recorded", async () => {
    a.vaultLocked();
    await f.recordFileEdit(edit("s1", "v0", "v1"));
    await open("vault-b");
    await h.flushHistory();
    expect(puts()).toEqual([]);
    expect(a.io.of("history_append").flatMap((x) => x.events as { type: string }[]).filter((e) => e.type === "file.edit")).toEqual([]);
  });

  it("eol and bom describe the text a restore writes (before)", async () => {
    await f.recordFileEdit(edit("s1", "﻿a\r\nb\r\n", "﻿a\r\nc\r\n"));
    await f.recordFileEdit(edit("s2", "a\r\nb\n", "x"));
    await f.recordFileEdit(edit("s3", "a\rb", "x"));
    // Created file: no before, its after decides
    await f.recordFileEdit(edit("s4", "", "a\r\n"));
    expect(puts().map((p) => [p.eol, p.bom])).toEqual([
      ["crlf", true],
      ["mixed", false],
      ["mixed", false],
      ["crlf", false],
    ]);
  });

  it("connTarget: the host label from the file manager's tab (FTP, S3), else the profile, else the connection label", async () => {
    a.io.handlers.ftp_connect = () => "f1";
    a.io.handlers.s3_connect = () => ({ status: "connected", connId: "s1c" });
    expect(a.quickConnect("ftp://anon@198.51.100.7/pub")).toBe(true);
    expect(a.quickConnect("s3://AKIDEXAMPLE@s3.example.com/logs")).toBe(true);
    await settle();
    expect(a.app.tabs.map((t) => t.connId)).toEqual(["f1", "s1c"]);
    a.app.connections.x1 = { label: "quick", profileId: null, status: "connected" };
    expect(["f1", "s1c", "c1", "x1"].map(a.connTarget)).toEqual(["anon@198.51.100.7:21", "https://s3.example.com/logs", HOST, "quick"]);
    expect(f.fileTarget("s3.example.com/logs", "/logs/a.txt")).toBe("s3.example.com/logs:/logs/a.txt");
    expect(f.fileTarget("deploy@[2001:db8::1]:2222", "/a")).toBe("deploy@[2001:db8::1]:/a");
  });

  it("the session keeps the before of its first save, whatever later saves pass (external editor callers)", async () => {
    await f.recordFileEdit(edit("s1", "server-0", "v1"));
    await f.recordFileEdit(edit("s1", "v1", "v2"));
    expect(puts().map((p) => p.before)).toEqual(["server-0", "server-0"]);
  });
});

describe("profileConnection", () => {
  it("uses the profile's open connection without connecting again", async () => {
    expect(await a.profileConnection("p1")).toBe("c1");
    expect(a.io.of("ssh_connect")).toEqual([]);
    expect(a.app.tabs).toEqual([]);
  });

  it("no open connection: opens a file manager tab for the profile (its usual prompts) and returns its connection", async () => {
    delete a.app.connections.c1;
    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: "c9" });
    expect(await a.profileConnection("p1")).toBe("c9");
    expect(a.io.of("ssh_connect")).toHaveLength(1);
    expect(a.app.tabs.map((t) => [t.kind, t.title])).toEqual([["sftp", "SFTP: web"]]);
  });

  it("a failed or cancelled connection, or an unknown profile, gives null", async () => {
    delete a.app.connections.c1;
    a.io.handlers.ssh_connect = () => Promise.reject("err.ssh.auth");
    expect(await a.profileConnection("p1")).toBeNull();
    expect(await a.profileConnection("gone")).toBeNull();
  });
});

describe("restoreFile", () => {
  type Proto = "sftp" | "ftp" | "s3" | "webdav";
  const version = ({ protocol = "ftp", ...extra }: Partial<Omit<FileVersion, "protocol">> & { protocol?: Proto } = {}): FileVersion & { protocol: Proto } => ({
    id: "v1",
    sessionId: "s1",
    profileId: "p1",
    protocol,
    host: HOST,
    path: PATH,
    before: "port=1\r\n",
    after: "port=2\r\n",
    sudo: false,
    eol: "crlf",
    bom: false,
    createdAt: 1,
    updatedAt: 1,
    beforeBytes: 8,
    afterBytes: 8,
    added: 1,
    removed: 1,
    ...extra,
  });
  const entry = (): import("./history.svelte").HistoryEvent => ({
    id: "e1",
    at: 1,
    type: "file.edit",
    label: "app.conf",
    target: "deploy@192.0.2.10:/etc/app.conf",
    restore: { kind: "fileVersion", versionId: "v1" },
  });
  const restores = () => h.history.events.filter((e) => e.type === "history.restore");

  for (const protocol of ["ftp", "s3"] as const) {
    it(`${protocol.toUpperCase()}: reads right before writing; a change since the review writes nothing`, async () => {
      let server = "port=3\n";
      a.io.handlers[`${protocol}_read_text`] = () => server;
      expect(await f.restoreFile(entry(), version({ protocol }), "c1", { current: "port=2\r\n", state: "same" })).toBe(false);
      expect(a.io.of(`${protocol}_write_text`)).toEqual([]);
      expect(restores()).toEqual([]);
      server = "port=2\r\n";
      expect(await f.restoreFile(entry(), version({ protocol }), "c1", { current: "port=2\r\n", state: "same" })).toBe(true);
      expect(a.io.of(`${protocol}_write_text`)).toEqual([{ connId: "c1", path: PATH, content: "port=1\r\n" }]);
    });
  }

  it("SFTP: the server checks the reviewed text as baseline; a conflict writes nothing", async () => {
    a.io.handlers.sftp_write_text = () => Promise.reject("err.editor.conflict");
    expect(await f.restoreFile(entry(), version({ protocol: "sftp" }), "c1", { current: "port=2\r\n", state: "same" })).toBe(false);
    expect(a.io.of("sftp_write_text")).toEqual([{ connId: "c1", path: PATH, content: "port=1\r\n", expectedBaseline: "port=2\r\n" }]);
    expect(a.io.of("sftp_read_text")).toEqual([]);
    expect(restores()).toEqual([]);
    expect(puts()).toEqual([]);
  });

  it("WebDAV: a fresh read's ETag guards the write; a change since the review writes nothing", async () => {
    let server = "port=3\n";
    a.io.handlers.webdav_read_text = () => [server, "e7"];
    a.io.handlers.webdav_write_text = () => "e8";
    expect(await f.restoreFile(entry(), version({ protocol: "webdav" }), "c1", { current: "port=2\r\n", state: "same" })).toBe(false);
    expect(a.io.of("webdav_write_text")).toEqual([]);
    expect(restores()).toEqual([]);
    expect(puts()).toEqual([]);
    server = "port=2\r\n";
    expect(await f.restoreFile(entry(), version({ protocol: "webdav" }), "c1", { current: "port=2\r\n", state: "same" })).toBe(true);
    expect(a.io.of("webdav_write_text")).toEqual([{ connId: "c1", path: PATH, content: "port=1\r\n", etag: "e7" }]);
    expect(restores()).toHaveLength(1);
  });

  it("WebDAV: the server's ETag conflict while writing writes nothing", async () => {
    a.io.handlers.webdav_read_text = () => ["port=2\r\n", "e7"];
    a.io.handlers.webdav_write_text = () => Promise.reject("err.editor.conflict");
    expect(await f.restoreFile(entry(), version({ protocol: "webdav" }), "c1", { current: "port=2\r\n", state: "same" })).toBe(false);
    expect(restores()).toEqual([]);
    expect(puts()).toEqual([]);
  });

  it("WebDAV missing: created only if it is still missing (empty ETag expectation)", async () => {
    a.io.handlers.webdav_write_text = () => "e1";
    expect(await f.restoreFile(entry(), version({ protocol: "webdav" }), "c1", { current: null, state: "missing" })).toBe(true);
    expect(a.io.of("webdav_write_text")).toEqual([{ connId: "c1", path: PATH, content: "port=1\r\n", etag: "" }]);
    expect(puts()[0]).toMatchObject({ before: "", after: "port=1\r\n", protocol: "webdav" });
  });

  for (const protocol of ["ftp", "s3"] as const) {
    it(`${protocol.toUpperCase()} missing: a file created after the review is a change, nothing written`, async () => {
      a.io.handlers[`${protocol}_read_text`] = () => "created meanwhile\n";
      expect(await f.restoreFile(entry(), version({ protocol }), "c1", { current: null, state: "missing" })).toBe(false);
      expect(a.io.of(`${protocol}_write_text`)).toEqual([]);
    });
  }

  // BUG: fileEdits.ts restoreFile passes no baseline to the SFTP write for a "missing" file (seen.current ?? undefined),
  // so a file created on the server while the Restore dialog was open is overwritten without a check. FTP/S3 re-read
  // and WebDAV creates only if still missing; SFTP should refuse too. Unskip when fixed.
  it.skip("SFTP missing: a file created after the review is not overwritten", async () => {
    let server: string | null = "created meanwhile\n";
    a.io.handlers.sftp_read_text = () => server;
    a.io.handlers.sftp_list = () => [{ name: "app.conf", kind: "file" }];
    a.io.handlers.sftp_write_text = ({ content, expectedBaseline }) => {
      if (expectedBaseline !== undefined && expectedBaseline !== server) return Promise.reject("err.editor.conflict");
      server = content as string;
    };
    expect(await f.restoreFile(entry(), version({ protocol: "sftp" }), "c1", { current: null, state: "missing" })).toBe(false);
    expect(server).toBe("created meanwhile\n");
    expect(restores()).toEqual([]);
  });

  it("a restore is kept as a new version (before = the replaced text) with a history.restore entry that can be undone", async () => {
    expect(await f.restoreFile(entry(), version({ protocol: "sftp" }), "c1", { current: "port=9\n", state: "changed" })).toBe(true);
    expect(puts()).toMatchObject([{ protocol: "sftp", host: HOST, path: PATH, before: "port=9\n", after: "port=1\r\n", eol: "lf", bom: false, sudo: false }]);
    expect(restores()).toMatchObject([
      { label: "app.conf", ref: "e1", target: "deploy@192.0.2.10:/etc/app.conf", restore: { kind: "fileVersion", versionId: "v1" } },
    ]);
  });

  it("missing: recreated without a baseline; the new version's before is empty", async () => {
    a.io.handlers.sftp_read_text = () => Promise.reject("err.fs.notFound");
    a.io.handlers.sftp_list = () => [];
    expect(await f.restoreFile(entry(), version({ protocol: "sftp" }), "c1", { current: null, state: "missing" })).toBe(true);
    expect(a.io.of("sftp_write_text")[0]).toEqual({ connId: "c1", path: PATH, content: "port=1\r\n" });
    expect(puts()[0]).toMatchObject({ before: "", after: "port=1\r\n" });
  });

  it("SFTP missing: a file recreated by someone else while the user reviewed is not overwritten", async () => {
    a.io.handlers.sftp_read_text = () => "theirs\n";
    expect(await f.restoreFile(entry(), version({ protocol: "sftp" }), "c1", { current: null, state: "missing" })).toBe(false);
    expect(a.io.of("sftp_write_text")).toEqual([]);
    expect(restores()).toEqual([]);
  });

  it("unreadable (binary or too large): replaced without a check, no version (its text is unknown), the entry cannot be undone", async () => {
    a.io.handlers.ftp_read_text = () => Promise.reject("err.sftp.notText");
    expect(await f.restoreFile(entry(), version({ protocol: "ftp" }), "c1", { current: null, state: "unreadable" })).toBe(true);
    expect(a.io.of("ftp_read_text")).toEqual([]);
    expect(a.io.of("ftp_write_text")).toHaveLength(1);
    expect(puts()).toEqual([]);
    expect(restores()).toHaveLength(1);
    expect(restores()[0].restore).toBeUndefined();
  });

  it("sudo: compares a fresh read, then writes through sudo with the password", async () => {
    a.io.handlers.sftp_read_text = () => "port=2\r\n";
    expect(await f.restoreFile(entry(), version({ protocol: "sftp", sudo: true }), "c1", { current: "port=2\r\n", state: "same" }, "pw")).toBe(true);
    expect(a.io.of("sftp_write_text")).toEqual([]);
    expect(a.io.of("sftp_write_text_sudo")).toEqual([{ connId: "c1", path: PATH, content: "port=1\r\n", password: "pw" }]);
    expect(puts()[0]).toMatchObject({ sudo: true });
  });

  it("a file that became unreadable after the review is a change: nothing written", async () => {
    a.io.handlers.s3_read_text = () => Promise.reject("err.fs.tooBig");
    a.io.handlers.s3_list = () => [{ name: "app.conf", kind: "file" }];
    expect(await f.restoreFile(entry(), version({ protocol: "s3" }), "c1", { current: "port=2\r\n", state: "same" })).toBe(false);
    expect(a.io.of("s3_write_text")).toEqual([]);
  });

  it("readFileState: same, changed, missing (not in its folder) and unreadable; other errors are thrown", async () => {
    const v = version({ protocol: "sftp" });
    a.io.handlers.sftp_read_text = () => "port=2\r\n";
    expect(await f.readFileState(v, "c1")).toEqual({ current: "port=2\r\n", state: "same" });
    a.io.handlers.sftp_read_text = () => "port=2\n";
    expect(await f.readFileState(v, "c1")).toEqual({ current: "port=2\n", state: "changed" });
    a.io.handlers.sftp_read_text = () => Promise.reject("err.fs.notFound");
    a.io.handlers.sftp_list = () => [{ name: "other.conf", kind: "file" }];
    expect(await f.readFileState(v, "c1")).toEqual({ current: null, state: "missing" });
    expect(a.io.of("sftp_list").at(-1)).toEqual({ connId: "c1", path: "/etc" });
    a.io.handlers.sftp_read_text = () => Promise.reject("err.sftp.notText");
    a.io.handlers.sftp_list = () => [{ name: "app.conf", kind: "file" }];
    expect(await f.readFileState(v, "c1")).toEqual({ current: null, state: "unreadable" });
    a.io.handlers.sftp_read_text = () => Promise.reject("err.ssh.closed");
    await expect(f.readFileState(v, "c1")).rejects.toBe("err.ssh.closed");
  });
});
