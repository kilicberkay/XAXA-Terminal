// TextEditor saves → file versions and file.edit history entries, per protocol; the pre-write read for FTP, S3, sudo
// and Overwrite (conflict detection, and the fresh read as the version's before).
import { fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FileVersionInput, Profile } from "../../lib/api";
import { app } from "../../lib/app.svelte";
import { recordFileEdit } from "../../lib/fileEdits";
import { history, resetHistory } from "../../lib/history.svelte";
import { settings } from "../../lib/settings.svelte";
import { toasts } from "../../lib/toast.svelte";
import { clearMocks, flush, mockApi, type Handler } from "../test-utils";
import type { FileProtocol } from "./capabilities";
import TextEditor from "./TextEditor.svelte";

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

interface Proto {
  name: string;
  protocol: FileProtocol;
  sudo?: boolean;
  /** Reads the file right before writing (no baseline check in its write) */
  preRead: boolean;
  write: string;
}
const PROTOCOLS: Proto[] = [
  { name: "SFTP", protocol: "sftp", preRead: false, write: "sftp_write_text" },
  { name: "SFTP + sudo", protocol: "sftp", sudo: true, preRead: true, write: "sftp_write_text_sudo" },
  { name: "FTP", protocol: "ftp", preRead: true, write: "ftp_write_text" },
  { name: "S3", protocol: "s3", preRead: true, write: "s3_write_text" },
  { name: "WebDAV", protocol: "webdav", preRead: false, write: "webdav_write_text" },
];

/** A fake server file behind the protocol's commands; text null: missing */
function serverFor(p: Proto, initial: string | null) {
  // A WebDAV server gives every change a new ETag
  let text = initial;
  const file = {
    etag: 1,
    get text() {
      return text;
    },
    set text(v: string | null) {
      text = v;
      file.etag++;
    },
  };
  const read = () => {
    if (file.text === null) throw p.protocol === "sftp" ? "err.fs.notFound" : "550 not found";
    return p.protocol === "webdav" ? [file.text, `e${file.etag}`] : file.text;
  };
  const handlers: Record<string, Handler> = {
    [`${p.protocol}_read_text`]: read,
    [`${p.protocol}_list`]: () => {
      const entries = file.text === null ? [] : [{ name: "app.conf", kind: "file" }];
      return p.protocol === "webdav" ? { entries, available: null, used: null, etags: {} } : entries;
    },
  };
  if (p.protocol === "sftp" && p.sudo) {
    handlers.sftp_write_text = () => {
      throw "err.fs.denied";
    };
    handlers.sftp_write_text_sudo = ({ content }) => void (file.text = content as string);
  } else if (p.protocol === "sftp") {
    handlers.sftp_write_text = ({ content, expectedBaseline }) => {
      if (expectedBaseline !== undefined && expectedBaseline !== file.text) throw "err.editor.conflict";
      file.text = content as string;
    };
  } else if (p.protocol === "webdav") {
    handlers.webdav_write_text = ({ content, etag }) => {
      if (etag !== undefined && etag !== `e${file.etag}`) throw "err.editor.conflict";
      file.text = content as string;
      return `e${file.etag}`;
    };
  } else handlers[p.write] = ({ content }) => void (file.text = content as string);
  return { file, handlers };
}

let putSeq = 0;
async function setup(p: Proto, initial: string | null = "a=1\n", extra: Record<string, Handler> = {}) {
  const server = serverFor(p, initial);
  const ids = new Map<string, string>();
  const handlers: Record<string, Handler> = {
    ...server.handlers,
    versions_put: ({ version }) => {
      const v = version as FileVersionInput;
      if (!ids.has(v.sessionId)) ids.set(v.sessionId, `v${++putSeq}`);
      return { ...v, id: ids.get(v.sessionId), added: 1, removed: 1 };
    },
    ...extra,
  };
  const ipc = { ...mockApi(handlers), handlers };
  const r = render(TextEditor, { open: true, connId: "c1", protocol: p.protocol, path: PATH });
  await flush();
  return { ...r, ipc, server: server.file };
}

const area = () => screen.getByLabelText("File contents") as HTMLTextAreaElement;
const conflictShown = () => !!screen.queryByText(/changed on the server/);
const puts = (ipc: { argsOf: (c: string) => Record<string, unknown>[] }) => ipc.argsOf("versions_put").map((x) => x.version as FileVersionInput);
const fileEvents = () => history.events.filter((e) => e.type === "file.edit");
const reads = (ipc: { argsOf: (c: string) => unknown[] }, p: Proto) => ipc.argsOf(`${p.protocol}_read_text`).length;

async function editTo(v: string) {
  await fireEvent.input(area(), { target: { value: v } });
}
async function click(name: string) {
  await fireEvent.click(screen.getByRole("button", { name }));
  await flush();
}
/** Save (and the sudo prompt's Save with sudo); between: what happens while the prompt is open */
async function save(p: Proto, between?: () => void) {
  await click("Save");
  if (!p.sudo) return;
  between?.();
  await click("Save with sudo");
}

