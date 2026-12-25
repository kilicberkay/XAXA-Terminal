import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { SvelteMap } from "svelte/reactivity";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { emit } from "@tauri-apps/api/event";
import type { FileEntry } from "../lib/api";
import { app } from "../lib/app.svelte";
import { settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import { pauseTransfer, retryFailedItems, transferLog, transfers, type Transfer } from "../lib/transfers.svelte";
import type { ActionId } from "../lib/leaderKeys";
import { commandItems, runAction } from "./actions";
import FileManager, { mirrorPlan } from "./FileManager.svelte";
import { decide, uniqueName } from "./fm/util";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

// settings.svelte.ts needs matchMedia at load; jsdom lacks it. vi.hoisted runs before imports.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

const dialogOpen = vi.hoisted(() => vi.fn());
const ask = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: dialogOpen, ask }));

type DragDropCb = (ev: { payload: { type: string; paths: string[]; position: { x: number; y: number } } }) => void;
const osDrop = vi.hoisted(() => ({ tauri: false, cb: null as DragDropCb | null }));
vi.mock("@tauri-apps/api/core", async (orig) => ({ ...(await orig()), isTauri: () => osDrop.tauri }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (cb: DragDropCb) => {
      osDrop.cb = cb;
      return () => {
        if (osDrop.cb === cb) osDrop.cb = null;
      };
    },
  }),
}));

const MIME = "application/x-xaxa-fm-";

const ent = (path: string, kind: FileEntry["kind"] = "file"): FileEntry => ({
  name: path.split(/[\\/]/).filter(Boolean).pop() ?? path,
  path,
  kind,
  size: 1,
  mtime: null,
  perms: null,
});

function lister(tree: Record<string, FileEntry[]>): Handler {
  return (a) => {
    const l = tree[String(a.path)];
    if (!l) throw "No such file";
    return structuredClone(l);
  };
}

let local: Record<string, FileEntry[]>;
let remote: Record<string, FileEntry[]>;

async function setup(props: Record<string, unknown> = {}, handlers: Record<string, Handler> = {}, localHome = "/home/me") {
  const ipc = mockApi({
    fs_home: () => localHome,
    fs_list: lister(local),
    sftp_home: () => "/srv",
    sftp_list: lister(remote),
    sftp_stat: ({ paths }) => (paths as string[]).flatMap((p) => {
      if (remote[p]) return [ent(p, "dir")];
      const cut = p.lastIndexOf("/");
      return (remote[p.slice(0, cut) || "/"] ?? []).filter((e) => e.path === p);
    }),
    ...handlers,
  });
  // Getters are kept: the follow tests change followPath reactively
  const r = render(FileManager, Object.defineProperties({ connId: "c1", layout: "dual" }, Object.getOwnPropertyDescriptors(props)));
  await flush();
  return { ...r, ipc };
}

const pane = (side: "Local" | "Remote") => screen.getByRole("region", { name: `${side} files` });
const rowIn = (side: "Local" | "Remote", name: string) =>
  within(pane(side))
    .getAllByRole("row")
    .find((r) => (r as HTMLTableRowElement).cells[0]?.querySelector("span[dir=auto]")?.textContent?.trim() === name)!;
const pathOf = (side: "Local" | "Remote") => (within(pane(side)).getByRole("textbox", { name: `${side} path` }) as HTMLInputElement).value;

async function goTo(side: "Local" | "Remote", p: string) {
  const box = within(pane(side)).getByRole("textbox", { name: `${side} path` });
  await fireEvent.input(box, { target: { value: p } });
  await fireEvent.keyDown(box, { key: "Enter" });
  await flush();
}

/** Drags rows with the pointer and drops them on the other panel (move past the threshold + drop) */
async function dragTo(from: "Local" | "Remote", names: string[], to: "Local" | "Remote", confirm = true) {
  await fireEvent.click(rowIn(from, names[0]));
  for (const n of names.slice(1)) await fireEvent.click(rowIn(from, n), { ctrlKey: true });
  await fireEvent.pointerDown(rowIn(from, names[0]), { button: 0, clientX: 0, clientY: 0 });
  const target = pane(to);
  await fireEvent.pointerMove(target, { clientX: 40, clientY: 40 });
  await fireEvent.pointerUp(target, { clientX: 40, clientY: 40 });
  await flush();
  if (confirm && from !== to) {
    const title = from === "Local" ? "Confirm upload" : "Confirm download";
    const dlg = screen.queryByRole("dialog", { name: title });
    if (dlg) {
      const btn = from === "Local" ? uploadCount(names.length) : downloadCount(names.length);
      await fireEvent.click(within(dlg).getByRole("button", { name: btn }));
      await flush();
    }
  }
}

const gridOf = (side: "Local" | "Remote") => within(pane(side)).getByRole("grid");

async function addBookmark(name: string) {
  await fireEvent.click(screen.getByRole("button", { name: "Bookmark these folders" }));
  const dlg = screen.getByRole("dialog", { name: "Add bookmark" });
  await fireEvent.input(within(dlg).getByRole("textbox", { name: "Name (optional)" }), { target: { value: name } });
  await fireEvent.click(within(dlg).getByRole("button", { name: "Save bookmark" }));
  await flush();
}

const uploadCount = (n: number) => `Upload ${n} item${n === 1 ? "" : "s"}`;
const downloadCount = (n: number) => `Download ${n} item${n === 1 ? "" : "s"}`;

const xfer = (ipc: { argsOf: (c: string) => Record<string, unknown>[] }, cmd: "sftp_upload" | "sftp_download") =>
  ipc.argsOf(cmd).map(({ transferId, resume, ...rest }) => {
    expect(typeof transferId).toBe("string");
    expect(typeof resume).toBe("boolean");
    return rest;
  });

beforeEach(() => {
  local = {
    "/home/me": [ent("/home/me/a.txt"), ent("/home/me/c.txt"), ent("/home/me/proj", "dir")],
    "C:\\Users\\me": [ent("C:\\Users\\me\\a.txt")],
    "C:\\": [ent("C:\\Users", "dir")],
    "/dl": [],
  };
  remote = {
    "/srv": [ent("/srv/b.txt"), ent("/srv/d.txt")],
    "/": [ent("/srv", "dir")],
    "/var/log": [ent("/var/log/syslog")],
  };
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  dialogOpen.mockReset();
});

afterEach(() => {
  osDrop.tauri = false;
  osDrop.cb = null;
  settings.overwriteDownload = settings.overwriteUpload = "ask";
  settings.confirmTransfer = true;
  cleanup();
  clearMocks();
  transfers.splice(0);
  transferLog.splice(0);
  toasts.splice(0);
});

