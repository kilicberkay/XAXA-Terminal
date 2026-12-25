// Restoring a file version from the history panel: connection, every server state, conflicts, undo, local fallbacks
import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// settings.svelte.ts (via app.svelte.ts) needs matchMedia when it loads; jsdom has none
vi.hoisted(() => {
  window.matchMedia ??= ((media: string) => ({
    matches: false,
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

import type { FileVersion, FileVersionInput, Profile } from "../lib/api";
import { app } from "../lib/app.svelte";
import { history, resetHistory, type HistoryEvent } from "../lib/history.svelte";
import { settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import HistoryPanel from "./HistoryPanel.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

const PATH = "/etc/app.conf";
const TARGET = "deploy@192.0.2.10:/etc/app.conf";
const ROW = "Restore: File edited: app.conf";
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

const version = (extra: Partial<FileVersion> = {}): FileVersion => ({
  id: "v1",
  sessionId: "s1",
  profileId: "p1",
  protocol: "sftp",
  host: "deploy@192.0.2.10:22",
  path: PATH,
  before: "port=1\n",
  after: "port=2\n",
  sudo: false,
  eol: "lf",
  bom: false,
  createdAt: 1,
  updatedAt: 1,
  beforeBytes: 7,
  afterBytes: 7,
  added: 3,
  removed: 1,
  ...extra,
});
const meta = (v: FileVersion) => ({ ...v, before: undefined, after: undefined });
const edited = (extra: Partial<HistoryEvent> = {}): HistoryEvent => ({
  id: "e1",
  at: Date.now() - 60_000,
  type: "file.edit",
  label: "app.conf",
  target: TARGET,
  restore: { kind: "fileVersion", versionId: "v1" },
  ...extra,
});

/** Server file (null: missing); versions by id (versions_put adds the restore's) */
async function setup(opts: { v?: FileVersion; server?: string | null; events?: HistoryEvent[]; handlers?: Record<string, Handler> } = {}) {
  const v = opts.v ?? version();
  const file = { text: opts.server === undefined ? v.after : opts.server };
  const versions = new Map<string, FileVersion>([[v.id, v]]);
  const handlers: Record<string, Handler> = {
    history_get: () => opts.events ?? [edited()],
    profile_trash_ids: () => [],
    versions_list: () => [...versions.values()].map(meta),
    versions_get: ({ id }) => versions.get(id as string) ?? Promise.reject("err.versions.notFound"),
    versions_put: ({ version: input }) => {
      const stored = { ...version(), ...(input as FileVersionInput), id: `v${versions.size + 1}`, added: 1, removed: 1 };
      versions.set(stored.id, stored);
      return meta(stored);
    },
    sftp_read_text: () => (file.text === null ? Promise.reject("err.fs.notFound") : file.text),
    sftp_list: () => (file.text === null ? [] : [{ name: "app.conf", kind: "file" }]),
    sftp_write_text: ({ content }) => void (file.text = content as string),
    ...opts.handlers,
  };
  const ipc = mockApi(handlers);
  const r = render(HistoryPanel);
  await flush();
  return { ...r, ipc, file, versions, handlers };
}

const dialog = () => screen.getByRole("dialog", { name: "Restore this change?" });
const confirmBtn = () => within(dialog()).getByRole("button", { name: "Restore" }) as HTMLButtonElement;
async function openRestore(name = ROW) {
  await fireEvent.click(screen.getByRole("button", { name }));
  await flush();
}
async function confirm() {
  await fireEvent.click(confirmBtn());
  await flush();
}
const writes = (ipc: { argsOf: (c: string) => Record<string, unknown>[] }) => ipc.argsOf("sftp_write_text");
const restoreEvents = () => history.events.filter((e) => e.type === "history.restore");

beforeEach(() => {
  // Side-by-side panes are asserted here; the Unified/Wrap default is covered in DiffView.test.
  localStorage.setItem("xaxa.diffMode", "split");
  localStorage.setItem("xaxa.diffWrap", "0");
  toasts.length = 0;
  app.vault = "unlocked";
  app.profiles = [profile];
  app.connections.c1 = { label: "web", profileId: "p1", status: "connected" };
  settings.keepFileVersions = true;
  resetHistory();
});
afterEach(() => {
  clearMocks();
  vi.restoreAllMocks();
  for (const id of Object.keys(app.connections)) delete app.connections[id];
  for (const t of [...app.tabs]) app.tabs.splice(app.tabs.indexOf(t), 1);
  Reflect.deleteProperty(navigator, "clipboard");
});

describe("dialog size", () => {
  it("reserves the comparison's height while the version and the file are read", async () => {
    let answer = (_: unknown): void => {};
    await setup({ handlers: { sftp_read_text: () => new Promise((r) => (answer = r)) } });
    await openRestore();
    const body = () => document.getElementById(dialog().getAttribute("aria-describedby")!)!;
    const reserved = body();
    expect(within(reserved).getByRole("status")).toBeTruthy();
    // jsdom has no layout: the one element around both states holds the height
    expect(reserved.className).toContain("min-h-[min(60vh+7rem,90vh-9rem)]");
    answer("port=2\n");
    await flush();
    within(reserved).getByRole("region", { name: "Current" });
    expect(body()).toBe(reserved);
  });
});

describe("history row", () => {
  it("file.edit: label, user@host:/path target, line stats, under the Files filter", async () => {
    const { container } = await setup();
    expect(screen.getByText("File edited: app.conf")).toBeTruthy();
    expect(screen.getByText(TARGET).getAttribute("dir")).toBe("ltr");
    expect(screen.getByText("+3 −1 lines")).toBeTruthy();
    await fireEvent.change(screen.getByRole("combobox", { name: "Filter by type" }), { target: { value: "files" } });
    expect(screen.getByText("File edited: app.conf")).toBeTruthy();
    await fireEvent.change(screen.getByRole("combobox", { name: "Filter by type" }), { target: { value: "hosts" } });
    expect(screen.queryByText("File edited: app.conf")).toBeNull();
    expectAccessibleNames(container);
  });

  it("a version that changed only line endings or the BOM shows no “+0 −0 lines”", async () => {
    await setup({ v: version({ added: 0, removed: 0 }) });
    expect(screen.getByText("File edited: app.conf")).toBeTruthy();
    expect(screen.queryByText(/lines$/)).toBeNull();
  });

  it("an evicted version: Restore disabled with “Version no longer kept”, no stats", async () => {
    const { ipc } = await setup({ handlers: { versions_list: () => [] } });
    const btn = screen.getByRole("button", { name: ROW }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe("Version no longer kept");
    // Also as text: a disabled button's tooltip is not reachable by keyboard
    expect(screen.getByText("Version no longer kept")).toBeTruthy();
    expect(screen.queryByText("+3 −1 lines")).toBeNull();
    expect(ipc.called("versions_get")).toBe(false);
  });

  it("a file too large for a version: the note, no Restore", async () => {
    await setup({ events: [edited({ restore: undefined, tooLarge: true })] });
    expect(screen.getByText("Version not kept: file too large")).toBeTruthy();
    expect(screen.queryByRole("button", { name: ROW })).toBeNull();
  });

  it("a version list error only costs the restores; the history still shows", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await setup({ handlers: { versions_list: () => Promise.reject("err.fs.read") } });
    expect(screen.getByText("File edited: app.conf")).toBeTruthy();
    expect((screen.getByRole("button", { name: ROW }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("restore states", () => {
  it("unchanged since the edit: diff current → version, Restore writes it against the text read and logs an undoable restore", async () => {
    const { ipc, file } = await setup();
    await openRestore();
    const dlg = dialog();
    expect(dlg.textContent).toContain("The file “app.conf” goes back to how it was before this edit.");
    expect(within(dlg).getByText(TARGET)).toBeTruthy();
    expect(within(dlg).getByRole("region", { name: "Current" }).textContent).toContain("port=2");
    expect(within(dlg).getByRole("region", { name: "After restore" }).textContent).toContain("port=1");
    expect(dlg.textContent).not.toContain("Changed by someone else");
    expect(dlg.textContent).not.toContain("incomplete");
    expect(within(dlg).queryByRole("region", { name: "Version content" })).toBeNull();
    expect(document.activeElement?.textContent).toBe("Cancel");
    expectAccessibleNames(dlg);
    await confirm();
    expect(writes(ipc)).toEqual([{ connId: "c1", path: PATH, content: "port=1\n", expectedBaseline: "port=2\n" }]);
    expect(file.text).toBe("port=1\n");
    expect(screen.queryByRole("dialog", { name: "Restore this change?" })).toBeNull();
    expect(ipc.argsOf("versions_put").map((x) => x.version)).toMatchObject([{ before: "port=2\n", after: "port=1\n", path: PATH, protocol: "sftp" }]);
    expect(restoreEvents()).toMatchObject([{ label: "app.conf", ref: "e1", target: TARGET, restore: { kind: "fileVersion", versionId: "v2" } }]);
    expect(screen.getByText("Restored")).toBeTruthy();
    expect(screen.getByText("Restored: app.conf")).toBeTruthy();
  });

  it("changed by someone else after the edit: the warning, and the diff against what is there now", async () => {
    const { ipc } = await setup({ server: "port=7\n" });
    await openRestore();
    expect(dialog().textContent).toContain("Changed by someone else after your edit; those changes will be undone too.");
    expect(within(dialog()).getByRole("region", { name: "Current" }).textContent).toContain("port=7");
    await confirm();
    expect(writes(ipc)[0]).toMatchObject({ content: "port=1\n", expectedBaseline: "port=7\n" });
  });

  it("missing: “Recreate it?”, a diff against empty, written without a baseline", async () => {
    const { ipc, file } = await setup({ server: null });
    await openRestore();
    expect(dialog().textContent).toContain("File no longer exists. Recreate it?");
    expect(within(dialog()).getByText("Lines added: 1, removed: 0")).toBeTruthy();
    await confirm();
    expect(writes(ipc)).toEqual([{ connId: "c1", path: PATH, content: "port=1\n" }]);
    expect(file.text).toBe("port=1\n");
  });

  it("binary or too large now: no diff, an explicit warning; the restore replaces it and cannot be undone", async () => {
    const { ipc } = await setup({ handlers: { sftp_read_text: () => Promise.reject("err.sftp.notText") } });
    await openRestore();
    expect(dialog().textContent).toContain("The file is now binary or too large to compare. Restoring replaces it entirely.");
    expect(within(dialog()).queryByRole("region", { name: "Current" })).toBeNull();
    await confirm();
    expect(writes(ipc)).toEqual([{ connId: "c1", path: PATH, content: "port=1\n" }]);
    expect(ipc.called("versions_put")).toBe(false);
    expect(restoreEvents()[0].restore).toBeUndefined();
  });

  it("only line endings differ: said so instead of a bare zero; the version's CRLF is written as it was", async () => {
    const v = version({ before: "a\r\nb\r\n", after: "a\nb\nc\n", eol: "crlf" });
    const { ipc } = await setup({ v, server: "a\nb\n" });
    await openRestore();
    expect(within(dialog()).getByText("Only line endings differ")).toBeTruthy();
    await confirm();
    expect(writes(ipc)[0]).toMatchObject({ content: "a\r\nb\r\n" });
  });

  it("CRLF + BOM of the version are kept byte for byte", async () => {
    const v = version({ before: "﻿port=1\r\n", after: "﻿port=2\r\n", eol: "crlf", bom: true });
    const { ipc } = await setup({ v });
    await openRestore();
    expect(dialog().textContent).not.toContain("Changed by someone else");
    await confirm();
    expect(writes(ipc)[0]).toMatchObject({ content: "﻿port=1\r\n", expectedBaseline: "﻿port=2\r\n" });
  });

  it("FTP: the in-place note; the file is read again right before writing", async () => {
    const v = version({ protocol: "ftp" });
    let server = v.after;
    const { ipc } = await setup({
      v,
      handlers: { ftp_read_text: () => server, ftp_list: () => [], ftp_write_text: ({ content }) => void (server = content as string) },
    });
    await openRestore();
    expect(dialog().textContent).toContain("If the connection drops, the file may be left incomplete.");
    await confirm();
    expect(ipc.argsOf("ftp_read_text")).toHaveLength(2);
    expect(ipc.argsOf("ftp_write_text")).toEqual([{ connId: "c1", path: PATH, content: "port=1\n" }]);
  });

  it("sudo: the in-place note and a password field; a wrong password keeps the dialog open with the error", async () => {
    let tries = 0;
    const { ipc } = await setup({
      v: version({ sudo: true }),
      handlers: { sftp_write_text_sudo: () => (++tries === 1 ? Promise.reject("err.sftp.sudoAuth") : null) },
    });
    await openRestore();
    expect(dialog().textContent).toContain("If the connection drops, the file may be left incomplete.");
    await fireEvent.input(within(dialog()).getByLabelText("sudo password (if needed)"), { target: { value: "hunter2" } });
    await confirm();
    expect(within(dialog()).getByRole("alert")).toBeTruthy();
    expect(restoreEvents()).toEqual([]);
    await confirm();
    expect(ipc.argsOf("sftp_write_text_sudo")).toEqual([
      { connId: "c1", path: PATH, content: "port=1\n", password: "hunter2" },
      { connId: "c1", path: PATH, content: "port=1\n", password: "hunter2" },
    ]);
    expect(writes(ipc)).toEqual([]);
    expect(restoreEvents()).toHaveLength(1);
  });
});

describe("restore flow", () => {
  it("a conflict while writing refreshes the comparison and asks again; the second confirm writes against the new text", async () => {
    let first = true;
    const { ipc, file } = await setup({
      handlers: {
        sftp_write_text: ({ content, expectedBaseline }) => {
          if (first) {
            first = false;
            file.text = "port=8\n";
            return Promise.reject("err.editor.conflict");
          }
          if (expectedBaseline !== file.text) return Promise.reject("err.editor.conflict");
          file.text = content as string;
        },
      },
    });
    await openRestore();
    await confirm();
    expect(dialog().textContent).toContain("The file changed while you were reviewing.");
    expect(dialog().textContent).toContain("Changed by someone else");
    expect(within(dialog()).getByRole("region", { name: "Current" }).textContent).toContain("port=8");
    expect(restoreEvents()).toEqual([]);
    await confirm();
    expect(writes(ipc).map((w) => w.expectedBaseline)).toEqual(["port=2\n", "port=8\n"]);
    expect(file.text).toBe("port=1\n");
    expect(restoreEvents()).toHaveLength(1);
  });

  it("a restore that ends after its dialog was closed leaves the next restore's dialog open", async () => {
    let written!: () => void;
    const { ipc } = await setup({ handlers: { sftp_write_text: () => new Promise<void>((r) => (written = r)) } });
    await openRestore();
    await confirm();
    await fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }));
    await flush();
    await openRestore();
    written();
    await flush();
    expect(writes(ipc)).toHaveLength(1);
    expect(dialog()).toBeTruthy();
    expect(confirmBtn().disabled).toBe(false);
  });

  it("Cancel and Escape write nothing", async () => {
    const { ipc } = await setup();
    await openRestore();
    await fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }));
    await openRestore();
    await fireEvent.keyDown(document, { key: "Escape" });
    await flush();
    expect(screen.queryByRole("dialog", { name: "Restore this change?" })).toBeNull();
    expect(writes(ipc)).toEqual([]);
    expect(restoreEvents()).toEqual([]);
  });

  it("a double click on Restore writes once", async () => {
    const { ipc } = await setup();
    await openRestore();
    confirmBtn().click();
    confirmBtn().click();
    await flush();
    expect(writes(ipc)).toHaveLength(1);
    expect(restoreEvents()).toHaveLength(1);
  });

  it("restore, then undo the restore from its own entry", async () => {
    const { ipc, file } = await setup({ server: "port=5\n" });
    await openRestore();
    await confirm();
    expect(file.text).toBe("port=1\n");
    await openRestore("Restore: Restored: app.conf");
    expect(within(dialog()).getByRole("region", { name: "After restore" }).textContent).toContain("port=5");
    await confirm();
    expect(file.text).toBe("port=5\n");
    expect(writes(ipc).map((w) => w.content)).toEqual(["port=1\n", "port=5\n"]);
    expect(restoreEvents().map((e) => e.ref)).toEqual(["e1", restoreEvents()[0].id]);
  });

  it("the open connection was closed: connects with the saved profile, then compares", async () => {
    delete app.connections.c1;
    const { ipc } = await setup({ handlers: { ssh_connect: () => ({ status: "connected", connId: "c9" }) } });
    await openRestore();
    expect(ipc.argsOf("ssh_connect")).toHaveLength(1);
    expect(ipc.argsOf("sftp_read_text")).toEqual([{ connId: "c9", path: PATH }]);
    await confirm();
    expect(writes(ipc)[0]).toMatchObject({ connId: "c9", content: "port=1\n" });
  });

  it("connecting fails: Restore disabled, copying and saving locally still work", async () => {
    delete app.connections.c1;
    const { ipc } = await setup({ handlers: { ssh_connect: () => Promise.reject("err.ssh.auth") } });
    await openRestore();
    expect(dialog().textContent).toContain("Couldn't connect to the server.");
    expect(within(dialog()).getByRole("region", { name: "Version content" }).textContent).toBe("port=1\n");
    expect(confirmBtn().disabled).toBe(true);
    expect(within(dialog()).getByRole("button", { name: "Copy content" })).toBeTruthy();
    expect(writes(ipc)).toEqual([]);
  });

  it("profile deleted: Restore disabled; “Copy content” and “Save as local file…” keep the exact text", async () => {
    app.profiles = [];
    const v = version({ before: "﻿port=1\r\n" });
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { ipc } = await setup({ v, handlers: { "plugin:dialog|save": () => "/home/user/app.conf" } });
    await openRestore();
    expect(dialog().textContent).toContain("The saved session for this file no longer exists");
    expect(confirmBtn().disabled).toBe(true);
    expect(ipc.called("sftp_read_text")).toBe(false);
    const preview = within(dialog()).getByRole("region", { name: "Version content" });
    expect(preview.textContent).toBe("﻿port=1\r\n");
    expect(preview.getAttribute("dir")).toBe("auto");
    expect(preview.tabIndex).toBe(0);
    expectAccessibleNames(dialog());
    await fireEvent.click(within(dialog()).getByRole("button", { name: "Copy content" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("﻿port=1\r\n");
    await fireEvent.click(within(dialog()).getByRole("button", { name: "Save as local file…" }));
    await flush();
    expect(ipc.argsOf("fs_write_text")).toEqual([{ path: "/home/user/app.conf", content: "﻿port=1\r\n" }]);
    expect(toasts.map((t) => t.message)).toEqual(["Content copied", "Version saved as a local file"]);
    expect(writes(ipc)).toEqual([]);
  });

  it("the profile now points to another server: blocked before reading or writing; the content is shown and can be copied", async () => {
    app.profiles = [{ ...profile, host: "198.51.100.20" }];
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { ipc } = await setup();
    await openRestore();
    expect(within(dialog()).getByRole("alert").textContent).toBe(
      "This session now points to a different server (deploy@198.51.100.20:22). Restore was blocked to avoid writing to the wrong server. You can still save this version as a local file or copy it.",
    );
    expect(confirmBtn().disabled).toBe(true);
    expect(ipc.called("sftp_read_text")).toBe(false);
    expect(within(dialog()).getByRole("region", { name: "Version content" }).textContent).toBe("port=1\n");
    await fireEvent.click(within(dialog()).getByRole("button", { name: "Copy content" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("port=1\n");
    expect(writes(ipc)).toEqual([]);
  });

  it("another user or port counts as another server; the connection's own tab decides over the profile", async () => {
    const req = { ...profile, profileId: "p1", secret: null, saveSecret: false, username: "root" };
    const base = { shell: null, connecting: false, panes: [], layout: { cols: 1, rows: 1 }, focusedPane: "", sidePanel: true, follow: true };
    app.tabs.push({ ...base, id: "t1", kind: "sftp", title: "SFTP: web", connId: "c1", req, offerSave: false, reconnect: null });
    const { ipc } = await setup();
    await openRestore();
    expect(dialog().textContent).toContain("different server (root@192.0.2.10:22)");
    expect(confirmBtn().disabled).toBe(true);
    expect(ipc.called("sftp_read_text")).toBe(false);
  });

  it("a quick-connect version (no profile) cannot be restored on the server either", async () => {
    await setup({ v: version({ profileId: null }) });
    await openRestore();
    expect(dialog().textContent).toContain("The saved session for this file no longer exists");
    expect(confirmBtn().disabled).toBe(true);
  });

  it("evicted between listing and opening: the error, nothing to copy or save", async () => {
    await setup({ handlers: { versions_get: () => Promise.reject("err.versions.notFound") } });
    await openRestore();
    expect(within(dialog()).getByRole("alert")).toBeTruthy();
    expect(within(dialog()).queryByRole("button", { name: "Copy content" })).toBeNull();
    expect(confirmBtn().disabled).toBe(true);
  });

  it("reading the current file fails: the error; copying still works", async () => {
    await setup({ handlers: { sftp_read_text: () => Promise.reject("err.ssh.closed"), sftp_list: () => Promise.reject("err.ssh.closed") } });
    await openRestore();
    expect(dialog().textContent).toContain("Couldn't read the current file:");
    expect(confirmBtn().disabled).toBe(true);
    expect(within(dialog()).getByRole("button", { name: "Copy content" })).toBeTruthy();
  });
});
