import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileEntry } from "../../lib/api";
import { app } from "../../lib/app.svelte";
import { settings } from "../../lib/settings.svelte";
import { toasts } from "../../lib/toast.svelte";
import { rebindConnTransfers, transfers, type Transfer } from "../../lib/transfers.svelte";
import { clearMocks, expectAccessibleNames, expectMenuToggles, flush, mockApi, type Handler } from "../test-utils";
import FilePane from "./FilePane.svelte";

const dialogOpen = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: dialogOpen }));

// settings.svelte.ts needs matchMedia when it loads; jsdom has none. vi.hoisted runs before the imports.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

// jsdom has no layout: the pane reports paneWidth px and the ResizeObserver fires once on observe
let paneWidth = 800;
globalThis.ResizeObserver = class {
  constructor(private cb: ResizeObserverCallback) {}
  observe(el: Element) {
    Object.defineProperty(el, "clientWidth", { configurable: true, get: () => paneWidth });
    this.cb([], this as unknown as ResizeObserver);
  }
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

type Kind = FileEntry["kind"];
const ent = (dir: string, name: string, kind: Kind, size = 0, mtime: number | null = null, perms: number | null = 0o644): FileEntry => ({
  name,
  path: dir === "/" ? `/${name}` : `${dir}/${name}`,
  kind,
  size,
  mtime,
  perms,
});

/** Remote tree: each test gets its own copy (mkdir etc. may change it) */
function remoteTree(): Record<string, FileEntry[]> {
  return {
    "/": [ent("/", "home", "dir", 4096)],
    "/home": [ent("/home", "u", "dir", 4096)],
    "/home/u": [
      ent("/home/u", "src", "dir", 4096, 50, 0o755),
      ent("/home/u", "docs", "dir", 4096, 60, 0o700),
      ent("/home/u", "b.log", "file", 100, 300, 0o600),
      ent("/home/u", "a.txt", "file", 300, 200, 0o644),
      ent("/home/u", ".bashrc", "file", 50, 100, 0o644),
      ent("/home/u", "link", "symlink", 10, 400, 0o777),
    ],
    "/home/u/docs": [ent("/home/u/docs", "readme.md", "file", 5)],
    "/home/u/src": [],
  };
}

function lister(tree: Record<string, FileEntry[]>): Handler {
  return (a) => {
    const l = tree[String(a.path)];
    if (!l) throw "No such file";
    return structuredClone(l);
  };
}

let tree: Record<string, FileEntry[]>;

async function remote(props: Record<string, unknown> = {}, handlers: Record<string, Handler> = {}) {
  const ipc = mockApi({ sftp_home: () => "/home/u", sftp_list: lister(tree), sftp_read_text: () => "", ...handlers });
  const r = render(FilePane, { side: "remote", connId: "c1", ...props });
  await flush();
  return { ...r, ipc };
}

const grid = () => screen.getByRole("grid");
const rows = () => within(grid()).queryAllByRole("row").filter((r) => r.id);
const names = () => rows().map((r) => (r as HTMLTableRowElement).cells[0].textContent?.trim());
const row = (name: string) => rows().find((r) => (r as HTMLTableRowElement).cells[0].textContent?.trim() === name)!;
const selectedNames = () => rows().filter((r) => r.getAttribute("aria-selected") === "true").map((r) => (r as HTMLTableRowElement).cells[0].textContent?.trim());
const status = () => document.querySelector("[aria-live=polite]")?.textContent?.trim();
const pathBox = (side = "Remote") => screen.getByRole("textbox", { name: `${side} path` }) as HTMLInputElement;
const key = (k: string, mods: KeyboardEventInit = {}) => fireEvent.keyDown(grid(), { key: k, ...mods });
const menuItems = () => screen.queryAllByRole("menuitem").map((b) => b.textContent?.replace(/\s+/g, " ").trim());
const listCalls = (ipc: { argsOf: (c: string) => Record<string, unknown>[] }, cmd = "sftp_list") => ipc.argsOf(cmd).map((a) => a.path);
const toastMessages = () => toasts.map((t) => t.message);
const modal = (name: string) => screen.getByRole("dialog", { name });

beforeEach(() => {
  tree = remoteTree();
  paneWidth = 800;
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  clearMocks();
  toasts.splice(0);
});

describe("FilePane: listing", () => {
  it("with 10,000 files, renders only the visible rows and shows the new list", async () => {
    tree["/home/u"] = Array.from({ length: 10_000 }, (_, i) => ent("/home/u", `file-${i}`, "file"));
    await remote();
    expect(row("file-0")).toBeTruthy();
    expect(rows().length).toBeLessThan(100);
    expect(row("file-9999")).toBeUndefined();
    tree["/home/u"] = [ent("/home/u", "new.txt", "file")];
    await key("F5");
    await flush();
    expect(names()).toEqual(["new.txt"]);
  });

  it("remote: lists the home folder with sftp_home + sftp_list; folders first, hidden files hidden", async () => {
    const { ipc } = await remote();
    expect(ipc.argsOf("sftp_home")).toEqual([{ connId: "c1" }]);
    expect(ipc.argsOf("sftp_list")).toEqual([{ connId: "c1", path: "/home/u" }]);
    expect(pathBox().value).toBe("/home/u");
    expect(names()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
    expect(status()).toBe("5 items");
    expect(screen.getByRole("region", { name: "Remote files" })).toBeTruthy();
    // size, permission columns
    const a = row("a.txt") as HTMLTableRowElement;
    expect(a.cells[1].textContent?.trim()).toBe("300 B");
    expect(a.cells[3].textContent?.trim()).toBe("-rw-r--r--");
    expect((row("docs") as HTMLTableRowElement).cells[1].textContent?.trim()).toBe("");
    expect((row("docs") as HTMLTableRowElement).cells[3].textContent?.trim()).toBe("drwx------");
    expect((row("link") as HTMLTableRowElement).cells[3].textContent?.trim()).toBe("lrwxrwxrwx");
    expectAccessibleNames(document.body);
  });

  it("local: uses fs_home + fs_list; create and Move to… in the toolbar, no remote actions", async () => {
    const ipc = mockApi({ fs_home: () => "/home/me", fs_list: () => [ent("/home/me", "x.txt", "file", 1)] });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    expect(ipc.argsOf("fs_list")).toEqual([{ path: "/home/me" }]);
    expect(ipc.called("sftp_list")).toBe(false);
    expect(names()).toEqual(["x.txt"]);
    expect(screen.getByRole("region", { name: "Local files" })).toBeTruthy();
    expect(screen.getByRole("grid", { name: "Local file list" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New folder" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New file" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Move to…" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Search on server" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Upload files" })).toBeNull();
    expectAccessibleNames(document.body);
  });

  it("only Name and Size columns in the narrow view", async () => {
    await remote({ compact: true });
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent?.trim())).toEqual(["Name", "Size"]);
  });

  // jsdom has no table layout: guard the structure. WebKit's table-fixed gives a column that exists in any row but is
  // hidden (0 wide) a share of the free width, so Name collapsed; every row must span exactly the visible columns.
  it.each([
    [800, false, 5],
    [500, false, 4],
    [400, false, 3],
    [300, false, 2],
    [800, true, 2],
  ])("width %ipx (compact: %s): %i columns, spacer rows span exactly those", async (width, compact, n) => {
    paneWidth = width;
    tree["/home/u"] = Array.from({ length: 250 }, (_, i) => ent("/home/u", `.a-very-long-hidden-file-name-${i}`, "file", i));
    await remote({ compact });
    await fireEvent.click(screen.getByRole("button", { name: "Show hidden files" }));
    const spacers = grid().querySelectorAll<HTMLTableCellElement>("tr[aria-hidden] > td[colspan]");
    expect(spacers.length).toBeGreaterThan(0);
    expect(screen.getAllByRole("columnheader")).toHaveLength(n);
    for (const td of spacers) expect(td.colSpan).toBe(n);
    for (const row of grid().querySelectorAll("tbody tr:not([aria-hidden])")) expect(row.children.length).toBe(n);
  });

  // 9 icons need 9 × 28 + 24 = 276px: the default window's ~285px pane keeps every action visible (CI e2e clicks New folder)
  it("a pane wide enough for the full icon row shows every action inline", async () => {
    paneWidth = 285;
    await remote({ onupload: () => {}, ontransfer: () => {} });
    expect(screen.getByRole("button", { name: "New folder" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
  });

  it("a narrow pane moves the file actions into a More actions menu", async () => {
    paneWidth = 240;
    await remote({ onupload: () => {} });
    expect(screen.queryByRole("button", { name: "New file" })).toBeNull();
    const more = screen.getByRole("button", { name: "More actions" });
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(menuItems()).toEqual([
      "Search on server",
      "New file",
      "New folder F7",
      "Upload files",
      "Upload folder",
    ]);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await flush();
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await expectMenuToggles(more);
  });

  it("shows 'Loading…' and aria-busy while loading", async () => {
    let resolve!: (v: FileEntry[]) => void;
    await remote({}, { sftp_list: () => new Promise((r) => (resolve = r)) });
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(grid().getAttribute("aria-busy")).toBe("true");
    resolve([ent("/home/u", "a", "file")]);
    await flush();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(grid().getAttribute("aria-busy")).toBe("false");
    expect(names()).toEqual(["a"]);
  });

  it("shows 'Folder is empty.' for an empty folder", async () => {
    tree["/home/u"] = [];
    await remote();
    expect(screen.getByText("Folder is empty.")).toBeTruthy();
    expect(status()).toBe("0 items");
  });

  it("shows an error if the home folder cannot be read; 'Try again' reloads", async () => {
    let fail = true;
    const { ipc } = await remote(
      {},
      {
        sftp_home: () => {
          if (fail) throw "could not open SFTP channel";
          return "/home/u";
        },
      },
    );
    expect(screen.getByRole("alert").textContent).toContain("could not open SFTP channel");
    expect(toastMessages()).toEqual(["Could not get remote home folder: could not open SFTP channel"]);
    expect(screen.queryByRole("grid")).toBeNull();
    expectAccessibleNames(document.body);
    fail = false;
    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush();
    expect(ipc.argsOf("sftp_home")).toHaveLength(2);
    expect(names()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
    expect(screen.queryByText("could not open SFTP channel")).toBeNull();
  });

  it("shows the first listing error in the pane", async () => {
    delete tree["/home/u"];
    await remote();
    expect(screen.getByRole("alert").textContent).toContain("No such file");
    expect(toastMessages()).toEqual(["/home/u: No such file"]);
  });

  it("on a refresh error the current list is kept and an error row is shown", async () => {
    await remote();
    delete tree["/home/u"];
    await key("F5");
    await flush();
    expect(names()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
    expect(within(grid()).getByText("No such file")).toBeTruthy();
  });
});

describe("FilePane: sorting", () => {
  const header = (n: string) => screen.getByRole("columnheader", { name: n });
  const sortBtn = (n: string) => screen.getByRole("button", { name: n });

  it("default is Name ascending; the same column flips direction; folders always first", async () => {
    await remote();
    expect(header("Name").getAttribute("aria-sort")).toBe("ascending");
    expect(header("Size").getAttribute("aria-sort")).toBe("none");
    await fireEvent.click(sortBtn("Name"));
    expect(header("Name").getAttribute("aria-sort")).toBe("descending");
    expect(names()).toEqual(["src", "docs", "link", "b.log", "a.txt"]);
  });

  it("Size: ascending/descending, ties by name", async () => {
    await remote();
    await fireEvent.click(sortBtn("Size"));
    expect(header("Size").getAttribute("aria-sort")).toBe("ascending");
    expect(header("Name").getAttribute("aria-sort")).toBe("none");
    expect(names()).toEqual(["docs", "src", "link", "b.log", "a.txt"]);
    await fireEvent.click(sortBtn("Size"));
    expect(header("Size").getAttribute("aria-sort")).toBe("descending");
    expect(names()).toEqual(["src", "docs", "a.txt", "b.log", "link"]);
  });

  it("sorts by the Modified and Permissions columns; a new column starts ascending", async () => {
    await remote();
    await fireEvent.click(sortBtn("Modified"));
    expect(names()).toEqual(["src", "docs", "a.txt", "b.log", "link"]);
    await fireEvent.click(sortBtn("Modified"));
    await fireEvent.click(sortBtn("Permissions"));
    expect(header("Permissions").getAttribute("aria-sort")).toBe("ascending");
    expect(names()).toEqual(["docs", "src", "b.log", "a.txt", "link"]);
  });
});

describe("FilePane: sort preference", () => {
  it("sorting is stored per side and applied on open", async () => {
    const first = await remote();
    await fireEvent.click(screen.getByRole("button", { name: "Size" }));
    await fireEvent.click(screen.getByRole("button", { name: "Size" }));
    expect(localStorage.getItem("xaxa.fm.sort.remote")).toBe("size:desc");
    expect(localStorage.getItem("xaxa.fm.sort.local")).toBeNull();
    first.unmount();
    await remote();
    expect(names()).toEqual(["src", "docs", "a.txt", "b.log", "link"]);
  });

  it("a corrupt entry is ignored", async () => {
    localStorage.setItem("xaxa.fm.sort.remote", "bogus:desc");
    await remote();
    expect(screen.getByRole("columnheader", { name: "Name" }).getAttribute("aria-sort")).toBe("ascending");
  });
});

describe("FilePane: navigation", () => {
  it("double-clicking a folder enters it; path and list update", async () => {
    const { ipc } = await remote();
    await fireEvent.dblClick(row("docs"));
    await flush();
    expect(listCalls(ipc).at(-1)).toBe("/home/u/docs");
    expect(pathBox().value).toBe("/home/u/docs");
    expect(names()).toEqual(["readme.md"]);
  });

  it("Enter enters the folder at the cursor; Backspace goes up and selects the folder it came from", async () => {
    await remote();
    await fireEvent.click(row("src"));
    await key("Enter");
    await flush();
    expect(pathBox().value).toBe("/home/u/src");
    expect(screen.getByText("Folder is empty.")).toBeTruthy();
    await key("Backspace");
    await flush();
    expect(pathBox().value).toBe("/home/u");
    expect(selectedNames()).toEqual(["src"]);
    expect(grid().getAttribute("aria-activedescendant")).toBe(row("src").id);
  });

  it("the Up button is disabled at the root", async () => {
    await remote();
    const upBtn = screen.getByRole("button", { name: "Up" }) as HTMLButtonElement;
    await fireEvent.click(upBtn);
    await flush();
    expect(pathBox().value).toBe("/home");
    expect(selectedNames()).toEqual(["u"]);
    await fireEvent.click(upBtn);
    await flush();
    expect(pathBox().value).toBe("/");
    expect(upBtn.disabled).toBe(true);
  });

  it("returns to the initial path if given; falls back to the home folder if it cannot open", async () => {
    const { ipc, unmount } = await remote({ initialPath: "/home/u/docs" });
    expect(pathBox().value).toBe("/home/u/docs");
    expect(ipc.called("sftp_home")).toBe(false);
    unmount();
    clearMocks();
    const again = await remote({ initialPath: "/deleted" });
    expect(pathBox().value).toBe("/home/u");
    expect(listCalls(again.ipc)).toEqual(["/deleted", "/home/u"]);
    expect(toastMessages()).toEqual([]);
  });

  it("a late start-folder request does not undo newer navigation", async () => {
    let finish!: (entries: FileEntry[]) => void;
    const { ipc, component } = await remote({ initialPath: "/home/u/docs" }, {
      sftp_list: (args) => args.path === "/home/u/docs" ? new Promise((resolve) => (finish = resolve)) : lister(tree)(args),
    });
    await component.navigateTo("/home/u/src");
    finish([]);
    await flush();
    expect(pathBox().value).toBe("/home/u/src");
    expect(ipc.called("sftp_home")).toBe(false);
  });

  it("the Home folder button returns home", async () => {
    await remote();
    await fireEvent.dblClick(row("docs"));
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Home folder" }));
    await flush();
    expect(pathBox().value).toBe("/home/u");
  });

  it("Enter in the path box goes to the typed path", async () => {
    const { ipc } = await remote();
    await fireEvent.input(pathBox(), { target: { value: "  /home/u/docs " } });
    await fireEvent.keyDown(pathBox(), { key: "Enter" });
    await flush();
    expect(listCalls(ipc).at(-1)).toBe("/home/u/docs");
    expect(names()).toEqual(["readme.md"]);
  });

  it("invalid path: reports an error, restores the path box and list", async () => {
    await remote();
    await fireEvent.input(pathBox(), { target: { value: "/missing" } });
    await fireEvent.keyDown(pathBox(), { key: "Enter" });
    await flush();
    expect(toastMessages()).toEqual(["/missing: No such file"]);
    expect(pathBox().value).toBe("/home/u");
    expect(names()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
    expect(screen.queryByText("No such file")).toBeNull();
  });

  it("Esc in the path box reverts the edit", async () => {
    await remote();
    await fireEvent.input(pathBox(), { target: { value: "/other" } });
    await fireEvent.keyDown(pathBox(), { key: "Escape" });
    expect(pathBox().value).toBe("/home/u");
  });

  it("a late old reply does not override a newer navigation", async () => {
    const pending: Record<string, (v: FileEntry[]) => void> = {};
    await remote(
      {},
      {
        sftp_list: (a) => {
          const p = String(a.path);
          if (p === "/slow") return new Promise((r) => (pending[p] = r));
          return lister(tree)(a);
        },
      },
    );
    await fireEvent.input(pathBox(), { target: { value: "/slow" } });
    await fireEvent.keyDown(pathBox(), { key: "Enter" });
    await fireEvent.dblClick(row("docs"));
    await flush();
    const box = screen.getByRole("textbox", { name: "Filter by file name" }) as HTMLInputElement;
    await fireEvent.input(box, { target: { value: "read" } });
    pending["/slow"]([ent("/slow", "old", "file")]);
    await flush();
    expect(pathBox().value).toBe("/home/u/docs");
    expect(names()).toEqual(["readme.md"]);
    expect(box.value).toBe("read");
  });

  it("a symlink to a folder is entered, otherwise it opens in the editor", async () => {
    tree["/home/u/link"] = [ent("/home/u/link", "target", "file")];
    const { ipc } = await remote();
    await fireEvent.dblClick(row("link"));
    await flush();
    expect(pathBox().value).toBe("/home/u/link");
    expect(names()).toEqual(["target"]);

    delete tree["/home/u/link"];
    await fireEvent.click(screen.getByRole("button", { name: "Up" }));
    await flush();
    await fireEvent.dblClick(row("link"));
    await flush();
    expect(pathBox().value).toBe("/home/u");
    expect(toastMessages()).toEqual([]);
    expect(ipc.argsOf("sftp_read_text")).toEqual([{ connId: "c1", path: "/home/u/link" }]);
  });

  it("double-clicking a remote file opens the editor", async () => {
    const { ipc } = await remote();
    await fireEvent.dblClick(row("a.txt"));
    await flush();
    expect(ipc.argsOf("sftp_read_text")).toEqual([{ connId: "c1", path: "/home/u/a.txt" }]);
    expect(screen.getByRole("dialog", { name: "Edit: /home/u/a.txt" })).toBeTruthy();
  });

  it("unsaved editor text survives the panel unmounting (connection lost) and reopens on the next connection to the same server", async () => {
    const { ipc, unmount } = await remote({ editScope: "sftp|p1" }, { sftp_read_text: () => "old" });
    await fireEvent.dblClick(row("a.txt"));
    await flush();
    await fireEvent.input(screen.getByLabelText("File contents"), { target: { value: "typed" } });
    app.connections.c1 = { label: "srv", profileId: "p1", status: "closed" };
    unmount();
    delete app.connections.c1;
    expect(toastMessages()).toEqual([
      "Connection lost while editing /home/u/a.txt. Your unsaved changes are kept and the editor reopens after reconnecting.",
    ]);

    // Another server's panel does not take it
    const other = render(FilePane, { side: "remote", connId: "c9", editScope: "sftp|p2" });
    await flush();
    expect(screen.queryByRole("dialog", { name: "Edit: /home/u/a.txt" })).toBeNull();
    other.unmount();

    const again = mockApi({ sftp_home: () => "/home/u", sftp_list: lister(tree), sftp_write_text: () => null });
    render(FilePane, { side: "remote", connId: "c2", editScope: "sftp|p1" });
    await flush();
    expect(screen.getByRole("dialog", { name: "Edit: /home/u/a.txt" })).toBeTruthy();
    expect((screen.getByLabelText("File contents") as HTMLTextAreaElement).value).toBe("typed");
    expect(again.called("sftp_read_text")).toBe(false);
    await fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
    await flush();
    // The old baseline goes along, so a file changed on the server meanwhile is reported as a conflict
    expect(again.argsOf("sftp_write_text")).toEqual([{ connId: "c2", path: "/home/u/a.txt", content: "typed", expectedBaseline: "old" }]);
    expect(ipc.called("sftp_write_text")).toBe(false);
  });

  it("closing a clean editor's panel keeps nothing", async () => {
    const { unmount } = await remote({ editScope: "sftp|p1" });
    await fireEvent.dblClick(row("a.txt"));
    await flush();
    unmount();
    expect(toastMessages()).toEqual([]);
    await remote({ editScope: "sftp|p1" });
    expect(screen.queryByRole("dialog", { name: "Edit: /home/u/a.txt" })).toBeNull();
  });

  it("local Windows paths: up goes to the drive root, then to the drive list", async () => {
    const local: Record<string, FileEntry[]> = {
      "C:\\Users": [{ name: "me", path: "C:\\Users\\me", kind: "dir", size: 0, mtime: null, perms: null }],
      "C:\\": [{ name: "Users", path: "C:\\Users", kind: "dir", size: 0, mtime: null, perms: null }],
      "": [{ name: "C:\\", path: "C:\\", kind: "dir", size: 0, mtime: null, perms: null }],
    };
    const ipc = mockApi({ fs_home: () => "C:\\Users", fs_list: lister(local) });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.click(row("me"));
    await key("Backspace");
    await flush();
    expect(pathBox("Local").value).toBe("C:\\");
    expect(selectedNames()).toEqual(["Users"]);
    await key("Backspace");
    await flush();
    expect(pathBox("Local").value).toBe("");
    expect(names()).toEqual(["C:\\"]);
    expect((screen.getByRole("button", { name: "Up" }) as HTMLButtonElement).disabled).toBe(true);
    expect(listCalls(ipc, "fs_list")).toEqual(["C:\\Users", "C:\\", ""]);
  });
});

describe("FilePane: hidden files and filter", () => {
  it("the hidden files button shows dotfiles and stores the preference", async () => {
    await remote();
    const btn = screen.getByRole("button", { name: "Show hidden files" });
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(names()).not.toContain(".bashrc");
    await fireEvent.click(btn);
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(names()).toContain(".bashrc");
    expect(localStorage.getItem("xaxa.fm.showHidden")).toBe("1");
    await fireEvent.click(btn);
    expect(names()).not.toContain(".bashrc");
    expect(localStorage.getItem("xaxa.fm.showHidden")).toBe("0");
  });

  it("the stored preference applies on open", async () => {
    localStorage.setItem("xaxa.fm.showHidden", "1");
    await remote();
    expect(names()).toContain(".bashrc");
  });

  it("the filter matches names (case-insensitive); reports no matches; resets on navigation", async () => {
    await remote();
    const box = screen.getByRole("textbox", { name: "Filter by file name" }) as HTMLInputElement;
    await fireEvent.input(box, { target: { value: "LOG" } });
    expect(names()).toEqual(["b.log"]);
    await fireEvent.input(box, { target: { value: "zzz" } });
    expect(screen.getByText("No matching items.")).toBeTruthy();
    await fireEvent.input(box, { target: { value: "doc" } });
    await fireEvent.dblClick(row("docs"));
    await flush();
    expect(box.value).toBe("");
  });

  it("filter input ignores Enter/Escape/Arrow keys during IME composition", async () => {
    const { ipc } = await remote();
    const box = screen.getByRole("textbox", { name: "Filter by file name" }) as HTMLInputElement;
    box.focus();
    await fireEvent.input(box, { target: { value: "doc" } });
    await fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    await flush();
    expect(pathBox().value).toBe("/home/u");
    expect(listCalls(ipc)).toEqual(["/home/u"]);
    await fireEvent.keyDown(box, { key: "ArrowDown", isComposing: true });
    expect(selectedNames()).toEqual([]);
    await fireEvent.keyDown(box, { key: "Escape", isComposing: true });
    expect(box.value).toBe("doc");
    expect(document.activeElement).toBe(box);
  });

  it("text typed in the filter while the next folder loads is kept and applied to it; Enter waits for the listing", async () => {
    tree["/home/u/docs"].push(ent("/home/u/docs", "notes.txt", "file"));
    let release!: () => void;
    const { ipc } = await remote(
      {},
      { sftp_list: (a) => (a.path === "/home/u/docs" ? new Promise((r) => (release = () => r(lister(tree)(a)))) : lister(tree)(a)) },
    );
    const box = screen.getByRole("textbox", { name: "Filter by file name" }) as HTMLInputElement;
    await fireEvent.input(box, { target: { value: "do" } });
    await fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("");
    await fireEvent.input(box, { target: { value: "r" } });
    // The old folder is still shown: Enter must not open one of its items
    await fireEvent.keyDown(box, { key: "Enter" });
    expect(listCalls(ipc)).toEqual(["/home/u", "/home/u/docs"]);
    release();
    await flush();
    expect(pathBox().value).toBe("/home/u/docs");
    expect(box.value).toBe("r");
    expect(names()).toEqual(["readme.md"]);
  });
});

describe("FilePane: selection and keyboard", () => {
  it("click selects one; Ctrl+click adds/removes; Shift+click selects a range", async () => {
    await remote();
    await fireEvent.click(row("src"));
    expect(selectedNames()).toEqual(["src"]);
    expect(status()).toBe("5 items · 1 selected");
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    expect(selectedNames()).toEqual(["src", "b.log"]);
    await fireEvent.click(row("src"), { metaKey: true });
    expect(selectedNames()).toEqual(["b.log"]);
    await fireEvent.click(row("link"), { shiftKey: true });
    // the anchor is the last Ctrl+clicked row (src)
    expect(selectedNames()).toEqual(["src", "a.txt", "b.log", "link"]);
    await fireEvent.click(row("docs"));
    await fireEvent.click(row("a.txt"), { shiftKey: true });
    expect(selectedNames()).toEqual(["docs", "src", "a.txt"]);
  });

  it("after moving to another folder, Shift+click does not use the old folder's anchor", async () => {
    for (const n of ["w.md", "x.md", "y.md", "z.md"]) tree["/home/u/docs"].push(ent("/home/u/docs", n, "file"));
    await remote();
    await fireEvent.click(row("a.txt"));
    await fireEvent.dblClick(row("docs"));
    await flush();
    await fireEvent.click(row("z.md"), { shiftKey: true });
    expect(selectedNames()).toEqual(["z.md"]);
  });

  it("when the filter narrows the list, Shift+click selects only visible items", async () => {
    await remote();
    await fireEvent.click(row("link"));
    await fireEvent.input(screen.getByRole("textbox", { name: "Filter by file name" }), { target: { value: "." } });
    expect(names()).toEqual(["a.txt", "b.log"]);
    await fireEvent.click(row("b.log"), { shiftKey: true });
    expect(selectedNames()).toEqual(["b.log"]);
    expect(status()).toBe("2 items · 1 selected · 100 B");
  });

  it("clicking empty space clears the selection", async () => {
    await remote();
    await fireEvent.click(row("src"));
    await fireEvent.click(grid().parentElement!);
    expect(selectedNames()).toEqual([]);
  });

  it("arrows, Home/End, PageUp/PageDown move the cursor; Shift selects a range", async () => {
    await remote();
    await key("ArrowDown");
    expect(selectedNames()).toEqual(["docs"]);
    await key("ArrowDown");
    await key("ArrowDown", { shiftKey: true });
    expect(selectedNames()).toEqual(["src", "a.txt"]);
    await key("End");
    expect(selectedNames()).toEqual(["link"]);
    await key("ArrowDown");
    expect(selectedNames()).toEqual(["link"]);
    await key("Home");
    expect(selectedNames()).toEqual(["docs"]);
    await key("ArrowUp");
    expect(selectedNames()).toEqual(["docs"]);
    await key("PageDown");
    expect(selectedNames()).toEqual(["link"]);
    await key("PageUp", { shiftKey: true });
    expect(selectedNames()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
  });

  it("Ctrl+A selects all; keys are handled only while the list has focus", async () => {
    await remote();
    await key("a", { ctrlKey: true });
    expect(selectedNames()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
    await fireEvent.click(row("docs"));
    await fireEvent.keyDown(row("docs"), { key: "ArrowDown" });
    expect(selectedNames()).toEqual(["docs"]);
  });

  it("F5 refreshes the list", async () => {
    const { ipc } = await remote();
    await key("F5");
    await flush();
    expect(listCalls(ipc)).toEqual(["/home/u", "/home/u"]);
  });

  it("the toolbar download button is disabled without a selection and calls ontransfer with one", async () => {
    const ontransfer = vi.fn();
    await remote({ ontransfer });
    const btn = screen.getByRole("button", { name: "Download selected" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    await fireEvent.click(btn);
    expect(ontransfer).toHaveBeenCalledWith([tree["/home/u"][3], tree["/home/u"][2]]);
  });

  it("the Upload files/folder buttons call onupload with the right flag", async () => {
    const onupload = vi.fn();
    await remote({ onupload });
    await fireEvent.click(screen.getByRole("button", { name: "Upload files" }));
    await fireEvent.click(screen.getByRole("button", { name: "Upload folder" }));
    expect(onupload.mock.calls).toEqual([[false], [true]]);
  });
});

describe("FilePane: create folder / rename / delete", () => {
  const nameBox = () => screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;

  it("New folder: calls sftp_mkdir with the full path, refreshes the list and selects the new folder", async () => {
    const { ipc } = await remote(
      {},
      {
        sftp_mkdir: (a) => {
          tree["/home/u"].push(ent("/home/u", String(a.path).split("/").pop()!, "dir"));
        },
      },
    );
    await fireEvent.click(screen.getByRole("button", { name: "New folder" }));
    expect(modal("New folder")).toBeTruthy();
    expectAccessibleNames(document.body);
    await fireEvent.input(nameBox(), { target: { value: " new " } });
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await flush();
    expect(ipc.argsOf("sftp_mkdir")).toEqual([{ connId: "c1", path: "/home/u/new" }]);
    expect((document.querySelector("dialog[aria-label='New folder']") as HTMLDialogElement).open).toBe(false);
    expect(selectedNames()).toEqual(["new"]);
  });

  it("at the root the new folder path joins with a single slash", async () => {
    const { ipc } = await remote();
    await fireEvent.input(pathBox(), { target: { value: "/" } });
    await fireEvent.keyDown(pathBox(), { key: "Enter" });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "New folder" }));
    await fireEvent.input(nameBox(), { target: { value: "opt" } });
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await flush();
    expect(ipc.argsOf("sftp_mkdir")).toEqual([{ connId: "c1", path: "/opt" }]);
  });

  it.each([
    ["", "Name cannot be empty."],
    ["a/b", "Name cannot contain “/”."],
    [".", "Invalid name."],
    ["..", "Invalid name."],
    ["docs", "An item with this name already exists."],
  ])("invalid folder name %j: %s; no call is made", async (v, msg) => {
    const { ipc } = await remote();
    await fireEvent.click(screen.getByRole("button", { name: "New folder" }));
    await fireEvent.input(nameBox(), { target: { value: v } });
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toBe(msg);
    expect(nameBox().getAttribute("aria-invalid")).toBe("true");
    expect(ipc.called("sftp_mkdir")).toBe(false);
  });

  it("shows a server error in the dialog and keeps it open", async () => {
    await remote(
      {},
      {
        sftp_mkdir: () => {
          throw "Permission denied";
        },
      },
    );
    await fireEvent.click(screen.getByRole("button", { name: "New folder" }));
    await fireEvent.input(nameBox(), { target: { value: "x" } });
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toBe("Permission denied");
    expect((document.querySelector("dialog[aria-label='New folder']") as HTMLDialogElement).open).toBe(true);
  });

  const inlineBox = () => within(grid()).queryByRole("textbox", { name: "Rename" }) as HTMLInputElement | null;
  const renameError = () => {
    const id = inlineBox()?.getAttribute("aria-describedby");
    return id ? (document.getElementById(id)?.textContent ?? null) : null;
  };
  /** Runs the inline box's focus/selection frame */
  const frame = () => new Promise((r) => requestAnimationFrame(r));

  it("F2 renames inline: the name without extension is selected, Enter calls sftp_rename with full paths", async () => {
    const { ipc } = await remote();
    await fireEvent.click(row("a.txt"));
    await key("F2");
    expect(document.querySelector("dialog[open]")).toBeNull();
    const box = inlineBox()!;
    expect(box.value).toBe("a.txt");
    await frame();
    expect([document.activeElement, box.selectionStart, box.selectionEnd]).toEqual([box, 0, 1]);
    await fireEvent.input(box, { target: { value: "c.txt" } });
    // Enter that confirms an IME composition (CJK input) does not commit the rename
    await fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    await flush();
    expect(ipc.called("sftp_rename")).toBe(false);
    await fireEvent.keyDown(box, { key: "Enter" });
    await flush();
    expect(ipc.argsOf("sftp_rename")).toEqual([{ connId: "c1", from: "/home/u/a.txt", to: "/home/u/c.txt" }]);
    expect(inlineBox()).toBeNull();
    expect(document.activeElement).toBe(grid());
  });

  it("Esc cancels; no call if the name is unchanged; losing focus saves", async () => {
    const { ipc } = await remote({}, { sftp_rename: () => null });
    await fireEvent.click(row("a.txt"));
    await key("F2");
    await fireEvent.input(inlineBox()!, { target: { value: "x.txt" } });
    await fireEvent.keyDown(inlineBox()!, { key: "Escape" });
    expect(inlineBox()).toBeNull();
    await key("F2");
    await fireEvent.keyDown(inlineBox()!, { key: "Enter" });
    await flush();
    expect(ipc.called("sftp_rename")).toBe(false);
    await key("F2");
    await fireEvent.input(inlineBox()!, { target: { value: "y.txt" } });
    await fireEvent.blur(inlineBox()!);
    await flush();
    expect(ipc.argsOf("sftp_rename")).toEqual([{ connId: "c1", from: "/home/u/a.txt", to: "/home/u/y.txt" }]);
  });

  it("leaving or confirming the box without typing keeps a name with outer spaces", async () => {
    tree["/home/u"].push(ent("/home/u", "trail ", "file", 1));
    const { ipc } = await remote({}, { sftp_rename: () => null });
    await fireEvent.click(rows().find((r) => r.querySelector("[data-name]")?.textContent === "trail ")!);
    await key("F2");
    await fireEvent.blur(inlineBox()!);
    await key("F2");
    await fireEvent.keyDown(inlineBox()!, { key: "Enter" });
    await flush();
    expect(ipc.called("sftp_rename")).toBe(false);
  });

  it("a remote rename never lands on a name made after the listing was loaded (FTP/S3 renames replace it)", async () => {
    const { ipc } = await remote({}, { sftp_rename: () => null });
    await fireEvent.click(row("a.txt"));
    tree["/home/u"].push(ent("/home/u", "c.txt", "file", 9));
    await key("F2");
    await fireEvent.input(inlineBox()!, { target: { value: "c.txt" } });
    await fireEvent.keyDown(inlineBox()!, { key: "Enter" });
    await flush();
    expect(ipc.called("sftp_rename")).toBe(false);
    expect(renameError()).toBe("An item with this name already exists");
  });

  it("an invalid name is shown in the box, which stays open on Enter and on blur", async () => {
    const { ipc } = await remote();
    await fireEvent.click(row("a.txt"));
    await key("F2");
    await fireEvent.input(inlineBox()!, { target: { value: "docs" } });
    await fireEvent.keyDown(inlineBox()!, { key: "Enter" });
    await flush();
    expect(renameError()).toBe("An item with this name already exists.");
    expect(inlineBox()!.getAttribute("aria-invalid")).toBe("true");
    await fireEvent.input(inlineBox()!, { target: { value: "a/b" } });
    expect(renameError()).toBeNull();
    await fireEvent.blur(inlineBox()!);
    await flush();
    // The typed name is kept with the error; Escape cancels
    expect(inlineBox()!.value).toBe("a/b");
    expect(renameError()).toBe("Name cannot contain “/”.");
    await fireEvent.keyDown(inlineBox()!, { key: "Escape" });
    expect(inlineBox()).toBeNull();
    expect(ipc.called("sftp_rename")).toBe(false);
    expect(toastMessages()).toEqual([]);
  });

  it("a slow second click on the selected item's name renames; a double-click does not", async () => {
    await remote();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const name = () => row("a.txt").querySelector("[data-name]")!;
      await fireEvent.click(name(), { detail: 1 });
      await fireEvent.click(name(), { detail: 1 });
      await fireEvent.dblClick(name());
      vi.advanceTimersByTime(600);
      await tick();
      expect(inlineBox()).toBeNull();
      await fireEvent.click(name(), { detail: 1 });
      vi.advanceTimersByTime(600);
      await tick();
      expect(inlineBox()?.value).toBe("a.txt");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Delete asks for confirmation; then calls sftp_remove for each selected item (folders recursive, links not)", async () => {
    const { ipc } = await remote();
    await fireEvent.click(row("docs"));
    await fireEvent.click(row("a.txt"), { ctrlKey: true });
    await fireEvent.click(row("link"), { ctrlKey: true });
    await key("Delete");
    const dlg = modal("Confirm deletion");
    expect(dlg.textContent).toContain("Folders will be permanently deleted with all their contents.");
    expect(dlg.textContent).toContain("docs/ (recursive)");
    expect(ipc.called("sftp_remove")).toBe(false);
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "Delete 3 items" }));
    await flush();
    const opId = expect.any(String);
    // The files go together, a folder after them
    expect(ipc.argsOf("sftp_remove")).toEqual([
      { connId: "c1", path: "/home/u/a.txt", recursive: false, opId },
      { connId: "c1", path: "/home/u/link", recursive: false, opId },
      { connId: "c1", path: "/home/u/docs", recursive: true, opId },
    ]);
    expect((dlg as HTMLDialogElement).open).toBe(false);
    expect(listCalls(ipc)).toEqual(["/home/u", "/home/u"]);
  });

  it("no folder warning when deleting only files; Cancel does not delete", async () => {
    const { ipc } = await remote();
    await fireEvent.click(row("a.txt"));
    await key("Delete");
    const dlg = modal("Confirm deletion");
    expect(dlg.textContent).toContain("The following items will be permanently deleted.");
    expect(dlg.textContent).not.toContain("Folders");
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await flush();
    expect(ipc.called("sftp_remove")).toBe(false);
    expect((dlg as HTMLDialogElement).open).toBe(false);
  });

  it("a delete error is reported; other items are still deleted", async () => {
    const { ipc } = await remote(
      {},
      {
        sftp_remove: (a) => {
          if (a.path === "/home/u/a.txt") throw "busy";
        },
      },
    );
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    await key("Delete");
    await fireEvent.click(screen.getByRole("button", { name: "Delete 2 items" }));
    await flush();
    expect(ipc.argsOf("sftp_remove").map((a) => a.path)).toEqual(["/home/u/a.txt", "/home/u/b.log"]);
    expect(toastMessages()).toEqual(["a.txt: busy"]);
  });

  it("several failed deletes share one toast that counts them", async () => {
    const { ipc } = await remote({}, { sftp_remove: (a) => { if (a.path !== "/home/u/b.log") throw "busy"; } });
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    await fireEvent.click(row("link"), { ctrlKey: true });
    await key("Delete");
    await fireEvent.click(screen.getByRole("button", { name: "Delete 3 items" }));
    await flush();
    expect(ipc.argsOf("sftp_remove")).toHaveLength(3);
    expect(toastMessages()).toHaveLength(1);
    expect(toastMessages()[0]).toMatch(/^2 of 3 items failed: (a\.txt|link): busy$/);
  });

  it("once delete is confirmed the modal closes at once and a status indicator shows while deleting in the background", async () => {
    let finish!: () => void;
    const { ipc } = await remote({}, { sftp_remove: () => new Promise<void>((r) => { finish = r; }) });
    await fireEvent.click(row("a.txt"));
    await key("Delete");
    const dlg = modal("Confirm deletion");
    await fireEvent.click(screen.getByRole("button", { name: "Delete 1 item" }));
    await flush();
    expect((dlg as HTMLDialogElement).open).toBe(false);
    expect(screen.getByText("Deleting… 0/1")).toBeTruthy();
    expect(listCalls(ipc)).toEqual(["/home/u"]);
    finish();
    await flush();
    expect(screen.queryByText("Deleting… 0/1")).toBeNull();
    expect(listCalls(ipc)).toEqual(["/home/u", "/home/u"]);
  });

  it("in the local pane F2 renames; Delete moves to the Recycle Bin, Shift+Delete deletes permanently", async () => {
    const ipc = mockApi({ fs_home: () => "/h", fs_list: () => [ent("/h", "x", "file"), ent("/h", "d", "dir")], fs_rename: () => {}, fs_remove: () => {} });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.click(row("x"));
    await key("F2");
    await fireEvent.input(inlineBox()!, { target: { value: "y" } });
    await fireEvent.keyDown(inlineBox()!, { key: "Enter" });
    await flush();
    expect(ipc.argsOf("fs_rename")).toEqual([{ from: "/h/x", to: "/h/y" }]);

    await fireEvent.click(row("x"));
    await fireEvent.click(row("d"), { ctrlKey: true });
    await key("Delete");
    const dlg = modal("Move to Recycle Bin");
    expect(dlg.textContent).toContain("Move the following items to the Recycle Bin?");
    expect(dlg.textContent).not.toContain("cannot be undone");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Move to Recycle Bin" }));
    await flush();
    expect(ipc.argsOf("fs_trash")).toEqual([{ paths: ["/h/d", "/h/x"] }]);
    expect(ipc.called("fs_remove")).toBe(false);

    await fireEvent.click(row("x"));
    await key("Delete", { shiftKey: true });
    expect(modal("Confirm deletion").textContent).toContain("This cannot be undone.");
    await fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    await flush();
    expect(ipc.argsOf("fs_remove")).toEqual([{ path: "/h/x", recursive: false }]);
    expect(ipc.argsOf("fs_trash")).toHaveLength(1);
  });

  it("items that cannot go to the Recycle Bin are not deleted permanently unless confirmed separately", async () => {
    const listing = [ent("/h", "a", "file"), ent("/h", "b", "file")];
    const ipc = mockApi({
      fs_home: () => "/h",
      fs_list: () => structuredClone(listing),
      // "a" was moved, "b" stayed in place
      fs_trash: () => {
        listing.splice(0, 1);
        throw "err.fs.write|error=b: No Recycle Bin on this drive";
      },
      fs_remove: () => {},
    });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.click(row("a"));
    await fireEvent.click(row("b"), { ctrlKey: true });
    await key("Delete");
    await fireEvent.click(screen.getByRole("button", { name: "Move to Recycle Bin" }));
    await flush();
    expect(ipc.called("fs_remove")).toBe(false);
    expect(toastMessages()).toHaveLength(1);
    const dlg = modal("Confirm deletion");
    expect(dlg.textContent).toContain("Could not move to the Recycle Bin.");
    expect(within(dlg).getAllByRole("listitem").map((li) => li.textContent?.trim())).toEqual(["b"]);
    await fireEvent.click(within(dlg).getByRole("button", { name: "Delete permanently" }));
    await flush();
    expect(ipc.argsOf("fs_remove")).toEqual([{ path: "/h/b", recursive: false }]);
  });

  it("a failed move to the Recycle Bin does not replace a delete question opened meanwhile", async () => {
    let fail!: (e: string) => void;
    mockApi({
      fs_home: () => "/h",
      fs_list: () => [ent("/h", "big", "file"), ent("/h", "other", "file")],
      fs_trash: () => new Promise((_, r) => (fail = r)),
    });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.click(row("big"));
    await key("Delete");
    await fireEvent.click(screen.getByRole("button", { name: "Move to Recycle Bin" }));
    await fireEvent.click(row("other"));
    await key("Delete");
    fail("no bin");
    await flush();
    expect(toastMessages()).toEqual(["no bin"]);
    const dlg = modal("Move to Recycle Bin");
    expect(within(dlg).getAllByRole("listitem").map((li) => li.textContent?.trim())).toEqual(["other"]);
    expect(within(dlg).getByRole("button", { name: "Move to Recycle Bin" })).toBeTruthy();
  });

  it("a name with a backslash is rejected in a local Windows pane", async () => {
    const ipc = mockApi({ fs_home: () => "C:\\h", fs_list: () => [] });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.contextMenu(grid());
    await fireEvent.click(screen.getByRole("menuitem", { name: "New folder" }));
    await fireEvent.input(nameBox(), { target: { value: "a\\b" } });
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toBe("Invalid name.");
    expect(ipc.called("fs_mkdir")).toBe(false);
  });

  it("a local Windows pane compares names case-insensitively; an item may still change the case of its own name", async () => {
    const win = (name: string): FileEntry => ({ name, path: `C:\\h\\${name}`, kind: "file", size: 0, mtime: null, perms: null });
    const ipc = mockApi({ fs_home: () => "C:\\h", fs_list: () => [win("notes.txt"), win("todo.txt")], fs_rename: () => {} });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.click(row("todo.txt"));
    await key("F2");
    await fireEvent.input(inlineBox()!, { target: { value: "Notes.TXT" } });
    await fireEvent.keyDown(inlineBox()!, { key: "Enter" });
    await flush();
    expect(renameError()).toBe("An item with this name already exists.");
    expect(ipc.called("fs_rename")).toBe(false);

    await fireEvent.input(inlineBox()!, { target: { value: "TODO.txt" } });
    await fireEvent.keyDown(inlineBox()!, { key: "Enter" });
    await flush();
    expect(ipc.argsOf("fs_rename")).toEqual([{ from: "C:\\h\\todo.txt", to: "C:\\h\\TODO.txt" }]);
  });
});

describe("FilePane: context menu", () => {
  const cbs = () => ({ ontransfer: vi.fn(), onupload: vi.fn(), oncd: vi.fn() });

  it("does not start the comparison when the local file pick is cancelled", async () => {
    const { ipc } = await remote();
    dialogOpen.mockResolvedValueOnce(null);
    await fireEvent.contextMenu(row("a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Compare SHA-256" }));
    await flush();
    expect(dialogOpen).toHaveBeenCalledOnce();
    expect(ipc.argsOf("ssh_checksum")).toEqual([]);
  });

  it("items for a remote file", async () => {
    await remote(cbs());
    await fireEvent.contextMenu(row("a.txt"));
    expect(selectedNames()).toEqual(["a.txt"]);
    expect(menuItems()).toEqual([
      "Preview Space",
      "Edit",
      "Open in external editor",
      "Edit with review",
      "Compare SHA-256",
      "Download F6",
      "Upload…",
      "Rename F2",
      "Move to…",
      "Compress (.tar.gz)",
      "Permissions…",
      "Delete Delete",
      "Add to queue",
      "Copy Ctrl+C",
      "Cut Ctrl+X",
      "Copy path",
      "New file",
      "New folder F7",
      "Refresh F5",
    ]);
    expectAccessibleNames(document.body);
  });

  it("folder size counts hidden files and subfolders and does not follow links", async () => {
    const dir = "/home/u/docs";
    tree[dir].push(ent(dir, "nested", "dir"), ent(dir, ".hidden", "file", 7), ent(dir, "link", "symlink", 500));
    tree[dir + "/nested"] = [ent(dir + "/nested", "a", "file", 3)];
    const { ipc } = await remote();
    await fireEvent.contextMenu(row("docs"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Folder size" }));
    await flush();
    expect(within(modal("Folder size")).getByRole("status").textContent).toContain("3 files · 15 B");
    expect(listCalls(ipc)).toEqual(["/home/u", dir, dir + "/nested"]);
  });

  it("a late list after a cancelled local scan does not start a new read", async () => {
    let finish!: (value: FileEntry[]) => void;
    const ipc = mockApi({
      fs_home: () => "/",
      fs_list: ({ path }) => path === "/" ? [ent("/", "docs", "dir")] : new Promise((resolve) => (finish = resolve)),
    });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.contextMenu(row("docs"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Folder size" }));
    await fireEvent.click(within(modal("Folder size")).getByRole("button", { name: "Cancel" }));
    finish([ent("/docs", "nested", "dir")]);
    await flush();
    expect(ipc.argsOf("fs_list")).toEqual([{ path: "/" }, { path: "/docs", strict: true }]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the scan stops over the folder count limit and no partial total is shown", async () => {
    tree["/home/u/docs"] = Array.from({ length: 512 }, (_, i) => ent("/home/u/docs", String(i), "dir"));
    const { ipc } = await remote();
    await fireEvent.contextMenu(row("docs"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Folder size" }));
    await flush();
    expect(within(modal("Folder size")).getByRole("alert").textContent).toContain("512 folders");
    expect(listCalls(ipc)).toHaveLength(2);
  });

  it("the bulk rename preview shows fixed text and collisions and does not write to disk", async () => {
    const { ipc } = await remote();
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    await fireEvent.contextMenu(row("a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Batch rename preview" }));
    const dlg = within(modal("Batch rename preview"));
    const replace = dlg.getByLabelText("Replace with");
    await fireEvent.input(replace, { target: { value: "$&-" } });
    expect(dlg.getByText("$&-a.txt")).toBeTruthy();
    await fireEvent.input(dlg.getByLabelText("Find"), { target: { value: "a.txt" } });
    await fireEvent.input(replace, { target: { value: "b.log" } });
    expect(dlg.getAllByText("An item with this name already exists.")).toHaveLength(2);
    await fireEvent.input(replace, { target: { value: "../bad" } });
    expect(dlg.getByText("Name cannot contain “/”.")).toBeTruthy();
    await fireEvent.keyDown(modal("Batch rename preview"), { key: "Escape" });
    expect(ipc.called("sftp_rename")).toBe(false);
  });

  it("items for a remote folder, multi-selection and empty space", async () => {
    await remote(cbs());
    await fireEvent.contextMenu(row("docs"));
    expect(menuItems()).toEqual([
      "Go here in terminal",
      "Download F6",
      "Upload…",
      "Rename F2",
      "Move to…",
      "Compress (.tar.gz)",
      "Permissions…",
      "Delete Delete",
      "Add to queue",
      "Copy Ctrl+C",
      "Cut Ctrl+X",
      "Copy path",
      "Folder size",
      "New file",
      "New folder F7",
      "Refresh F5",
    ]);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await fireEvent.click(row("a.txt"), { ctrlKey: true });
    // right-clicking a selected row keeps the selection
    await fireEvent.contextMenu(row("a.txt"));
    expect(selectedNames()).toEqual(["docs", "a.txt"]);
    expect(menuItems()).toEqual(["Download F6", "Upload…", "Move to…", "Compress (.tar.gz)", "Permissions…", "Delete Delete", "Add to queue", "Copy Ctrl+C", "Cut Ctrl+X", "Copy path", "Batch rename preview", "New file", "New folder F7", "Refresh F5"]);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await fireEvent.contextMenu(grid().parentElement!);
    expect(selectedNames()).toEqual([]);
    expect(menuItems()).toEqual([
      "Go here in terminal",
      "Upload…",
      "Copy path",
      "New file",
      "New folder F7",
      "Refresh F5",
      "Select by pattern… Num+",
      "Show extension column",
    ]);
  });

  it("items whose callbacks are not given do not appear", async () => {
    await remote();
    await fireEvent.contextMenu(row("docs"));
    expect(menuItems()).toEqual(["Rename F2", "Move to…", "Compress (.tar.gz)", "Permissions…", "Delete Delete", "Copy Ctrl+C", "Cut Ctrl+X", "Copy path", "Folder size", "New file", "New folder F7", "Refresh F5"]);
  });

  it("Compress uses a unique archive name; Extract here on an archive works after confirmation", async () => {
    tree["/home/u"].push(ent("/home/u", "a.txt.tar.gz", "file", 10));
    const { ipc } = await remote({}, { ssh_remote_archive: () => undefined, ssh_remote_extract: () => undefined, sftp_mkdir: () => undefined });
    await fireEvent.contextMenu(row("a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Compress (.tar.gz)" }));
    await flush();
    expect(ipc.argsOf("ssh_remote_archive")).toEqual([
      { connId: "c1", dir: "/home/u", names: ["a.txt"], archiveName: "a.txt-1.tar.gz" },
    ]);

    await fireEvent.contextMenu(row("a.txt.tar.gz"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Extract here" }));
    expect(ipc.argsOf("ssh_remote_extract")).toEqual([]);
    // Default: into a new folder named after the archive (a.txt-1 because the file "a.txt" exists)
    await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Extract to a.txt-1" }));
    await flush();
    expect(ipc.argsOf("sftp_mkdir")).toEqual([{ connId: "c1", path: "/home/u/a.txt-1" }]);
    expect(ipc.argsOf("ssh_remote_extract")).toEqual([
      { connId: "c1", archivePath: "/home/u/a.txt.tar.gz", destDir: "/home/u/a.txt-1" },
    ]);

    await fireEvent.contextMenu(row("a.txt.tar.gz"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Extract here" }));
    await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Extract here (overwrite)" }));
    await flush();
    expect(ipc.argsOf("ssh_remote_extract").at(-1)).toEqual({ connId: "c1", archivePath: "/home/u/a.txt.tar.gz", destDir: "/home/u" });
  });

  it("a finished Compress leaves a selection made meanwhile alone", async () => {
    let finish!: () => void;
    await remote({}, { ssh_remote_archive: () => new Promise<void>((r) => (finish = r)) });
    await fireEvent.contextMenu(row("docs"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Compress (.tar.gz)" }));
    await flush();
    await fireEvent.click(row("a.txt"));
    tree["/home/u"].push(ent("/home/u", "docs.tar.gz", "file"));
    finish();
    await flush();
    expect(row("docs.tar.gz")).toBeTruthy();
    expect(selectedNames()).toEqual(["a.txt"]);
  });

  it("Compress never writes over an archive made after the listing was loaded", async () => {
    const { ipc } = await remote({}, { ssh_remote_archive: () => undefined });
    // Made outside the pane (e.g. in the terminal): tar -cf would replace it
    tree["/home/u"].push(ent("/home/u", "a.txt.tar.gz", "file", 10));
    await fireEvent.contextMenu(row("a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Compress (.tar.gz)" }));
    await flush();
    expect(ipc.argsOf("ssh_remote_archive")).toEqual([
      { connId: "c1", dir: "/home/u", names: ["a.txt"], archiveName: "a.txt-1.tar.gz" },
    ]);
  });

  it("a closed search does not block a new one and does not request info for old results", async () => {
    let finish!: (result: { paths: string[]; truncated: boolean }) => void;
    const { ipc } = await remote({}, {
      ssh_remote_find: ({ query }) => query === "old" ? new Promise((resolve) => (finish = resolve)) : { paths: ["/new"], truncated: false },
      sftp_stat: () => [],
    });
    for (const query of ["old", "new"]) {
      await fireEvent.click(screen.getByRole("button", { name: "Search on server" }));
      await fireEvent.input(screen.getByRole("textbox", { name: "File name contains" }), { target: { value: query } });
      await fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await flush();
      if (query === "old") await fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      await flush();
    }
    finish({ paths: ["/old"], truncated: false });
    await flush();
    expect(ipc.argsOf("sftp_stat")).toEqual([{ connId: "c1", paths: ["/new"] }]);
    expect(screen.getByText("/new")).toBeTruthy();
  });

  it("double-clicking an image previews it; a remote search result opens its folder", async () => {
    tree["/home/u"].push(ent("/home/u", "logo.png", "file", 10));
    const ontransfer = vi.fn();
    const { ipc } = await remote(
      { ontransfer },
      {
        sftp_read_bytes: () => "iVBORw0KGgo=",
        ssh_remote_find: () => ({ paths: ["/home/u/docs/readme.md", "/home/u/docs"], truncated: true }),
        sftp_stat: () => [ent("/home/u/docs", "readme.md", "file", 2048), ent("/home/u", "docs", "dir", 4096)],
      },
    );
    await fireEvent.dblClick(row("logo.png"));
    await flush();
    expect(ipc.argsOf("sftp_read_text")).toEqual([]);
    expect((screen.getByRole("img", { name: "logo.png" }) as HTMLImageElement).src).toBe("data:image/png;base64,iVBORw0KGgo=");
    await fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await flush();

    await fireEvent.click(screen.getByRole("button", { name: "Search on server" }));
    await fireEvent.input(screen.getByRole("textbox", { name: "File name contains" }), { target: { value: "readme" } });
    await fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await flush();
    expect(ipc.argsOf("ssh_remote_find")).toEqual([{ connId: "c1", dir: "/home/u", query: "readme" }]);
    expect(ipc.argsOf("sftp_stat")).toEqual([{ connId: "c1", paths: ["/home/u/docs/readme.md", "/home/u/docs"] }]);
    // Each result shows its type and, for files, its size
    expect(screen.getByRole("button", { name: "File /home/u/docs/readme.md 2.0 KiB" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Folder /home/u/docs" })).toBeTruthy();
    // More matches than the server returned: the dialog says the list is cut short
    expect(within(screen.getByRole("dialog")).getByRole("status").textContent).toContain("Only the first 2 matches");
    await fireEvent.click(screen.getByRole("button", { name: "Download all 2 results" }));
    expect(ontransfer).toHaveBeenCalledWith([expect.objectContaining({ path: "/home/u/docs/readme.md" }), expect.objectContaining({ path: "/home/u/docs" })]);
    await fireEvent.click(screen.getByRole("button", { name: "Search on server" }));
    await fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "File /home/u/docs/readme.md 2.0 KiB" }));
    await flush();
    expect(ipc.argsOf("sftp_list").at(-1)).toEqual({ connId: "c1", path: "/home/u/docs" });
  });

  it("local pane items", async () => {
    const ipc = mockApi({ fs_home: () => "/h", fs_list: () => [ent("/h", "x", "file")] });
    const ontransfer = vi.fn();
    render(FilePane, { side: "local", connId: "c1", ontransfer });
    await flush();
    await fireEvent.contextMenu(row("x"));
    expect(menuItems()).toEqual([
      "Preview Space",
      "Edit",
      "Upload F6",
      "Rename F2",
      "Move to…",
      "Show in file manager",
      "Delete Delete",
      "Add to queue",
      "Copy Ctrl+C",
      "Cut Ctrl+X",
      "Copy path",
      "New file",
      "New folder F7",
      "Refresh F5",
    ]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    expect(ipc.argsOf("external_edit_local")).toEqual([{ path: "/h/x", editor: null }]);
    await fireEvent.contextMenu(row("x"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Upload" }));
    expect(ontransfer).toHaveBeenCalledWith([ent("/h", "x", "file")]);
    await fireEvent.contextMenu(grid().parentElement!);
    expect(menuItems()).toEqual([
      "Show in file manager",
      "Copy path",
      "New file",
      "New folder F7",
      "Refresh F5",
      "Select by pattern… Num+",
      "Show extension column",
    ]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Show in file manager" }));
    expect(ipc.argsOf("fs_reveal")).toEqual([{ path: "/h" }]);
  });

  it("Download, Upload…, Go here in terminal callbacks get the right values", async () => {
    const c = cbs();
    await remote(c);
    await fireEvent.contextMenu(row("docs"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Go here in terminal" }));
    expect(c.oncd).toHaveBeenLastCalledWith("/home/u/docs");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(grid());
    await fireEvent.contextMenu(grid().parentElement!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Go here in terminal" }));
    expect(c.oncd).toHaveBeenLastCalledWith("/home/u");
    await fireEvent.contextMenu(row("b.log"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Download" }));
    expect(c.ontransfer).toHaveBeenCalledWith([tree["/home/u"][2]]);
    await fireEvent.contextMenu(row("b.log"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Upload…" }));
    expect(c.onupload).toHaveBeenCalledWith(false);
  });

  it("Edit opens the editor, Permissions… the permissions dialog; Open in external editor calls external_edit_open", async () => {
    const { ipc } = await remote({}, { external_edit_open: () => "e1" });
    await fireEvent.contextMenu(row("b.log"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Permissions…" }));
    expect(modal("Permissions")).toBeTruthy();
    expect((screen.getByLabelText("Octal") as HTMLInputElement).value).toBe("600");
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await fireEvent.contextMenu(row("b.log"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Open in external editor" }));
    await flush();
    expect(ipc.argsOf("external_edit_open")).toEqual([{ connId: "c1", remotePath: "/home/u/b.log", editor: null }]);

    await fireEvent.contextMenu(row("b.log"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    await flush();
    expect(ipc.argsOf("sftp_read_text")).toEqual([{ connId: "c1", path: "/home/u/b.log" }]);
  });

  it("Delete and Rename from the menu open the confirmation/name box", async () => {
    await remote();
    await fireEvent.contextMenu(row("a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(modal("Confirm deletion").textContent).toContain("a.txt");
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await fireEvent.contextMenu(row("a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    expect((within(grid()).getByRole("textbox", { name: "Rename" }) as HTMLInputElement).value).toBe("a.txt");
  });

  it("Copy path writes the selected item's path (or the current folder's) to the clipboard", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await remote();
    await fireEvent.contextMenu(row("a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
    await fireEvent.contextMenu(grid().parentElement!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
    await flush();
    expect(writeText.mock.calls).toEqual([["/home/u/a.txt"], ["/home/u"]]);
    expect(toastMessages()).toEqual(["Path copied"]);
  });

  it("Refresh and New folder work from the menu", async () => {
    const { ipc } = await remote();
    await fireEvent.contextMenu(grid().parentElement!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Refresh" }));
    await flush();
    expect(listCalls(ipc)).toEqual(["/home/u", "/home/u"]);
    await fireEvent.contextMenu(grid().parentElement!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "New folder" }));
    expect(modal("New folder")).toBeTruthy();
  });

  it.each([{ key: "ContextMenu" }, { key: "F10", shiftKey: true }])("the menu opens from the keyboard (%o)", async (k) => {
    await remote();
    await key("ArrowDown");
    await key(k.key, k);
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(menuItems()[0]).toBe("Rename F2");
  });
});

describe("FilePane: dragging", () => {
  /** Presses on a row and drags to `over`; does not release if `release` is false */
  async function dragRow(name: string, over: Element, { dist = 40, release = true } = {}) {
    await fireEvent.pointerDown(row(name), { button: 0, clientX: 0, clientY: 0 });
    await fireEvent.pointerMove(over, { clientX: dist, clientY: 0 });
    if (release) await fireEvent.pointerUp(over, { clientX: dist, clientY: 0 });
    await flush();
  }

  /** Target standing in for the opposite pane: collects fmdrop events */
  function fakePane(attrs: Record<string, string> = {}) {
    const el = document.body.appendChild(document.createElement("section"));
    Object.entries({ "data-fm-pane": "other", "data-fm-side": "local", "data-fm-conn": "c1", "data-fm-accept": "1", ...attrs }).forEach(
      ([k, v]) => el.setAttribute(k, v),
    );
    const got: { from: string; dir: string | null }[] = [];
    el.addEventListener("fmdrop", (e) => got.push((e as CustomEvent<{ from: string; dir: string | null }>).detail));
    return { el, got };
  }

  afterEach(() => document.querySelectorAll("section[data-fm-pane=other]").forEach((e) => e.remove()));

  it("dragging does not start below the threshold; past it the row is selected and dropped on the opposite pane", async () => {
    await remote();
    const target = fakePane();
    await dragRow("a.txt", target.el, { dist: 2 });
    expect(target.got).toEqual([]);
    await dragRow("a.txt", target.el);
    expect(selectedNames()).toEqual(["a.txt"]);
    expect(target.got).toEqual([{ from: "remote", dir: null }]);
  });

  it("multi-selection is kept; no drop on another connection, the same side or a pane that does not accept drops", async () => {
    await remote();
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    const cases: Record<string, string>[] = [{ "data-fm-conn": "c2" }, { "data-fm-side": "remote" }, { "data-fm-accept": "0" }];
    for (const attrs of cases) {
      const target = fakePane(attrs);
      await dragRow("a.txt", target.el);
      expect(target.got).toEqual([]);
      target.el.remove();
    }
    expect(selectedNames()).toEqual(["a.txt", "b.log"]);
  });

  it("shows a badge while dragging; Esc cancels", async () => {
    await remote();
    const target = fakePane();
    await dragRow("a.txt", target.el, { release: false });
    expect(screen.getByText("1 item")).toBeTruthy();
    await fireEvent.keyDown(window, { key: "Escape" });
    await fireEvent.pointerUp(target.el, { clientX: 40, clientY: 0 });
    await flush();
    expect(screen.queryByText("1 item")).toBeNull();
    expect(target.got).toEqual([]);
  });

  it("on fmdrop the pane calls ondropfrom only for drops from the other side", async () => {
    const ondropfrom = vi.fn();
    await remote({ ondropfrom });
    const region = screen.getByRole("region", { name: "Remote files" });
    expect(region.getAttribute("data-fm-accept")).toBe("1");
    region.dispatchEvent(new CustomEvent("fmdrop", { detail: { from: "remote", dir: null } }));
    expect(ondropfrom).not.toHaveBeenCalled();
    region.dispatchEvent(new CustomEvent("fmdrop", { detail: { from: "local", dir: "/home/u/docs" } }));
    expect(ondropfrom).toHaveBeenCalledWith("local", "/home/u/docs");
  });

  it("dropping on a folder in the same pane moves; skips names that already exist in the target", async () => {
    tree["/home/u/docs"].push(ent("/home/u/docs", "b.log", "file", 1));
    const { ipc } = await remote({}, { sftp_rename: () => null });
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    await dragRow("a.txt", (row("docs") as HTMLTableRowElement).cells[0]);
    expect(ipc.argsOf("sftp_rename")).toEqual([{ connId: "c1", from: "/home/u/a.txt", to: "/home/u/docs/a.txt" }]);
    expect(toastMessages()).toEqual(["b.log already exists in the target folder; skipped."]);
  });

  it("a move with several failures (name taken, rename error) shows one toast for all of them", async () => {
    tree["/home/u/docs"].push(ent("/home/u/docs", "b.log", "file", 1));
    const { ipc } = await remote({}, { sftp_rename: (a) => { if (a.from === "/home/u/a.txt") throw "busy"; } });
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    await fireEvent.click(row("link"), { ctrlKey: true });
    await dragRow("a.txt", (row("docs") as HTMLTableRowElement).cells[0]);
    expect(ipc.argsOf("sftp_rename").map((a) => a.from)).toEqual(["/home/u/a.txt", "/home/u/link"]);
    expect(toastMessages()).toEqual(["2 of 3 items failed: b.log already exists in the target folder; skipped."]);
  });

  it("moving into a local Windows folder skips names that differ only in case", async () => {
    const win = (dir: string, name: string, kind: Kind): FileEntry => ({ name, path: `${dir}\\${name}`, kind, size: 0, mtime: null, perms: null });
    const ipc = mockApi({
      fs_home: () => "C:\\h",
      fs_list: (a) => (a.path === "C:\\h" ? [win("C:\\h", "d", "dir"), win("C:\\h", "README", "file"), win("C:\\h", "x.txt", "file")] : [win("C:\\h\\d", "Readme", "file")]),
      fs_rename: () => {},
    });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.click(row("README"));
    await fireEvent.click(row("x.txt"), { ctrlKey: true });
    await dragRow("README", (row("d") as HTMLTableRowElement).cells[0]);
    expect(ipc.argsOf("fs_rename")).toEqual([{ from: "C:\\h\\x.txt", to: "C:\\h\\d\\x.txt" }]);
    expect(toastMessages()).toEqual(["README already exists in the target folder; skipped."]);
  });

  it("a folder dropped on itself is not moved", async () => {
    const { ipc } = await remote({}, { sftp_rename: () => null });
    await dragRow("docs", (row("docs") as HTMLTableRowElement).cells[0]);
    expect(ipc.called("sftp_rename")).toBe(false);
  });

  it("Move to… moves into the typed folder; refuses moving into itself", async () => {
    const { ipc } = await remote({}, { sftp_rename: () => null });
    await fireEvent.contextMenu(row("docs"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Move to…" }));
    const box = within(modal("Move")).getByRole("textbox", { name: "Target folder" });
    await fireEvent.input(box, { target: { value: "/home/u/docs/x" } });
    await fireEvent.submit(box.closest("form")!);
    await flush();
    expect(within(modal("Move")).getByRole("alert").textContent).toBe("A folder can't be moved into itself.");
    await fireEvent.input(box, { target: { value: "/home/u/src/" } });
    await fireEvent.submit(box.closest("form")!);
    await flush();
    expect(ipc.argsOf("sftp_rename")).toEqual([{ connId: "c1", from: "/home/u/docs", to: "/home/u/src/docs" }]);
  });

  it("if the component unmounts during a move the loop stops and no refresh happens", async () => {
    let resolveList!: (v: FileEntry[]) => void;
    const { ipc, unmount } = await remote(
      {},
      {
        sftp_list: (a) => {
          if (a.path === "/home/u/docs") return new Promise<FileEntry[]>((r) => (resolveList = r));
          return structuredClone(tree[String(a.path)] ?? []);
        },
        sftp_rename: () => null,
      },
    );
    await fireEvent.click(row("a.txt"));
    const movePromise = dragRow("a.txt", (row("docs") as HTMLTableRowElement).cells[0]);
    await flush();
    unmount();
    resolveList([]);
    await movePromise;
    await flush();
    expect(ipc.called("sftp_rename")).toBe(false);
    expect(toastMessages()).toEqual(["The file panel closed before everything was done. Items not processed: 1."]);
  });
});

describe("FilePane: cut / copy / paste", () => {
  it("remote: Ctrl+X, then Ctrl+V in another folder moves; pasting into the same folder does nothing", async () => {
    const { ipc } = await remote({}, { sftp_rename: () => null });
    await fireEvent.click(row("a.txt"));
    await key("x", { ctrlKey: true });
    expect(row("a.txt").className).toContain("opacity-60");
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.called("sftp_rename")).toBe(false);
    await fireEvent.dblClick(row("docs"));
    await flush();
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.argsOf("sftp_rename")).toEqual([{ connId: "c1", from: "/home/u/a.txt", to: "/home/u/docs/a.txt" }]);
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.argsOf("sftp_rename")).toHaveLength(1);
  });

  it("a second Ctrl+V before the first move has started does not move the items twice", async () => {
    let listed!: () => void;
    let slow: Promise<void> | undefined;
    const { ipc } = await remote({}, { sftp_rename: () => null, sftp_list: async (a) => (await slow, lister(tree)(a)) });
    await fireEvent.click(row("a.txt"));
    await key("x", { ctrlKey: true });
    await fireEvent.dblClick(row("docs"));
    await flush();
    slow = new Promise((r) => (listed = r));
    await key("v", { ctrlKey: true });
    await key("v", { ctrlKey: true });
    listed();
    await flush();
    expect(ipc.argsOf("sftp_rename")).toHaveLength(1);
  });

  it("remote SFTP: Ctrl+C / Ctrl+V queues a server-side copy; gets a new name in the same folder", async () => {
    const { ipc } = await remote({}, { sftp_remote_copy: () => null });
    await fireEvent.click(row("a.txt"));
    await key("c", { ctrlKey: true });
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.argsOf("sftp_remote_copy")).toMatchObject([
      { srcConnId: "c1", dstConnId: "c1", srcPath: "/home/u/a.txt", dstPath: "/home/u/a (1).txt" },
    ]);
    transfers.splice(0);
  });

  it("a held Ctrl+V pastes once", async () => {
    const { ipc } = await remote({}, { sftp_remote_copy: () => null });
    await fireEvent.click(row("a.txt"));
    await key("c", { ctrlKey: true });
    await key("v", { ctrlKey: true });
    await key("v", { ctrlKey: true, repeat: true });
    await flush();
    expect(ipc.argsOf("sftp_remote_copy")).toHaveLength(1);
    transfers.splice(0);
  });

  it("remote copy into the same folder picks its new name from a fresh listing (the server copy replaces files)", async () => {
    const { ipc } = await remote({}, { sftp_remote_copy: () => null });
    await fireEvent.click(row("a.txt"));
    // Made after the listing was loaded: the shown list does not have it
    tree["/home/u"].push(ent("/home/u", "a (1).txt", "file", 7));
    await key("c", { ctrlKey: true });
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.argsOf("sftp_remote_copy")).toMatchObject([{ dstPath: "/home/u/a (2).txt" }]);
    transfers.splice(0);
  });

  it("Ctrl+C does not copy on FTP", async () => {
    const ipc = mockApi({ ftp_home: () => "/home/u", ftp_list: lister(tree) });
    render(FilePane, { side: "remote", connId: "c1", protocol: "ftp" });
    await flush();
    await fireEvent.click(row("a.txt"));
    await key("c", { ctrlKey: true });
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.calls.map((c) => c.cmd).filter((c) => c !== "ftp_list" && c !== "ftp_home")).toEqual([]);
  });

  it("FTP: double-clicking an image previews it with ftp_read_bytes", async () => {
    tree["/home/u"].push(ent("/home/u", "logo.png", "file", 10));
    const ipc = mockApi({ ftp_home: () => "/home/u", ftp_list: lister(tree), ftp_read_bytes: () => "iVBORw0KGgo=" });
    render(FilePane, { side: "remote", connId: "c1", protocol: "ftp" });
    await flush();
    await fireEvent.dblClick(row("logo.png"));
    await flush();
    expect(ipc.argsOf("ftp_read_bytes")).toEqual([{ connId: "c1", path: "/home/u/logo.png" }]);
    expect(ipc.called("sftp_read_bytes")).toBe(false);
    expect((screen.getByRole("img", { name: "logo.png" }) as HTMLImageElement).src).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  it("local: Ctrl+C / Ctrl+V copies with fs_copy, Ctrl+X / Ctrl+V moves with fs_rename", async () => {
    const local: Record<string, FileEntry[]> = {
      "/h": [ent("/h", "d", "dir"), ent("/h", "x.txt", "file")],
      "/h/d": [],
    };
    const ipc = mockApi({ fs_home: () => "/h", fs_list: lister(local), fs_copy: () => {}, fs_rename: () => {} });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.click(row("x.txt"));
    await fireEvent.click(row("d"), { ctrlKey: true });
    await key("c", { ctrlKey: true });
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.argsOf("fs_copy")).toEqual([
      { from: "/h/d", to: "/h/d (1)" },
      { from: "/h/x.txt", to: "/h/x (1).txt" },
    ]);
    await fireEvent.dblClick(row("d"));
    await flush();
    await key("v", { ctrlKey: true });
    await flush();
    // Two local copies get one short success toast
    expect(toastMessages()).toEqual(["Copied 2 items", "A folder can't be moved into itself."]);
    await fireEvent.click(screen.getByRole("button", { name: "Up" }));
    await flush();
    await fireEvent.click(row("x.txt"));
    await key("x", { ctrlKey: true });
    await fireEvent.dblClick(row("d"));
    await flush();
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.argsOf("fs_rename")).toEqual([{ from: "/h/x.txt", to: "/h/d/x.txt" }]);
  });

  it("local Windows: a name that differs only in case is a conflict; the overwrite question decides", async () => {
    const win = (dir: string, name: string, kind: Kind): FileEntry => ({ name, path: `${dir}\\${name}`, kind, size: 0, mtime: null, perms: null });
    const local: Record<string, FileEntry[]> = {
      "C:\\h": [win("C:\\h", "d", "dir"), win("C:\\h", "README", "file")],
      "C:\\h\\d": [win("C:\\h\\d", "Readme", "file")],
    };
    const ipc = mockApi({ fs_home: () => "C:\\h", fs_list: lister(local), fs_copy: () => {} });
    const onconflict = vi.fn(async () => ({ policy: "rename" as const, all: false }));
    render(FilePane, { side: "local", connId: "c1", onconflict });
    await flush();
    await fireEvent.click(row("README"));
    await key("c", { ctrlKey: true });
    await fireEvent.dblClick(row("d"));
    await flush();
    await key("v", { ctrlKey: true });
    await flush();
    expect(onconflict).toHaveBeenCalledWith(expect.objectContaining({ name: "README" }), expect.objectContaining({ name: "Readme" }), 0);
    expect(ipc.argsOf("fs_copy")).toEqual([{ from: "C:\\h\\README", to: "C:\\h\\d\\README (1)" }]);
  });

  it("a local paste follows the download rule: 'If size differs' copies only the files whose size changed", async () => {
    settings.overwriteDownload = "size";
    settings.overwriteUpload = "overwrite";
    const local: Record<string, FileEntry[]> = {
      "/h": [ent("/h", "d", "dir"), ent("/h", "same.txt", "file", 5), ent("/h", "grown.txt", "file", 9)],
      "/h/d": [ent("/h/d", "same.txt", "file", 5), ent("/h/d", "grown.txt", "file", 7)],
    };
    const ipc = mockApi({ fs_home: () => "/h", fs_list: lister(local), fs_copy: () => {}, fs_remove: () => {} });
    const onconflict = vi.fn();
    try {
      render(FilePane, { side: "local", connId: "c1", onconflict });
      await flush();
      await fireEvent.click(row("same.txt"));
      await fireEvent.click(row("grown.txt"), { ctrlKey: true });
      await key("c", { ctrlKey: true });
      await fireEvent.dblClick(row("d"));
      await flush();
      await key("v", { ctrlKey: true });
      await flush();
      expect(onconflict).not.toHaveBeenCalled();
      expect(ipc.argsOf("fs_copy")).toEqual([{ from: "/h/grown.txt", to: "/h/d/grown.txt" }]);
      expect(toastMessages()).toContain("1 skipped");
    } finally {
      settings.overwriteDownload = settings.overwriteUpload = "ask";
    }
  });

  it("a cut survives a skipped conflict; the rule 'Resume' asks, since a move has nothing to resume", async () => {
    settings.overwriteUpload = "resume";
    tree["/home/u/docs"].push(ent("/home/u/docs", "a.txt", "file"));
    let policy: "skip" | "rename" = "skip";
    const onconflict = vi.fn(async () => ({ policy, all: false }));
    try {
      const { ipc } = await remote({ onconflict }, { sftp_rename: () => null });
      await fireEvent.click(row("a.txt"));
      await key("x", { ctrlKey: true });
      await fireEvent.dblClick(row("docs"));
      await flush();
      await key("v", { ctrlKey: true });
      await flush();
      expect(onconflict).toHaveBeenCalledOnce();
      expect(toastMessages()).toEqual(["1 skipped"]);
      policy = "rename";
      await key("v", { ctrlKey: true });
      await flush();
      expect(ipc.argsOf("sftp_rename")).toEqual([{ connId: "c1", from: "/home/u/a.txt", to: "/home/u/docs/a (1).txt" }]);
    } finally {
      settings.overwriteUpload = "ask";
    }
  });

  it("pasting on another connection says why nothing happens; after a reconnect it works", async () => {
    const first = await remote({ connId: "c8" }, { sftp_rename: () => null });
    await fireEvent.click(row("a.txt"));
    await key("x", { ctrlKey: true });
    first.unmount();
    const { ipc } = await remote({ connId: "c9" }, { sftp_rename: () => null });
    await fireEvent.dblClick(row("docs"));
    await flush();
    await key("v", { ctrlKey: true });
    expect(toastMessages()).toEqual(["These items can only be pasted on the connection they were copied from."]);
    rebindConnTransfers("c8", "c9");
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.argsOf("sftp_rename")).toEqual([{ connId: "c9", from: "/home/u/a.txt", to: "/home/u/docs/a.txt" }]);
  });

  it("dragging onto a folder moves in the local pane too", async () => {
    const local: Record<string, FileEntry[]> = { "/h": [ent("/h", "d", "dir"), ent("/h", "x.txt", "file")], "/h/d": [] };
    const ipc = mockApi({ fs_home: () => "/h", fs_list: lister(local), fs_rename: () => {} });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    const over = (row("d") as HTMLTableRowElement).cells[0];
    await fireEvent.pointerDown(row("x.txt"), { button: 0, clientX: 0, clientY: 0 });
    await fireEvent.pointerMove(over, { clientX: 40, clientY: 0 });
    await fireEvent.pointerUp(over, { clientX: 40, clientY: 0 });
    await flush();
    expect(ipc.argsOf("fs_rename")).toEqual([{ from: "/h/x.txt", to: "/h/d/x.txt" }]);
  });
});

describe("FilePane: cursor clamping, narrow error column and hidden file sync", () => {
  it("when the filter narrows the list, cursor and aria-activedescendant update; cleared when empty", async () => {
    await remote();
    await fireEvent.click(row("b.log"));
    expect(grid().getAttribute("aria-activedescendant")).toMatch(/-r3$/);

    const filterBox = screen.getByRole("textbox", { name: "Filter by file name" });
    await fireEvent.input(filterBox, { target: { value: "a.txt" } });
    await flush();
    expect(grid().getAttribute("aria-activedescendant")).toMatch(/-r0$/);

    await fireEvent.input(filterBox, { target: { value: "no-such-file" } });
    await flush();
    expect(grid().hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("in compact mode the inline error cell uses colspan=2", async () => {
    let fail = false;
    await remote(
      { compact: true },
      {
        sftp_list: (a) => {
          if (fail) throw "refresh error";
          return structuredClone(tree[String(a.path)] ?? []);
        },
      },
    );
    fail = true;
    await fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await flush();
    const cell = screen.getByText("refresh error").closest("td")!;
    expect(cell.getAttribute("colspan")).toBe("2");
  });

  it("in the dual view, changing the hidden files setting in one pane updates the other at once", async () => {
    localStorage.clear();
    mockApi({
      fs_home: () => "/home/u",
      fs_list: () => structuredClone(tree["/home/u"]),
      sftp_home: () => "/home/u",
      sftp_list: () => structuredClone(tree["/home/u"]),
    });
    render(FilePane, { side: "local", connId: "c1" });
    render(FilePane, { side: "remote", connId: "c1" });
    await flush();
    const buttons = screen.getAllByRole("button", { name: "Show hidden files" });
    expect(buttons.map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "false"]);

    await fireEvent.click(buttons[0]);
    await flush();
    expect(buttons.map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "true"]);
    expect(screen.getAllByText(".bashrc")).toHaveLength(2);
  });

  it("clicking breadcrumb parts goes up; Ctrl+L opens the text box and blur restores the old path", async () => {
    await remote();
    const nav = screen.getByRole("navigation", { name: "Path breadcrumbs" });
    expect(
      within(nav)
        .getAllByRole("button")
        .map((b) => b.textContent?.trim())
        .filter(Boolean),
    ).toEqual(["/", "home", "u"]);
    expect(within(nav).getByRole("button", { name: "Edit path" })).toBeTruthy();

    await fireEvent.click(within(nav).getByRole("button", { name: "home" }));
    await flush();
    expect(pathBox().value).toBe("/home");
    expect(names()).toEqual(["u"]);

    // Ctrl+L opens raw path editing mode
    await fireEvent.keyDown(screen.getByRole("region", { name: "Remote files" }), { key: "l", code: "KeyL", ctrlKey: true });
    await flush();
    expect(screen.queryByRole("navigation", { name: "Path breadcrumbs" })).toBeNull();
    const box = pathBox();
    await fireEvent.input(box, { target: { value: "/edited-not-submitted" } });
    await fireEvent.blur(box);
    await flush();
    expect(pathBox().value).toBe("/home");
    expect(screen.getByRole("navigation", { name: "Path breadcrumbs" })).toBeTruthy();
  });

  it("the New file action creates an empty file with sftp_write_text and refreshes the list", async () => {
    const { ipc } = await remote(
      {},
      {
        sftp_write_text: (a) => {
          tree["/home/u"].push(ent("/home/u", String(a.path).split("/").pop()!, "file", 0));
        },
      },
    );
    await fireEvent.click(screen.getByRole("button", { name: "New file" }));
    expect(modal("New file")).toBeTruthy();
    await fireEvent.input(screen.getByRole("textbox", { name: "Name" }), { target: { value: "notes.txt" } });
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await flush();
    expect(ipc.argsOf("sftp_write_text")).toEqual([{ connId: "c1", path: "/home/u/notes.txt", content: "" }]);
    expect(selectedNames()).toEqual(["notes.txt"]);
  });

  it("New file never empties a file made after the listing was loaded (e.g. from the terminal)", async () => {
    const { ipc } = await remote({}, { sftp_write_text: () => null });
    // Created outside the pane: the shown listing does not have it yet
    tree["/home/u"].push(ent("/home/u", "notes.txt", "file", 1234));
    await fireEvent.click(screen.getByRole("button", { name: "New file" }));
    await fireEvent.input(screen.getByRole("textbox", { name: "Name" }), { target: { value: "notes.txt" } });
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await flush();
    expect(ipc.called("sftp_write_text")).toBe(false);
    expect(screen.getByText("An item with this name already exists.")).toBeTruthy();
  });

  it("the clear filter (×) button and Escape clear the filter", async () => {
    await remote();
    const box = screen.getByRole("textbox", { name: "Filter by file name" }) as HTMLInputElement;
    expect(screen.queryByRole("button", { name: "Clear filter" })).toBeNull();
    await fireEvent.input(box, { target: { value: "log" } });
    expect(names()).toEqual(["b.log"]);
    await fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(box.value).toBe("");
    expect(names()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);

    await fireEvent.input(box, { target: { value: "txt" } });
    expect(names()).toEqual(["a.txt"]);
    await fireEvent.keyDown(box, { key: "Escape" });
    expect(box.value).toBe("");
    expect(names()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
  });

  it("the status bar shows the total size of selected files", async () => {
    await remote();
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    expect(status()).toBe("5 items · 2 selected · 400 B");
  });
});

describe("FilePane: keyboard shortcuts, quick look and history", () => {
  it("F7 opens New folder; Insert toggles the item and moves down; F6, Shift+F6, Ctrl+Enter and Tab call their callbacks", async () => {
    const onsend = vi.fn();
    const onswitch = vi.fn();
    await remote({ onsend, onswitch });
    await fireEvent.click(row("docs"));
    await key("Insert");
    await key("Insert");
    expect(selectedNames()).toEqual(["src"]);
    await key("Insert");
    expect(selectedNames()).toEqual(["src", "a.txt"]);
    await key("F6");
    expect(onsend).toHaveBeenLastCalledWith([expect.objectContaining({ name: "src" }), expect.objectContaining({ name: "a.txt" })], false);
    await key("F6", { shiftKey: true });
    expect(onsend.mock.lastCall?.[1]).toBe(true);
    await key("Enter", { ctrlKey: true });
    expect(onsend.mock.lastCall?.[1]).toBe(false);
    expect(names()).toEqual(["docs", "src", "a.txt", "b.log", "link"]);
    await key("Tab");
    expect(onswitch).toHaveBeenCalledOnce();
    await key("F7");
    expect(modal("New folder")).toBeTruthy();
  });

  it("Alt+Left/Right and the mouse back/forward buttons go through this pane's history", async () => {
    const { ipc } = await remote();
    await fireEvent.dblClick(row("docs"));
    await flush();
    expect(pathBox().value).toBe("/home/u/docs");
    await key("ArrowLeft", { altKey: true });
    await flush();
    expect(pathBox().value).toBe("/home/u");
    await key("ArrowRight", { altKey: true });
    await flush();
    expect(pathBox().value).toBe("/home/u/docs");
    const section = screen.getByRole("region", { name: "Remote files" });
    await fireEvent.mouseUp(section, { button: 3 });
    await flush();
    expect(pathBox().value).toBe("/home/u");
    await fireEvent.mouseUp(section, { button: 4 });
    await flush();
    expect(pathBox().value).toBe("/home/u/docs");
    // Going back and forth does not grow the history: one more Back ends at the start, a second does nothing
    await key("ArrowLeft", { altKey: true });
    await flush();
    const calls = listCalls(ipc).length;
    await key("ArrowLeft", { altKey: true });
    await flush();
    expect(listCalls(ipc).length).toBe(calls);
  });

  it("Up and Home are disabled while a listing loads", async () => {
    let release!: () => void;
    const slow = lister(tree);
    await remote({}, { sftp_list: (a) => (a.path === "/home/u/docs" ? new Promise((r) => (release = () => r(slow(a)))) : slow(a)) });
    await fireEvent.dblClick(row("docs"));
    expect((screen.getByRole("button", { name: "Up" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Home folder" }) as HTMLButtonElement).disabled).toBe(true);
    release();
    await flush();
    expect((screen.getByRole("button", { name: "Up" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("Space shows a read-only quick look of a text file; a large file is not read", async () => {
    tree["/home/u"].push(ent("/home/u", "big.log", "file", 10 * 1024 * 1024));
    const { ipc } = await remote({}, { sftp_read_text: () => "hello\nworld" });
    await fireEvent.click(row("a.txt"));
    await key(" ");
    await flush();
    const dlg = modal("a.txt");
    expect(within(dlg).getByLabelText("Contents of a.txt").textContent).toBe("hello\nworld");
    await fireEvent.keyDown(dlg, { key: "Escape" });
    await flush();
    await fireEvent.click(row("big.log"));
    await key(" ");
    await flush();
    expect(within(modal("big.log")).getByRole("alert").textContent).toContain("too large");
    expect(ipc.argsOf("sftp_read_text")).toEqual([{ connId: "c1", path: "/home/u/a.txt" }]);
  });

  it.each(["sftp", "ftp"] as const)("%s opens an image of exactly 5 MiB and sends no read request above the limit", async (protocol) => {
    const limit = 5 * 1024 * 1024;
    const ipc = mockApi({
      [protocol + "_home"]: () => "/",
      [protocol + "_list"]: () => [ent("/", "big.png", "file", limit + 1), ent("/", "ok.png", "file", limit)],
      [protocol + "_read_bytes"]: () => "iVBO",
    });
    render(FilePane, { side: "remote", connId: "c1", protocol });
    await flush();
    await fireEvent.click(row("big.png"));
    await key(" ");
    await flush();
    expect(ipc.called(protocol + "_read_bytes")).toBe(false);
    expect(toastMessages()).toContain("File is larger than 5 MiB");
    await fireEvent.dblClick(row("ok.png"));
    await flush();
    expect(ipc.argsOf(protocol + "_read_bytes")).toEqual([{ connId: "c1", path: "/ok.png" }]);
  });

  it("a late error of a closed image preview shows no notice", async () => {
    tree["/home/u"].push(ent("/home/u", "logo.png", "file", 10));
    let fail!: (error: string) => void;
    await remote({}, { sftp_read_bytes: () => new Promise((_, reject) => (fail = reject)) });
    await fireEvent.dblClick(row("logo.png"));
    await flush();
    await fireEvent.keyDown(modal("logo.png"), { key: "Escape" });
    await flush();
    fail("timeout");
    await flush();
    expect(toastMessages()).toEqual([]);
  });

  it.each(["s3", "webdav"] as const)("%s: when the listing lacks a size, the preview checks the UTF-8 size", async (protocol) => {
    const entries = [ent("/", "text.txt", "file")];
    const text = "ş".repeat(256 * 1024 + 1);
    mockApi({
      [protocol + "_home"]: () => "/",
      [protocol + "_list"]: () => protocol === "webdav" ? { entries, etags: {} } : entries,
      [protocol + "_read_text"]: () => protocol === "webdav" ? [text, null] : text,
    });
    render(FilePane, { side: "remote", connId: "c1", protocol });
    await flush();
    await fireEvent.click(row("text.txt"));
    await key(" ");
    await flush();
    expect(within(modal("text.txt")).getByRole("alert").textContent).toContain("too large");
  });

  it("Space during type-ahead is part of the name, not a quick look", async () => {
    tree["/home/u"].push(ent("/home/u", "b c.txt", "file", 1));
    const { ipc } = await remote();
    await fireEvent.click(row("a.txt"));
    await key("b");
    await key(" ");
    await key("c");
    await flush();
    expect(selectedNames()).toEqual(["b c.txt"]);
    expect(ipc.called("sftp_read_text")).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("quick look: a link to a large file is capped too; a local image opens the image preview", async () => {
    const { ipc } = await remote({}, { sftp_read_text: () => "x".repeat(600 * 1024) });
    await fireEvent.click(row("link"));
    await key(" ");
    await flush();
    expect(within(modal("link")).getByRole("alert").textContent).toContain("too large");
    expect(ipc.argsOf("sftp_read_text")).toEqual([{ connId: "c1", path: "/home/u/link" }]);
    cleanup();

    const local = mockApi({ fs_home: () => "/home/me", fs_list: () => [ent("/home/me", "shot.png", "file", 3)], fs_read_bytes: () => "iVBO" });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.click(row("shot.png"));
    await key(" ");
    await flush();
    expect(local.argsOf("fs_read_bytes")).toEqual([{ path: "/home/me/shot.png" }]);
    expect(local.called("fs_read_text")).toBe(false);
    expect(document.querySelector('img[src^="data:image/png;base64,iVBO"]')).not.toBeNull();
  });

  it("Ctrl+C on FTP says server-side copy is not supported; the copy is kept for the other pane", async () => {
    mockApi({ ftp_home: () => "/home/u", ftp_list: lister(tree) });
    render(FilePane, { side: "remote", connId: "c1", protocol: "ftp" });
    await flush();
    await fireEvent.click(row("a.txt"));
    await key("c", { ctrlKey: true });
    expect(toastMessages()).toEqual(["This server can't copy files. Paste into the local pane to download instead."]);
  });
});

describe("FilePane: columns, filter patterns and links", () => {
  it("a glob in the filter matches whole names; Select by pattern adds the matches to the selection", async () => {
    await remote();
    await fireEvent.input(screen.getByRole("textbox", { name: "Filter by file name" }), { target: { value: "*.log" } });
    await flush();
    expect(names()).toEqual(["b.log"]);
    await fireEvent.input(screen.getByRole("textbox", { name: "Filter by file name" }), { target: { value: "" } });
    await flush();
    await fireEvent.keyDown(grid(), { key: "+", code: "NumpadAdd" });
    const dlg = modal("Select by pattern…");
    await fireEvent.input(within(dlg).getByRole("textbox", { name: "Pattern" }), { target: { value: "?.*" } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Select" }));
    await flush();
    expect(selectedNames()).toEqual(["a.txt", "b.log"]);
  });

  it("symlink targets show inline; SFTP shows an Owner column in a wide pane", async () => {
    tree["/home/u"] = [{ ...ent("/home/u", "link", "symlink", 10), target: "/etc/hosts", uid: 0, gid: 0 }, { ...ent("/home/u", "a.txt", "file", 1), uid: 1000, gid: 100 }];
    await remote();
    const link = rows().find((r) => r.querySelector("[data-name]")?.textContent === "link")!;
    expect(within(link).getByText("→ /etc/hosts")).toBeTruthy();
    expect(screen.getAllByRole("columnheader").map((h) => h.getAttribute("aria-label") ?? h.textContent?.trim())).toEqual(["Name", "Size", "Modified", "Permissions", "Owner"]);
    expect((row("a.txt") as HTMLTableRowElement).cells[4].textContent).toBe("1000:100");
  });

  it("the extension column toggles from the menu; column widths resize by keyboard and are stored per side", async () => {
    await remote();
    await fireEvent.contextMenu(grid().parentElement!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Show extension column" }));
    expect(screen.getAllByRole("columnheader")[1].getAttribute("aria-label")).toBe("Ext.");
    expect((row("b.log") as HTMLTableRowElement).cells[1].textContent).toBe("log");
    expect(localStorage.getItem("xaxa.fm.ext.remote")).toBe("1");
    const handle = screen.getByRole("separator", { name: "Resize the Size column" });
    await fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(handle.getAttribute("aria-valuenow")).toBe("88");
    expect(JSON.parse(localStorage.getItem("xaxa.fm.cols.remote")!).size).toBe(88);
    expectAccessibleNames(document.body);
  });
});

describe("FilePane: delete progress, rename errors and archive status", () => {
  it("remote delete shows progress; Stop skips the items not started yet", async () => {
    let finish!: () => void;
    const { ipc } = await remote({}, { sftp_remove: () => new Promise<void>((r) => (finish = r)), op_cancel: () => {} });
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("docs"), { ctrlKey: true });
    await key("Delete");
    await fireEvent.click(screen.getByRole("button", { name: "Delete 2 items" }));
    await flush();
    expect(screen.getByText("Deleting… 0/2")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Stop deleting" }));
    finish();
    await flush();
    expect(ipc.argsOf("sftp_remove")).toHaveLength(1);
    expect(screen.queryByText(/Deleting…/)).toBeNull();
  });

  it("a delete cut short because the pane went away says how many items were left", async () => {
    let finish!: () => void;
    const { ipc, unmount } = await remote({}, { sftp_remove: () => new Promise<void>((r) => (finish = r)) });
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("docs"), { ctrlKey: true });
    await fireEvent.click(row("src"), { ctrlKey: true });
    await key("Delete");
    await fireEvent.click(screen.getByRole("button", { name: "Delete 3 items" }));
    await flush();
    unmount();
    finish();
    await flush();
    expect(ipc.argsOf("sftp_remove")).toHaveLength(1);
    expect(toastMessages()).toEqual(["The file panel closed before everything was done. Items not processed: 2."]);
  });

  it("files are deleted 8 at a time, over FTP one by one", async () => {
    for (const [protocol, most] of [["sftp", 8], ["ftp", 1]] as const) {
      const entries = Array.from({ length: 12 }, (_, i) => ent("/", `f${i}`, "file"));
      let open = 0, peak = 0;
      const ipc = mockApi({
        [`${protocol}_home`]: () => "/",
        [`${protocol}_list`]: () => entries,
        [`${protocol}_remove`]: async () => {
          peak = Math.max(peak, ++open);
          await Promise.resolve();
          open--;
        },
      });
      render(FilePane, { side: "remote", connId: "c1", protocol });
      await flush();
      await fireEvent.click(row("f0"));
      await fireEvent.click(row("f9"), { shiftKey: true });
      await key("Delete");
      await fireEvent.click(screen.getByRole("button", { name: /^Delete \d+ items$/ }));
      await vi.waitFor(() => expect(ipc.argsOf(`${protocol}_remove`).length).toBeGreaterThan(8));
      expect(peak).toBe(most);
      cleanup();
    }
  });

  it("Stop ends the item being deleted on the server, which is no failure", async () => {
    let fail!: (e: string) => void;
    const { ipc } = await remote({}, { sftp_remove: () => new Promise<void>((_, r) => (fail = r)), op_cancel: () => fail("err.sftp.cancelled") });
    await fireEvent.click(row("docs"));
    await key("Delete");
    await fireEvent.click(screen.getByRole("button", { name: "Delete 1 item" }));
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Stop deleting" }));
    await flush();
    expect(ipc.argsOf("op_cancel")).toEqual([{ id: ipc.argsOf("sftp_remove")[0].opId }]);
    expect(screen.queryByText(/Deleting…/)).toBeNull();
    expect(toasts).toEqual([]);
  });

  it("a permanent delete of several items ends with one success toast; a single item stays silent", async () => {
    await remote({}, { sftp_remove: () => {} });
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    await key("Delete");
    await fireEvent.click(screen.getByRole("button", { name: "Delete 2 items" }));
    await flush();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["success", "Deleted 2 items"]]);
    toasts.splice(0);
    await fireEvent.click(row("link"));
    await key("Delete");
    await fireEvent.click(screen.getByRole("button", { name: "Delete 1 item" }));
    await flush();
    expect(toasts).toEqual([]);
  });

  it("a failed item in a bulk delete gives only the failure toast", async () => {
    await remote({}, { sftp_remove: ({ path }: Record<string, unknown>) => {
      if (path === "/home/u/a.txt") throw "Permission denied";
    } });
    await fireEvent.click(row("a.txt"));
    await fireEvent.click(row("b.log"), { ctrlKey: true });
    await fireEvent.click(row("link"), { ctrlKey: true });
    await key("Delete");
    await fireEvent.click(screen.getByRole("button", { name: "Delete 3 items" }));
    await flush();
    expect(toasts.map((t) => t.kind)).toEqual(["error"]);
  });

  it.each([
    ["copy", "c", "fs_copy", "Copying… 0/2", "Stop copying"],
    ["move", "x", "fs_rename", "Moving… 0/2", "Stop moving"],
  ])("a local %s shows progress; Stop skips the items not started yet", async (_, cut, cmd, progress, stop) => {
    const local: Record<string, FileEntry[]> = {
      "/h": [ent("/h", "big", "dir"), ent("/h", "x.txt", "file"), ent("/h", "d", "dir")],
      "/h/d": [],
    };
    let finish!: () => void;
    const ipc = mockApi({ fs_home: () => "/h", fs_list: lister(local), [cmd]: () => new Promise<void>((r) => (finish = r)) });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.click(row("big"));
    await fireEvent.click(row("x.txt"), { ctrlKey: true });
    await key(cut, { ctrlKey: true });
    await fireEvent.dblClick(row("d"));
    await flush();
    await key("v", { ctrlKey: true });
    await flush();
    expect(screen.getByText(progress)).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: stop }));
    finish();
    await flush();
    expect(ipc.argsOf(cmd).map((a) => a.from)).toEqual(["/h/big"]);
    expect(screen.queryByText(progress.slice(0, -4))).toBeNull();
    // A stopped operation that finished one item needs no success toast
    expect(toasts).toEqual([]);
  });

  it("a rename the server refuses opens the box again with the typed name and the error", async () => {
    await remote({}, { sftp_rename: () => Promise.reject("Permission denied") });
    await fireEvent.click(row("a.txt"));
    await key("F2");
    const box = () => within(grid()).queryByRole("textbox", { name: "Rename" }) as HTMLInputElement | null;
    await fireEvent.input(box()!, { target: { value: "new.txt" } });
    await fireEvent.keyDown(box()!, { key: "Enter" });
    await flush();
    expect(box()!.value).toBe("new.txt");
    expect(document.getElementById(box()!.getAttribute("aria-describedby")!)?.textContent).toBe("Permission denied");
  });

  it("compressing shows its progress in the pane's status bar until it ends", async () => {
    let done!: () => void;
    await remote({}, { ssh_remote_archive: () => new Promise<void>((r) => (done = r)) });
    await fireEvent.contextMenu(row("a.txt"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Compress (.tar.gz)" }));
    await flush();
    const bar = screen.getByRole("region", { name: "Remote files" });
    expect(within(bar).getByText("Compressing a.txt.tar.gz…")).toBeTruthy();
    done();
    await flush();
    expect(within(bar).queryByText("Compressing a.txt.tar.gz…")).toBeNull();
  });

  it("without onconflict a move onto an existing name is skipped with a message", async () => {
    tree["/home/u/docs"].push(ent("/home/u/docs", "a.txt", "file", 1));
    const { ipc } = await remote({}, { sftp_rename: () => {} });
    await fireEvent.click(row("a.txt"));
    await key("x", { ctrlKey: true });
    await fireEvent.dblClick(row("docs"));
    await flush();
    await key("v", { ctrlKey: true });
    await flush();
    expect(ipc.called("sftp_rename")).toBe(false);
    expect(toastMessages()).toContain("a.txt already exists in the target folder; skipped.");
  });
});

describe("FilePane: refresh from outside", () => {
  it("a local folder change is not interrupted when the window regains focus", async () => {
    let finish!: (entries: FileEntry[]) => void;
    const ipc = mockApi({
      fs_home: () => "/h",
      fs_list: ({ path }) => path === "/h/docs" ? new Promise((resolve) => (finish = resolve)) : [ent("/h", "docs", "dir")],
    });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    await fireEvent.dblClick(row("docs"));
    await fireEvent.focus(window);
    finish([]);
    await flush();
    expect(listCalls(ipc, "fs_list")).toEqual(["/h", "/h/docs"]);
    expect(pathBox("Local").value).toBe("/h/docs");
  });

  it("local pane lists again silently when the window regains focus; remote does not", async () => {
    const ipc = mockApi({ fs_home: () => "/h", fs_list: () => [ent("/h", "x", "file")] });
    render(FilePane, { side: "local", connId: "c1" });
    await flush();
    expect(ipc.argsOf("fs_list")).toHaveLength(1);
    await fireEvent.focus(window);
    await flush();
    expect(ipc.argsOf("fs_list")).toHaveLength(2);
    cleanup();
    const r = await remote();
    await fireEvent.focus(window);
    await flush();
    expect(r.ipc.argsOf("sftp_list")).toHaveLength(1);
  });

  it("an external-editor save refreshes the remote pane showing that folder only", async () => {
    const { ipc } = await remote();
    const save = (connId: string, dir: string) => window.dispatchEvent(new CustomEvent("xaxa:remote-saved", { detail: { connId, dir } }));
    save("c2", "/home/u");
    save("c1", "/etc");
    await flush();
    expect(ipc.argsOf("sftp_list")).toHaveLength(1);
    save("c1", "/home/u");
    await flush();
    expect(ipc.argsOf("sftp_list")).toHaveLength(2);
  });
});

describe("FilePane: virtualized scroll clamping", () => {
  it("resets scroll position when navigating from a scrolled large folder to another large folder", async () => {
    const big = [
      ent("/big", "sub", "dir"),
      ...Array.from({ length: 1000 }, (_, i) => ent("/big", `file-${String(i).padStart(4, "0")}.txt`, "file", 1)),
    ];
    const sub = Array.from({ length: 250 }, (_, i) => ent("/big/sub", `sub-${String(i).padStart(3, "0")}.txt`, "file", 1));
    mockApi({ sftp_home: () => "/big", sftp_list: ({ path }) => (path === "/big/sub" ? sub : big) });
    const rendered = render(FilePane, { side: "remote", connId: "c1" });
    await flush();
    const scroller = rendered.container.querySelector('[role="presentation"]') as HTMLElement;
    scroller.scrollTop = 20_000;
    await fireEvent.scroll(scroller);
    await flush();
    expect(rendered.container.querySelectorAll("tbody tr[aria-selected]").length).toBeGreaterThan(0);

    const input = pathBox("Remote");
    await fireEvent.focus(input);
    await fireEvent.input(input, { target: { value: "/big/sub" } });
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(scroller.scrollTop).toBe(0);
    expect(rendered.container.querySelectorAll("tbody tr[aria-selected]").length).toBeGreaterThan(0);
    expect(rendered.getByText("sub-000.txt")).toBeTruthy();
  });

  it("clamps virtualized scroll window when filtering narrows a scrolled large folder", async () => {
    vi.useFakeTimers();
    try {
      const entries = [
        ...Array.from({ length: 250 }, (_, i) => ent("/big", `keep-${String(i).padStart(3, "0")}.txt`, "file", 1)),
        ...Array.from({ length: 1000 }, (_, i) => ent("/big", `other-${String(i).padStart(4, "0")}.txt`, "file", 1)),
      ];
      mockApi({ sftp_home: () => "/big", sftp_list: () => entries });
      const { container } = render(FilePane, { side: "remote", connId: "c1" });
      await vi.runAllTimersAsync();

      const scroller = container.querySelector('[role="presentation"]') as HTMLElement;
      scroller.scrollTop = 25_000;
      await fireEvent.scroll(scroller);

      const filterInput = screen.getByRole("textbox", { name: "Filter by file name" });
      await fireEvent.input(filterInput, { target: { value: "keep-" } });
      await vi.advanceTimersByTimeAsync(150);

      const rows = container.querySelectorAll("tbody tr[aria-selected]");
      expect(rows.length).toBeGreaterThan(0);
      expect(scroller.scrollTop).toBeLessThanOrEqual(250 * 24);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("FilePane: replacing a file never loses data", () => {
  /** A disk both sides can use; /alias is another path of /h */
  function disk(files: Record<string, string>, links: string[] = []) {
    const real = (p: unknown) => String(p).replace(/^\/alias(?=\/|$)/, "/h");
    const d = new Map(Object.entries(files));
    const list: Handler = ({ path }) => {
      const dir = real(path);
      return [...d.keys()].filter((p) => p.slice(0, p.lastIndexOf("/")) === dir)
        .map((p) => ({ ...ent(String(path), p.slice(dir.length + 1), links.includes(p) ? "symlink" : "file", 1) }));
    };
    const rename: Handler = (a) => {
      const [from, to] = [real(a.from), real(a.to)];
      if (!d.has(from)) throw "No such file";
      if (d.has(to)) throw "File exists";
      d.set(to, d.get(from)!);
      d.delete(from);
    };
    const remove: Handler = (a) => void d.delete(real(a.path));
    const copy: Handler = (a) => {
      if (!d.has(real(a.from))) throw "No such file";
      if (d.has(real(a.to))) throw "File exists";
      d.set(real(a.to), d.get(real(a.from))!);
    };
    return { d, rename, handlers: {
      fs_home: () => "/h", fs_list: list, fs_rename: rename, fs_remove: remove, fs_copy: copy,
      sftp_home: () => "/h", sftp_list: list, sftp_rename: rename, sftp_remove: remove, sftp_available: () => null,
      s3_home: () => "/h", s3_list: list, s3_rename: rename, s3_delete: remove,
    } satisfies Record<string, Handler> };
  }
  const onconflict = async () => ({ policy: "overwrite" as const, all: false });

  async function moveTo(name: string, dir: string) {
    await fireEvent.click(row(name));
    await fireEvent.contextMenu(row(name));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Move to…" }));
    const box = within(modal("Move")).getByRole("textbox", { name: "Target folder" });
    await fireEvent.input(box, { target: { value: dir } });
    await fireEvent.submit(box.closest("form")!);
    await flush();
  }

  it.each(["local", "remote"])("%s: a move into the same folder under another path keeps the file", async (side) => {
    const { d, handlers } = disk({ "/h/a.txt": "mine" });
    mockApi(handlers);
    render(FilePane, { side, connId: "c1", onconflict } as never);
    await flush();
    await moveTo("a.txt", "/alias");
    expect([...d]).toEqual([["/h/a.txt", "mine"]]);
    expect(toastMessages()).toEqual(["a.txt: No such file"]);
  });

  it.each(["local", "remote"])("%s: a failed move puts the old target back; a successful one leaves no backup", async (side) => {
    const { d, handlers, rename } = disk({ "/h/a.txt": "new", "/b/a.txt": "old" });
    let full = true;
    const guarded: Handler = (a) => {
      if (full && a.from === "/h/a.txt") throw "Invalid cross-device link";
      return rename(a);
    };
    mockApi({ ...handlers, fs_rename: guarded, sftp_rename: guarded });
    render(FilePane, { side, connId: "c1", onconflict } as never);
    await flush();
    await moveTo("a.txt", "/b");
    expect(Object.fromEntries(d)).toEqual({ "/h/a.txt": "new", "/b/a.txt": "old" });
    expect(toastMessages()).toEqual(["a.txt: Invalid cross-device link"]);
    full = false;
    await moveTo("a.txt", "/b");
    expect([...d]).toEqual([["/b/a.txt", "new"]]);
  });

  it("a target that cannot be set aside is left alone and the source stays", async () => {
    const { d, handlers } = disk({ "/h/a.txt": "new", "/b/a.txt": "old" });
    const ipc = mockApi({ ...handlers, sftp_rename: () => { throw "Renaming is not allowed"; } });
    render(FilePane, { side: "remote", connId: "c1", onconflict });
    await flush();
    await moveTo("a.txt", "/b");
    expect(Object.fromEntries(d)).toEqual({ "/h/a.txt": "new", "/b/a.txt": "old" });
    expect(ipc.argsOf("sftp_rename")).toHaveLength(1);
    expect(ipc.called("sftp_remove")).toBe(false);
    expect(toastMessages()).toEqual(["a.txt: Renaming is not allowed"]);
  });

  it("the message names the backup when the old target cannot be put back or deleted", async () => {
    const { d, handlers, rename } = disk({ "/h/a.txt": "new", "/b/a.txt": "old" });
    let calls = 0;
    const ipc = mockApi({ ...handlers, sftp_rename: (a) => { if (calls++) throw "Connection lost"; return rename(a); } });
    render(FilePane, { side: "remote", connId: "c1", onconflict });
    await flush();
    await moveTo("a.txt", "/b");
    const aside = String(ipc.argsOf("sftp_rename")[0].to);
    expect(aside).toMatch(/^\/b\/\.a\.txt\.xaxa-[0-9a-f]{8}\.bak$/);
    expect(d.get(aside)).toBe("old");
    expect(d.get("/h/a.txt")).toBe("new");
    expect(toastMessages()).toEqual([`The old version of “a.txt” is kept as ${aside}.`, "a.txt: Connection lost"]);
  });

  it("the old target is not put back over a file the failed move did deliver", async () => {
    const { d, handlers, rename } = disk({ "/h/a.txt": "new", "/b/a.txt": "old" });
    // The server renames but the reply is lost; like some FTP servers it would also rename over an existing file
    const ipc = mockApi({ ...handlers, sftp_rename: (a) => {
      d.delete(String(a.to));
      rename(a);
      if (a.from === "/h/a.txt") throw "Connection lost";
    } });
    render(FilePane, { side: "remote", connId: "c1", onconflict });
    await flush();
    await moveTo("a.txt", "/b");
    const aside = String(ipc.argsOf("sftp_rename")[0].to);
    expect(Object.fromEntries(d)).toEqual({ "/b/a.txt": "new", [aside]: "old" });
    expect(toastMessages()[0]).toContain(aside);
  });

  it("a symlink is not moved over a file: it may be the file it points to", async () => {
    const { d, handlers } = disk({ "/h/a.txt": "-> /b/a.txt", "/b/a.txt": "data" }, ["/h/a.txt"]);
    mockApi(handlers);
    render(FilePane, { side: "local", connId: "c1", onconflict });
    await flush();
    await moveTo("a.txt", "/b");
    expect(d.get("/b/a.txt")).toBe("data");
    expect(d.get("/h/a.txt")).toBe("-> /b/a.txt");
    expect(toastMessages()).toEqual(["a.txt already exists in the target folder; skipped."]);
  });

  it("S3 replaces the object with its rename alone: nothing is deleted or copied aside first", async () => {
    const { d, handlers } = disk({ "/h/a.txt": "new", "/b/a.txt": "old" });
    const ipc = mockApi({ ...handlers, s3_rename: (a) => {
      d.set(String(a.to), d.get(String(a.from))!);
      d.delete(String(a.from));
    } });
    render(FilePane, { side: "remote", connId: "c1", protocol: "s3", onconflict });
    await flush();
    await moveTo("a.txt", "/b");
    expect([...d]).toEqual([["/b/a.txt", "new"]]);
    expect(ipc.argsOf("s3_rename")).toHaveLength(1);
    expect(ipc.called("s3_delete")).toBe(false);
  });

  it("a failed local copy puts the old target back", async () => {
    const { d, handlers } = disk({ "/h/a.txt": "new", "/b/a.txt": "old" });
    mockApi({ ...handlers, fs_copy: () => { throw "No space left on device"; } });
    render(FilePane, { side: "local", connId: "c1", onconflict });
    await flush();
    await fireEvent.click(row("a.txt"));
    await key("c", { ctrlKey: true });
    await fireEvent.input(pathBox("Local"), { target: { value: "/b" } });
    await fireEvent.keyDown(pathBox("Local"), { key: "Enter" });
    await flush();
    await key("v", { ctrlKey: true });
    await flush();
    expect(Object.fromEntries(d)).toEqual({ "/h/a.txt": "new", "/b/a.txt": "old" });
    expect(toastMessages()).toEqual(["a.txt: No space left on device"]);
  });

  it("a server-side copy does not replace a link: deleting it first would lose it when the copy fails", async () => {
    const { d, handlers } = disk({ "/h/a.txt": "new", "/b/a.txt": "-> /c" }, ["/b/a.txt"]);
    const ipc = mockApi({ ...handlers, sftp_remote_copy: () => { throw "err.fs.denied"; } });
    render(FilePane, { side: "remote", connId: "c1", onconflict });
    await flush();
    await fireEvent.click(row("a.txt"));
    await key("c", { ctrlKey: true });
    await fireEvent.input(pathBox(), { target: { value: "/b" } });
    await fireEvent.keyDown(pathBox(), { key: "Enter" });
    await flush();
    await key("v", { ctrlKey: true });
    await flush();
    expect(Object.fromEntries(d)).toEqual({ "/h/a.txt": "new", "/b/a.txt": "-> /c" });
    expect(ipc.called("sftp_remote_copy")).toBe(false);
    expect(toastMessages()).toEqual(["a.txt already exists in the target folder; skipped."]);
  });

  it("items copied in from the shown folder itself get a free name", async () => {
    const { d, handlers } = disk({ "/h/a.txt": "mine" });
    mockApi(handlers);
    const { component } = render(FilePane, { side: "local", connId: "c1", onconflict });
    await flush();
    await (component as unknown as { copyIn(items: FileEntry[]): Promise<void> }).copyIn([ent("/h", "a.txt", "file", 1)]);
    expect(Object.fromEntries(d)).toEqual({ "/h/a.txt": "mine", "/h/a (1).txt": "mine" });
  });
});

describe("FilePane: the list changes under the user", () => {
  it("a refresh after a transfer does not cancel the folder being opened", async () => {
    let open = () => {};
    const { component } = await remote({}, {
      sftp_list: (a) => a.path === "/home/u/docs"
        ? new Promise((r) => (open = () => r(structuredClone(tree["/home/u/docs"]))))
        : structuredClone(tree[String(a.path)]),
    });
    await fireEvent.dblClick(row("docs"));
    (component as unknown as { refreshAfterTransfer(): void }).refreshAfterTransfer();
    await flush();
    open();
    await flush();
    expect(pathBox().value).toBe("/home/u/docs");
    expect(names()).toEqual(["readme.md"]);
  });

  it("a slow listing is not repeated back to back while a batch is still uploading, but at once after its last file", async () => {
    vi.useFakeTimers();
    try {
      let lists = 0;
      mockApi({
        sftp_home: () => "/home/u",
        sftp_list: async (a) => {
          lists++;
          await new Promise((r) => setTimeout(r, 1_000));
          return structuredClone(tree[String(a.path)]);
        },
      });
      const { component } = render(FilePane, { side: "remote", connId: "c1" });
      await vi.advanceTimersByTimeAsync(2_000);
      transfers.push({ id: "slow", connId: "c1", direction: "upload", from: "/l/z", to: "/home/u/z", name: "z", status: "queued" } as Transfer);
      lists = 0;
      const ended = () => (component as unknown as { refreshAfterTransfer(): void }).refreshAfterTransfer();
      for (let i = 0; i < 90; i++) {
        ended();
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(lists).toBe(1);
      transfers.splice(0);
      ended();
      await vi.advanceTimersByTimeAsync(10);
      expect(lists).toBe(2);
    } finally {
      transfers.splice(0);
      vi.useRealTimers();
    }
  });

  it("the cursor and the range anchor stay on their file after a refresh, a sort and showing hidden files", async () => {
    const { ipc } = await remote();
    await fireEvent.click(row("b.log"));
    tree["/home/u"].push(ent("/home/u", "a0.txt", "file", 1));
    await fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await flush();
    const at = () => document.getElementById(grid().getAttribute("aria-activedescendant")!);
    expect(at()).toBe(row("b.log"));
    await fireEvent.click(screen.getByRole("button", { name: "Show hidden files" }));
    expect(at()).toBe(row("b.log"));
    await fireEvent.click(screen.getByRole("button", { name: "Show hidden files" }));
    await fireEvent.click(within(grid()).getByRole("button", { name: /^Size/ }));
    expect(at()).toBe(row("b.log"));
    await fireEvent.click(row("link"), { shiftKey: true });
    expect(selectedNames().sort()).toEqual(["b.log", "link"]);
    await fireEvent.click(row("b.log"));
    await key("F2");
    expect((grid().querySelector("input") as HTMLInputElement).value).toBe("b.log");
    expect(ipc.called("sftp_rename")).toBe(false);
  });

  it("a press followed by a refresh drags the pressed file", async () => {
    const onsend = vi.fn();
    tree["/home/u/docs"] = [];
    const { ipc } = await remote({ onsend }, { sftp_rename: () => {} });
    await fireEvent.pointerDown(row("b.log"), { button: 0, clientX: 0, clientY: 0 });
    tree["/home/u"].push(ent("/home/u", "a0.txt", "file", 1));
    await key("F5");
    await flush();
    const over = (row("docs") as HTMLTableRowElement).cells[0];
    await fireEvent.pointerMove(over, { clientX: 40, clientY: 0 });
    await fireEvent.pointerUp(over, { clientX: 40, clientY: 0 });
    await flush();
    expect(ipc.argsOf("sftp_rename")).toEqual([{ connId: "c1", from: "/home/u/b.log", to: "/home/u/docs/b.log" }]);
  });

  it("entries with the same path are all listed and selected one by one", async () => {
    tree["/home/u"] = [ent("/home/u", "caf\ufffd.txt", "file", 1), ent("/home/u", "caf\ufffd.txt", "file", 2)];
    await remote();
    expect(rows()).toHaveLength(2);
    await fireEvent.click(rows()[0]);
    expect(selectedNames()).toHaveLength(1);
  });

  it("rows that resolve to the same path cannot use the path of another file", async () => {
    const name = "caf\ufffd.txt";
    const other = name + "\ufffd";
    const files = [ent("/home/u", name, "file", 1), ent("/home/u", name, "file", 2), ent("/home/u", other, "file", 3)];
    tree["/home/u"] = files;
    const onentries = vi.fn();
    const { ipc } = await remote({ onentries });
    expect(onentries).toHaveBeenCalledWith(files);
    for (const r of rows().filter((r) => r !== row(other))) {
      await fireEvent.click(r);
      expect(selectedNames()).toEqual([name]);
      await key("Enter");
      await key("Delete");
      expect(screen.queryByRole("dialog")).toBeNull();
    }
    expect(ipc.called("sftp_read_text")).toBe(false);
    await fireEvent.click(row(other));
    await key("Enter");
    await flush();
    expect(ipc.argsOf("sftp_read_text")).toEqual([{ connId: "c1", path: "/home/u/" + other }]);
  });

  it("Enter right after typing in the filter of a long list opens the match", async () => {
    tree["/home/u"] = [
      ...Array.from({ length: 250 }, (_, i) => ent("/home/u", `dir-${i}`, "dir")),
      ent("/home/u", "zeta", "dir"),
    ];
    tree["/home/u/zeta"] = [];
    const { ipc } = await remote();
    const box = screen.getByRole("textbox", { name: "Filter by file name" });
    await fireEvent.input(box, { target: { value: "eta" } });
    await fireEvent.keyDown(box, { key: "Enter" });
    await flush();
    expect(listCalls(ipc)).toEqual(["/home/u", "/home/u/zeta"]);
  });
});