beforeEach(() => {
  putSeq = 0;
  app.vault = "unlocked";
  app.profiles = [profile];
  app.connections.c1 = { label: "web", profileId: "p1", status: "connected" };
  settings.keepFileVersions = true;
  resetHistory();
  history.loaded = true;
});
afterEach(() => {
  clearMocks();
  toasts.splice(0);
  delete app.connections.c1;
  app.profiles = [];
  resetHistory();
});

describe.each(PROTOCOLS)("$name", (p) => {
  const version = (before: string, after: string) => ({
    profileId: "p1",
    protocol: p.protocol,
    host: HOST,
    path: PATH,
    before,
    after,
    sudo: !!p.sudo,
    eol: "lf",
    bom: false,
  });

  it("a save keeps a version (before = server text) and records one file.edit entry", async () => {
    const { ipc, server } = await setup(p);
    await editTo("a=2\n");
    await save(p);
    expect(server.text).toBe("a=2\n");
    expect(puts(ipc)).toEqual([{ sessionId: expect.any(String), ...version("a=1\n", "a=2\n") }]);
    expect(fileEvents()).toMatchObject([
      { label: "app.conf", target: "deploy@192.0.2.10:/etc/app.conf", restore: { kind: "fileVersion", versionId: "v1" } },
    ]);
    // FTP, S3 and sudo read the file right before writing; SFTP and WebDAV check while writing
    expect(reads(ipc, p)).toBe(p.preRead ? 2 : 1);
  });

  it("several saves in one session: one version (first before, last after), one history entry", async () => {
    const { ipc, server } = await setup(p);
    await editTo("a=2\n");
    await save(p);
    await editTo("a=3\n");
    await save(p);
    expect(server.text).toBe("a=3\n");
    const all = puts(ipc);
    expect(all.map((v) => [v.before, v.after])).toEqual([
      ["a=1\n", "a=2\n"],
      ["a=1\n", "a=3\n"],
    ]);
    expect(new Set(all.map((v) => v.sessionId)).size).toBe(1);
    expect(fileEvents()).toHaveLength(1);
  });

  it("reopening the editor is a new session: a second entry", async () => {
    const { ipc, rerender } = await setup(p);
    await editTo("a=2\n");
    await save(p);
    await rerender({ open: false });
    await rerender({ open: true });
    await flush();
    await editTo("a=3\n");
    await save(p);
    expect(puts(ipc).map((v) => v.before)).toEqual(["a=1\n", "a=2\n"]);
    expect(new Set(puts(ipc).map((v) => v.sessionId)).size).toBe(2);
    expect(fileEvents().map((e) => e.restore)).toEqual([
      { kind: "fileVersion", versionId: "v1" },
      { kind: "fileVersion", versionId: "v2" },
    ]);
  });

  it("a change on the server since loading shows the conflict banner; nothing is written or recorded", async () => {
    const { ipc, server } = await setup(p);
    await editTo("a=2\n");
    // sudo: the change lands while the password prompt is open
    if (!p.sudo) server.text = "a=9\n";
    await save(p, () => (server.text = "a=9\n"));
    expect(conflictShown()).toBe(true);
    expect(server.text).toBe("a=9\n");
    expect(puts(ipc)).toEqual([]);
    expect(fileEvents()).toEqual([]);
    expect(toasts.map((t) => t.message)).not.toContain("Saved");
  });

  it("Overwrite after a conflict: written, and the version's before is the freshly read server text", async () => {
    const { ipc, server } = await setup(p);
    await editTo("a=2\n");
    server.text = "a=9\n";
    await save(p);
    expect(conflictShown()).toBe(true);
    await click("Overwrite");
    if (p.sudo) await click("Save with sudo");
    expect(server.text).toBe("a=2\n");
    expect(puts(ipc)).toEqual([{ sessionId: expect.any(String), ...version("a=9\n", "a=2\n") }]);
    expect(fileEvents()).toHaveLength(1);
  });

  it("CRLF + BOM, conflict, then Overwrite: written with CRLF and BOM; the version keeps the fresh raw server text", async () => {
    const { ipc, server } = await setup(p, "﻿a=1\r\nb=1\r\n");
    await editTo("a=2\nb=1\n");
    server.text = "﻿a=9\r\nb=1\r\n";
    await save(p);
    expect(conflictShown()).toBe(true);
    expect(puts(ipc)).toEqual([]);
    await click("Overwrite");
    if (p.sudo) await click("Save with sudo");
    expect(server.text).toBe("﻿a=2\r\nb=1\r\n");
    expect(puts(ipc)).toEqual([
      { sessionId: expect.any(String), ...version("﻿a=9\r\nb=1\r\n", "﻿a=2\r\nb=1\r\n"), eol: "crlf", bom: true },
    ]);
    // A later save in the same session keeps the before of its first save
    await editTo("a=3\nb=1\n");
    await save(p);
    expect(server.text).toBe("﻿a=3\r\nb=1\r\n");
    expect(puts(ipc).map((v) => [v.before, v.after])).toEqual([
      ["﻿a=9\r\nb=1\r\n", "﻿a=2\r\nb=1\r\n"],
      ["﻿a=9\r\nb=1\r\n", "﻿a=3\r\nb=1\r\n"],
    ]);
    expect(fileEvents()).toHaveLength(1);
  });
});

