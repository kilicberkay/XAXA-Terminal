import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { ready } from "../../lib/i18n.svelte";
import { ipc } from "../../lib/test-utils";
import { toasts } from "../../lib/toast.svelte";
import {
  canChmod,
  canCompress,
  canPause,
  canRemoteFind,
  canServerCopy,
  canSymlink,
  fileCapabilities,
  remoteFs,
} from "./capabilities";

let io: ReturnType<typeof ipc>;
beforeEach(() => {
  io = ipc();
});
afterEach(() => clearMocks());

describe("file protocol capabilities", () => {
  it("reports accurate capabilities for sftp, ftp, s3, and webdav", () => {
    expect(fileCapabilities("sftp")).toEqual({
      canChmod: true,
      canRemoteFind: true,
      canCompress: true,
      canSymlink: true,
      canResume: true,
      canPause: true,
      canServerCopy: true,
      canFolderTransfer: true,
      canExternalEdit: true,
      canReadBytes: true,
      hasOwner: true,
    });
    expect(canChmod("ftp")).toBe(true);
    expect(canRemoteFind("ftp")).toBe(false);
    expect(canCompress("ftp")).toBe(false);
    expect(canSymlink("ftp")).toBe(false);
    expect(fileCapabilities("ftp").canResume).toBe(false);
    expect(canPause("ftp")).toBe(true);
    expect(canServerCopy("ftp")).toBe(false);
    expect(fileCapabilities("ftp").canFolderTransfer).toBe(true);
    // FTP, S3 and WebDAV edit through the built-in editor's text commands
    for (const proto of ["ftp", "s3", "webdav"] as const) expect(fileCapabilities(proto).canExternalEdit).toBe(true);

    for (const proto of ["s3", "webdav"] as const) {
      expect(canChmod(proto)).toBe(false);
      expect(canRemoteFind(proto)).toBe(false);
      expect(canCompress(proto)).toBe(false);
      expect(canSymlink(proto)).toBe(false);
      expect(fileCapabilities(proto).canResume).toBe(false);
      // No ranged resume: a pause flag would be ignored and the transfer would run to completion
      expect(canPause(proto)).toBe(false);
      expect(canServerCopy(proto)).toBe(false);
      // Their transfer commands move single files only
      expect(fileCapabilities(proto).canFolderTransfer).toBe(false);
      expect(fileCapabilities(proto).canReadBytes).toBe(true);
      expect(fileCapabilities(proto).hasOwner).toBe(false);
    }
  });

  it("routes s3 adapter calls to s3_* IPC commands", async () => {
    const fs = remoteFs("s3", "s1");
    io.handlers.s3_home = () => "/";
    io.handlers.s3_list = () => [];
    io.handlers.s3_mkdir = () => undefined;
    io.handlers.s3_delete = () => undefined;
    io.handlers.s3_rename = () => undefined;
    io.handlers.s3_read_text = () => "hello";
    io.handlers.s3_read_bytes = () => "aGVsbG8=";
    io.handlers.s3_write_text = () => undefined;

    await fs.home();
    await fs.list("/bucket");
    await fs.mkdir("/bucket/dir");
    await fs.remove("/bucket/dir", true);
    await fs.rename("/bucket/a", "/bucket/b", false);
    expect(await fs.readText("/bucket/b")).toBe("hello");
    expect(await fs.readBytes!("/bucket/b.png")).toBe("aGVsbG8=");
    await fs.writeText("/bucket/b", "updated");

    expect(io.calls).toEqual([
      { cmd: "s3_home", args: { connId: "s1" } },
      { cmd: "s3_list", args: { connId: "s1", path: "/bucket" } },
      { cmd: "s3_mkdir", args: { connId: "s1", path: "/bucket/dir" } },
      { cmd: "s3_delete", args: { connId: "s1", path: "/bucket/dir", isDir: true } },
      { cmd: "s3_rename", args: { connId: "s1", from: "/bucket/a", to: "/bucket/b", isDir: false } },
      { cmd: "s3_read_text", args: { connId: "s1", path: "/bucket/b" } },
      { cmd: "s3_read_bytes", args: { connId: "s1", path: "/bucket/b.png" } },
      { cmd: "s3_write_text", args: { connId: "s1", path: "/bucket/b", content: "updated" } },
    ]);
  });

  it("compares the content again before a new save when the WebDAV ETag is missing", async () => {
    const fs = remoteFs("webdav", "w1");
    io.handlers.webdav_read_text = () => ["ilk", null];
    io.handlers.webdav_write_text = () => null;
    await fs.readText("/a");
    io.handlers.webdav_read_text = () => ["başka", '"v2"'];
    await expect(fs.writeText("/a", "son", "ilk")).rejects.toBe("err.editor.conflict");
    expect(io.calls.some((call) => call.cmd === "webdav_write_text")).toBe(false);
  });

  it("WebDAV with a weak ETag compares the content again before saving (If-Match would never match it)", async () => {
    const fs = remoteFs("webdav", "w1");
    io.handlers.webdav_read_text = () => ["one", 'W/"v1"'];
    io.handlers.webdav_write_text = () => null;
    await fs.readText("/a");
    io.handlers.webdav_read_text = () => ["other", 'W/"v2"'];
    await expect(fs.writeText("/a", "two", "one")).rejects.toBe("err.editor.conflict");
    expect(io.calls.some((call) => call.cmd === "webdav_write_text")).toBe(false);
    io.handlers.webdav_read_text = () => ["one", 'W/"v1"'];
    await fs.writeText("/a", "two", "one");
    expect(io.calls.at(-1)).toMatchObject({ cmd: "webdav_write_text", args: { content: "two", etag: 'W/"v1"' } });
  });

  it("WebDAV blocks overwriting when creating a new file, also on a path read earlier", async () => {
    const fs = remoteFs("webdav", "w1");
    io.handlers.webdav_read_text = () => ["ilk", '"v1"'];
    io.handlers.webdav_write_text = () => null;
    await fs.readText("/a");
    await fs.writeText("/a", "");
    expect(io.calls.at(-1)?.args).toMatchObject({ etag: "" });
  });

  it("routes webdav adapter calls to webdav_* IPC commands", async () => {
    const fs = remoteFs("webdav", "w1");
    io.handlers.webdav_home = () => "/";
    io.handlers.webdav_list = () => ({ entries: [], etags: {} });
    io.handlers.webdav_mkdir = () => undefined;
    io.handlers.webdav_delete = () => undefined;
    io.handlers.webdav_rename = () => undefined;
    io.handlers.webdav_read_text = () => ["hello", '"v1"'];
    io.handlers.webdav_read_bytes = () => "aGVsbG8=";
    io.handlers.webdav_write_text = () => undefined;

    await fs.home();
    await fs.list("/docs");
    await fs.mkdir("/docs/dir");
    await fs.remove("/docs/dir", true);
    await fs.rename("/docs/a", "/docs/b", false);
    expect(await fs.readText("/docs/b")).toBe("hello");
    expect(await fs.readBytes!("/docs/b.png")).toBe("aGVsbG8=");
    await fs.writeText("/docs/b", "updated", "hello");

    expect(io.calls).toEqual([
      { cmd: "webdav_home", args: { connId: "w1" } },
      { cmd: "webdav_list", args: { connId: "w1", path: "/docs" } },
      { cmd: "webdav_mkdir", args: { connId: "w1", path: "/docs/dir" } },
      { cmd: "webdav_delete", args: { connId: "w1", path: "/docs/dir", isDir: true } },
      { cmd: "webdav_rename", args: { connId: "w1", from: "/docs/a", to: "/docs/b", isDir: false } },
      { cmd: "webdav_read_text", args: { connId: "w1", path: "/docs/b" } },
      { cmd: "webdav_read_bytes", args: { connId: "w1", path: "/docs/b.png" } },
      { cmd: "webdav_write_text", args: { connId: "w1", path: "/docs/b", content: "updated", etag: '"v1"'  } },
    ]);
  });

  it("WebDAV names that cannot be addressed are left out with one notice", async () => {
    await ready;
    toasts.length = 0;
    io.handlers.webdav_list = () => ({ entries: [], etags: {}, skipped: ["a", "b", "c", "d"] });
    await remoteFs("webdav", "w1").list("/");
    expect(toasts.map((x) => x.message)).toEqual(["Skipped invalid name: a, b, c, …"]);
    toasts.length = 0;
    io.handlers.webdav_list = () => ({ entries: [], etags: {} });
    await remoteFs("webdav", "w1").list("/");
    expect(toasts).toHaveLength(0);
  });

  it("WebDAV binary read leaves the last read text ETag untouched", async () => {
    const fs = remoteFs("webdav", "w1");
    io.handlers.webdav_read_text = () => ["hello", '"v1"'];
    io.handlers.webdav_read_bytes = () => "aGVsbG8=";
    io.handlers.webdav_write_text = () => '"v2"';
    await fs.readText("/docs/b");
    await fs.readBytes!("/docs/b.png");
    await fs.writeText("/docs/b", "updated", "hello");
    expect(io.of("webdav_read_text")).toHaveLength(1);
    expect(io.of("webdav_write_text")).toEqual([{ connId: "w1", path: "/docs/b", content: "updated", etag: '"v1"' }]);
  });
});