describe("FileManager: dual panel", () => {
  it("returns to the given last folders on reconnect and reports navigation", async () => {
    const onpath = vi.fn();
    const { ipc } = await setup({ initialPaths: { local: "/dl", remote: "/var/log" }, onpath });
    expect([pathOf("Local"), pathOf("Remote")]).toEqual(["/dl", "/var/log"]);
    expect(ipc.called("sftp_home") || ipc.called("fs_home")).toBe(false);
    expect(onpath.mock.calls).toEqual(expect.arrayContaining([["local", "/dl"], ["remote", "/var/log"]]));
    await goTo("Remote", "/srv");
    expect(onpath).toHaveBeenLastCalledWith("remote", "/srv");
  });

  it("Ctrl+F opens the filter even when the list is not focused: remote with no focus, local when in the local panel; leaves outside fields alone", async () => {
    await setup();
    const filterOf = (side: "Local" | "Remote") => within(pane(side)).getByRole("textbox", { name: "Filter by file name" });
    (document.activeElement as HTMLElement | null)?.blur();
    await fireEvent.keyDown(window, { key: "f", code: "KeyF", ctrlKey: true, isComposing: true });
    expect(document.activeElement).not.toBe(filterOf("Remote"));
    await fireEvent.keyDown(window, { key: "f", code: "KeyF", ctrlKey: true });
    expect(document.activeElement).toBe(filterOf("Remote"));
    within(pane("Local")).getByRole("textbox", { name: "Local path" }).focus();
    await fireEvent.keyDown(document.activeElement!, { key: "F", code: "KeyF", ctrlKey: true, shiftKey: true });
    expect(document.activeElement).toBe(filterOf("Local"));
    const outside = document.body.appendChild(document.createElement("textarea"));
    outside.focus();
    await fireEvent.keyDown(outside, { key: "f", code: "KeyF", ctrlKey: true });
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("shows the local and remote panels at their home folders", async () => {
    await setup();
    expect(pathOf("Local")).toBe("/home/me");
    expect(pathOf("Remote")).toBe("/srv");
    expect(rowIn("Local", "a.txt")).toBeTruthy();
    expect(rowIn("Remote", "b.txt")).toBeTruthy();
    expectAccessibleNames(document.body);
  });

  it("marks differences and browses both ways relative to the chosen roots", async () => {
    local["/home/me/proj"] = [ent("/home/me/proj/same.txt")];
    remote["/srv"].push(ent("/srv/proj", "dir"));
    remote["/srv/proj"] = [{ ...ent("/srv/proj/same.txt"), size: 2 }];
    await setup();
    await fireEvent.click(screen.getByRole("button", { name: "Compare folders" }));
    expect(within(rowIn("Local", "a.txt")).getByText("Only here")).toBeTruthy();
    const sync = screen.getByRole("button", { name: "Synchronized browsing" });
    await fireEvent.click(sync);
    await goTo("Local", "/home/me/proj");
    expect(pathOf("Remote")).toBe("/srv/proj");
    expect(within(rowIn("Remote", "same.txt")).getByText("Different")).toBeTruthy();
    await goTo("Remote", "/srv");
    expect(pathOf("Local")).toBe("/home/me");
    await goTo("Remote", "/var/log");
    expect(sync.getAttribute("aria-pressed")).toBe("false");
  });

  it("a named bookmark is stored per connection scope and opens both folders from the list", async () => {
    const view = await setup({ bookmarkScope: "p1" });
    await goTo("Local", "/dl");
    await goTo("Remote", "/var/log");
    await addBookmark("Logs");
    view.unmount();
    await setup({ bookmarkScope: "p1" });
    const bookmarksBtn = screen.getByRole("button", { name: "Bookmarks (1)" });
    expect(bookmarksBtn.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(bookmarksBtn);
    expect(bookmarksBtn.getAttribute("aria-expanded")).toBe("true");
    const list = screen.getByRole("dialog", { name: "Bookmarks" });
    await fireEvent.click(within(list).getByRole("button", { name: "Logs /dl ↔ /var/log" }));
    await flush();
    expect(pathOf("Local")).toBe("/dl");
    expect(pathOf("Remote")).toBe("/var/log");
  });

  it("right-click queues a paused transfer; the record stays in the log after the queue is cleared", async () => {
    const { ipc } = await setup({}, { sftp_upload: () => undefined });
    await fireEvent.contextMenu(rowIn("Local", "a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Add to queue" }));
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);
    await fireEvent.click(screen.getByRole("button", { name: "Resume transfer of a.txt" }));
    await flush();
    expect(ipc.argsOf("sftp_upload")).toMatchObject([{ localPath: "/home/me/a.txt", resume: false }]);
    await fireEvent.click(screen.getByRole("button", { name: "More transfer actions" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Clear finished" }));
    expect(transfers).toEqual([]);
    await fireEvent.click(screen.getByRole("button", { name: "More transfer actions" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Transfer log" }));
    expect(within(screen.getByRole("dialog", { name: "Transfer log" })).getByText("/home/me/a.txt → /srv/a.txt")).toBeTruthy();
  });

  it.each([["b.txt", "file"], ["docs", "dir"]] as const)(
    "waits for the %s download to finish before dragging to the desktop",
    async (name, kind) => {
      remote["/srv"] = [ent(`/srv/${name}`, kind)];
      let finish!: () => void;
      const { ipc } = await setup({}, {
        sftp_drag_prepare: () => "/tmp/cache",
        sftp_download: () => new Promise<void>((resolve) => { finish = resolve; }),
        sftp_drag_start: () => undefined,
      });
      await fireEvent.contextMenu(rowIn("Remote", name));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Prepare to drag to desktop" }));
      await flush();
      const [batch] = ipc.argsOf("sftp_drag_prepare");
      expect(batch).toMatchObject({ id: expect.any(String), names: [name] });
      expect(ipc.argsOf("sftp_download")).toMatchObject([{ localPath: `/tmp/cache/${name}`, remotePath: `/srv/${name}` }]);
      expect(screen.queryByRole("button", { name: "Drag files to desktop" })).toBeNull();
      finish();
      await flush();
      const drag = screen.getByRole("button", { name: "Drag files to desktop" });
      await fireEvent.pointerDown(drag, { button: 0, pointerType: "mouse" });
      await flush();
      expect(ipc.argsOf("sftp_drag_start")).toEqual([batch]);
    },
  );

  it.each([false, true])("drag to the window edge, released before preparation finished: %s", async (released) => {
    let finish!: () => void;
    const { ipc } = await setup({}, {
      sftp_drag_prepare: () => "/tmp/cache",
      sftp_download: () => new Promise<void>((resolve) => { finish = resolve; }),
      sftp_drag_start: () => undefined,
    });
    const file = rowIn("Remote", "b.txt");
    const mouse = { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1 };
    await fireEvent.pointerDown(file, { ...mouse, clientX: 120, clientY: 90 });
    await fireEvent.pointerMove(document.body, { ...mouse, clientX: innerWidth - 10, clientY: 90 });
    await flush();
    const [batch] = ipc.argsOf("sftp_drag_prepare");
    expect(batch).toMatchObject({ id: expect.any(String), names: ["b.txt"] });
    expect(screen.getByText(/Keep the mouse button held/)).toBeTruthy();
    expect(ipc.called("sftp_drag_start")).toBe(false);

    if (released) {
      await fireEvent.pointerUp(document.body, { ...mouse, buttons: 0 });
    }
    finish();
    await flush();
    expect(ipc.argsOf("sftp_drag_start")).toEqual(released ? [] : [batch]);
    expect(screen.getByRole("button", { name: "Drag files to desktop" })).toBeTruthy();
  });

  describe("Linux drag to the desktop", () => {
    async function dragOut(reply: Handler) {
      osDrop.tauri = true;
      const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
      onTestFinished(() => ua.mockRestore());
      const { ipc } = await setup({}, {
        drag_out_direct: reply,
        sftp_drag_prepare: () => "/tmp/cache",
        sftp_download: () => new Promise<void>(() => {}),
      });
      const mouse = { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1 };
      await fireEvent.pointerDown(rowIn("Remote", "b.txt"), { ...mouse, clientX: 120, clientY: 90 });
      await fireEvent.pointerMove(document.body, { ...mouse, clientX: innerWidth - 10, clientY: 90 });
      await flush();
      return ipc;
    }

    it("KDE: the items download straight into the folder they were dropped on", async () => {
      local["/home/me/Desktop"] = [];
      const ipc = await dragOut(() => ({ status: "dropped", dir: "/home/me/Desktop" }));
      expect(ipc.called("sftp_drag_prepare")).toBe(false);
      expect(ipc.argsOf("sftp_download")).toMatchObject([{ localPath: "/home/me/Desktop/b.txt", remotePath: "/srv/b.txt" }]);
    });

    it("KDE: the window comes to the front only when the dropped item has to be asked about", async () => {
      local["/home/me/Desktop"] = [];
      expect((await dragOut(() => ({ status: "dropped", dir: "/home/me/Desktop" }))).called("tab_window_focus")).toBe(false);
      cleanup();
      transfers.splice(0);
      local["/home/me/Desktop"] = [ent("/home/me/Desktop/b.txt")];
      const ipc = await dragOut(() => ({ status: "dropped", dir: "/home/me/Desktop" }));
      expect(ipc.argsOf("tab_window_focus")).toEqual([{ label: "main" }]);
      expect(ipc.called("sftp_download")).toBe(false);
      expect(screen.getByRole("dialog")).toBeTruthy();
    });

    it("KDE: another drag can start while an earlier drop is still being asked about", async () => {
      local["/home/me/Desktop"] = [ent("/home/me/Desktop/b.txt")];
      const ipc = await dragOut(() => ({ status: "dropped", dir: "/home/me/Desktop" }));
      expect(screen.getByRole("dialog", { name: "File already exists" })).toBeTruthy();
      const mouse = { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1 };
      await fireEvent.pointerUp(document.body, { ...mouse, buttons: 0 });
      await fireEvent.pointerDown(rowIn("Remote", "d.txt"), { ...mouse, clientX: 120, clientY: 90 });
      await fireEvent.pointerMove(document.body, { ...mouse, clientX: innerWidth - 10, clientY: 90 });
      await flush();
      expect(ipc.argsOf("drag_out_direct")).toHaveLength(2);
    });

    it("KDE: a cancelled drag downloads nothing", async () => {
      const ipc = await dragOut(() => ({ status: "cancelled" }));
      expect(ipc.called("sftp_drag_prepare") || ipc.called("sftp_download")).toBe(false);
    });

    it("other desktops stage the items; released early, they can be saved to a folder instead", async () => {
      local["/home/me/Desktop"] = [];
      dialogOpen.mockResolvedValueOnce(null).mockResolvedValueOnce("/home/me/Desktop");
      const ipc = await dragOut(() => ({ status: "unsupported" }));
      expect(ipc.argsOf("sftp_download")).toMatchObject([{ localPath: "/tmp/cache/b.txt" }]);
      expect(screen.queryByRole("button", { name: "Save to folder…" })).toBeNull();
      await fireEvent.pointerUp(document.body, { pointerId: 1, pointerType: "mouse", button: 0, buttons: 0 });
      // A dismissed dialog keeps what is prepared
      await fireEvent.click(screen.getByRole("button", { name: "Save to folder…" }));
      await flush();
      expect(ipc.called("transfer_cancel")).toBe(false);
      await fireEvent.click(screen.getByRole("button", { name: "Save to folder…" }));
      await flush();
      expect(ipc.called("transfer_cancel")).toBe(true);
      expect(transfers.some((x) => x.to === "/home/me/Desktop/b.txt")).toBe(true);
    });
  });

  it("the context menu downloads to the desktop", async () => {
    local["/home/me/Desktop"] = [];
    const { ipc } = await setup({}, { "plugin:path|resolve_directory": () => "/home/me/Desktop", sftp_download: () => undefined });
    await fireEvent.contextMenu(rowIn("Remote", "b.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Download to desktop" }));
    await flush();
    expect(ipc.argsOf("sftp_download")).toMatchObject([{ localPath: "/home/me/Desktop/b.txt", remotePath: "/srv/b.txt" }]);
  });

  describe("Windows drag to the desktop", () => {
    async function dragOut(protocol: "sftp" | "ftp", download: Handler, row = "b.txt") {
      osDrop.tauri = true;
      const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
      onTestFinished(() => ua.mockRestore());
      const { ipc } = await setup(protocol === "ftp" ? { protocol } : {}, {
        ftp_home: () => "/srv",
        ftp_list: lister(remote),
        drag_out_start: () => ({ status: "fetching" }),
        sftp_drag_prepare: () => "/tmp/cache",
        drag_out_ready: () => true,
        [`${protocol}_download`]: download,
        drag_out_done: () => undefined,
        transfer_pause: () => undefined,
        transfer_discard: () => undefined,
      });
      const mouse = { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1 };
      await fireEvent.pointerDown(rowIn("Remote", row), { ...mouse, clientX: 120, clientY: 90 });
      await fireEvent.pointerMove(document.body, { ...mouse, clientX: innerWidth - 10, clientY: 90 });
      await flush();
      const [start] = ipc.argsOf("drag_out_start");
      expect(start).toMatchObject({ id: expect.any(String), names: [row] });
      // Nothing downloads before the drop target asks
      expect(ipc.called("sftp_drag_prepare") || ipc.called(`${protocol}_download`)).toBe(false);
      await emit("drag-out-fetch", start.id);
      await flush();
      expect(ipc.argsOf(`${protocol}_download`)).toMatchObject([{ localPath: `/tmp/cache/${row}`, remotePath: `/srv/${row}` }]);
      return { ipc, id: start.id };
    }

    it.each(["sftp", "ftp"] as const)("%s: the drop target gets the listing before the download, which it then reads", async (protocol) => {
      let finish!: () => void;
      const { ipc, id } = await dragOut(protocol, () => new Promise<void>((resolve) => { finish = resolve; }));
      expect(ipc.argsOf("drag_out_ready")).toEqual([{ id, entries: [{ path: ["b.txt"], dir: false, size: 1, mtime: null }] }]);
      expect(ipc.called("drag_out_done")).toBe(false);
      finish();
      await flush();
      expect(ipc.argsOf("drag_out_done")).toEqual([{ id, ok: true }]);
    });

    it("lists a dropped folder's folders first, then its files in the order they are downloaded", async () => {
      remote["/srv"].push(ent("/srv/docs", "dir"));
      remote["/srv/docs"] = [ent("/srv/docs/a.txt"), ent("/srv/docs/link", "symlink"), ent("/srv/docs/sub", "dir")];
      remote["/srv/docs"].unshift({ ...ent("/srv/docs/big.iso"), size: 20 * 1024 * 1024 });
      remote["/srv/docs/sub"] = [ent("/srv/docs/sub/c.txt")];
      const { ipc } = await dragOut("sftp", () => undefined, "docs");
      expect(ipc.argsOf("drag_out_ready")[0].entries).toEqual([
        { path: ["docs"], dir: true, mtime: null },
        { path: ["docs", "sub"], dir: true, mtime: null },
        { path: ["docs", "a.txt"], dir: false, size: 1, mtime: null },
        { path: ["docs", "sub", "c.txt"], dir: false, size: 1, mtime: null },
        { path: ["docs", "big.iso"], dir: false, size: 20 * 1024 * 1024, mtime: null },
      ]);
    });

    async function dropOn(reply: unknown, props = {}) {
      osDrop.tauri = true;
      const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
      onTestFinished(() => ua.mockRestore());
      const { ipc } = await setup(props, {
        ftp_home: () => "/srv",
        ftp_list: lister(remote),
        drag_out_start: () => reply,
        drag_out_done: () => undefined,
        sftp_download: () => new Promise<void>(() => {}),
        ftp_download: () => new Promise<void>(() => {}),
      });
      const mouse = { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1 };
      await fireEvent.pointerDown(rowIn("Remote", "b.txt"), { ...mouse, clientX: 120, clientY: 90 });
      await fireEvent.pointerMove(document.body, { ...mouse, clientX: innerWidth - 10, clientY: 90 });
      await flush();
      return ipc;
    }

    it("the window comes to the front when the dropped item has to be asked about", async () => {
      local["/home/me/Desktop"] = [ent("/home/me/Desktop/b.txt")];
      const ipc = await dropOn({ status: "dropped", dir: "/home/me/Desktop" });
      expect(ipc.argsOf("tab_window_focus")).toEqual([{ label: "main" }]);
      expect(ipc.called("sftp_download")).toBe(false);
      expect(screen.getByRole("dialog")).toBeTruthy();
    });

    it.each(["sftp", "ftp"] as const)("%s: dropped on a known folder, the items download straight into it", async (protocol) => {
      local["C:\\Users\\me\\Desktop"] = [];
      const ipc = await dropOn({ status: "dropped", dir: "C:\\Users\\me\\Desktop" }, protocol === "ftp" ? { protocol } : {});
      expect(ipc.argsOf(`${protocol}_download`)).toMatchObject([{ localPath: "C:\\Users\\me\\Desktop\\b.txt", remotePath: "/srv/b.txt" }]);
      // A late request or release of the ended drag changes nothing
      const [{ id }] = ipc.argsOf("drag_out_start");
      await emit("drag-out-fetch", id);
      await emit("drag-out-end", id);
      await flush();
      expect(ipc.called("sftp_drag_prepare") || ipc.called("transfer_cancel")).toBe(false);
      expect(ipc.argsOf(`${protocol}_download`)).toHaveLength(1);
    });

    it("dropped on a folder that has the name already, it asks before anything is overwritten", async () => {
      local["C:\\out"] = [ent("C:\\out\\B.TXT")];
      local["C:\\out"][0].name = "B.TXT";
      const ipc = await dropOn({ status: "dropped", dir: "C:\\out" });
      expect(ipc.called("sftp_download")).toBe(false);
      expect(screen.getByRole("dialog")).toBeTruthy();
    });

    it("a cancelled drag downloads nothing", async () => {
      const ipc = await dropOn({ status: "cancelled" });
      expect(ipc.called("sftp_drag_prepare") || ipc.called("sftp_download")).toBe(false);
    });

    it("a paused download (by the user or a dropped connection) fails the drop instead of leaving Explorer waiting", async () => {
      let stop!: (e: unknown) => void;
      const { ipc, id } = await dragOut("sftp", () => new Promise<void>((_, reject) => { stop = reject; }));
      const job = transfers.find((t) => t.name === "b.txt")!;
      await pauseTransfer(job.id);
      stop("err.transfer.paused");
      await flush();
      expect(ipc.argsOf("drag_out_done")).toEqual([{ id, ok: false }]);
      // Its cache folder goes with the drop: the download does not resume into it
      expect(job.status).toBe("cancelled");
    });

    it("a drop Explorer lets go of (copy cancelled) stops its downloads", async () => {
      const { ipc, id } = await dragOut("sftp", () => new Promise<void>(() => {}));
      const job = transfers.find((t) => t.name === "b.txt")!;
      expect(job.status).toBe("running");
      await emit("drag-out-end", id);
      await flush();
      expect(ipc.argsOf("transfer_cancel")).toEqual([{ transferId: job.id }]);
    });

    it("a failed download fails the drop", async () => {
      const { ipc, id } = await dragOut("sftp", () => { throw "err.sftp.cancelled"; });
      expect(ipc.argsOf("drag_out_done")).toEqual([{ id, ok: false }]);
    });
  });

  it("local-to-remote drag-and-drop calls sftp_upload with the right paths, reloads the remote list when done and lists the transfer", async () => {
    const { ipc } = await setup();
    await dragTo("Local", ["a.txt", "c.txt"], "Remote");
    expect(xfer(ipc, "sftp_upload")).toEqual([
      { connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt" },
      { connId: "c1", localPath: "/home/me/c.txt", remotePath: "/srv/c.txt" },
    ]);
    expect(ipc.called("sftp_download")).toBe(false);
    // The conflict check asks for the names only, without listing the folder again
    expect(ipc.argsOf("sftp_stat")).toEqual([{ connId: "c1", paths: ["/srv", "/srv/a.txt", "/srv/c.txt"], strict: true }]);
    // mount + a reload at once after the first transfer + a trailing one for the second
    expect(ipc.argsOf("sftp_list").map((a) => a.path)).toEqual(["/srv", "/srv"]);
    await vi.waitFor(() => expect(ipc.argsOf("sftp_list").map((a) => a.path)).toEqual(["/srv", "/srv", "/srv"]));
    const list = screen.getByRole("region", { name: "Transfers" });
    expect(within(list).getByText("a.txt")).toBeTruthy();
    expect(within(list).getAllByText(/^Completed/, { selector: "[role=listitem] *" })).toHaveLength(2);
    expectAccessibleNames(document.body);
  });

  it("finished transfers of a batch reload the target list at most every 500 ms, the last one included", async () => {
    local["/home/me"].push(ent("/home/me/e.txt"), ent("/home/me/f.txt"));
    let failF = true;
    const { ipc } = await setup({}, {
      sftp_upload: (a) => {
        if (a.remotePath === "/srv/f.txt" && failF) throw "boom";
      },
    });
    await dragTo("Local", ["a.txt", "c.txt", "e.txt", "f.txt"], "Remote");
    const lists = () => ipc.argsOf("sftp_list").length;
    expect(ipc.argsOf("sftp_upload")).toHaveLength(4);
    // mount + one prompt reload; the other three finished transfers (one failed) share one trailing reload
    expect(lists()).toBe(2);
    await vi.waitFor(() => expect(lists()).toBe(3));
    await new Promise((r) => setTimeout(r, 600));
    expect(lists()).toBe(3);

    // A lone transfer (here a retry) long after the batch reloads at once
    failF = false;
    await fireEvent.click(screen.getByRole("button", { name: "Retry transfer of f.txt" }));
    await flush();
    expect(lists()).toBe(4);
  });

  it("remote-to-local drag-and-drop calls sftp_download with the right paths", async () => {
    const { ipc } = await setup();
    await dragTo("Remote", ["b.txt"], "Local");
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/home/me/b.txt" }]);
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("dropping on the same panel starts no transfer", async () => {
    const { ipc } = await setup();
    await dragTo("Local", ["a.txt"], "Local");
    expect(ipc.called("sftp_upload")).toBe(false);
    expect(ipc.called("sftp_download")).toBe(false);
  });

  it("uploading to the remote root joins with a single slash", async () => {
    const { ipc } = await setup();
    await goTo("Remote", "/");
    await dragTo("Local", ["a.txt"], "Remote");
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/a.txt", remotePath: "/a.txt" }]);
  });

  it("Windows local paths: downloads join with a backslash, the upload remote path stays POSIX", async () => {
    const { ipc } = await setup({}, {}, "C:\\Users\\me");
    await dragTo("Remote", ["b.txt"], "Local");
    await dragTo("Local", ["a.txt"], "Remote");
    await goTo("Local", "C:\\");
    await dragTo("Remote", ["d.txt"], "Local");
    expect(xfer(ipc, "sftp_download")).toEqual([
      { connId: "c1", remotePath: "/srv/b.txt", localPath: "C:\\Users\\me\\b.txt" },
      { connId: "c1", remotePath: "/srv/d.txt", localPath: "C:\\d.txt" },
    ]);
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "C:\\Users\\me\\a.txt", remotePath: "/srv/a.txt" }]);
  });

  it("the middle buttons open a confirmation dialog and upload/download the selection on confirm", async () => {
    const { ipc } = await setup();
    await fireEvent.click(rowIn("Local", "a.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "Upload" }));
    const upDlg = screen.getByRole("dialog", { name: "Confirm upload" });
    expect(within(upDlg).getByText("1 item will be uploaded from the local folder to the remote folder.")).toBeTruthy();
    expect(within(upDlg).getByText("/home/me")).toBeTruthy();
    expect(within(upDlg).getByText("/srv")).toBeTruthy();
    expect(within(upDlg).getByText("a.txt")).toBeTruthy();
    expectAccessibleNames(document.body);
    await fireEvent.click(within(upDlg).getByRole("button", { name: "Upload 1 item" }));

    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "Download" }));
    const dlDlg = screen.getByRole("dialog", { name: "Confirm download" });
    expect(within(dlDlg).getByText("1 item will be downloaded from the remote folder to the local folder.")).toBeTruthy();
    expect(within(dlDlg).getByText("/srv")).toBeTruthy();
    expect(within(dlDlg).getByText("/home/me")).toBeTruthy();
    expect(within(dlDlg).getByText("b.txt")).toBeTruthy();
    await fireEvent.click(within(dlDlg).getByRole("button", { name: "Download 1 item" }));
    await flush();
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt" }]);
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/home/me/b.txt" }]);
  });

  it("cancelling the middle-button confirmation starts no transfer", async () => {
    const { ipc } = await setup();
    await fireEvent.click(rowIn("Local", "a.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "Upload" }));
    const dlg = screen.getByRole("dialog", { name: "Confirm upload" });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    await flush();
    expect(screen.queryByRole("dialog", { name: "Confirm upload" })).toBeNull();
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("drag-and-drop between panels opens a confirmation and does not transfer when cancelled", async () => {
    const { ipc } = await setup();
    await dragTo("Local", ["a.txt"], "Remote", false);
    const dlg = screen.getByRole("dialog", { name: "Confirm upload" });
    expect(within(dlg).getByText("1 item will be uploaded from the local folder to the remote folder.")).toBeTruthy();
    await fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("with 'Don't ask again' checked and confirmed, later transfers open no modal", async () => {
    const { ipc } = await setup();
    await fireEvent.click(rowIn("Local", "a.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "Upload" }));
    const dlg = screen.getByRole("dialog", { name: "Confirm upload" });
    await fireEvent.click(within(dlg).getByRole("checkbox", { name: "Don't ask again" }));
    await fireEvent.click(within(dlg).getByRole("button", { name: "Upload 1 item" }));
    await flush();
    expect(settings.confirmTransfer).toBe(false);
    // Says where to turn it back on
    expect(toasts.map((x) => x.message)).toContain("Transfer confirmation is off. Turn it back on in Settings → Files & Transfers.");
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt" }]);

    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "Download" }));
    await flush();
    expect(screen.queryByRole("dialog", { name: "Confirm download" })).toBeNull();
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/home/me/b.txt" }]);
  });

  it("dropping from the OS onto the remote panel opens a confirmation and uploads on confirm", async () => {
    osDrop.tauri = true;
    local["/home/me/Desktop"] = [ent("/home/me/Desktop/note.txt")];
    const { ipc } = await setup();
    const box = pane("Remote").parentElement!;
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({ left: 100, right: 400, top: 0, bottom: 300 } as DOMRect);
    osDrop.cb?.({
      payload: { type: "drop", paths: ["/home/me/Desktop/note.txt"], position: { x: 200, y: 100 } },
    });
    await flush();
    const dlg = screen.getByRole("dialog", { name: "Confirm upload" });
    expect(within(dlg).getByText("/home/me/Desktop")).toBeTruthy();
    expect(within(dlg).getByText("/srv")).toBeTruthy();
    expect(within(dlg).getByText("note.txt")).toBeTruthy();
    await fireEvent.click(within(dlg).getByRole("button", { name: "Upload 1 item" }));
    await flush();
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/Desktop/note.txt", remotePath: "/srv/note.txt" }]);
  });

  it("an OS drop while a modal is open is ignored", async () => {
    osDrop.tauri = true;
    const { ipc } = await setup();
    const box = pane("Remote").parentElement!;
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({ left: 100, right: 400, top: 0, bottom: 300 } as DOMRect);
    const modal = document.body.appendChild(document.createElement("dialog"));
    modal.setAttribute("open", "");
    try {
      osDrop.cb?.({
        payload: { type: "drop", paths: ["/home/me/Desktop/note.txt"], position: { x: 200, y: 100 } },
      });
      await flush();
      expect(screen.queryByRole("dialog", { name: "Confirm upload" })).toBeNull();
      expect(ipc.called("sftp_upload")).toBe(false);
      expect(toasts.map((x) => x.message)).toEqual(["The dropped files were ignored because a dialog is open. Close it and drop them again."]);
    } finally {
      modal.remove();
    }
  });

  it("the upload question for an OS drop opens before a slow folder has told the sizes", async () => {
    osDrop.tauri = true;
    let answer!: (l: FileEntry[]) => void;
    await setup({}, { fs_list: (a) => (a.path === "/net" ? new Promise<FileEntry[]>((r) => (answer = r)) : structuredClone(local[String(a.path)])) });
    const box = pane("Remote").parentElement!;
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({ left: 100, right: 400, top: 0, bottom: 300 } as DOMRect);
    osDrop.cb?.({ payload: { type: "drop", paths: ["/net/big.iso"], position: { x: 200, y: 100 } } });
    await flush();
    const dlg = screen.getByRole("dialog", { name: "Confirm upload" });
    expect(within(dlg).getByRole("button", { name: "Upload 1 item" }).hasAttribute("autofocus")).toBe(true);
    expect(dlg.textContent).not.toContain("2 KB");
    answer([{ ...ent("/net/big.iso"), size: 2048 }]);
    await flush();
    expect(dlg.textContent).toMatch(/2(\.0)? K/);
  });

  it("dropping from different OS folders shows 'Local system' as the source", async () => {
    osDrop.tauri = true;
    const { ipc } = await setup();
    const box = pane("Remote").parentElement!;
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({ left: 100, right: 400, top: 0, bottom: 300 } as DOMRect);
    osDrop.cb?.({
      payload: { type: "drop", paths: ["/home/me/a.txt", "/dl/x.txt"], position: { x: 200, y: 100 } },
    });
    await flush();
    const dlg = screen.getByRole("dialog", { name: "Confirm upload" });
    expect(within(dlg).getByText("Local system")).toBeTruthy();
    await fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("with 'Don't ask again' checked and confirmed, later transfers open no modal", async () => {
    const { ipc } = await setup();
    await fireEvent.click(rowIn("Local", "a.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "Upload" }));
    const dlg = screen.getByRole("dialog", { name: "Confirm upload" });
    await fireEvent.click(within(dlg).getByRole("checkbox", { name: "Don't ask again" }));
    await fireEvent.click(within(dlg).getByRole("button", { name: "Upload 1 item" }));
    await flush();
    expect(settings.confirmTransfer).toBe(false);
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt" }]);

    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.click(screen.getByRole("button", { name: "Download" }));
    await flush();
    expect(screen.queryByRole("dialog", { name: "Confirm download" })).toBeNull();
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/home/me/b.txt" }]);
  });

  it("the buttons do nothing without a selection", async () => {
    const { ipc } = await setup();
    await fireEvent.click(screen.getByRole("button", { name: "Upload" }));
    await flush();
    expect(ipc.argsOf("sftp_list")).toHaveLength(1);
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("an unsafe name from the server is not appended to the local path", async () => {
    remote["/srv"].push({ ...ent("/srv/x"), name: "x\\..\\..\\evil" });
    const { ipc } = await setup();
    await dragTo("Remote", ["x\\..\\..\\evil", "b.txt"], "Local");
    expect(toasts.map((t) => t.message)).toEqual(["Skipped invalid name: x\\..\\..\\evil"]);
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/home/me/b.txt" }]);
  });

  it("no download while the local panel shows the drive list (no target folder)", async () => {
    local[""] = [{ ...ent("C:\\", "dir"), name: "C:\\" }];
    const { ipc } = await setup({}, {}, "C:\\");
    await fireEvent.click(within(pane("Local")).getByRole("button", { name: "Up" }));
    await flush();
    expect(pathOf("Local")).toBe("");
    await dragTo("Remote", ["b.txt"], "Local");
    expect(toasts.map((t) => t.message)).toEqual(["No target folder selected."]);
    expect(ipc.called("sftp_download")).toBe(false);
    expect(ipc.argsOf("fs_list").map((a) => a.path)).toEqual(["C:\\", ""]);
  });

  it("no transfer and an error when the target folder cannot be listed", async () => {
    const { ipc } = await setup();
    delete local["/home/me"];
    await dragTo("Remote", ["b.txt"], "Local");
    expect(ipc.called("sftp_download")).toBe(false);
    expect(toasts.map((t) => t.message)).toEqual(["/home/me: No such file"]);
  });
});

describe("FileManager: show a transfer in its folder", () => {
  const done = (o: Partial<Transfer> & Pick<Transfer, "id" | "direction" | "from" | "to">): Transfer => ({
    connId: "c1", name: o.to.split(/[\\/]/).pop()!, status: "done", done: 1, total: 1, current: "", error: null,
    startedAt: 0, resumedDone: 0, resume: false, rate: 0, attempt: 0, retryAt: null, ...o,
  });
  const reveal = async (id: string) => {
    await fireEvent.contextMenu(document.querySelector(`[role=listitem][data-id="${id}"]`)!);
    await fireEvent.click(screen.getByRole("menuitem", { name: /Show in folder|fmTransfers\.reveal/ }));
    await flush();
  };
  const selectedIn = (side: "Local" | "Remote") =>
    within(pane(side)).getAllByRole("row").filter((r) => r.getAttribute("aria-selected") === "true").map((r) => r.textContent);

  it("an upload opens the remote target folder with the item selected; a download the local one", async () => {
    await setup();
    transfers.push(
      done({ id: "u", direction: "upload", from: "/home/me/a.txt", to: "/var/log/syslog" }),
      done({ id: "d", direction: "download", from: "/srv/b.txt", to: "/home/me/c.txt" }),
    );
    await flush();
    await goTo("Local", "/dl");
    await reveal("u");
    expect(pathOf("Remote")).toBe("/var/log");
    expect(selectedIn("Remote")).toEqual([expect.stringContaining("syslog")]);
    expect(pathOf("Local")).toBe("/dl");

    await reveal("d");
    expect(pathOf("Local")).toBe("/home/me");
    expect(selectedIn("Local")).toEqual([expect.stringContaining("c.txt")]);
  });

  it("a server-to-server copy shows its target only in the destination connection's file manager", async () => {
    await setup();
    transfers.push(
      done({ id: "in", direction: "remote", connId: "c2", dstConnId: "c1", from: "/other/syslog", to: "/var/log/syslog" }),
      done({ id: "out", direction: "remote", connId: "c1", dstConnId: "c2", from: "/srv/b.txt", to: "/elsewhere/b.txt" }),
    );
    await flush();
    await reveal("in");
    expect(pathOf("Remote")).toBe("/var/log");
    expect(selectedIn("Remote")).toEqual([expect.stringContaining("syslog")]);

    // The target lives on c2, which this file manager does not show
    await fireEvent.contextMenu(document.querySelector('[role=listitem][data-id="out"]')!);
    expect(screen.queryByRole("menuitem", { name: /Show in folder|fmTransfers\.reveal/ })).toBeNull();
  });
});

describe("FileManager: overwrite prompt", () => {
  beforeEach(() => {
    remote["/srv"].push(ent("/srv/a.txt"), ent("/srv/c.txt"));
  });
  const ow = () => screen.getByRole("dialog", { name: "File already exists" });

  it("a conflict check that fails does not count as no conflict", async () => {
    const { ipc } = await setup({}, { sftp_stat: () => { throw "err.sftp.error"; } });
    await dragTo("Local", ["a.txt"], "Remote");
    expect(ow()).toBeTruthy();
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("asks on conflict; Skip does not transfer, Overwrite does", async () => {
    const { ipc } = await setup();
    await dragTo("Local", ["a.txt"], "Remote");
    expect(ow().textContent).toContain("a.txt already exists in the target folder.");
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);
    expect(screen.queryByRole("dialog", { name: "File already exists" })).toBeNull();

    await dragTo("Local", ["a.txt"], "Remote");
    await fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
    await flush();
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt" }]);
  });

  it("a download into a local Windows folder asks when names differ only in case; the server side stays case-sensitive", async () => {
    local["C:\\Users\\me"].push(ent("C:\\Users\\me\\B.TXT"), ent("C:\\Users\\me\\C.TXT"));
    const { ipc } = await setup({}, {}, "C:\\Users\\me");
    await dragTo("Remote", ["b.txt"], "Local");
    expect(ow().textContent).toContain("b.txt already exists in the target folder.");
    await fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await flush();
    expect(ipc.called("sftp_download")).toBe(false);

    await dragTo("Local", ["C.TXT"], "Remote");
    expect(screen.queryByRole("dialog", { name: "File already exists" })).toBeNull();
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "C:\\Users\\me\\C.TXT", remotePath: "/srv/C.TXT" }]);
  });

  it("asks for each conflict; 'Apply to remaining conflicts' applies to the rest without asking", async () => {
    const { ipc } = await setup();
    await dragTo("Local", ["a.txt", "c.txt"], "Remote");
    expect(ow().textContent).toContain("a.txt");
    await fireEvent.click(screen.getByRole("checkbox", { name: "Apply to the remaining 1 conflict in this transfer" }));
    await fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
    await flush();
    expect(screen.queryByRole("dialog", { name: "File already exists" })).toBeNull();
    expect(xfer(ipc, "sftp_upload").map((a) => a.remotePath)).toEqual(["/srv/a.txt", "/srv/c.txt"]);
  });

  it("closing the question skips this and every remaining conflict of the batch", async () => {
    const { ipc } = await setup({}, { sftp_upload: () => new Promise(() => {}) });
    await dragTo("Local", ["a.txt", "c.txt", "proj"], "Remote");
    expect(ow().textContent).toContain("a.txt");
    expect(ow().textContent).toContain("Closing this dialog skips this item and every remaining conflict.");
    await fireEvent.click(within(ow()).getByRole("button", { name: "Close" }));
    await flush();
    expect(screen.queryByRole("dialog", { name: "File already exists" })).toBeNull();
    expect(xfer(ipc, "sftp_upload").map((a) => a.remotePath)).toEqual(["/srv/proj"]);
  });

  it("three conflicts: each one is asked about, and each Overwrite sends its own file", async () => {
    remote["/srv"].push(ent("/srv/d.txt"));
    local["/home/me"].push(ent("/home/me/d.txt"));
    const { ipc } = await setup();
    await dragTo("Local", ["a.txt", "c.txt", "d.txt"], "Remote");
    for (const name of ["a.txt", "c.txt", "d.txt"]) {
      expect(ow().textContent).toContain(`${name} already exists`);
      await fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
      await flush();
    }
    expect(screen.queryByRole("dialog", { name: "File already exists" })).toBeNull();
    expect(xfer(ipc, "sftp_upload").map((a) => a.remotePath)).toEqual(["/srv/a.txt", "/srv/c.txt", "/srv/d.txt"]);
  });

  it("without the checkbox the second conflict is asked too", async () => {
    const { ipc } = await setup();
    await dragTo("Local", ["a.txt", "c.txt"], "Remote");
    await fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await flush();
    expect(ow().textContent).toContain("c.txt");
    // The last conflict of the batch: nothing remains to apply the answer to, and closing skips only this one
    expect(within(ow()).queryByRole("checkbox")).toBeNull();
    expect(ow().textContent).not.toContain("Closing this dialog");
    await fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
    await flush();
    expect(xfer(ipc, "sftp_upload").map((a) => a.remotePath)).toEqual(["/srv/c.txt"]);
  });

  it("folder onto an existing folder: the choice goes to the backend to apply to every file inside", async () => {
    remote["/srv"].push(ent("/srv/proj", "dir"));
    const { ipc } = await setup();
    await dragTo("Local", ["proj"], "Remote");
    expect(ow().textContent).toContain("Folders are merged");
    await fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await flush();
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/proj", remotePath: "/srv/proj", policy: "skip" }]);

    await dragTo("Local", ["proj"], "Remote");
    await fireEvent.click(screen.getByRole("button", { name: "If newer" }));
    await flush();
    expect(xfer(ipc, "sftp_upload")[1]).toEqual({ connId: "c1", localPath: "/home/me/proj", remotePath: "/srv/proj", policy: "newer" });
  });

  it.each([
    ["If size differs", "size"],
    ["If size differs or newer", "sizeOrNewer"],
  ])("folder merge: '%s' goes to the backend as the '%s' rule for the files inside", async (button, policy) => {
    remote["/srv"].push(ent("/srv/proj", "dir"));
    const { ipc } = await setup();
    await dragTo("Local", ["proj"], "Remote");
    await fireEvent.click(screen.getByRole("button", { name: button }));
    await flush();
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/proj", remotePath: "/srv/proj", policy }]);
  });

  it("downloads and uploads follow their own default rule", async () => {
    settings.overwriteDownload = "overwrite";
    settings.overwriteUpload = "skip";
    local["/home/me"].push(ent("/home/me/b.txt"));
    const { ipc } = await setup();
    await dragTo("Remote", ["b.txt"], "Local");
    await dragTo("Local", ["a.txt"], "Remote");
    expect(screen.queryByRole("dialog", { name: "File already exists" })).toBeNull();
    expect(xfer(ipc, "sftp_download").map((a) => a.localPath)).toEqual(["/home/me/b.txt"]);
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("for a folder 'Rename' transfers it under a new name without a file rule; no hint on a file conflict", async () => {
    remote["/srv"].push(ent("/srv/proj", "dir"));
    const { ipc } = await setup();
    await dragTo("Local", ["proj"], "Remote");
    await fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await flush();
    expect(ipc.argsOf("sftp_upload")).toMatchObject([{ remotePath: "/srv/proj (1)", policy: undefined }]);
    await dragTo("Local", ["a.txt"], "Remote");
    expect(ow().textContent).not.toContain("Folders are merged");
  });

  it("no button gets the initial focus, so a stray Enter answers nothing; Overwrite is the last, destructive button", async () => {
    await setup();
    await dragTo("Local", ["a.txt"], "Remote");
    const buttons = within(ow()).getAllByRole("button").filter((b) => b.getAttribute("aria-label") !== "Close");
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(["Skip", "Rename", "Resume", "If newer", "If size differs", "If size differs or newer", "Overwrite"]);
    expect(buttons.filter((b) => b.hasAttribute("autofocus"))).toEqual([]);
    expect(document.activeElement?.textContent).toContain("a.txt already exists");
    expect(ow().textContent).toContain("/srv/a.txt");
    expect(buttons.at(-1)!.classList.contains("btn-danger")).toBe(true);
  });

  it("the question waits until its tab is visible", async () => {
    const { container } = await setup();
    container.inert = true;
    container.setAttribute("inert", "");
    await dragTo("Local", ["a.txt"], "Remote");
    expect(screen.queryByRole("dialog", { name: "File already exists" })).toBeNull();
    container.removeAttribute("inert");
    const before = app.activeId;
    app.activeId = "other";
    await flush();
    expect(ow().textContent).toContain("a.txt already exists");
    app.activeId = before;
  });

  it("a name that is still being transferred is shown as queued, not as an empty file", async () => {
    remote["/srv"] = [];
    await setup({}, { sftp_upload: () => new Promise(() => {}) });
    await dragTo("Local", ["a.txt"], "Remote");
    await dragTo("Local", ["a.txt"], "Remote");
    expect(ow().textContent).toContain("Already in the transfer queue");
    expect(ow().textContent).not.toContain("0 B");
  });

  it("a folder moved within a side can only be skipped or renamed: folders are not merged there", async () => {
    settings.overwriteDownload = "ask";
    local["/home/me"].push(ent("/home/me/in", "dir"));
    local["/home/me/in"] = [ent("/home/me/in/proj", "dir")];
    await setup();
    await fireEvent.click(rowIn("Local", "proj"));
    await fireEvent.keyDown(gridOf("Local"), { key: "x", ctrlKey: true });
    await goTo("Local", "/home/me/in");
    await fireEvent.keyDown(gridOf("Local"), { key: "v", ctrlKey: true });
    await flush();
    expect(ow().textContent).not.toContain("Folders are merged");
    const usable = within(ow()).getAllByRole("button").filter((b) => !(b as HTMLButtonElement).disabled);
    expect(usable.map((b) => b.textContent?.trim() || b.getAttribute("aria-label"))).toEqual(["Close", "Skip", "Rename"]);
    await fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  });

  it("only the items not queued yet are reported when the panel goes away at a question", async () => {
    const { unmount } = await setup();
    await dragTo("Local", ["a.txt", "c.txt"], "Remote");
    await fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
    await flush();
    unmount();
    await flush();
    expect(toasts.map((x) => x.message)).toEqual([expect.stringMatching(/^c\.txt was not transferred/)]);
  });

  it("closing with Esc counts as skip", async () => {
    const { ipc } = await setup();
    await dragTo("Local", ["a.txt"], "Remote");
    await fireEvent.keyDown(document.body, { key: "Escape" });
    await flush();
    expect(screen.queryByRole("dialog", { name: "File already exists" })).toBeNull();
    expect(ipc.called("sftp_upload")).toBe(false);
  });
});

describe("overwrite rules (pure logic)", () => {
  const f = (name: string, size: number, mtime: number | null, kind: FileEntry["kind"] = "file") => ({ ...ent(`/x/${name}`, kind), size, mtime });

  it("uniqueName: number before the extension; folders, no extension and dotfiles; until a free name is found", () => {
    const taken = new Set(["a.txt", "a (1).txt", "a (2).txt"]);
    expect(uniqueName("a.txt", taken, false)).toBe("a (3).txt");
    expect(uniqueName("archive.tar.gz", new Set(), false)).toBe("archive.tar (1).gz");
    expect(uniqueName("project.v2", new Set(), true)).toBe("project.v2 (1)");
    expect(uniqueName("Makefile", new Set(), false)).toBe("Makefile (1)");
    expect(uniqueName(".bashrc", new Set(), false)).toBe(".bashrc (1)");
  });

  it("newer: writes only if the source is newer than the target; skips when the date is unknown", () => {
    const dst = f("a", 5, 100);
    expect(decide("newer", f("a", 5, 101), dst, new Set())).toEqual({ action: "write", name: "a", resume: false });
    expect(decide("newer", f("a", 5, 100), dst, new Set())).toEqual({ action: "skip" });
    expect(decide("newer", f("a", 5, null), dst, new Set())).toEqual({ action: "skip" });
  });

  it("resume: resumes only when the target is a file smaller than the source, otherwise skips", () => {
    expect(decide("resume", f("a", 10, 1), f("a", 4, 1), new Set())).toEqual({ action: "write", name: "a", resume: true });
    expect(decide("resume", f("a", 10, 1), f("a", 10, 1), new Set())).toEqual({ action: "skip" });
    expect(decide("resume", f("a", 10, 1), f("a", 0, 1, "dir"), new Set())).toEqual({ action: "skip" });
    expect(decide("resume", { path: "/x/a", name: "a" }, f("a", 4, 1), new Set())).toEqual({ action: "skip" });
  });

  it("overwrite, rename, skip", () => {
    expect(decide("overwrite", f("a", 1, 1), f("a", 9, 9), new Set())).toEqual({ action: "write", name: "a", resume: false });
    expect(decide("rename", f("a.txt", 1, 1), f("a.txt", 1, 1), new Set(["a.txt"]))).toEqual({
      action: "write",
      name: "a (1).txt",
      resume: false,
    });
    expect(decide("skip", f("a", 1, 1), f("a", 1, 1), new Set())).toEqual({ action: "skip" });
  });
});

describe("FileManager: overwrite rule and dialog options", () => {
  beforeEach(() => {
    local["/home/me"] = [
      { ...ent("/home/me/a.txt"), size: 10, mtime: 200 },
      { ...ent("/home/me/c.txt"), size: 10, mtime: 50 },
    ];
    remote["/srv"].push({ ...ent("/srv/a.txt"), size: 4, mtime: 100 }, { ...ent("/srv/c.txt"), size: 10, mtime: 100 });
  });
  const uploadSel = async (names: string[]) => {
    await fireEvent.click(rowIn("Local", names[0]));
    for (const n of names.slice(1)) await fireEvent.click(rowIn("Local", n), { ctrlKey: true });
    await fireEvent.click(screen.getByRole("button", { name: "Upload" }));
    await fireEvent.click(screen.getByRole("button", { name: uploadCount(names.length) }));
    await flush();
  };

  it("with default rule 'newer' uploads only the newer source without asking", async () => {
    settings.overwriteDownload = settings.overwriteUpload = "newer";
    const { ipc } = await setup();
    await uploadSel(["a.txt", "c.txt"]);
    expect(screen.queryByRole("dialog", { name: "File already exists" })).toBeNull();
    expect(xfer(ipc, "sftp_upload").map((a) => a.remotePath)).toEqual(["/srv/a.txt"]);
  });

  it("files the rule skips are counted on the batch's first job, before or after it was queued", async () => {
    settings.overwriteDownload = settings.overwriteUpload = "newer";
    await setup();
    // c.txt (older, skipped) comes first: the count goes with the enqueue
    await uploadSel(["c.txt", "a.txt"]);
    expect(transfers.map((x) => [x.name, x.skippedByPolicy])).toEqual([["a.txt", 1]]);
    // Said at once as well: the job may fail or be removed before its row shows it
    expect(toasts.map((x) => x.message)).toEqual(["1 skipped"]);
    transfers.splice(0);
    // a.txt is queued first: the later skip updates it
    await uploadSel(["a.txt", "c.txt"]);
    expect(transfers.map((x) => [x.name, x.skippedByPolicy])).toEqual([["a.txt", 1]]);
  });

  it("a lone skipped file queues nothing", async () => {
    settings.overwriteDownload = settings.overwriteUpload = "skip";
    const { ipc } = await setup();
    await uploadSel(["a.txt"]);
    expect(transfers).toEqual([]);
    expect(ipc.called("sftp_upload")).toBe(false);
    expect(toasts.map((x) => x.message)).toEqual(["1 skipped"]);
  });

  it("default rule 'rename': uploads under a new name", async () => {
    settings.overwriteDownload = settings.overwriteUpload = "rename";
    const { ipc } = await setup();
    await uploadSel(["a.txt"]);
    expect(xfer(ipc, "sftp_upload").map((a) => a.remotePath)).toEqual(["/srv/a (1).txt"]);
  });

  it("the dialog shows size/date; Resume is enabled only for a smaller target and sends resume=true", async () => {
    const { ipc } = await setup();
    await uploadSel(["a.txt", "c.txt"]);
    const dlg = screen.getByRole("dialog", { name: "File already exists" });
    expect(within(dlg).getByText("Source")).toBeTruthy();
    expect(within(dlg).getByText("Target")).toBeTruthy();
    // a.txt: the source is newer and larger than the target
    const badges = (label: string) => [...within(dlg).getByText(label).nextElementSibling!.querySelectorAll(".badge")].map((b) => b.textContent);
    expect(badges("Source")).toEqual(["Newer", "Larger"]);
    expect(badges("Target")).toEqual(["Smaller"]);
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await flush();
    // c.txt: target has the same size → Resume disabled
    expect((screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement).disabled).toBe(true);
    // c.txt: same size, the target is newer
    expect(badges("Source")).toEqual([]);
    expect(badges("Target")).toEqual(["Newer"]);
    await fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await flush();
    expect(ipc.argsOf("sftp_upload").map((a) => [a.remotePath, a.resume])).toEqual([
      ["/srv/a.txt", true],
      ["/srv/c (1).txt", false],
    ]);
  });

  it("'If newer' + apply to all handles the remaining conflicts without asking", async () => {
    const { ipc } = await setup();
    await uploadSel(["c.txt", "a.txt"]);
    await fireEvent.click(screen.getByRole("checkbox", { name: "Apply to the remaining 1 conflict in this transfer" }));
    await fireEvent.click(screen.getByRole("button", { name: "If newer" }));
    await flush();
    expect(screen.queryByRole("dialog", { name: "File already exists" })).toBeNull();
    expect(xfer(ipc, "sftp_upload").map((a) => a.remotePath)).toEqual(["/srv/a.txt"]);
  });
});

describe("FileManager: single panel", () => {
  const menuAction = async (row: HTMLElement, name: string) => {
    await fireEvent.contextMenu(row);
    await fireEvent.click(screen.getByRole("menuitem", { name }));
    await flush();
  };

  it("only the narrow remote panel is rendered", async () => {
    await setup({ layout: "single" });
    expect(screen.queryByRole("region", { name: "Local files" })).toBeNull();
    expect(screen.getAllByRole("columnheader")).toHaveLength(2);
    expect(pane("Remote").getAttribute("data-fm-accept")).toBe("0");
    expectAccessibleNames(document.body);
  });

  it("Download asks for a folder and downloads there; nothing when cancelled", async () => {
    const { ipc } = await setup({ layout: "single" });
    dialogOpen.mockResolvedValueOnce(null);
    await menuAction(rowIn("Remote", "b.txt"), "Download");
    expect(ipc.called("sftp_download")).toBe(false);
    dialogOpen.mockResolvedValueOnce("/dl");
    await menuAction(rowIn("Remote", "b.txt"), "Download");
    expect(dialogOpen).toHaveBeenLastCalledWith({ directory: true, title: "Choose download folder" });
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/dl/b.txt" }]);
    // The next download starts in the folder chosen last
    dialogOpen.mockResolvedValueOnce(null);
    await menuAction(rowIn("Remote", "b.txt"), "Download");
    expect(dialogOpen).toHaveBeenLastCalledWith({ directory: true, title: "Choose download folder", defaultPath: "/dl" });
  });

  it("Download still works when storage is unavailable", async () => {
    const { ipc } = await setup({ layout: "single" });
    const denied = () => {
      throw new Error("denied");
    };
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(denied);
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(denied);
    onTestFinished(() => {
      get.mockRestore();
      set.mockRestore();
    });
    dialogOpen.mockResolvedValueOnce("/dl");
    await menuAction(rowIn("Remote", "b.txt"), "Download");
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/dl/b.txt" }]);
  });

  it("the upload does not start when free space is insufficient and the user cancels", async () => {
    const { ipc } = await setup({ layout: "single" }, { sftp_available: () => 0 });
    dialogOpen.mockResolvedValueOnce(["/home/me/a.txt"]);
    ask.mockResolvedValueOnce(false);
    await fireEvent.click(screen.getByRole("button", { name: "Upload files" }));
    await flush();
    expect(ask).toHaveBeenCalledOnce();
    expect(ipc.argsOf("sftp_upload")).toEqual([]);
  });

  it("Upload files with multi-select and Upload folder with one folder call sftp_upload", async () => {
    const { ipc } = await setup({ layout: "single" });
    dialogOpen.mockResolvedValueOnce(["/x/e.txt", "C:\\y\\f.txt"]);
    await fireEvent.click(screen.getByRole("button", { name: "Upload files" }));
    await flush();
    expect(dialogOpen).toHaveBeenLastCalledWith({ multiple: true, title: "Choose files to upload" });
    dialogOpen.mockResolvedValueOnce("/x/proj/");
    await fireEvent.click(screen.getByRole("button", { name: "Upload folder" }));
    await flush();
    expect(dialogOpen).toHaveBeenLastCalledWith({ directory: true, title: "Choose folder to upload" });
    expect(xfer(ipc, "sftp_upload")).toEqual([
      { connId: "c1", localPath: "/x/e.txt", remotePath: "/srv/e.txt" },
      { connId: "c1", localPath: "C:\\y\\f.txt", remotePath: "/srv/f.txt" },
      { connId: "c1", localPath: "/x/proj/", remotePath: "/srv/proj" },
    ]);
  });

  it("Upload files goes into the folder shown when the picker opened", async () => {
    remote["/other"] = [];
    const { ipc } = await setup({ layout: "single" });
    let pick!: (paths: string[]) => void;
    dialogOpen.mockReturnValueOnce(new Promise((r) => (pick = r)));
    await fireEvent.click(screen.getByRole("button", { name: "Upload files" }));
    await goTo("Remote", "/other");
    pick(["/x/e.txt"]);
    await flush();
    expect(xfer(ipc, "sftp_upload").map((a) => a.remotePath)).toEqual(["/srv/e.txt"]);
  });

  it("no upload when file selection is cancelled or fails", async () => {
    const { ipc } = await setup({ layout: "single" });
    dialogOpen.mockResolvedValueOnce(null);
    await fireEvent.click(screen.getByRole("button", { name: "Upload files" }));
    dialogOpen.mockRejectedValueOnce("permission denied");
    await fireEvent.click(screen.getByRole("button", { name: "Upload folder" }));
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);
    expect(toasts.map((t) => t.message)).toEqual(["permission denied"]);
  });

  it("switching between single and dual layout keeps the remote panel and its folder", async () => {
    const m = new SvelteMap([["layout", "single" as "single" | "dual"]]);
    const { ipc } = await setup({ get layout() { return m.get("layout")!; } });
    await goTo("Remote", "/var/log");
    m.set("layout", "dual");
    await flush();
    expect(pathOf("Remote")).toBe("/var/log");
    expect(screen.getByRole("region", { name: "Local files" })).toBeTruthy();
    m.set("layout", "single");
    await flush();
    expect(pathOf("Remote")).toBe("/var/log");
    expect(ipc.argsOf("sftp_list").map((a) => a.path)).toEqual(["/srv", "/var/log"]);
  });

  it("with onCd, 'Go here in terminal' is called with the current remote folder", async () => {
    const onCd = vi.fn();
    await setup({ layout: "single", onCd });
    await fireEvent.contextMenu(within(pane("Remote")).getByRole("grid").parentElement!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Go here in terminal" }));
    expect(onCd).toHaveBeenCalledWith("/srv");
  });
});

describe("FileManager: following the terminal directory (OSC 7)", () => {
  // rerender replaces the whole props object and retriggers the connId-bound home load;
  // a reactive getter changes only followPath, as in the real parent component.
  function follow(initial: string | null, layout: "single" | "dual" = "single") {
    const m = new SvelteMap([["p", initial]]);
    return {
      props: {
        layout,
        get followPath() {
          return m.get("p") ?? null;
        },
      },
      set: async (p: string | null) => {
        m.set("p", p);
        await flush();
      },
    };
  }

  it("the terminal directory given at start is not overwritten by the home response", async () => {
    const { ipc } = await setup(follow("/var/log").props);
    expect(pathOf("Remote")).toBe("/var/log");
    expect(rowIn("Remote", "syslog")).toBeTruthy();
    expect(ipc.argsOf("sftp_list").map((a) => a.path)).toEqual(["/var/log"]);
  });

  it("the remote panel follows when the terminal directory changes", async () => {
    const f = follow(null);
    const { ipc } = await setup(f.props);
    expect(pathOf("Remote")).toBe("/srv");
    await f.set("/var/log");
    expect(pathOf("Remote")).toBe("/var/log");
    await f.set("/");
    expect(pathOf("Remote")).toBe("/");
    expect(ipc.argsOf("sftp_list").map((a) => a.path)).toEqual(["/srv", "/var/log", "/"]);
  });

  it("does not navigate when following is off (null), for non-absolute paths or the same folder", async () => {
    const f = follow("/var/log");
    const { ipc } = await setup(f.props);
    await goTo("Remote", "/srv");
    for (const p of [null, "~/x", "C:\\Users", "relative/dir", "/srv"]) await f.set(p);
    expect(pathOf("Remote")).toBe("/srv");
    expect(ipc.argsOf("sftp_list").map((a) => a.path)).toEqual(["/var/log", "/srv"]);
  });

  it("manual navigation does not block the next terminal change", async () => {
    const f = follow("/var/log");
    await setup(f.props);
    await goTo("Remote", "/srv");
    expect(pathOf("Remote")).toBe("/srv");
    await f.set("/");
    expect(pathOf("Remote")).toBe("/");
  });

  it("a requested folder is shown once, over the followed one, also when it is asked again", async () => {
    const m = new SvelteMap<string, string | null>([["goTo", "/var/log"]]);
    await setup({
      layout: "single",
      followPath: "/srv",
      get goTo() {
        return m.get("goTo") ?? null;
      },
      onwent: () => m.set("goTo", null),
    });
    expect(pathOf("Remote")).toBe("/var/log");
    expect(m.get("goTo")).toBeNull();
    await goTo("Remote", "/srv");
    m.set("goTo", "/var/log");
    await flush();
    expect(pathOf("Remote")).toBe("/var/log");
  });

  it("in dual panel only the remote panel follows", async () => {
    const f = follow(null, "dual");
    const { ipc } = await setup(f.props);
    await f.set("/var/log");
    expect(pathOf("Remote")).toBe("/var/log");
    expect(pathOf("Local")).toBe("/home/me");
    expect(ipc.argsOf("fs_list")).toHaveLength(1);
  });
});

describe("FileManager: hidden tab drop guard and bookmark reset", () => {
  it("OS drops are ignored on a visibility: hidden or zero-sized tab", async () => {
    osDrop.tauri = true;
    settings.confirmTransfer = false;
    const { ipc, container } = await setup({ layout: "single" }, { sftp_upload: () => null });
    const box = pane("Remote").parentElement!;
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200, x: 0, y: 0, toJSON: () => ({}),
    });

    // App.svelte hides inactive tabs with visibility: hidden
    (container as HTMLElement).style.visibility = "hidden";
    osDrop.cb?.({ payload: { type: "drop", paths: ["/tmp/hidden.txt"], position: { x: 50, y: 50 } } });
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);

    // A zero-sized box is ignored too
    (container as HTMLElement).style.visibility = "visible";
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
    });
    osDrop.cb?.({ payload: { type: "drop", paths: ["/tmp/zero.txt"], position: { x: 0, y: 0 } } });
    await flush();
    expect(ipc.called("sftp_upload")).toBe(false);
  });

  it("bookmark list: reorder and remove; Ctrl+D adds; an unnamed one shows its folders", async () => {
    localStorage.setItem("xaxa.fm.bookmarks.s1", JSON.stringify([{ local: "/home/me", remote: "/srv", name: "Home" }, { local: "/dl", remote: "/var/log" }]));
    await setup({ bookmarkScope: "s1" });
    await fireEvent.click(screen.getByRole("button", { name: "Bookmarks (2)" }));
    const list = screen.getByRole("dialog", { name: "Bookmarks" });
    expect((within(list).getByRole("button", { name: "Move Home up" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(within(list).getByRole("button", { name: "Move Home down" }));
    expect(JSON.parse(localStorage.getItem("xaxa.fm.bookmarks.s1")!).map((b: { remote: string }) => b.remote)).toEqual(["/var/log", "/srv"]);
    await fireEvent.click(within(list).getByRole("button", { name: "Remove bookmark /dl ↔ /var/log" }));
    expect(JSON.parse(localStorage.getItem("xaxa.fm.bookmarks.s1")!)).toEqual([{ local: "/home/me", remote: "/srv", name: "Home" }]);
    // Undo puts it back in its place
    expect(toasts.map((x) => [x.message, x.action?.label])).toEqual([["Bookmark removed: /dl ↔ /var/log", "Undo"]]);
    toasts[0].action!.run();
    await flush();
    expect(JSON.parse(localStorage.getItem("xaxa.fm.bookmarks.s1")!).map((b: { remote: string }) => b.remote)).toEqual(["/var/log", "/srv"]);
    // The icon buttons say what they do on hover too
    expect(within(list).getByRole("button", { name: "Move Home up" }).getAttribute("title")).toBe("Move Home up");
    await fireEvent.click(within(list).getByRole("button", { name: "Remove bookmark /dl ↔ /var/log" }));
    expectAccessibleNames(document.body);
    toasts.splice(0);
    await fireEvent.click(within(list).getAllByRole("button", { name: "Close" }).at(-1)!);

    // Ctrl+D works only with focus inside the file manager (not from the terminal or the page)
    await fireEvent.keyDown(window, { key: "d", code: "KeyD", ctrlKey: true });
    expect(toasts).toEqual([]);
    // The current folders are bookmarked already: Ctrl+D says so, and the star shows it
    gridOf("Remote").focus();
    await fireEvent.keyDown(gridOf("Remote"), { key: "d", code: "KeyD", ctrlKey: true });
    expect(toasts.map((x) => x.message)).toEqual(["These folders are already bookmarked."]);
    const star = screen.getByRole("button", { name: "Bookmark these folders" });
    expect(star.getAttribute("aria-pressed")).toBe("true");
    await goTo("Remote", "/var/log");
    expect(star.getAttribute("aria-pressed")).toBe("false");
    gridOf("Remote").focus();
    await fireEvent.keyDown(gridOf("Remote"), { key: "d", code: "KeyD", ctrlKey: true });
    const add = screen.getByRole("dialog", { name: "Add bookmark" });
    await fireEvent.click(within(add).getByRole("button", { name: "Save bookmark" }));
    expect(JSON.parse(localStorage.getItem("xaxa.fm.bookmarks.s1")!).at(-1)).toEqual({ local: "/home/me", remote: "/var/log" });
    // The pressed star removes the bookmark of these folders
    expect(star.getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(star);
    expect(JSON.parse(localStorage.getItem("xaxa.fm.bookmarks.s1")!)).toEqual([{ local: "/home/me", remote: "/srv", name: "Home" }]);
  });

  it("without a scope, bookmarks are keyed by the connection's label (stable across reconnects), not its id", async () => {
    app.connections["c1"] = { label: "user@192.0.2.10", profileId: null, status: "connected" };
    onTestFinished(() => void delete app.connections["c1"]);
    await setup();
    await goTo("Remote", "/var/log");
    await addBookmark("");
    expect(JSON.parse(localStorage.getItem("xaxa.fm.bookmarks.user@192.0.2.10")!)).toEqual([{ local: "/home/me", remote: "/var/log" }]);
    expect(localStorage.getItem("xaxa.fm.bookmarks.c1")).toBeNull();
  });

  it("OS drag enter/over/leave overlay shows only on the visible remote panel", async () => {
    osDrop.tauri = true;
    const { container } = await setup();
    const box = pane("Remote").parentElement!;
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({
      left: 100, right: 400, top: 0, bottom: 300, width: 300, height: 300, x: 100, y: 0, toJSON: () => ({}),
    });

    osDrop.cb?.({ payload: { type: "enter", paths: [], position: { x: 200, y: 100 } } });
    await flush();
    expect(screen.getByText("Drop to upload to /srv")).toBeTruthy();

    osDrop.cb?.({ payload: { type: "over", paths: [], position: { x: 10, y: 100 } } });
    await flush();
    expect(screen.queryByText("Drop to upload to /srv")).toBeNull();

    osDrop.cb?.({ payload: { type: "over", paths: [], position: { x: 200, y: 100 } } });
    await flush();
    expect(screen.getByText("Drop to upload to /srv")).toBeTruthy();

    osDrop.cb?.({ payload: { type: "leave", paths: [], position: { x: 200, y: 100 } } });
    await flush();
    expect(screen.queryByText("Drop to upload to /srv")).toBeNull();

    // Not shown on a hidden tab
    (container as HTMLElement).style.visibility = "hidden";
    osDrop.cb?.({ payload: { type: "enter", paths: [], position: { x: 200, y: 100 } } });
    await flush();
    expect(screen.queryByText("Drop to upload to /srv")).toBeNull();
  });

  it("its commands act on the pane focused last and are listed only while the file manager is in view", async () => {
    const { container, ipc } = await setup();
    const has = (id: ActionId) => commandItems().some((i) => i.action === id);
    const run = async (id: ActionId) => {
      runAction(id);
      await flush();
    };
    expect(has("newFolder")).toBe(true);
    expect(has("fileCopy")).toBe(false);
    await fireEvent.focusIn(gridOf("Local"));
    await fireEvent.click(rowIn("Local", "a.txt"));
    await run("fileFocus");
    expect(document.activeElement).toBe(gridOf("Local"));
    await run("fileCopy");
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Confirm upload" })).getByRole("button", { name: uploadCount(1) }));
    await flush();
    expect(xfer(ipc, "sftp_upload")).toHaveLength(1);
    // Already in the list: the other side
    gridOf("Local").focus();
    await run("fileFocus");
    expect(document.activeElement).toBe(gridOf("Remote"));
    await run("newFolder");
    expect(screen.getByRole("dialog", { name: "New folder" })).toBeTruthy();
    container.dataset.tabPanel = "t1";
    app.activeId = "t2";
    expect(has("newFolder")).toBe(false);
    app.activeId = null;
  });

  it("dual-panel arrow buttons are disabled without a selection and show a count badge with one", async () => {
    await setup();
    const upBtn = screen.getByRole("button", { name: "Upload" }) as HTMLButtonElement;
    const dlBtn = screen.getByRole("button", { name: "Download" }) as HTMLButtonElement;
    expect(upBtn.disabled).toBe(true);
    expect(dlBtn.disabled).toBe(true);

    await fireEvent.click(rowIn("Local", "a.txt"));
    await fireEvent.click(rowIn("Local", "c.txt"), { ctrlKey: true });
    expect(upBtn.disabled).toBe(false);
    expect(upBtn.textContent?.trim()).toBe("2");

    await fireEvent.click(rowIn("Remote", "b.txt"));
    expect(dlBtn.disabled).toBe(false);
    expect(dlBtn.textContent?.trim()).toBe("1");
  });

  it("bookmarks work in single panel too", async () => {
    const view = await setup({ layout: "single", bookmarkScope: "single-bm" });
    await goTo("Remote", "/var/log");
    await addBookmark("");
    view.unmount();

    await setup({ layout: "single", bookmarkScope: "single-bm" });
    expect(pathOf("Remote")).toBe("/srv");
    await fireEvent.click(screen.getByRole("button", { name: "Bookmarks (1)" }));
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Bookmarks" })).getByRole("button", { name: "/var/log" }));
    await flush();
    expect(pathOf("Remote")).toBe("/var/log");
  });
});

describe("FileManager: FTP", () => {
  const ftpSetup = (handlers: Record<string, Handler> = {}) =>
    setup({ protocol: "ftp" }, { ftp_home: () => "/srv", ftp_list: lister(remote), ...handlers });

  it("folders and files go through the queue via ftp_upload; for an existing folder the rule applies to the files inside", async () => {
    settings.overwriteDownload = settings.overwriteUpload = "newer";
    remote["/srv"].push(ent("/srv/proj", "dir"));
    const { ipc } = await ftpSetup({ ftp_upload: () => undefined });
    await dragTo("Local", ["a.txt", "proj"], "Remote");
    expect(ipc.argsOf("ftp_upload").map(({ transferId, ...rest }) => (expect(typeof transferId).toBe("string"), rest))).toEqual([
      { connId: "c1", localPath: "/home/me/proj", remotePath: "/srv/proj", policy: "newer", resume: false, parallel: 2 },
      { connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt", policy: "overwrite", resume: false, parallel: 2 },
    ]);
    expect(ipc.called("sftp_upload")).toBe(false);
    expect(transfers.map((t) => [t.name, t.protocol, t.status])).toEqual([["proj", "ftp", "done"], ["a.txt", "ftp", "done"]]);
  });

  it("the Resume button stays off: FTP does not continue a smaller target it did not write itself", async () => {
    settings.overwriteDownload = settings.overwriteUpload = "ask";
    local["/home/me"] = [{ ...ent("/home/me/a.txt"), size: 10, mtime: 200 }];
    remote["/srv"].push({ ...ent("/srv/a.txt"), size: 4, mtime: 100 });
    const { ipc } = await ftpSetup({ ftp_upload: () => undefined });
    await dragTo("Local", ["a.txt"], "Remote");
    expect((screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
    await flush();
    expect(ipc.argsOf("ftp_upload").map((a) => [a.remotePath, a.resume])).toEqual([["/srv/a.txt", false]]);
  });

  it("the Resume rule resumes files and the files of an existing folder", async () => {
    settings.overwriteDownload = settings.overwriteUpload = "resume";
    local["/home/me"] = [{ ...ent("/home/me/a.txt"), size: 10, mtime: 200 }, ent("/home/me/proj", "dir")];
    remote["/srv"].push({ ...ent("/srv/a.txt"), size: 4, mtime: 100 }, ent("/srv/proj", "dir"));
    const { ipc } = await ftpSetup({ ftp_upload: () => undefined });
    await dragTo("Local", ["a.txt", "proj"], "Remote");
    expect(ipc.argsOf("ftp_upload").map((a) => [a.remotePath, a.resume, a.policy])).toEqual([
      ["/srv/proj", true, "overwrite"],
      ["/srv/a.txt", true, "overwrite"],
    ]);
  });

  it("dragging a file to the window edge downloads it via ftp_download, then starts the desktop drag", async () => {
    let finish!: () => void;
    const { ipc, container } = await ftpSetup({
      sftp_drag_prepare: () => "/tmp/cache",
      ftp_download: () => new Promise<void>((resolve) => { finish = resolve; }),
      sftp_drag_start: () => undefined,
    });
    const mouse = { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1 };
    await fireEvent.pointerDown(rowIn("Remote", "b.txt"), { ...mouse, clientX: 120, clientY: 90 });
    await fireEvent.pointerMove(document.body, { ...mouse, clientX: innerWidth - 10, clientY: 90 });
    await flush();
    const [batch] = ipc.argsOf("sftp_drag_prepare");
    expect(ipc.argsOf("ftp_download")).toMatchObject([{ localPath: "/tmp/cache/b.txt", remotePath: "/srv/b.txt", policy: "overwrite" }]);
    expect(ipc.called("sftp_download")).toBe(false);
    expect(container.querySelector(".\\*\\*\\:cursor-progress")).toBeTruthy();
    finish();
    await flush();
    expect(ipc.argsOf("sftp_drag_start")).toEqual([batch]);
    expect(container.querySelector(".\\*\\*\\:cursor-progress")).toBeNull();
  });

  it("the permissions menu opens for Unix listings and calls ftp_chmod", async () => {
    remote["/srv"] = [{ ...ent("/srv/b.txt"), perms: 0o644 }, ent("/srv/d.txt")];
    const { ipc } = await ftpSetup({ ftp_chmod: () => undefined });
    await fireEvent.contextMenu(rowIn("Remote", "d.txt"));
    expect(screen.queryByRole("menuitem", { name: "Permissions…" })).toBeNull();
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await fireEvent.contextMenu(rowIn("Remote", "b.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Permissions…" }));
    await fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await flush();
    expect(ipc.argsOf("ftp_chmod")).toEqual([{ connId: "c1", path: "/srv/b.txt", mode: 0o644 }]);
  });
});

describe("FileManager: keyboard, clipboard, compare and OS drops", () => {
  const selectedIn = (side: "Local" | "Remote") =>
    within(gridOf(side))
      .getAllByRole("row")
      .filter((r) => r.getAttribute("aria-selected") === "true")
      .map((r) => (r as HTMLTableRowElement).cells[0].querySelector("[data-name]")?.textContent);

  it("F6 / Ctrl+Enter copy the selection to the other side, Shift+F6 moves it (the source is deleted once done); Tab switches panes", async () => {
    settings.confirmTransfer = false;
    const { ipc } = await setup({}, { sftp_remove: () => {} });
    await fireEvent.click(rowIn("Local", "a.txt"));
    await fireEvent.keyDown(gridOf("Local"), { key: "F6" });
    await flush();
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/a.txt", remotePath: "/srv/a.txt" }]);
    expect(ipc.called("fs_remove")).toBe(false);

    await fireEvent.click(rowIn("Local", "c.txt"));
    await fireEvent.keyDown(gridOf("Local"), { key: "Enter", ctrlKey: true });
    await flush();
    expect(xfer(ipc, "sftp_upload").at(-1)).toEqual({ connId: "c1", localPath: "/home/me/c.txt", remotePath: "/srv/c.txt" });

    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.keyDown(gridOf("Remote"), { key: "F6", shiftKey: true });
    await flush();
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/b.txt", localPath: "/home/me/b.txt" }]);
    expect(ipc.argsOf("sftp_remove")).toEqual([{ connId: "c1", path: "/srv/b.txt", recursive: false }]);

    gridOf("Local").focus();
    await fireEvent.keyDown(gridOf("Local"), { key: "Tab" });
    expect(document.activeElement).toBe(gridOf("Remote"));
    // Tab in the second (remote) pane is not trapped: the browser moves focus on
    expect((await fireEvent.keyDown(gridOf("Remote"), { key: "Tab" })) as boolean).toBe(true);
    expect(document.activeElement).toBe(gridOf("Remote"));
  });

  it("a failed move transfer keeps its source", async () => {
    settings.confirmTransfer = false;
    const { ipc } = await setup({}, { sftp_download: () => Promise.reject("err.sftp.error"), sftp_remove: () => {} });
    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.keyDown(gridOf("Remote"), { key: "F6", shiftKey: true });
    await flush();
    expect(ipc.called("sftp_download")).toBe(true);
    expect(ipc.called("sftp_remove")).toBe(false);
  });

  it("a move that finished over a new connection after a reconnect keeps its source and says so", async () => {
    settings.confirmTransfer = false;
    let finish!: () => void;
    const { ipc, unmount } = await setup({}, { sftp_download: () => new Promise<void>((r) => (finish = r)), sftp_remove: () => {} });
    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.keyDown(gridOf("Remote"), { key: "F6", shiftKey: true });
    await flush();
    unmount();
    transfers[0].connId = "c2";
    finish();
    await flush();
    expect(ipc.called("sftp_remove")).toBe(false);
    expect(toasts.map((x) => x.message)).toEqual(["“b.txt” was transferred but not removed from the server: the connection was replaced during the transfer."]);
  });

  it("a move that ends after the panel switched to another server deletes on its own connection only", async () => {
    settings.confirmTransfer = false;
    let finish!: () => void;
    const { ipc, rerender } = await setup({}, { sftp_download: () => new Promise<void>((r) => (finish = r)), sftp_remove: () => {} });
    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.keyDown(gridOf("Remote"), { key: "F6", shiftKey: true });
    await flush();
    await rerender({ connId: "c2" });
    finish();
    await flush();
    expect(ipc.argsOf("sftp_remove")).toEqual([{ connId: "c1", path: "/srv/b.txt", recursive: false }]);
  });

  it("a cut stays on offer when its transfer is cancelled, and ends once the move starts", async () => {
    const { ipc } = await setup({}, { sftp_remove: () => {} });
    const paste = () => fireEvent.keyDown(gridOf("Local"), { key: "v", ctrlKey: true });
    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.keyDown(gridOf("Remote"), { key: "x", ctrlKey: true });
    await paste();
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Confirm download" })).getByRole("button", { name: "Cancel" }));
    await paste();
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Confirm download" })).getByRole("button", { name: "Download 1 item" }));
    await flush();
    expect(xfer(ipc, "sftp_download")).toHaveLength(1);
    await paste();
    await flush();
    expect(screen.queryByRole("dialog", { name: "Confirm download" })).toBeNull();
  });

  it("Copy differences leaves out hidden files the panes do not show", async () => {
    localStorage.removeItem("xaxa.fm.showHidden");
    settings.confirmTransfer = false;
    local["/home/me"].push(ent("/home/me/.env"));
    const { ipc } = await setup();
    await fireEvent.click(screen.getByRole("button", { name: "Compare folders" }));
    await fireEvent.focusIn(gridOf("Local"));
    await fireEvent.click(screen.getByRole("button", { name: "Copy differences to remote" }));
    await flush();
    expect(ipc.argsOf("sftp_upload").map((a) => a.localPath)).not.toContain("/home/me/.env");
    expect(ipc.argsOf("sftp_upload").map((a) => a.localPath)).toContain("/home/me/a.txt");
  });

  it("a mirror that fails halfway refreshes the pane it changed", async () => {
    local["/home/me"] = [];
    let removed = 0;
    const { ipc } = await setup({}, { sftp_remove: () => (removed++ ? Promise.reject("busy") : undefined) });
    await fireEvent.click(screen.getByRole("button", { name: "Compare folders" }));
    await fireEvent.click(screen.getByRole("button", { name: "Sync preview" }));
    await flush();
    const mirror = screen.getByRole("dialog", { name: "Sync preview" });
    await fireEvent.click(within(mirror).getByRole("button", { name: "Copy differences to remote" }));
    await flush();
    await fireEvent.click(within(mirror).getByRole("checkbox", { name: /Delete extra items at destination/ }));
    await fireEvent.click(within(mirror).getByRole("button", { name: "Delete permanently (2)" }));
    await flush();
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Confirm deletion" })).getByRole("button", { name: "Delete permanently" }));
    await flush();
    expect(within(mirror).getByRole("alert").textContent).toBe("busy");
    expect(ipc.calls.map((c) => c.cmd).lastIndexOf("sftp_list") > ipc.calls.map((c) => c.cmd).lastIndexOf("sftp_remove")).toBe(true);
  });

  it("moved sources that cannot be removed share one toast", async () => {
    settings.confirmTransfer = false;
    const { ipc } = await setup({}, { sftp_remove: () => Promise.reject("busy") });
    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.click(rowIn("Remote", "d.txt"), { ctrlKey: true });
    await fireEvent.keyDown(gridOf("Remote"), { key: "F6", shiftKey: true });
    await flush();
    expect(ipc.argsOf("sftp_remove").map((a) => a.path)).toEqual(["/srv/b.txt", "/srv/d.txt"]);
    expect(toasts.map((x) => x.message)).toEqual(["2 of 2 items failed: b.txt: busy"]);
  });

  it("several moved folders with skipped entries share one 'not removed' toast", async () => {
    settings.confirmTransfer = false;
    const skipped = `err.sftp.skipped|${JSON.stringify({ count: 1, names: "link", items: JSON.stringify([{ rel: "x/link", error: "err.sftp.notRegular" }]) })}`;
    await setup({}, { sftp_download: () => Promise.reject(skipped), sftp_remove: () => {} });
    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.click(rowIn("Remote", "d.txt"), { ctrlKey: true });
    await fireEvent.keyDown(gridOf("Remote"), { key: "F6", shiftKey: true });
    await flush();
    expect(toasts.filter((x) => x.kind === "info").map((x) => x.message))
      .toEqual(["2 sources were not removed: some items were not moved (see Transfers)."]);
  });

  it("a queued file carries its known size for the overall progress; a folder's stays unknown", async () => {
    settings.confirmTransfer = false;
    local["/home/me"][0] = { ...ent("/home/me/a.txt"), size: 1234 };
    await setup({}, { sftp_upload: () => new Promise(() => {}) });
    await fireEvent.click(rowIn("Local", "a.txt"));
    await fireEvent.click(rowIn("Local", "proj"), { ctrlKey: true });
    await fireEvent.keyDown(gridOf("Local"), { key: "F6" });
    await flush();
    expect(Object.fromEntries(transfers.map((x) => [x.name, x.total]))).toEqual({ "a.txt": 1234, proj: 0 });
  });

  it("the mirror's delete confirmation counts and lists the items to delete", async () => {
    local["/home/me"] = [];
    const { ipc } = await setup({}, { sftp_remove: () => {} });
    await fireEvent.click(screen.getByRole("button", { name: "Compare folders" }));
    await fireEvent.click(screen.getByRole("button", { name: "Sync preview" }));
    await flush();
    const mirror = screen.getByRole("dialog", { name: "Sync preview" });
    await fireEvent.click(within(mirror).getByRole("button", { name: "Copy differences to remote" }));
    await flush();
    await fireEvent.click(within(mirror).getByRole("checkbox", { name: /Delete extra items at destination/ }));
    await fireEvent.click(within(mirror).getByRole("button", { name: "Delete permanently (2)" }));
    await flush();
    const dlg = screen.getByRole("dialog", { name: "Confirm deletion" });
    expect(dlg.textContent).toContain("Items to permanently delete at the destination: 2. This cannot be undone.");
    expect(within(dlg).getAllByRole("listitem").map((li) => li.textContent?.trim())).toEqual(["/srv/b.txt", "/srv/d.txt"]);
    expect(ipc.called("sftp_remove")).toBe(false);
    await fireEvent.click(within(dlg).getByRole("button", { name: "Delete permanently" }));
    await flush();
    expect(ipc.argsOf("sftp_remove").map((a) => a.path)).toEqual(["/srv/b.txt", "/srv/d.txt"]);
  });

  it("the mirror's exclude mask leaves matching items out and is kept for the next preview", async () => {
    local["/home/me"] = [];
    const { ipc } = await setup({}, { sftp_remove: () => {} });
    await fireEvent.click(screen.getByRole("button", { name: "Compare folders" }));
    await fireEvent.click(screen.getByRole("button", { name: "Sync preview" }));
    await flush();
    const mirror = () => screen.getByRole("dialog", { name: "Sync preview" });
    await fireEvent.click(within(mirror()).getByRole("button", { name: "Copy differences to remote" }));
    await flush();
    const mask = () => within(mirror()).getByRole("textbox", { name: "Exclude" }) as HTMLInputElement;
    await fireEvent.input(mask(), { target: { value: "*.log, b*" } });
    await fireEvent.change(mask());
    await flush();
    await fireEvent.click(within(mirror()).getByRole("checkbox", { name: /Delete extra items at destination \(1\)/ }));
    await fireEvent.click(within(mirror()).getByRole("button", { name: "Delete permanently (1)" }));
    await flush();
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Confirm deletion" })).getByRole("button", { name: "Delete permanently" }));
    await flush();
    expect(ipc.argsOf("sftp_remove").map((a) => a.path)).toEqual(["/srv/d.txt"]);
    await fireEvent.click(screen.getByRole("button", { name: "Sync preview" }));
    await flush();
    expect(mask().value).toBe("*.log, b*");
    // The mask is kept per connection for the app run (module-wide): clear it so later tests see every item
    await fireEvent.input(mask(), { target: { value: "" } });
    await fireEvent.change(mask());
    await flush();
  });

  it("a moved folder with skipped entries (links, special files) keeps its source and says so", async () => {
    settings.confirmTransfer = false;
    const skipped = `err.sftp.skipped|${JSON.stringify({ count: 1, names: "link", items: JSON.stringify([{ rel: "b.txt/link", error: "err.sftp.notRegular" }]) })}`;
    const { ipc } = await setup({}, { sftp_download: () => Promise.reject(skipped), sftp_remove: () => {} });
    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.keyDown(gridOf("Remote"), { key: "F6", shiftKey: true });
    await flush();
    expect(ipc.called("sftp_remove")).toBe(false);
    expect(toasts.map((x) => x.message)).toContain("“b.txt” was not removed: some items were not moved (see Transfers).");
  });

  it("a move whose skipped entries were retried successfully still keeps its source", async () => {
    settings.confirmTransfer = false;
    const skipped = `err.sftp.skipped|${JSON.stringify({ count: 1, names: "x", items: JSON.stringify([{ rel: "x", error: "err.fs.denied" }]) })}`;
    let runs = 0;
    const { ipc } = await setup({}, { sftp_download: () => (runs++ ? undefined : Promise.reject(skipped)), sftp_remove: () => {} });
    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.keyDown(gridOf("Remote"), { key: "F6", shiftKey: true });
    await flush();
    retryFailedItems(transfers[0].id);
    await flush();
    expect(runs).toBe(2);
    expect(transfers[0]).toMatchObject({ status: "done", retried: 1 });
    expect(ipc.called("sftp_remove")).toBe(false);
  });

  it.each(["skip", "newer", "size", "sizeOrNewer", "overwrite"] as const)(
    "a folder moved onto an existing one under the '%s' rule is deleted only when every file was written",
    async (rule) => {
      settings.confirmTransfer = false;
      settings.overwriteUpload = rule;
      remote["/srv"].push(ent("/srv/proj", "dir"));
      const files = (local["/home/me/proj"] = [ent("/home/me/proj/kept.txt"), ent("/home/me/proj/changed.txt"), ent("/home/me/proj/sub", "dir")]);
      local["/home/me/proj/sub"] = [ent("/home/me/proj/sub/deep.txt")];
      const { ipc } = await setup({}, {
        sftp_upload: () => {
          // Written while the folder is transferred
          local["/home/me/proj"] = [files[0], { ...files[1], size: 99 }, files[2], ent("/home/me/proj/new.txt")];
        },
        fs_remove_moved: () => false,
      });
      await fireEvent.click(rowIn("Local", "proj"));
      await fireEvent.keyDown(gridOf("Local"), { key: "F6", shiftKey: true });
      await flush();
      expect(ipc.argsOf("sftp_upload").map((a) => a.policy)).toEqual([rule]);
      // Never more than what was there before and is unchanged
      expect(ipc.argsOf("fs_remove_moved")).toEqual(rule === "overwrite"
        ? [{ path: "/home/me/proj", files: ["/home/me/proj/kept.txt", "/home/me/proj/sub/deep.txt"], dirs: ["/home/me/proj", "/home/me/proj/sub"] }]
        : []);
      expect(toasts.at(-1)?.message).toContain("“proj” was not removed");
    },
  );

  /** Moves the files of one side to the other; `during` runs while each is transferred */
  async function moveFiles(side: "Local" | "Remote", protocol: "sftp" | "ftp" | "s3" | "webdav", files: string[], during: (name: string) => void) {
    settings.confirmTransfer = false;
    const list = lister(remote);
    const run = (a: Record<string, unknown>) => during(String(side === "Local" ? a.localPath : a.remotePath).split("/").pop()!);
    const { ipc } = await setup({ protocol }, {
      ftp_home: () => "/srv", s3_home: () => "/srv", webdav_home: () => "/srv",
      ftp_list: list, s3_list: list, webdav_list: (a) => ({ entries: list(a), etags: {} }),
      [`${protocol}_upload`]: run, [`${protocol}_download`]: run,
      fs_remove: () => {}, sftp_remove: () => {}, ftp_remove: () => {}, s3_delete: () => {}, webdav_delete: () => {},
    });
    await fireEvent.click(rowIn(side, files[0]));
    for (const name of files.slice(1)) await fireEvent.click(rowIn(side, name), { ctrlKey: true });
    await fireEvent.keyDown(gridOf(side), { key: "F6", shiftKey: true });
    await flush();
    return (side === "Local" ? ["fs_remove"] : ["sftp_remove", "ftp_remove", "s3_delete", "webdav_delete"])
      .flatMap((cmd) => ipc.argsOf(cmd).map((a) => a.path));
  }
  const kept = (name: string) => `“${name}” was not removed: some items were not moved (see Transfers).`;

  it.each(["sftp", "ftp", "s3", "webdav"] as const)("%s: of several moved files, one that changed during its transfer is kept, on both sides", async (protocol) => {
    const change = (dir: FileEntry[], name: string, by: Partial<FileEntry>) => Object.assign(dir.find((e) => e.name === name)!, by);
    expect(await moveFiles("Local", protocol, ["a.txt", "c.txt"], (name) => {
      if (name === "a.txt") change(local["/home/me"], name, { mtime: 5 });
    })).toEqual(["/home/me/c.txt"]);
    expect(toasts.map((x) => x.message)).toContain(kept("a.txt"));
    cleanup();
    toasts.length = 0;
    expect(await moveFiles("Remote", protocol, ["b.txt", "d.txt"], (name) => {
      if (name === "d.txt") change(remote["/srv"], name, { size: 99 });
    })).toEqual(["/srv/b.txt"]);
    expect(toasts.map((x) => x.message)).toContain(kept("d.txt"));
  });

  it("a moved file whose state cannot be read again is kept; one that is already gone is not reported", async () => {
    const listing = local["/home/me"];
    expect(await moveFiles("Local", "sftp", ["a.txt"], () => delete local["/home/me"])).toEqual([]);
    expect(toasts.map((x) => x.message)).toContain(kept("a.txt"));
    cleanup();
    toasts.length = 0;
    local["/home/me"] = listing;
    expect(await moveFiles("Local", "sftp", ["c.txt"], () => {
      local["/home/me"] = listing.filter((e) => e.name !== "c.txt");
    })).toEqual([]);
    expect(toasts.map((x) => x.message)).toEqual([]);
  });

  it("Ctrl+C in one pane and Ctrl+V in the other transfers after the confirmation", async () => {
    const { ipc } = await setup();
    await fireEvent.click(rowIn("Remote", "d.txt"));
    await fireEvent.keyDown(gridOf("Remote"), { key: "c", ctrlKey: true });
    await fireEvent.keyDown(gridOf("Local"), { key: "v", ctrlKey: true });
    await flush();
    const dlg = screen.getByRole("dialog", { name: "Confirm download" });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Download 1 item" }));
    await flush();
    expect(xfer(ipc, "sftp_download")).toEqual([{ connId: "c1", remotePath: "/srv/d.txt", localPath: "/home/me/d.txt" }]);
  });

  it("compare: Select differences marks both panes; Copy differences copies from the pane used last", async () => {
    remote["/srv"].push(ent("/srv/a.txt"));
    const { ipc } = await setup();
    await fireEvent.click(screen.getByRole("button", { name: "Compare folders" }));
    await fireEvent.click(screen.getByRole("button", { name: "Select differences" }));
    expect(selectedIn("Local")).toEqual(["proj", "c.txt"]);
    expect(selectedIn("Remote")).toEqual(["b.txt", "d.txt"]);
    // The badges carry a full description for screen readers
    expect(within(rowIn("Local", "c.txt")).getByText("Only on this side")).toBeTruthy();

    await fireEvent.focusIn(gridOf("Remote"));
    await fireEvent.click(screen.getByRole("button", { name: "Copy differences to local" }));
    const dlg = screen.getByRole("dialog", { name: "Confirm download" });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Download 2 items" }));
    await flush();
    expect(xfer(ipc, "sftp_download").map((x) => x.remotePath)).toEqual(["/srv/b.txt", "/srv/d.txt"]);
  });

  it("compare by size: Copy differences asks before overwriting a newer target even when the rule is Overwrite", async () => {
    settings.overwriteDownload = settings.overwriteUpload = "overwrite";
    settings.confirmTransfer = false;
    local["/home/me"][0] = { ...ent("/home/me/a.txt"), size: 1, mtime: 1_000_000 };
    remote["/srv"].push({ ...ent("/srv/a.txt"), size: 5, mtime: 2_000_000 });
    const { ipc } = await setup();
    await fireEvent.click(screen.getByRole("button", { name: "Compare folders" }));
    await fireEvent.focusIn(gridOf("Local"));
    await fireEvent.click(screen.getByRole("button", { name: "Copy differences to remote" }));
    await flush();
    expect(screen.getByRole("dialog", { name: "File already exists" })).toBeTruthy();
    expect(xfer(ipc, "sftp_upload").map((x) => x.remotePath)).not.toContain("/srv/a.txt");
    await fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await flush();
    // Only the missing items are copied
    expect(xfer(ipc, "sftp_upload").map((x) => x.remotePath)).not.toContain("/srv/a.txt");
    expect(xfer(ipc, "sftp_upload").map((x) => x.remotePath)).toContain("/srv/c.txt");
  });

  it("compare pairs names case-insensitively when the local folder is on Windows", async () => {
    remote["/srv"].push(ent("/srv/A.TXT"));
    await setup({ initialPaths: { local: "C:\\Users\\me", remote: "/srv" } });
    expect(pathOf("Local")).toBe("C:\\Users\\me");
    await fireEvent.click(screen.getByRole("button", { name: "Compare folders" }));
    expect(within(rowIn("Local", "a.txt")).queryByText("Only here")).toBeNull();
    expect(within(rowIn("Remote", "A.TXT")).queryByText("Only here")).toBeNull();
    expect(within(rowIn("Remote", "b.txt")).getByText("Only here")).toBeTruthy();
  });

  it("an OS drop onto the local panel copies into its folder; onto a remote folder row it uploads into that folder", async () => {
    osDrop.tauri = true;
    settings.confirmTransfer = false;
    remote["/srv"].push(ent("/srv/up", "dir"));
    remote["/srv/up"] = [];
    local["/home/me/Desktop"] = [ent("/home/me/Desktop/note.txt")];
    const { ipc } = await setup({}, { fs_copy: () => {} });
    vi.spyOn(pane("Remote").parentElement!, "getBoundingClientRect").mockReturnValue({ left: 100, right: 400, top: 0, bottom: 300, width: 300, height: 300 } as DOMRect);
    vi.spyOn(pane("Local").parentElement!, "getBoundingClientRect").mockReturnValue({ left: 0, right: 99, top: 0, bottom: 300, width: 99, height: 300 } as DOMRect);
    const at = (x: number) => ({ x, y: 100 });
    const hit = { el: null as Element | null };
    document.elementFromPoint = () => hit.el;
    onTestFinished(() => void delete (document as { elementFromPoint?: unknown }).elementFromPoint);

    hit.el = (rowIn("Remote", "up") as HTMLTableRowElement).cells[0];
    osDrop.cb?.({ payload: { type: "over", paths: [], position: at(200) } });
    await flush();
    expect(screen.getByText("Drop to upload to /srv/up")).toBeTruthy();
    expect(rowIn("Remote", "up").className).toContain("outline-primary-500");
    osDrop.cb?.({ payload: { type: "drop", paths: ["/home/me/Desktop/note.txt"], position: at(200) } });
    await flush();
    expect(xfer(ipc, "sftp_upload")).toEqual([{ connId: "c1", localPath: "/home/me/Desktop/note.txt", remotePath: "/srv/up/note.txt" }]);

    hit.el = pane("Local");
    osDrop.cb?.({ payload: { type: "over", paths: [], position: at(50) } });
    await flush();
    expect(screen.getByText("Drop to copy to /home/me")).toBeTruthy();
    osDrop.cb?.({ payload: { type: "drop", paths: ["/home/me/Desktop/note.txt"], position: at(50) } });
    await flush();
    expect(ipc.argsOf("fs_copy")).toEqual([{ from: "/home/me/Desktop/note.txt", to: "/home/me/note.txt" }]);
  });

  it("a move within the remote pane asks about a name conflict with the overwrite dialog; Overwrite replaces the file", async () => {
    remote["/srv"].push(ent("/srv/sub", "dir"));
    remote["/srv/sub"] = [ent("/srv/sub/b.txt")];
    const { ipc } = await setup({}, { sftp_remove: () => {}, sftp_rename: () => {} });
    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.keyDown(gridOf("Remote"), { key: "x", ctrlKey: true });
    await fireEvent.dblClick(rowIn("Remote", "sub"));
    await flush();
    await fireEvent.keyDown(gridOf("Remote"), { key: "v", ctrlKey: true });
    await flush();
    const dlg = screen.getByRole("dialog", { name: "File already exists" });
    expect((within(dlg).getByRole("button", { name: "Resume" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(within(dlg).getByRole("button", { name: "Overwrite" }));
    await flush();
    // The old file is set aside and deleted only once the move worked
    const aside = ipc.argsOf("sftp_rename")[0].to;
    expect(aside).toMatch(/^\/srv\/sub\/\.b\.txt\.xaxa-.+\.bak$/);
    expect(ipc.argsOf("sftp_rename")).toEqual([
      { connId: "c1", from: "/srv/sub/b.txt", to: aside },
      { connId: "c1", from: "/srv/b.txt", to: "/srv/sub/b.txt" },
    ]);
    expect(ipc.argsOf("sftp_remove")).toEqual([{ connId: "c1", path: aside, recursive: false }]);
    expect(within(pane("Remote")).getByText("Moved 1 item to /srv/sub")).toBeTruthy();
  });
});

describe("Sync preview", () => {
  const item = (name: string, kind: FileEntry["kind"] = "file", size = 1): FileEntry =>
    ({ name, kind, path: "/" + name, size, mtime: 0, perms: null });
  it("matches subfolders and lists an extra folder after its children", async () => {
    const plan = await mirrorPlan("/l", "/r", true, "size",
      async (path) => path === "/l" ? [item("d", "dir"), item("link", "symlink")] : [item("a")],
      async (path) => path === "/r" ? [item("d", "dir"), item("extra", "dir")] : [item("a", "file", 2)], () => false);
    expect(plan.map((row) => [row.action, row.to])).toEqual([
      ["copy", "/r/d/a"], ["delete", "/r/extra/a"], ["delete", "/r/extra"], ["skip", "/r/link"],
    ]);
  });
  it("does not trust a path supplied by the server and skips unusable or ambiguous names", async () => {
    for (const entries of [[item("..")], [item("a/b")], [item("a"), item("a")]]) {
      const plan = await mirrorPlan("/l", "/r", false, "time", async () => [], async () => [...entries, item("ok")], () => false);
      expect(plan.map((row) => [row.action, row.badName ?? false])).toEqual([["skip", true], ["copy", false]]);
      // The mask leaves a bad name out like any other
      expect(await mirrorPlan("/l", "/r", false, "time", async () => [], async () => entries, () => false, "a .*")).toEqual([]);
    }
    const [newer] = await mirrorPlan("/l", "/r", true, "time", async () => [item("x")], async () => [{ ...item("x"), mtime: 10 }], () => false);
    expect(newer).toMatchObject({ action: "copy", newer: true });
    const [row] = await mirrorPlan("/l", "/r", false, "time", async () => [],
      async () => [{ ...item("x"), path: "/outside" }], () => false);
    expect([row.from, row.to]).toEqual(["/r/x", "/l/x"]);
  });
  it("lists several folders at once, keeps the order of the names and stops at the first error", async () => {
    let open = 0, most = 0, reads = 0;
    const read = (fail = "") => async (path: string) => {
      reads++;
      most = Math.max(most, ++open);
      // The first folders answer last
      await new Promise((r) => setTimeout(r, path.endsWith("d0") ? 15 : 1));
      open--;
      if (path === fail) throw "err.fs.denied";
      return path === "/l" ? Array.from({ length: 9 }, (_, i) => item(`d${i}`, "dir")) : [item("f")];
    };
    const plan = await mirrorPlan("/l", "/r", true, "size", read(), async () => [], () => false, "", 4);
    expect(plan.filter((row) => row.action === "copy").map((row) => row.to)).toEqual(Array.from({ length: 9 }, (_, i) => `/r/d${i}/f`));
    expect(most).toBe(4);
    reads = 0;
    await expect(mirrorPlan("/l", "/r", true, "size", read("/l/d1"), async () => [], () => false, "", 2)).rejects.toBe("err.fs.denied");
    await new Promise((r) => setTimeout(r, 30));
    expect(reads).toBeLessThan(6);
  });
  it("excluded names are neither copied nor deleted, and an excluded folder is not entered", async () => {
    const read = vi.fn(async (path: string) => path === "/l" ? [item("keep"), item("app.log"), item("cache", "dir")] : [item("x")]);
    const plan = await mirrorPlan("/l", "/r", true, "size", read,
      async () => [item("old.log"), item("extra")], () => false, "*.log cache");
    expect(plan.map((row) => [row.action, row.to])).toEqual([["delete", "/r/extra"], ["copy", "/r/keep"]]);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("an extra folder that still holds something not deleted is kept, with the folders above it", async () => {
    const tree: Record<string, FileEntry[]> = {
      "/r": [item("empty", "dir"), item("link", "dir"), item("old", "dir"), item("z")],
      "/r/empty": [],
      "/r/link": [item("l", "symlink")],
      "/r/old": [item("a.txt"), item("sub", "dir")],
      "/r/old/sub": [item("b.log"), item("c.txt")],
    };
    const plan = await mirrorPlan("/l", "/r", true, "size", async () => [], async (path) => tree[path], () => false, "*.log");
    expect(plan.map((row) => [row.action, row.to])).toEqual([
      ["delete", "/r/empty"], ["skip", "/r/link/l"], ["delete", "/r/old/a.txt"], ["delete", "/r/old/sub/c.txt"], ["delete", "/r/z"],
    ]);
  });
});

describe("FileManager: S3/WebDAV", () => {
  const s3Setup = (props: Record<string, unknown> = {}, handlers: Record<string, Handler> = {}) =>
    setup({ protocol: "s3", ...props }, { s3_home: () => "/srv", s3_list: lister(remote), s3_upload: () => undefined, ...handlers });

  it("folders are left out with one notice for all of them; the files still go", async () => {
    local["/home/me"].push(ent("/home/me/docs", "dir"));
    const { ipc } = await s3Setup();
    await dragTo("Local", ["a.txt", "proj", "docs"], "Remote");
    expect(ipc.argsOf("s3_upload").map((a) => a.localPath)).toEqual(["/home/me/a.txt"]);
    expect(toasts.map((x) => x.message)).toEqual(["2 folders were skipped: this protocol transfers files only."]);
  });

  it("moving a remote WebDAV folder downloads and deletes nothing", async () => {
    settings.confirmTransfer = false;
    remote["/srv"].push(ent("/srv/proj", "dir"));
    const list = lister(remote);
    const { ipc } = await setup({ protocol: "webdav" }, {
      webdav_home: () => "/srv",
      webdav_list: (a) => ({ entries: list(a), etags: {} }),
      webdav_download: () => undefined,
      webdav_delete: () => undefined,
    });
    await fireEvent.click(rowIn("Remote", "proj"));
    await fireEvent.keyDown(gridOf("Remote"), { key: "F6", shiftKey: true });
    await flush();
    expect(ipc.called("webdav_download")).toBe(false);
    expect(ipc.called("webdav_delete")).toBe(false);
    expect(toasts.map((x) => x.message)).toEqual(["1 folder was skipped: this protocol transfers files only."]);
  });

  it("a moved WebDAV file is deleted only after its download succeeded", async () => {
    settings.confirmTransfer = false;
    const list = lister(remote);
    let fail = true;
    const { ipc } = await setup({ protocol: "webdav" }, {
      webdav_home: () => "/srv",
      webdav_list: (a) => ({ entries: list(a), etags: {} }),
      webdav_download: () => (fail ? Promise.reject("err.sftp.error") : undefined),
      webdav_delete: () => undefined,
    });
    await fireEvent.click(rowIn("Remote", "b.txt"));
    await fireEvent.keyDown(gridOf("Remote"), { key: "F6", shiftKey: true });
    await flush();
    expect(ipc.called("webdav_download")).toBe(true);
    expect(ipc.called("webdav_delete")).toBe(false);

    fail = false;
    await fireEvent.click(rowIn("Remote", "d.txt"));
    await fireEvent.keyDown(gridOf("Remote"), { key: "F6", shiftKey: true });
    await flush();
    expect(ipc.argsOf("webdav_delete").map((a) => a.path)).toEqual(["/srv/d.txt"]);
  });

  it("offers Upload files but not Upload folder", async () => {
    await s3Setup({ layout: "single" });
    expect(screen.getByRole("button", { name: "Upload files" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Upload folder" })).toBeNull();
  });

  it("a 'Resume' rule asks instead of silently overwriting: the backend cannot continue a partial file", async () => {
    settings.overwriteDownload = settings.overwriteUpload = "resume";
    local["/home/me"] = [{ ...ent("/home/me/a.txt"), size: 10, mtime: 200 }];
    remote["/srv"].push({ ...ent("/srv/a.txt"), size: 4, mtime: 100 });
    const { ipc } = await s3Setup();
    await dragTo("Local", ["a.txt"], "Remote");
    expect(ipc.called("s3_upload")).toBe(false);
    expect((screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
    await flush();
    expect(ipc.argsOf("s3_upload").map((a) => a.remotePath)).toEqual(["/srv/a.txt"]);
  });
});

describe("FileManager: bookmarks of one server in several file managers", () => {
  it("two open file managers and another window keep each other's bookmarks", async () => {
    mockApi({ fs_home: () => "/home/me", fs_list: () => [], sftp_home: () => "/srv", sftp_list: () => [], sftp_available: () => null });
    const props = { connId: "c1", layout: "single", bookmarkScope: "p1" } as const;
    const [a, b] = [render(FileManager, props), render(FileManager, props)];
    await flush();
    const stored = () => JSON.parse(localStorage.getItem("xaxa.fm.bookmarks.p1")!).map((x: { remote: string }) => x.remote);
    const add = async (view: typeof a, path: string) => {
      const q = within(view.container as HTMLElement);
      const box = q.getByRole("textbox", { name: "Remote path" });
      await fireEvent.input(box, { target: { value: path } });
      await fireEvent.keyDown(box, { key: "Enter" });
      await flush();
      await fireEvent.click(q.getByRole("button", { name: "Bookmark these folders" }));
      await fireEvent.click(screen.getByRole("button", { name: "Save bookmark" }));
      await flush();
    };
    await add(a, "/one");
    await add(b, "/two");
    expect(stored()).toEqual(["/one", "/two"]);
    localStorage.setItem("xaxa.fm.bookmarks.p1", JSON.stringify([{ local: "", remote: "/other" }]));
    dispatchEvent(new StorageEvent("storage", { key: "xaxa.fm.bookmarks.p1" }));
    await add(a, "/three");
    expect(stored()).toEqual(["/other", "/three"]);
  });
});
