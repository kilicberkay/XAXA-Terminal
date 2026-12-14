// Double-click / Enter on a file: the remoteOpenWith setting × protocol × file kind, the "Open with" dialog and the
// one-time notice for protocols without external editing
import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileEntry } from "../../lib/api";
import { settings, type RemoteOpenWith } from "../../lib/settings.svelte";
import { toasts } from "../../lib/toast.svelte";
import { clearMocks, flush, mockApi, type Handler } from "../test-utils";
import FilePane from "./FilePane.svelte";
import type { FileProtocol } from "./capabilities";

vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});
globalThis.ResizeObserver = class {
  constructor(private cb: ResizeObserverCallback) {}
  observe(el: Element) {
    Object.defineProperty(el, "clientWidth", { configurable: true, get: () => 800 });
    this.cb([], this as unknown as ResizeObserver);
  }
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const DIR = "/srv/app";
const file = (name: string, size = 10): FileEntry => ({ name, path: `${DIR}/${name}`, kind: "file", size, mtime: 1, perms: 0o644 });
const FILES = [file("app.conf"), file("logo.png"), file("data.bin"), file("huge.log", 6 * 1024 * 1024)];
/** What reading each file as text gives */
const read = (path: unknown): string => {
  if (path === `${DIR}/data.bin`) throw "err.sftp.notText";
  if (path === `${DIR}/huge.log`) throw "err.sftp.tooBig";
  return "port=1\n";
};

/** Each protocol's listing and read commands */
function handlers(protocol: FileProtocol): Record<string, Handler> {
  const list = () => structuredClone(FILES);
  switch (protocol) {
    case "ftp":
      return { ftp_home: () => DIR, ftp_list: list, ftp_read_text: (a) => read(a.path), ftp_read_bytes: () => "iVBORw0KGgo=" };
    case "s3":
      return { s3_home: () => DIR, s3_list: list, s3_read_text: (a) => read(a.path) };
    case "webdav":
      return {
        webdav_home: () => DIR,
        webdav_list: () => ({ entries: list(), available: null, used: null, etags: {} }),
        webdav_read_text: (a) => [read(a.path), null],
      };
    default:
      return { sftp_home: () => DIR, sftp_list: list, sftp_read_text: (a) => read(a.path), sftp_read_bytes: () => "iVBORw0KGgo=" };
  }
}

const readCmd = (p: FileProtocol) => `${p}_read_text`;
const NAMES: Record<FileProtocol, string> = { sftp: "SFTP", ftp: "FTP", s3: "S3", webdav: "WebDAV" };
const unavailable = (p: FileProtocol) => `External editing isn't available for ${NAMES[p]} yet; opened in the built-in editor.`;

let connSeq = 0;
/** A fresh connection id per render: the unavailable notice is once per connection */
async function pane(protocol: FileProtocol, extra: Record<string, Handler> = {}) {
  const connId = `c${++connSeq}`;
  const ipc = mockApi({ external_edit_open: () => `e${connSeq}`, ...handlers(protocol), ...extra });
  render(FilePane, { side: "remote", connId, protocol });
  await flush();
  return { ipc, connId };
}

const grid = () => screen.getByRole("grid");
const row = (name: string) =>
  within(grid())
    .getAllByRole("row")
    .find((r) => (r as HTMLTableRowElement).cells[0]?.textContent?.trim() === name)!;
type Entry = "double-click" | "Enter";
async function activate(name: string, how: Entry) {
  if (how === "double-click") await fireEvent.dblClick(row(name));
  else {
    await fireEvent.click(row(name));
    await fireEvent.keyDown(grid(), { key: "Enter" });
  }
  await flush();
}
const editor = (name: string) => screen.queryByRole("dialog", { name: `Edit: ${DIR}/${name}` });
const askDialog = () => screen.queryByRole("dialog", { name: "Open with" });
const toastMessages = () => toasts.map((t) => t.message);

beforeEach(() => {
  localStorage.clear();
  settings.remoteOpenWith = "internal";
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  clearMocks();
  toasts.splice(0);
  settings.remoteOpenWith = "internal";
});

const SETTINGS: RemoteOpenWith[] = ["internal", "external", "ask"];
const PROTOCOLS: FileProtocol[] = ["sftp", "ftp", "s3", "webdav"];
const ENTRIES: Entry[] = ["double-click", "Enter"];
type Kind = "text" | "image" | "binary" | "too large";
const KINDS: [Kind, string][] = [
  ["text", "app.conf"],
  ["image", "logo.png"],
  ["binary", "data.bin"],
  ["too large", "huge.log"],
];
const cases = SETTINGS.flatMap((setting) =>
  PROTOCOLS.flatMap((protocol) => ENTRIES.flatMap((entry) => KINDS.map(([kind, name]) => ({ setting, protocol, entry, kind, name })))),
);

describe("remoteOpenWith: setting × protocol × entry × file kind", () => {
  it.each(cases)("$setting · $protocol · $entry · $kind", async ({ setting, protocol, entry, kind, name }) => {
    settings.remoteOpenWith = setting;
    const { ipc, connId } = await pane(protocol);
    await activate(name, entry);
    const external = protocol === "sftp";

    // Images open the preview wherever the protocol can read bytes, whatever the setting
    if (kind === "image" && (protocol === "sftp" || protocol === "ftp")) {
      expect(ipc.argsOf(`${protocol}_read_bytes`)).toEqual([{ connId, path: `${DIR}/${name}` }]);
      expect(screen.getByRole("img", { name })).toBeTruthy();
      expect(ipc.called(readCmd(protocol)) || ipc.called("external_edit_open") || !!askDialog()).toBe(false);
      return;
    }
    if (setting === "ask") {
      expect(askDialog()).toBeTruthy();
      expect(ipc.called(readCmd(protocol)) || ipc.called("external_edit_open")).toBe(false);
      expect(editor(name)).toBeNull();
      return;
    }
    if (setting === "external" && external) {
      expect(ipc.argsOf("external_edit_open")).toEqual([{ connId, remotePath: `${DIR}/${name}`, editor: null }]);
      expect(ipc.called(readCmd(protocol))).toBe(false);
      expect(editor(name)).toBeNull();
      expect(toastMessages()).toEqual([]);
      return;
    }
    // Built-in editor: the setting, or external on a protocol without external editing (with the notice)
    expect(editor(name)).toBeTruthy();
    expect(ipc.called("external_edit_open")).toBe(false);
    expect(toastMessages()).toEqual(setting === "external" ? [unavailable(protocol)] : []);
    if (kind === "binary" || kind === "too large") {
      // The existing load error; SFTP offers the external editor from there
      const dlg = editor(name)!;
      expect(within(dlg).getByRole("alert").textContent).toMatch(kind === "binary" ? /text/i : /large/i);
      expect(!!within(dlg).queryAllByRole("button", { name: "Open in external editor" }).length).toBe(external);
    }
  });

  it.each(SETTINGS)("local files open in the local editor whatever the setting (%s)", async (setting) => {
    settings.remoteOpenWith = setting;
    for (const entry of ENTRIES) {
      const ipc = mockApi({ fs_home: () => "/home/me", fs_list: () => [{ ...file("x.conf"), path: "/home/me/x.conf" }] });
      const r = render(FilePane, { side: "local", connId: "c-local" });
      await flush();
      await activate("x.conf", entry);
      expect(ipc.argsOf("external_edit_local")).toEqual([{ path: "/home/me/x.conf", editor: null }]);
      expect(ipc.called("external_edit_open")).toBe(false);
      expect(askDialog()).toBeNull();
      r.unmount();
    }
  });

  it("Space is a quick look whatever the setting", async () => {
    settings.remoteOpenWith = "external";
    const { ipc } = await pane("sftp");
    await fireEvent.click(row("app.conf"));
    await fireEvent.keyDown(grid(), { key: " " });
    await flush();
    expect(within(screen.getByRole("dialog", { name: "app.conf" })).getByLabelText("Contents of app.conf").textContent).toBe("port=1\n");
    expect(ipc.called("external_edit_open")).toBe(false);
    expect(askDialog()).toBeNull();
  });

  it("the context menu still offers Edit, Open in external editor and Edit with review", async () => {
    settings.remoteOpenWith = "external";
    const { ipc } = await pane("sftp");
    await fireEvent.contextMenu(row("app.conf"));
    const items = screen.getAllByRole("menuitem").map((b) => b.textContent?.trim());
    expect(items).toEqual(expect.arrayContaining(["Edit", "Open in external editor", "Edit with review"]));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    await flush();
    expect(editor("app.conf")).toBeTruthy();
    expect(ipc.called("external_edit_open")).toBe(false);
  });
});

describe("unavailable notice", () => {
  it("is shown once per connection; another connection gets its own", async () => {
    settings.remoteOpenWith = "external";
    await pane("ftp");
    await activate("app.conf", "double-click");
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await flush();
    await activate("app.conf", "Enter");
    expect(editor("app.conf")).toBeTruthy();
    expect(toastMessages()).toEqual([unavailable("ftp")]);

    cleanup();
    await pane("s3");
    await activate("app.conf", "double-click");
    expect(toastMessages()).toEqual([unavailable("ftp"), unavailable("s3")]);
  });
});

describe("Open with dialog", () => {
  async function ask(protocol: FileProtocol = "sftp") {
    settings.remoteOpenWith = "ask";
    const r = await pane(protocol);
    await activate("app.conf", "double-click");
    const dlg = askDialog()!;
    return { ...r, dlg, remember: within(dlg).getByRole("checkbox", { name: "Remember my choice" }) as HTMLInputElement };
  }
  const builtin = (dlg: HTMLElement) => within(dlg).getByRole("button", { name: "Built-in editor" }) as HTMLButtonElement;
  const externalBtn = (dlg: HTMLElement) => within(dlg).getByRole("button", { name: "External editor" }) as HTMLButtonElement;

  it("shows the file, focuses Built-in editor; Remember starts off", async () => {
    const { dlg, remember } = await ask();
    expect(dlg.textContent).toContain("app.conf");
    expect(document.activeElement).toBe(builtin(dlg));
    expect(remember.checked).toBe(false);
    expect(externalBtn(dlg).disabled).toBe(false);
  });

  it.each([false, true])("Built-in editor opens the built-in editor (remember %s)", async (rem) => {
    const { dlg, remember, ipc, connId } = await ask();
    if (rem) await fireEvent.click(remember);
    await fireEvent.click(builtin(dlg));
    await flush();
    expect(askDialog()).toBeNull();
    expect(editor("app.conf")).toBeTruthy();
    expect(ipc.argsOf("sftp_read_text")).toEqual([{ connId, path: `${DIR}/app.conf` }]);
    expect(settings.remoteOpenWith).toBe(rem ? "internal" : "ask");
  });

  it.each([false, true])("External editor opens the external editor (remember %s)", async (rem) => {
    const { dlg, remember, ipc, connId } = await ask();
    if (rem) await fireEvent.click(remember);
    await fireEvent.click(externalBtn(dlg));
    await flush();
    expect(askDialog()).toBeNull();
    expect(editor("app.conf")).toBeNull();
    expect(ipc.argsOf("external_edit_open")).toEqual([{ connId, remotePath: `${DIR}/app.conf`, editor: null }]);
    expect(settings.remoteOpenWith).toBe(rem ? "external" : "ask");
  });

  it("Escape cancels: nothing opens, the setting stays; the next open asks again with Remember off", async () => {
    const { dlg, remember, ipc } = await ask();
    await fireEvent.click(remember);
    await fireEvent.keyDown(dlg, { key: "Escape" });
    dlg.dispatchEvent(new Event("cancel"));
    (dlg as HTMLDialogElement).close();
    await flush();
    expect(askDialog()).toBeNull();
    expect(editor("app.conf")).toBeNull();
    expect(ipc.called("sftp_read_text") || ipc.called("external_edit_open")).toBe(false);
    expect(settings.remoteOpenWith).toBe("ask");
    await activate("app.conf", "Enter");
    expect((within(askDialog()!).getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  });

  it("Enter chooses the built-in editor, also from the Remember checkbox", async () => {
    const { remember, ipc } = await ask();
    await fireEvent.click(remember);
    await fireEvent.keyDown(remember, { key: "Enter" });
    await flush();
    expect(editor("app.conf")).toBeTruthy();
    expect(ipc.called("external_edit_open")).toBe(false);
    expect(settings.remoteOpenWith).toBe("internal");
  });

  it.each(["ftp", "s3", "webdav"] as FileProtocol[])("%s: External editor is disabled with the reason", async (protocol) => {
    const { dlg, ipc } = await ask(protocol);
    const ext = externalBtn(dlg);
    expect(ext.disabled).toBe(true);
    const why = document.getElementById(ext.getAttribute("aria-describedby")!)!;
    expect(why.textContent).toBe(`External editing isn't available for ${NAMES[protocol]} yet.`);
    await fireEvent.click(ext);
    await flush();
    expect(askDialog()).toBeTruthy();
    expect(ipc.called("external_edit_open")).toBe(false);
    // Built-in still works, and remembering it is allowed
    await fireEvent.click(within(dlg).getByRole("checkbox"));
    await fireEvent.click(builtin(dlg));
    await flush();
    expect(editor("app.conf")).toBeTruthy();
    expect(settings.remoteOpenWith).toBe("internal");
  });
});