describe("pre-write read edge cases", () => {
  const ftp = PROTOCOLS[2];

  it("FTP: a file deleted on the server is a conflict; Overwrite recreates it with an empty before", async () => {
    const { ipc, server } = await setup(ftp);
    await editTo("a=2\n");
    server.text = null;
    await save(ftp);
    expect(conflictShown()).toBe(true);
    expect(ipc.argsOf("ftp_write_text")).toEqual([]);
    await click("Overwrite");
    expect(server.text).toBe("a=2\n");
    expect(puts(ipc)[0]).toMatchObject({ before: "", after: "a=2\n" });
  });

  it("S3: a file that became binary is a conflict; Overwrite stops with the error (its old text cannot be kept)", async () => {
    const s3 = PROTOCOLS[3];
    const { ipc } = await setup(s3);
    await editTo("a=2\n");
    ipc.handlers.s3_read_text = () => {
      throw "err.sftp.notText";
    };
    await save(s3);
    expect(conflictShown()).toBe(true);
    await click("Overwrite");
    expect(ipc.argsOf("s3_write_text")).toEqual([]);
    expect(puts(ipc)).toEqual([]);
  });

  it("a read error other than a change is reported; nothing is written", async () => {
    const { ipc } = await setup(ftp);
    await editTo("a=2\n");
    ipc.handlers.ftp_read_text = () => {
      throw "err.ftp.notFound";
    };
    ipc.handlers.ftp_list = () => {
      throw "err.ftp.notFound";
    };
    await save(ftp);
    expect(conflictShown()).toBe(false);
    expect(ipc.argsOf("ftp_write_text")).toEqual([]);
    expect(toasts.at(-1)?.kind).toBe("error");
  });

  it("CRLF + BOM: the version keeps the raw server text and the raw written text", async () => {
    const { ipc } = await setup(ftp, "﻿a=1\r\n");
    await editTo("a=2\n");
    await save(ftp);
    expect(puts(ipc)[0]).toMatchObject({ before: "﻿a=1\r\n", after: "﻿a=2\r\n", eol: "crlf", bom: true });
  });

  it("over 5 MiB: saved, no version, the entry notes it", async () => {
    const big = "x".repeat(5 * 1024 * 1024) + "\n";
    const { ipc } = await setup(ftp, big);
    await editTo("small\n");
    await save(ftp);
    expect(puts(ipc)).toEqual([]);
    expect(fileEvents()).toMatchObject([{ label: "app.conf", tooLarge: true }]);
    expect(fileEvents()[0].restore).toBeUndefined();
  });

  it("keepFileVersions off: saved, no version, a plain history entry", async () => {
    settings.keepFileVersions = false;
    const { ipc, server } = await setup(ftp);
    await editTo("a=2\n");
    await save(ftp);
    expect(server.text).toBe("a=2\n");
    expect(puts(ipc)).toEqual([]);
    expect(fileEvents()).toHaveLength(1);
    expect(fileEvents()[0].restore).toBeUndefined();
    expect(fileEvents()[0].tooLarge).toBeUndefined();
  });

  it("a write that finishes after the editor closed still keeps its version", async () => {
    let finish!: () => void;
    const { ipc, rerender } = await setup(ftp, "a=1\n", { ftp_write_text: () => new Promise<void>((r) => (finish = r)) });
    await editTo("a=2\n");
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await flush();
    await rerender({ open: false });
    finish();
    await flush();
    expect(puts(ipc)).toMatchObject([{ before: "a=1\n", after: "a=2\n" }]);
  });

  it("closing the editor ends its session: the server text it saved over is not kept in memory", async () => {
    const { ipc, rerender } = await setup(ftp);
    await editTo("a=2\n");
    await save(ftp);
    const sessionId = puts(ipc)[0].sessionId;
    await rerender({ open: false });
    // A save reported for the ended session starts from its own before, not the one the editor kept
    await recordFileEdit({ sessionId, protocol: "ftp", profileId: "p1", host: HOST, path: PATH, before: "x\n", after: "y\n", sudo: false });
    expect(puts(ipc).at(-1)).toMatchObject({ before: "x\n", after: "y\n" });
  });
});
