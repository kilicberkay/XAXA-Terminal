// External editor saves → file versions and history: what the external-edit events turn into (through fileEdits.ts,
// the same recordFileEdit as the built-in editor: raw server texts, one file.edit entry per session)
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { ExternalEditEvent, FileVersionInput, Profile } from "./api";
import { disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

let a: AppCtx;
let ext: typeof import("./externalEdits.svelte");
let flushHistory: typeof import("./history.svelte").flushHistory;

const PATH = "/etc/app/app.conf";
const ev = async (e: Partial<ExternalEditEvent>) => {
  await a.io.emit("external-edit", {
    editId: "e1",
    connId: "c1",
    remotePath: PATH,
    protocol: "sftp",
    status: "uploaded",
    message: null,
    capture: null,
    tooLarge: false,
    ...e,
  });
  await settle();
};
const up = (before: string, after: string, e: Partial<ExternalEditEvent> = {}) => ev({ capture: { before, after }, ...e });
const puts = () => a.io.of("versions_put").map((x) => x.version as FileVersionInput);
async function historyEvents(): Promise<Record<string, unknown>[]> {
  await flushHistory();
  return a.io.of("history_append").flatMap((x) => x.events as Record<string, unknown>[]);
}

beforeEach(async () => {
  localStorage.clear();
  a = await loadApp();
  a.io.handlers.vault_status = () => ({ exists: true, unlocked: true, legacyProfiles: false, id: "vault-a" });
  a.io.handlers.versions_put = ({ version }) => ({ ...(version as object), id: "v-1", added: 1, removed: 1 });
  a.io.handlers.external_edit_open = () => "e1";
  await a.vaultOpened();
  a.app.profiles.push({ id: "p1", name: "web", host: "192.0.2.10", port: 2222, username: "deploy" } as Profile);
  a.app.connections.c1 = { label: "web", profileId: "p1", status: "connected" };
  ext = await import("./externalEdits.svelte");
  ({ flushHistory } = await import("./history.svelte"));
  await ext.openExternal("c1", PATH);
  await settle();
});
afterEach(async () => {
  await disposeApp(a);
  clearMocks();
  vi.restoreAllMocks();
});

describe("external edit capture", () => {
  it("keeps one version per session: the first before and the latest after", async () => {
    await up("port=1\n", "port=2\n");
    await up("port=2\n", "port=3\n");
    await up("port=3\n", "port=4\n");
    const base = { sessionId: "e1", profileId: "p1", protocol: "sftp", host: "deploy@192.0.2.10:2222", path: PATH, sudo: false, eol: "lf", bom: false };
    expect(puts()).toEqual([
      { ...base, before: "port=1\n", after: "port=2\n" },
      { ...base, before: "port=1\n", after: "port=3\n" },
      { ...base, before: "port=1\n", after: "port=4\n" },
    ]);
    // One history entry for the whole session, restoring its version
    expect(await historyEvents()).toMatchObject([
      { type: "file.edit", label: "app.conf", target: `deploy@192.0.2.10:${PATH}`, restore: { kind: "fileVersion", versionId: "v-1" } },
    ]);
  });

  it("an FTP, WebDAV or S3 save is kept under its own protocol (restore writes through that protocol)", async () => {
    await up("a\n", "b\n", { protocol: "webdav" });
    expect(puts()).toMatchObject([{ protocol: "webdav", before: "a\n", after: "b\n" }]);
  });

  it("an edit opened in another window (events reach every window): its opener keeps the version, not this window", async () => {
    await up("a\n", "b\n", { editId: "other-window" });
    expect(puts()).toEqual([]);
    expect(await historyEvents()).toEqual([]);
  });

  it("a new session after stopping gets its own version and history entry", async () => {
    await up("a\n", "b\n");
    await ev({ status: "closed", capture: undefined });
    a.io.handlers.external_edit_open = () => "e2";
    await ext.openExternal("c1", PATH);
    await up("b\n", "c\n", { editId: "e2" });
    expect(puts().map((p) => [p.sessionId, p.before, p.after])).toEqual([
      ["e1", "a\n", "b\n"],
      ["e2", "b\n", "c\n"],
    ]);
    expect((await historyEvents()).map((e) => e.type)).toEqual(["file.edit", "file.edit"]);
  });

  it("binary saves are neither kept nor recorded", async () => {
    await ev({ capture: null });
    await ev({ capture: null });
    expect(puts()).toEqual([]);
    expect(await historyEvents()).toEqual([]);
  });

  it("oversized saves keep no version; the session's one entry says why and has no restore", async () => {
    await ev({ capture: null, tooLarge: true });
    await ev({ capture: null, tooLarge: true });
    expect(puts()).toEqual([]);
    const events = await historyEvents();
    expect(events).toMatchObject([{ type: "file.edit", label: "app.conf", tooLarge: true }]);
    expect(events[0].restore).toBeUndefined();
  });

  it("a capture over 5 MiB (the backend never sends one; the frontend checks again) is not kept either", async () => {
    const big = "x".repeat(5 * 1024 * 1024 + 1);
    await up("small", big);
    expect(puts()).toEqual([]);
    expect(await historyEvents()).toMatchObject([{ type: "file.edit", tooLarge: true }]);
  });

  it("a session whose first before is oversized never keeps a version", async () => {
    const big = "x".repeat(5 * 1024 * 1024 + 1);
    await up(big, "small");
    await up("small", "smaller");
    // The session keeps the before of its first save: always over the limit
    expect(puts()).toEqual([]);
  });

  it("a malformed capture is ignored", async () => {
    await ev({ capture: { before: 1, after: "x" } as unknown as ExternalEditEvent["capture"] });
    expect(puts()).toEqual([]);
  });

  it("a text save after a binary one starts the version from that save", async () => {
    await ev({ capture: null });
    await up("text 1", "text 2");
    await up("text 2", "text 3");
    expect(puts().map((p) => [p.before, p.after])).toEqual([
      ["text 1", "text 2"],
      ["text 1", "text 3"],
    ]);
  });

  it("keepFileVersions off: no version, the history entry stays", async () => {
    a.settings.keepFileVersions = false;
    await up("a", "b");
    expect(puts()).toEqual([]);
    expect((await historyEvents()).map((e) => e.type)).toEqual(["file.edit"]);
  });

  it("stores the raw server texts (exact line endings and BOM) with the before's eol and bom", async () => {
    await up("\ufeffa\r\nb\r\n", "\ufeffa\r\nc\r\n");
    expect(puts()[0]).toMatchObject({ before: "\ufeffa\r\nb\r\n", after: "\ufeffa\r\nc\r\n", eol: "crlf", bom: true });
    // A later save that changes the line endings: the session's before stays the first one, exactly
    await up("\ufeffa\r\nc\r\n", "a\nc\n");
    expect(puts()[1]).toMatchObject({ before: "\ufeffa\r\nb\r\n", after: "a\nc\n", eol: "crlf", bom: true });
  });

  it("mixed line endings are kept byte for byte", async () => {
    await up("a\r\nb\nc\r\n", "a\r\nB\nc\r\n");
    expect(puts()[0]).toMatchObject({ before: "a\r\nb\nc\r\n", after: "a\r\nB\nc\r\n", eol: "mixed", bom: false });
  });

  it("a quick-connect session uses the connection label as host", async () => {
    a.app.connections.c1 = { label: "root@198.51.100.7:22", profileId: null, status: "connected" };
    await up("a", "b");
    expect(puts()[0]).toMatchObject({ profileId: null, host: "root@198.51.100.7:22" });
  });

  it("an upload event after the edit closed records nothing", async () => {
    await ev({ status: "closed", capture: undefined });
    await up("a", "b");
    expect(puts()).toEqual([]);
    expect(await historyEvents()).toEqual([]);
  });
});
