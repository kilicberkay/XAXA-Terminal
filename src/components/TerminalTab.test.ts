import { open, save } from "@tauri-apps/plugin-dialog";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answer, app, handleSshClosed, handleTermExit, launchInNewPane, openLocal, openSerial, prompt, quickConnect, setLayout, setMultiExec, splitPane, startSessionLog } from "../lib/app.svelte";
import { settings } from "../lib/settings.svelte";
import { OSC7_HOOK } from "../lib/shell";
import { toasts } from "../lib/toast.svelte";
import { commandItems } from "./actions";
import TerminalTab from "./TerminalTab.svelte";
import { fitSize, resetFakes, terms } from "./terminal-fakes";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

// settings.svelte.ts needs matchMedia when it loads; jsdom has none. vi.hoisted runs before the imports.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

vi.mock("@xterm/xterm", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-fit", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-search", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-webgl", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-web-links", () => import("./terminal-fakes"));
vi.mock("@tauri-apps/plugin-dialog", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/plugin-dialog")>()),
  save: vi.fn(),
  open: vi.fn(),
}));

const saveMock = vi.mocked(save);
const openMock = vi.mocked(open);
const btn = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
/** Pane root (found by the "<title> #n" text in its header) */
const paneRoot = (label: string) => screen.getByText(label).closest(".bg-term-bg") as HTMLElement;
const errors = () => toasts.filter((t) => t.kind === "error").map((t) => t.message);

async function mountLocal(extra: Record<string, Handler> = {}) {
  let n = 0;
  const ipc = mockApi({ local_open: () => `t${++n}`, ...extra });
  openLocal(null);
  const tab = app.tabs.at(-1)!;
  const r = render(TerminalTab, { tab });
  await flush();
  return { ipc, tab, ...r };
}

beforeEach(() => {
  resetFakes();
  saveMock.mockReset();
  openMock.mockReset();
  app.tabs = [];
  app.order = [];
  app.activeId = null;
  app.connections = {};
  app.multiExec = false;
  toasts.length = 0;
});

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  await flush(); // let IPC calls during unmount (unlisten, term_close) finish before the mock is removed
  vi.restoreAllMocks();
  clearMocks();
});

describe("TerminalTab — panes", () => {
  it("opens with a single pane; the record button is disabled until the terminal opens", async () => {
    mockApi({ local_open: () => "t1" });
    openLocal(null);
    render(TerminalTab, { tab: app.tabs[0] });
    expect(screen.getByText("default shell")).toBeTruthy();
    expect(btn("Record session…").disabled).toBe(true);
    await flush();
    expect(btn("Record session…").disabled).toBe(false);
    expect(terms).toHaveLength(1);
    // A single pane has no pane header
    expect(screen.queryByRole("button", { name: "Close pane" })).toBeNull();
  });

  it("the toolbar names a local pane's project and branch once its folder is known; the shell moves to the tooltip", async () => {
    const head = { root: "/home/user/app", branch: "main", sha: null, ahead: null, behind: null };
    const { tab } = await mountLocal({ git_head: (a) => (a.path === "/home/user/app/src" ? head : null) });
    expect(screen.getByText("default shell").getAttribute("title")).toBe("default shell");
    tab.panes[0].localCwd = "/home/user/app/src";
    await flush();
    const label = document.querySelector("[data-pane-project]")!;
    expect(label.textContent?.trim()).toBe("app main");
    expect(label.querySelector("svg")).toBeTruthy();
    expect(label.getAttribute("title")).toBe("/home/user/app/src · default shell");
    expect(screen.queryByText("default shell")).toBeNull();
  });

  it("the record button is disabled while the pane has ended; split titles name their shortcuts", async () => {
    const { tab } = await mountLocal();
    expect(btn("Record session…").disabled).toBe(false);
    expect(btn("Split side by side").title).toBe("Split side by side (Ctrl+Shift+D)");
    expect(btn("Split top and bottom").title).toBe("Split top and bottom (Ctrl+Shift+O)");
    handleTermExit({ termId: "t1", code: 0, reason: null });
    await flush();
    expect(tab.panes[0].exited).toBe(true);
    expect(btn("Record session…").disabled).toBe(true);
  });

  it("search is disabled while an SSH tab has no terminal yet", async () => {
    let connected!: (r: unknown) => void;
    mockApi({ ssh_connect: () => new Promise((r) => (connected = r)), ssh_open_shell: () => "s1" });
    quickConnect("root@srv.example.com");
    await flush();
    render(TerminalTab, { tab: app.tabs[0] });
    expect(btn("Search in terminal").disabled).toBe(true);
    connected({ status: "connected", connId: "c1" });
    await flush();
    expect(btn("Search in terminal").disabled).toBe(false);
  });

  it("toolbar commands that Tab cannot reach from the shell are in the palette while the tab is in view", async () => {
    const { tab } = await mountLocal();
    setLayout(tab, { cols: 2, rows: 1 });
    await flush();
    setLayout(tab, { cols: 1, rows: 1 });
    await flush();
    const hidden = () => commandItems().filter((i) => i.id.includes("Hidden"));
    expect(hidden()).toHaveLength(1);
    const before = tab.panes[0].id;
    hidden()[0].run(false);
    expect(tab.panes[0].id).not.toBe(before);
    app.activeId = "other";
    expect(hidden()).toEqual([]);
  });

  it("a second click on a menu's button closes the menu: record, hidden panes and the empty cell's launcher", async () => {
    const { tab } = await mountLocal();
    /** A real click: the press comes first, and closes an open menu */
    const press = async (b: HTMLElement) => {
      await fireEvent.pointerDown(b);
      await fireEvent.pointerUp(b);
      await fireEvent.click(b);
      await flush();
    };
    const toggles = async (b: HTMLElement) => {
      await press(b);
      expect(screen.queryByRole("menu")).toBeTruthy();
      await press(b);
      expect(screen.queryByRole("menu")).toBeNull();
      await press(b);
      expect(screen.queryByRole("menu")).toBeTruthy();
      await press(b);
    };
    await toggles(btn("Record session…"));
    // Pressed on the button but released elsewhere: no click follows, so the next one opens the menu again
    await press(btn("Record session…"));
    await fireEvent.pointerDown(btn("Record session…"));
    await fireEvent.pointerUp(document.body);
    await press(btn("Record session…"));
    expect(screen.queryByRole("menu")).toBeTruthy();
    await press(btn("Record session…"));

    setLayout(tab, { cols: 2, rows: 1 });
    await flush();
    setLayout(tab, { cols: 1, rows: 1 });
    await flush();
    await toggles(screen.getByTitle(/hidden/i));
    tab.layout = { cols: 2, rows: 2 };
    await flush();
    await toggles(screen.getAllByTitle("Open in this pane…")[0]);
  });

  it("the record and stop buttons name the shortcut once the user assigned one", async () => {
    const { tab } = await mountLocal({ session_log_start: () => 1 });
    // No shortcut of its own by default: the key menu's keys
    expect(btn("Record session…").title).toBe("Record session… (Ctrl+Shift+K T L)");
    settings.shortcuts = { ...settings.shortcuts, toggleRecording: "Ctrl+Shift+L" };
    try {
      await flush();
      expect(btn("Record session…").title).toBe("Record session… (Ctrl+Shift+L)");
      tab.panes[0].logging = true;
      await flush();
      expect(screen.getAllByRole("button", { name: "Stop session recording" })[0].title).toBe("Stop recording (Ctrl+Shift+L)");
    } finally {
      delete settings.shortcuts.toggleRecording;
    }
  });

  it("a shell that ended while its recording file was chosen says that nothing is recorded; cancelling says nothing", async () => {
    const { ipc, tab } = await mountLocal();
    const pick = async (path: string | null) => {
      let done!: (p: string | null) => void;
      saveMock.mockReturnValue(new Promise((r) => (done = r)));
      void startSessionLog(tab, tab.panes[0], true);
      await flush();
      return () => done(path);
    };
    (await pick(null))();
    await flush();
    expect(toasts).toHaveLength(0);
    const finish = await pick("/home/user/x.log");
    handleTermExit({ termId: "t1", code: 0, reason: null });
    finish();
    await flush();
    expect(ipc.argsOf("session_log_start")).toHaveLength(0);
    expect(toasts.map((x) => x.message)).toEqual(["Terminal isn't open"]);
  });

  it("the close button of a pane is outside the part of its header that is cut off when it gets narrow", async () => {
    const { tab } = await mountLocal();
    splitPane(tab, "row");
    tab.panes.forEach((p) => (p.logging = true));
    await flush();
    for (const b of screen.getAllByRole("button", { name: "Close pane" })) {
      expect(b.closest(".overflow-hidden")?.querySelector(".truncate")).toBeFalsy();
      const header = b.parentElement!;
      expect(within(header).getByText("Rec")).toBeTruthy(); // stays for screen readers
      expect(within(header).getByRole("button", { name: "Rename pane" }).closest(".overflow-hidden")).toBeTruthy();
    }
  });

  it("serial and telnet tabs show the split buttons disabled with a reason instead of hiding them", async () => {
    mockApi({ serial_open: () => "s1" });
    openSerial("/dev/ttyUSB0", 9600);
    const tab = app.tabs[0];
    render(TerminalTab, { tab });
    await flush();
    for (const name of ["Split side by side", "Split top and bottom"]) {
      const b = btn(name);
      expect(b.getAttribute("aria-disabled")).toBe("true");
      expect(b.title).toBe("Splitting isn't available in serial and telnet tabs");
      await fireEvent.click(b);
    }
    expect(tab.panes).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Pane layout" })).toBeNull();
  });

  it("splitting side by side and top/bottom opens a new shell, grows the grid and focuses the new pane", async () => {
    const { ipc, tab, container } = await mountLocal();
    const grid = () => container.querySelector<HTMLElement>("[data-panes]")!.style;

    await fireEvent.click(btn("Split side by side"));
    await flush();
    expect(ipc.argsOf("local_open")).toHaveLength(2);
    expect(tab.panes.map((p) => p.termId)).toEqual(["t1", "t2"]);
    expect(tab.focusedPane).toBe(tab.panes[1].id);
    expect(grid().gridTemplateColumns).toBe("minmax(0px, 0.5fr) minmax(0px, 0.5fr)");
    expect(screen.getByText("Local terminal #1")).toBeTruthy();
    expect(screen.getByText("Local terminal #2")).toBeTruthy();

    await fireEvent.click(btn("Split top and bottom"));
    await flush();
    expect(tab.panes).toHaveLength(3);
    expect(tab.layout).toEqual({ cols: 2, rows: 2, main: true });
    expect(grid().gridTemplateRows).toBe("minmax(0px, 0.5fr) minmax(0px, 0.5fr)");
    expect(tab.focusedPane).toBe(tab.panes[2].id);
  });

  it("the divider resizes with the keyboard; maximize hides the other pane and can be undone", async () => {
    const { tab, container } = await mountLocal();
    await fireEvent.click(btn("Split side by side"));
    await flush();
    const sep = screen.getByRole("separator", { name: "Resize panes" });
    await fireEvent.keyDown(sep, { key: "ArrowRight" });
    expect(tab.sizes?.cols[0]).toBeCloseTo(0.55);
    expect(tab.sizes?.cols[1]).toBeCloseTo(0.45);
    await fireEvent.dblClick(sep);
    expect(tab.sizes).toBeNull();

    await fireEvent.click(screen.getAllByRole("button", { name: "Maximize pane" })[0]);
    expect(tab.zoomed).toBe(tab.panes[0].id);
    const wrappers = container.querySelectorAll("[data-panes] > div:not([role=separator])");
    expect(container.querySelector<HTMLElement>("[data-panes]")!.style.gridTemplateColumns).toBe("minmax(0px, 1fr)");
    expect(wrappers[1].classList.contains("hidden")).toBe(true);
    expect(screen.queryByRole("separator", { name: "Resize panes" })).toBeNull();
    await fireEvent.click(screen.getAllByRole("button", { name: "Restore panes" })[0]);
    expect(tab.zoomed).toBeNull();
  });

  it("dragging the divider past the smallest size and back leaves it under the pointer", async () => {
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
    try {
      const { tab } = await mountLocal();
      await fireEvent.click(btn("Split side by side"));
      await flush();
      const sep = screen.getByRole("separator", { name: "Resize panes" });
      // The events made here have no real pointer to capture
      sep.setPointerCapture = () => {};
      sep.releasePointerCapture = () => {};
      const at = (type: string, clientX: number) => fireEvent(sep, new MouseEvent(type, { clientX, bubbles: true, cancelable: true }));
      await at("pointerdown", 500);
      await at("pointermove", 20);
      expect(tab.sizes?.cols[0]).toBeCloseTo(0.1);
      await at("pointermove", 300);
      expect(tab.sizes?.cols[0]).toBeCloseTo(0.3);
      await at("pointerup", 300);
    } finally {
      width.mockRestore();
    }
  });

  it("a background tab's panes are display:none and fit at once when the tab is shown again", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    app.vault = "unlocked";
    try {
      const { tab, ipc, container } = await mountLocal();
      app.activeId = tab.id;
      await flush();
      const wrapper = container.querySelector("[data-panes] > div")!;
      expect(wrapper.classList.contains("hidden")).toBe(false);

      app.activeId = "other";
      await flush();
      expect(wrapper.classList.contains("hidden")).toBe(true);

      // The window was resized while the tab was in the background: no ResizeObserver tick is needed
      Object.assign(fitSize, { cols: 120, rows: 40 });
      app.activeId = tab.id;
      await flush();
      expect(wrapper.classList.contains("hidden")).toBe(false);
      expect(terms[0].cols).toBe(120);
      expect(ipc.argsOf("term_resize")).toEqual([{ termId: "t1", cols: 120, rows: 40 }]);
    } finally {
      app.vault = "loading";
    }
  });

  it("opens at most 9 panes", async () => {
    const { tab } = await mountLocal();
    for (let i = 0; i < 9; i++) await fireEvent.click(btn("Split side by side"));
    await flush();
    expect(tab.panes).toHaveLength(9);
    expect(tab.layout).toEqual({ cols: 3, rows: 3 });
    expect(terms).toHaveLength(9);
    expect(toasts.map((t) => t.message)).toContain("You can open up to 9 panes");
  });

  it("layout picker: clicking a cell applies the layout and moves the focused pane there; a smaller layout hides panes", async () => {
    const { tab } = await mountLocal();
    const first = tab.panes[0].id;
    await fireEvent.click(btn("Pane layout"));
    const preset = btn("Large pane + 2");
    expect(preset.getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(preset.querySelector('[data-cell="1"]')!);
    await flush();
    expect(tab.layout).toEqual({ cols: 2, rows: 2, main: true });
    expect(tab.panes.map((p) => p.id).indexOf(first)).toBe(1);
    expect(terms).toHaveLength(3);
    expect(screen.queryByRole("dialog", { name: "Pane layout" })).toBeNull();

    await fireEvent.click(btn("Pane layout"));
    expect(btn("Large pane + 2").getAttribute("aria-pressed")).toBe("true");
    expect(btn("Single pane").title).toBe("Single pane · Terminals to hide: 2");
    await fireEvent.keyDown(btn("2 columns × 2 rows"), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Pane layout" })).toBeNull();
  });

  it("layout picker: opens on click, second click closes; hover does not pop it up", async () => {
    await mountLocal();
    const opener = btn("Pane layout");
    const group = () => screen.queryByRole("dialog", { name: "Pane layout" });
    await fireEvent.pointerEnter(opener.parentElement!, { pointerType: "mouse" });
    expect(group()).toBeNull();
    await fireEvent.click(opener);
    expect(group()).not.toBeNull();
    await fireEvent.click(opener); // the second click closes it
    expect(group()).toBeNull();
    await fireEvent.pointerEnter(opener.parentElement!, { pointerType: "touch" });
    expect(group()).toBeNull();
  });

  it("back to single pane: others are hidden and can be restored from the menu or closed after confirmation", async () => {
    const { tab, container } = await mountLocal();
    await fireEvent.click(btn("Pane layout"));
    await fireEvent.click(btn("2 columns × 2 rows"));
    await flush();
    expect(terms).toHaveLength(4);
    await fireEvent.click(btn("Pane layout"));
    await fireEvent.click(btn("Single pane"));
    await flush();
    expect(tab.panes).toHaveLength(4);
    const wrappers = [...container.querySelectorAll("[data-panes] > div:not([role=separator])")];
    expect(wrappers.filter((w) => !w.classList.contains("hidden"))).toHaveLength(1);
    expect(screen.queryByRole("separator", { name: "Resize panes" })).toBeNull();

    await fireEvent.click(btn("Hidden: 3"));
    // Only the button that opened the menu shows as expanded
    expect(btn("Hidden: 3").getAttribute("aria-expanded")).toBe("true");
    expect(btn("Record session…").getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Local terminal #3" }));
    expect(tab.focusedPane).toBe(tab.panes[0].id);
    expect(screen.getByText("Local terminal #1")).toBeTruthy();

    await fireEvent.click(btn("Hidden: 3"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Close hidden" }));
    expect(prompt.current).toMatchObject({ type: "confirm", title: "Close hidden terminals?" });
    expect(tab.panes).toHaveLength(4); // waiting for confirmation
    answer(prompt.current!, true);
    await flush();
    expect(tab.panes).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /^Hidden:/ })).toBeNull();
  });

  it("an empty grid cell opens a new terminal", async () => {
    const { tab } = await mountLocal();
    await fireEvent.click(btn("Pane layout"));
    await fireEvent.click(btn("2 columns × 2 rows"));
    await flush();
    await fireEvent.click(within(paneRoot("Local terminal #4")).getByRole("button", { name: "Close pane" }));
    await flush();
    expect(tab.panes).toHaveLength(3);
    await fireEvent.click(btn("New terminal"));
    await flush();
    expect(tab.panes).toHaveLength(4);
    expect(screen.queryByRole("button", { name: "New terminal" })).toBeNull();
  });

  it("the launcher in an empty cell opens another shell or server; the file panel follows the focused SSH pane", async () => {
    app.shells = [{ id: "wsl:Debian", name: "Debian", path: "wsl.exe", args: [] }];
    app.profiles = [
      { id: "p1", name: "web", group: null, host: "h", port: 22, username: "u", auth: "password", keyPath: null, jumpProfileId: null, hasSecret: true },
    ];
    const { ipc, tab } = await mountLocal({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      ssh_stats: () => Promise.reject("unsupported"),
      sftp_list: () => [],
    });
    expect(screen.queryByRole("button", { name: "Toggle file panel" })).toBeNull();
    await fireEvent.click(btn("Pane layout"));
    await fireEvent.click(btn("2 columns × 2 rows"));
    await flush();
    await fireEvent.click(within(paneRoot("Local terminal #4")).getByRole("button", { name: "Close pane" }));
    await flush();
    const choose = btn("Choose…");
    expect(choose.getAttribute("aria-haspopup")).toBe("menu");
    expect(choose.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(choose);
    expect(choose.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Debian" }));
    await flush();
    expect(ipc.argsOf("local_open").at(-1)).toMatchObject({ shell: "wsl:Debian" });
    expect(screen.getByText("Debian #4")).toBeTruthy();

    // Same launcher as "Open in this pane…" in the pane's context menu
    await fireEvent.contextMenu(paneRoot("Local terminal #3").querySelector("[dir=ltr]")!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Open in this pane…" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "web" }));
    await flush();
    expect(ipc.argsOf("ssh_open_shell")).toMatchObject([{ connId: "c1" }]);
    expect(tab.panes[2].source).toMatchObject({ kind: "ssh", connId: "c1" });
    expect(screen.getByText("web #3")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Toggle file panel" })).toBeTruthy();
    app.shells = [];
    app.profiles = [];
  });

  it("closing a pane closes only that terminal", async () => {
    const { ipc, tab } = await mountLocal();
    await fireEvent.click(btn("Split side by side"));
    await flush();

    await fireEvent.click(within(paneRoot("Local terminal #2")).getByRole("button", { name: "Close pane" }));
    await flush();
    expect(ipc.argsOf("term_close")).toEqual([{ termId: "t2" }]);
    expect(terms[1].disposed).toBe(true);
    expect(terms[0].disposed).toBe(false);
    expect(tab.panes.map((p) => p.termId)).toEqual(["t1"]);
    expect(tab.focusedPane).toBe(tab.panes[0].id);
    expect(screen.queryByRole("button", { name: "Close pane" })).toBeNull();
  });

  it("the pane receiving focus becomes focused; toolbar search opens in that pane", async () => {
    const { tab } = await mountLocal();
    await fireEvent.click(btn("Split side by side"));
    await flush();
    const focus = terms[0].focusCount;

    await fireEvent.focusIn(paneRoot("Local terminal #1"));
    await flush();
    expect(tab.focusedPane).toBe(tab.panes[0].id);
    expect(terms[0].focusCount).toBe(focus + 1);

    await fireEvent.click(btn("Search in terminal"));
    await flush();
    expect(screen.getAllByRole("search")).toHaveLength(1);
    expect(within(paneRoot("Local terminal #1")).getByRole("search")).toBeTruthy();
  });

  it("with multi-exec, input goes to all joined panes; a pane that is not joined writes only to itself", async () => {
    const { ipc } = await mountLocal();
    await fireEvent.click(btn("Split side by side"));
    await flush();
    setMultiExec(true);
    await flush();

    terms[0].type("uptime\r");
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([
      { termId: "t1", data: "uptime\r" },
      { termId: "t2", data: "uptime\r" },
    ]);

    await fireEvent.click(within(paneRoot("Local terminal #2")).getByRole("checkbox", { name: "Multi" }));
    ipc.calls.length = 0;
    terms[0].type("a");
    terms[1].type("b");
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([
      { termId: "t1", data: "a" },
      { termId: "t2", data: "b" },
    ]);
  });
});

describe("TerminalTab — session recording", () => {
  const openMenu = async () => {
    await fireEvent.click(btn("Record session…"));
    expect(btn("Record session…").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByRole("menuitem").map((m) => m.textContent?.trim())).toEqual([
      "Plain text (without color codes)",
      "Raw (with color codes)",
    ]);
  };

  it("raw recording: starts at the path from the save dialog, shows a badge, can be stopped", async () => {
    saveMock.mockResolvedValue("/recordings/session.log");
    const { ipc } = await mountLocal();
    await openMenu();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Raw (with color codes)" }));
    await flush();

    expect(screen.queryByRole("menu")).toBeNull();
    expect(saveMock).toHaveBeenCalledWith({
      title: "Save session",
      defaultPath: expect.stringMatching(/^Local_terminal-\d{8}-\d{6}\.log$/),
      filters: [{ name: "Log file", extensions: ["log", "txt"] }],
    });
    expect(ipc.argsOf("session_log_start")).toEqual([{ termId: "t1", path: "/recordings/session.log", plain: false }]);
    expect(screen.getByText("Rec")).toBeTruthy();
    // Stop buttons in the toolbar and the pane header
    const stops = screen.getAllByRole("button", { name: "Stop session recording" });
    expect(stops).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Record session…" })).toBeNull();

    await fireEvent.click(stops[0]);
    await flush();
    expect(ipc.argsOf("session_log_stop")).toEqual([{ termId: "t1" }]);
    expect(screen.queryByText("Rec")).toBeNull();
    expect(btn("Record session…")).toBeTruthy();
  });

  it("the plain text choice starts with plain: true", async () => {
    saveMock.mockResolvedValue("/tmp/a.txt");
    const { ipc } = await mountLocal();
    await openMenu();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Plain text (without color codes)" }));
    await flush();
    expect(ipc.argsOf("session_log_start")).toEqual([{ termId: "t1", path: "/tmp/a.txt", plain: true }]);
  });

  it("recording does not start if the dialog is cancelled", async () => {
    saveMock.mockResolvedValue(null);
    const { ipc } = await mountLocal();
    await openMenu();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Raw (with color codes)" }));
    await flush();
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(ipc.called("session_log_start")).toBe(false);
    expect(screen.queryByText("Rec")).toBeNull();
    expect(errors()).toEqual([]);
  });

  it("reports a start error and shows no badge", async () => {
    saveMock.mockResolvedValue("/read-only/x.log");
    await mountLocal({ session_log_start: () => Promise.reject("permission denied") });
    await openMenu();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Raw (with color codes)" }));
    await flush();
    expect(errors()).toEqual(["Couldn't start recording: permission denied"]);
    expect(screen.queryByText("Rec")).toBeNull();
    expect(btn("Record session…")).toBeTruthy();
  });

  it("recording starts in the focused pane", async () => {
    saveMock.mockResolvedValue("/tmp/b.log");
    const { ipc, tab } = await mountLocal();
    await fireEvent.click(btn("Split side by side"));
    await flush();
    expect(tab.focusedPane).toBe(tab.panes[1].id);
    await openMenu();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Raw (with color codes)" }));
    await flush();
    expect(ipc.argsOf("session_log_start")).toEqual([{ termId: "t2", path: "/tmp/b.log", plain: false }]);
    expect(within(paneRoot("Local terminal #2")).getByText("Rec")).toBeTruthy();
    expect(within(paneRoot("Local terminal #1")).queryByText("Rec")).toBeNull();
  });
});

describe("TerminalTab — session end and reconnect", () => {
  it("Restart reopens an ended pane with a new shell in the same terminal (keeping history)", async () => {
    const { ipc, tab } = await mountLocal();
    handleTermExit({ termId: "t1", code: 0, reason: null });
    await flush();
    expect(terms[0].text()).toContain("[session ended: code 0]");

    await fireEvent.click(btn("Restart"));
    await flush();
    expect(ipc.argsOf("local_open")).toHaveLength(2);
    expect(terms).toHaveLength(1);
    expect(terms[0].disposed).toBe(false);
    expect(terms[0].text()).toContain("[session ended: code 0]");
    expect(terms[0].text()).toContain("── restarted ──");
    // The new shell must not draw over the old screen: the visible screen scrolls into history, the cursor goes home
    expect(terms[0].text()).toContain(`\x1b[J${"\n".repeat(terms[0].rows - 1)}\x1b[H`);
    expect(tab.panes[0].termId).toBe("t2");
    expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();

    // On the second exit the exit line is written again; Enter restarts
    handleTermExit({ termId: "t2", code: 1, reason: null });
    await flush();
    expect(terms[0].text()).toContain("[session ended: code 1]");
    expect(terms[0].key(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", cancelable: true }))).toBe(false);
    await flush();
    expect(ipc.argsOf("local_open")).toHaveLength(3);
    expect(tab.panes[0].termId).toBe("t3");
  });

  it("the toolbar marks the connection's key exchange: post-quantum quietly, classic with a warning", async () => {
    for (const [kex, mark] of [["mlkem768x25519-sha256", "pq"], ["curve25519-sha256", "classic"]] as const) {
      mockApi({
        ssh_connect: () => ({ status: "connected", connId: "c1", kex }),
        ssh_open_shell: () => "s1",
        ssh_stats: () => Promise.reject("unsupported"),
      });
      quickConnect("root@server.example");
      const tab = app.tabs.at(-1)!;
      tab.sidePanel = false;
      const { container, unmount } = render(TerminalTab, { tab });
      await flush();
      const el = container.querySelector("[data-kex]")!;
      expect(el.getAttribute("data-kex")).toBe(mark);
      expect(el.textContent).toContain(kex);
      unmount();
      await flush();
      app.tabs = [];
      app.order = [];
    }
  });

  it("SSH: the server status is asked for once the shell has opened or failed (servers with a single session)", async () => {
    for (const fails of [false, true]) {
      let settleShell!: () => void;
      const ipc = mockApi({
        ssh_connect: () => ({ status: "connected", connId: "c1" }),
        ssh_open_shell: () =>
          new Promise((ok, no) => (settleShell = () => (fails ? no("err.ssh.channel") : ok("s1")))),
        ssh_stats: () => Promise.reject("err.stats.unsupported"),
      });
      quickConnect("root@server.example");
      const tab = app.tabs.at(-1)!;
      tab.sidePanel = false;
      const { unmount } = render(TerminalTab, { tab });
      await flush();
      expect(ipc.argsOf("ssh_open_shell")).toHaveLength(1);
      expect(ipc.argsOf("ssh_stats")).toHaveLength(0);
      settleShell();
      await flush();
      expect(ipc.argsOf("ssh_stats")).toHaveLength(1);
      unmount();
      await flush();
      app.tabs = [];
      app.order = [];
      app.connections = {};
    }
  });

  it("SSH: shows a wait state while connecting; after auto-reconnect the shell opens on the new connection", async () => {
    let n = 0;
    let resolveFirst!: (v: unknown) => void;
    const ipc = mockApi({
      ssh_connect: () =>
        ++n === 1 ? new Promise((r) => (resolveFirst = r)) : { status: "connected", connId: "c2" },
      ssh_open_shell: (a) => `s-${a.connId}`,
      ssh_stats: () => Promise.reject("unsupported"),
    });
    quickConnect("root@server.example");
    const tab = app.tabs[0];
    tab.sidePanel = false;
    render(TerminalTab, { tab });
    await flush();
    expect(screen.getByText("Connecting…")).toBeTruthy();
    expect(terms).toHaveLength(0);

    resolveFirst({ status: "connected", connId: "c1" });
    await flush();
    expect(screen.getByText("root@server.example:22")).toBeTruthy();
    expect(ipc.argsOf("ssh_open_shell").map((a) => a.connId)).toEqual(["c1"]);
    expect(tab.panes[0].termId).toBe("s-c1");

    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: "eof" });
    await vi.advanceTimersByTimeAsync(2000);
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
    expect(tab.connId).toBe("c2");
    expect(ipc.argsOf("ssh_open_shell").map((a) => a.connId)).toEqual(["c1", "c2"]);
    expect(tab.panes[0].termId).toBe("s-c2");
    expect(terms).toHaveLength(1);
    expect(terms[0].disposed).toBe(false);
    expect(terms[0].text()).toContain("── reconnected ──");
    expect(ipc.argsOf("term_close")).toEqual([{ termId: "s-c1" }]);
  });
});

describe("TerminalTab — server panel commands", () => {
  it("run in a new pane when the focused pane is on another server, not in the hidden or busy one", async () => {
    let n = 0;
    const outputs: { onmessage: (b: ArrayBuffer) => void }[] = [];
    const ipc = mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: (a) => {
        outputs.push(a.onData as (typeof outputs)[number]);
        return `s${++n}`;
      },
      local_open: () => "l1",
      ssh_stats: () => ({ hostname: "srv", cpu: 1, cores: 1, load1: 0, memTotal: 1, memUsed: 0, netRx: 0, netTx: 0, uptime: 1, users: [], disks: [] }),
      ssh_list_services: () => [{ unit: "sshd.service", load: "loaded", active: "active", sub: "running", description: "OpenSSH" }],
    });
    quickConnect("root@srv.example.com");
    await flush();
    const tab = app.tabs[0];
    render(TerminalTab, { tab });
    await flush();
    await launchInNewPane(tab, { kind: "local", shell: null });
    await flush();
    const [ssh, local] = tab.panes;
    expect(tab.focusedPane).toBe(local.id);
    await fireEvent.click(screen.getByRole("group", { name: "Server status" }));
    await fireEvent.click(screen.getByRole("tab", { name: "Services" }));
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Logs" }));
    await flush();
    outputs[1].onmessage(new TextEncoder().encode("$ ").buffer as ArrayBuffer);
    await waitFor(() => expect(ipc.argsOf("term_write")).toEqual([{ termId: "s2", data: "journalctl -u sshd.service -f -n 100\r" }]));
    expect(tab.panes).toHaveLength(3);
    const added = tab.panes.find((p) => p !== ssh && p !== local)!;
    expect(added.source).toBeUndefined();
    expect(tab.focusedPane).toBe(added.id);
  });
});

describe("TerminalTab — first connection error", () => {
  it("a pane with its own server is shown while the tab's server connects and after it failed; only its cell offers Reconnect", async () => {
    let fail!: (e: unknown) => void;
    mockApi({ ssh_connect: () => new Promise((_, r) => (fail = r)), local_open: () => "t1" });
    quickConnect("root@srv.example.com");
    const tab = app.tabs[0];
    await launchInNewPane(tab, { kind: "local", shell: null });
    render(TerminalTab, { tab });
    await flush();
    expect(terms).toHaveLength(1);
    const cell = document.querySelector(`[data-pane="${tab.panes[0].id}"]`) as HTMLElement;
    expect(cell.textContent).toContain("Connecting…");
    expect(btn("Search in terminal").disabled).toBe(false);
    fail("err.ssh.refused");
    await flush();
    expect(app.tabs).toEqual([tab]);
    expect([...cell.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual(["Reconnect", "Close pane"]);
    await fireEvent.click(cell.querySelectorAll("button")[1]);
    await flush();
    expect(tab.panes).toHaveLength(1);
    expect(tab.panes[0].termId).toBe("t1");
  });

  it("Cancel closes a tab that is still connecting for the first time", async () => {
    mockApi({ ssh_connect: () => new Promise(() => {}) });
    quickConnect("root@srv.example.com");
    render(TerminalTab, { tab: app.tabs[0] });
    await flush();
    await fireEvent.click(btn("Cancel"));
    expect(app.tabs).toEqual([]);
  });

  it("shows Reconnect instead of an endless 'Connecting' if the connection fails", async () => {
    let n = 0;
    const ipc = mockApi({
      ssh_connect: () => (++n === 1 ? Promise.reject("Connection refused") : new Promise(() => {})),
      ssh_stats: () => Promise.reject("unsupported"),
    });
    quickConnect("root@server.example");
    const tab = app.tabs[0];
    tab.sidePanel = false;
    render(TerminalTab, { tab });
    await flush();
    expect(tab.connId).toBeFalsy();
    expect(screen.queryByText("Connecting…")).toBeNull();
    await fireEvent.click(btn("Reconnect"));
    await flush();
    expect(ipc.argsOf("ssh_connect")).toHaveLength(2);
    expect(screen.getByText("Connecting…")).toBeTruthy();
  });
});

describe("TerminalTab — folder following (OSC 7)", () => {
  async function mountSshTab() {
    const ipc = mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      ssh_stats: () => Promise.reject("unsupported"),
    });
    quickConnect("root@server.example");
    const tab = app.tabs[0];
    tab.sidePanel = false;
    tab.follow = true;
    render(TerminalTab, { tab });
    await flush();
    return { ipc, tab };
  }

  it("before a folder is reported, 'Enable following' writes the OSC 7 hook; the button goes away once reported", async () => {
    const { ipc, tab } = await mountSshTab();
    await fireEvent.click(btn("Enable following"));
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "s1", data: OSC7_HOOK }]);

    terms[0].osc(7, "file://web-01/home/root");
    await flush();
    expect(tab.panes[0].cwd).toBe("/home/root");
    expect(screen.queryByRole("button", { name: "Enable following" })).toBeNull();
  });

  it("the button hides when following is turned off", async () => {
    const { tab } = await mountSshTab();
    expect(btn("Follow folder").getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(btn("Follow folder"));
    expect(tab.follow).toBe(false);
    expect(btn("Follow folder").getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("button", { name: "Enable following" })).toBeNull();
  });
});

describe("TerminalTab — install public key (ssh-copy-id)", () => {
  it("is disabled until the connection is up; installs the chosen .pub file and confirms", async () => {
    let resolveConnect!: (v: unknown) => void;
    const ipc = mockApi({
      ssh_connect: () => new Promise((r) => (resolveConnect = r)),
      ssh_open_shell: () => "s1",
      ssh_stats: () => Promise.reject("unsupported"),
      ssh_copy_id: () => undefined,
    });
    quickConnect("root@server.example");
    const tab = app.tabs[0];
    tab.sidePanel = false;
    render(TerminalTab, { tab });
    await flush();
    expect(btn("Install public key").disabled).toBe(true);

    resolveConnect({ status: "connected", connId: "c1" });
    await flush();
    expect(btn("Install public key").disabled).toBe(false);

    openMock.mockResolvedValueOnce(null);
    await fireEvent.click(btn("Install public key"));
    await flush();
    expect(ipc.argsOf("ssh_copy_id")).toEqual([]);

    openMock.mockResolvedValueOnce("/home/me/.ssh/id_ed25519.pub");
    await fireEvent.click(btn("Install public key"));
    await flush();
    expect(openMock).toHaveBeenLastCalledWith(expect.objectContaining({ filters: [{ name: "Public key", extensions: ["pub"] }] }));
    expect(ipc.argsOf("ssh_copy_id")).toEqual([{ connId: "c1", pubKeyPath: "/home/me/.ssh/id_ed25519.pub" }]);
    expect(toasts.filter((t) => t.kind === "success").map((t) => t.message)).toContain("Public key added to ~/.ssh/authorized_keys");
    expect(errors()).toEqual([]);
  });
});

describe("TerminalTab — accessibility", () => {
  it("local tab: controls are named with panes, multi-exec and the record menu open", async () => {
    const { container } = await mountLocal();
    await fireEvent.click(btn("Split side by side"));
    setMultiExec(true);
    await flush();
    await fireEvent.click(btn("Record session…"));
    expect(screen.getByRole("menu")).toBeTruthy();
    expectAccessibleNames(container);
  });

  it("SSH tab toolbar controls are named", async () => {
    mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      ssh_stats: () => Promise.reject("unsupported"),
    });
    quickConnect("root@server.example");
    const tab = app.tabs[0];
    tab.sidePanel = false;
    const { container } = render(TerminalTab, { tab });
    await flush();
    expect(btn("Toggle file panel").getAttribute("aria-pressed")).toBe("false");
    expect(btn("Save this session")).toBeTruthy();
    expectAccessibleNames(container);
  });

  it("Show local panel: opens the side panel, switches to the dual view, the preference persists", async () => {
    localStorage.clear();
    mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      ssh_stats: () => Promise.reject("unsupported"),
      sftp_home: () => "/root",
      sftp_list: () => [],
      fs_home: () => "/home/me",
      fs_list: () => [],
    });
    quickConnect("root@server.example");
    const tab = app.tabs[0];
    tab.sidePanel = false;
    render(TerminalTab, { tab });
    await flush();
    const b = btn("Show local panel");
    expect(b.getAttribute("aria-pressed")).toBe("false");
    // Its own icon, not the "split side by side" one
    expect(b.querySelector("svg")?.innerHTML).not.toBe(btn("Split side by side").querySelector("svg")?.innerHTML);
    await fireEvent.click(b);
    await flush();
    expect(b.getAttribute("aria-pressed")).toBe("true");
    expect(tab.sidePanel).toBe(true);
    expect(localStorage.getItem("xaxa.sideDual")).toBe("1");
    expect(await screen.findByRole("region", { name: "Local files" })).toBeTruthy(); // the file manager is lazy-loaded
  });

  it("closing the record menu with Esc returns focus to its button", async () => {
    await mountLocal();
    const opener = btn("Record session…");
    await fireEvent.click(opener);
    const menu = screen.getByRole("menu");
    await fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it.each([true, false])("a clicked path's folder is shown in the file panel once (follow: %s)", async (follow) => {
    const ipc = mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      ssh_stats: () => Promise.reject("unsupported"),
      sftp_home: () => "/root",
      sftp_list: () => [],
    });
    quickConnect("root@server.example");
    const tab = app.tabs[0];
    tab.sidePanel = true;
    tab.follow = follow;
    render(TerminalTab, { tab });
    await flush();
    tab.panes[0].cwd = "/proj";
    await screen.findByRole("region", { name: "Remote files" });
    await flush();
    tab.panelGoTo = { connId: "c1", path: "/var/log" };
    await flush();
    expect(ipc.argsOf("sftp_list").at(-1)).toMatchObject({ path: "/var/log" });
    expect(tab.panelGoTo).toBeNull();
    expect(tab.panes[0].cwd).toBe("/proj");
  });

  it("side panel resizing cleans up listeners on pointercancel", async () => {
    localStorage.clear();
    mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      ssh_stats: () => Promise.reject("unsupported"),
      sftp_home: () => "/root",
      sftp_list: () => [],
    });
    quickConnect("root@server.example");
    const tab = app.tabs[0];
    tab.sidePanel = true;
    render(TerminalTab, { tab });
    await flush();
    const sep = screen.getByRole("separator", { name: "File panel width" });
    Object.defineProperty(sep.parentElement!, "clientWidth", { value: 1200, configurable: true });
    await fireEvent.pointerDown(sep, { clientX: 300, pointerId: 1 });
    await fireEvent.pointerCancel(sep, { pointerId: 1 });
    const afterCancel = Number(sep.getAttribute("aria-valuenow"));
    await fireEvent.pointerMove(sep, { clientX: 450, pointerId: 1 });
    expect(Number(sep.getAttribute("aria-valuenow"))).toBe(afterCancel);
  });
});
