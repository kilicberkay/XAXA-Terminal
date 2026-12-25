import { open as chooseUpload, save as chooseDownload } from "@tauri-apps/plugin-dialog";
import { emit } from "@tauri-apps/api/event";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adoptTab, answer, app, closeTab, movedTerms, packTab, handleSshClosed, handleTermEcho, handleTermExit, launchInNewPane, notifyPaneReady, openLocal, openProfile, openSerial, paneActions, paneTarget, prompt, queuePaneCommand, quickConnect, restartPane, setMultiExec, splitPane, tabStatus } from "../lib/app.svelte";
import type { Profile } from "../lib/api";
import { settings, termFontSize, ui, zoomFont } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import { dropConnTransfers } from "../lib/transfers.svelte";
import * as projects from "../lib/projects.svelte";
import { missingFolders } from "../lib/projects.svelte";
import { clipboardLocked, flushClipboard } from "../lib/clipboard.svelte";
import * as keywords from "../lib/keywordHighlight";
import TerminalPane from "./TerminalPane.svelte";
import { fitSize, resetFakes, resizeCallbacks, Terminal, terms, WebglAddon } from "./terminal-fakes";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

// settings.svelte.ts needs matchMedia when it loads; jsdom has none. vi.hoisted runs before the imports.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), save: vi.fn(), open: vi.fn() }));
type DropPayload = { type: string; paths: string[]; position: { x: number; y: number } };
const osDrop = vi.hoisted(() => ({ tauri: false, cb: null as ((ev: { payload: DropPayload }) => void) | null }));
vi.mock("@tauri-apps/api/core", async (orig) => ({ ...(await orig()), isTauri: () => osDrop.tauri }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (cb: (ev: { payload: DropPayload }) => void) => {
      osDrop.cb = cb;
      return () => {};
    },
  }),
}));
vi.mock("@xterm/xterm", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-fit", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-search", () => import("./terminal-fakes"));
vi.mock("@xterm/addon-webgl", () => import("./terminal-fakes"));

type Output = { onmessage: (b: ArrayBuffer) => void };

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const statusText = () => norm(screen.getByRole("status").textContent);
/** Advances pending fake timers and promise chains */
async function advance(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
}

/** A local tab with the given shell (optionally in a saved folder) */
async function mountLocalShell(shell: string, cwd: string | null = null) {
  const ipc = mockApi({ local_open: () => "t1", local_hostname: () => "devbox" });
  openLocal({ id: shell, name: shell, path: shell, args: [] });
  const tab = app.tabs.at(-1)!;
  const pane = tab.panes[0];
  pane.localCwd = cwd;
  render(TerminalPane, { tab, pane });
  await flush();
  return { ipc, tab, pane, term: terms[0] };
}

async function mountLocal(extra: Record<string, Handler> = {}) {
  const outputs: Output[] = [];
  let n = 0;
  const ipc = mockApi({
    local_open: (a) => {
      outputs.push(a.onData as Output);
      return `t${++n}`;
    },
    local_hostname: () => "devbox",
    ...extra,
  });
  openLocal(null);
  const tab = app.tabs.at(-1)!;
  const pane = tab.panes[0];
  const r = render(TerminalPane, { tab, pane });
  await flush();
  return { ipc, tab, pane, term: terms[0], outputs, ...r };
}

/** Connected SSH tab; the first ssh_connect returns c1, later ones are decided by `later` */
async function mountSsh(later: Handler) {
  let n = 0;
  const ipc = mockApi({
    ssh_connect: (a) => (++n === 1 ? { status: "connected", connId: "c1" } : later(a)),
    ssh_open_shell: () => "s1",
  });
  quickConnect("root@server.example");
  await flush();
  const tab = app.tabs.at(-1)!;
  render(TerminalPane, { tab, pane: tab.panes[0] });
  await flush();
  return { ipc, tab, term: terms[0] };
}

const openSearchBar = async (term: (typeof terms)[number]) => {
  expect(term.pressCtrlShift("KeyF")).toBe(false);
  await flush();
  return screen.getByRole("textbox", { name: "Search in terminal" }) as HTMLInputElement;
};

beforeEach(() => {
  resetFakes();
  app.tabs = [];
  app.order = [];
  app.activeId = null;
  app.connections = {};
  app.multiExec = false;
  toasts.length = 0;
  settings.copyOnSelect = false;
  settings.rightClickPaste = false;
  settings.fontFamily = "";
  settings.terminalScheme = "default";
  settings.confirmMultilinePaste = true;
  settings.programTabTitle = false;
  settings.ctrlCopyPaste = false;
  settings.fontSize = 13;
  settings.confirmCloseTab = false;
});

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  // Every test's SSH connection is "c1". Closing the tabs releases it, so no pasted image stays tracked for the next
  // test; a close marked it dead in the module-wide transfer queue (pauseConnTransfers), which kept later uploads queued
  for (const t of [...app.tabs]) closeTab(t.id);
  await flush(); // let IPC calls during unmount (unlisten, term_close) finish before the mock is removed
  await dropConnTransfers("c1");
  vi.restoreAllMocks();
  clearMocks();
});

/** What a terminal was sent in all; input that comes while a write is under way goes out joined */
const received = (ipc: ReturnType<typeof mockApi>, termId: string): string =>
  ipc.argsOf("term_write").filter((a) => a.termId === termId).map((a) => a.data).join("");

describe("ZMODEM", () => {
  beforeEach(() => {
    app.vault = "unlocked";
    vi.mocked(chooseUpload).mockReset();
    vi.mocked(chooseDownload).mockReset();
  });
  afterEach(() => { app.vault = "loading"; });

  it("a header split between reads opens no file before the user chooses one", async () => {
    const { ipc, outputs } = await mountLocal();
    const feed = (s: string) => outputs[0].onmessage(new TextEncoder().encode(s).buffer as ArrayBuffer);
    feed("**\x18B0100000023be51\r");
    await flush();
    expect(screen.queryByText("Upload…")).toBeNull();
    feed("rz **\x18");
    feed("B0100000023be50\r");
    await flush();
    expect(chooseUpload).not.toHaveBeenCalled();
    expect(ipc.called("term_zmodem")).toBe(false);
    vi.mocked(chooseUpload).mockResolvedValue("/local/data");
    await fireEvent.click(screen.getByRole("button", { name: "Upload…" }));
    await flush();
    expect(ipc.argsOf("term_zmodem")).toEqual([{ termId: "t1", path: "/local/data", upload: true, generation: 0, onProgress: expect.anything() }]);
  });

  const stopped = { termId: "t1", data: "\x18".repeat(8) + "\b".repeat(8) };
  const upload = "**\x18B0100000023be50\r";
  const download = "**\x18B00000000000000\r";

  it("a dismissed file dialog ends the waiting program", async () => {
    const { ipc, outputs } = await mountLocal();
    outputs[0].onmessage(new TextEncoder().encode(upload).buffer as ArrayBuffer);
    await flush();
    vi.mocked(chooseUpload).mockResolvedValue(null);
    await fireEvent.click(screen.getByRole("button", { name: "Upload…" }));
    await flush();
    expect(ipc.called("term_zmodem")).toBe(false);
    expect(ipc.argsOf("term_write")).toEqual([stopped]);
  });

  it("a download suggests the file sz was started for, shows how far it is and can be repeated", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let finish = () => {};
    const { ipc, outputs, term } = await mountLocal({ term_zmodem: () => new Promise<void>((done) => (finish = done)) });
    term.lines = [{ text: "$ ls" }, { text: "$ cd /var/log && sz -be 'my app/sys log.1' other" }, { text: "" }];
    const offer = () => outputs[0].onmessage(new TextEncoder().encode(download).buffer as ArrayBuffer);
    offer();
    await flush();
    vi.mocked(chooseDownload).mockResolvedValue("/home/u/sys log.1");
    await fireEvent.click(screen.getByRole("button", { name: "Download…" }));
    await flush();
    expect(vi.mocked(chooseDownload).mock.calls[0][0]).toMatchObject({ defaultPath: "sys log.1" });
    (ipc.argsOf("term_zmodem")[0].onProgress as { onmessage: (p: [number, number]) => void }).onmessage([50, 200]);
    await flush();
    expect((screen.getByRole("progressbar") as HTMLProgressElement).value).toBe(25);
    finish();
    await flush();
    expect(toasts.at(-1)?.message).toContain("sys log.1");
    vi.setSystemTime(Date.now() + 1100);
    offer();
    await flush();
    expect(screen.getByText("Download…")).toBeTruthy();
  });

  it("an offer stays while the pane is out of view, and is declined when nobody answers", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ipc, outputs } = await mountLocal();
    outputs[0].onmessage(new TextEncoder().encode(download).buffer as ArrayBuffer);
    await flush();
    const id = app.activeId;
    app.activeId = "other";
    await flush();
    expect(screen.queryByText("Download…")).toBeNull();
    app.activeId = id;
    await flush();
    expect(screen.getByText("Download…")).toBeTruthy();
    expect(ipc.called("term_write")).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(screen.queryByText("Download…")).toBeNull();
    expect(ipc.argsOf("term_write")).toEqual([stopped]);
  });

  it("works on a serial port", async () => {
    const outputs: Output[] = [];
    mockApi({ serial_open: (a) => (outputs.push(a.onData as Output), "ser1") });
    openSerial("/dev/ttyUSB0", 9600);
    const tab = app.tabs.at(-1)!;
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    outputs[0].onmessage(new TextEncoder().encode(upload).buffer as ArrayBuffer);
    await flush();
    expect(screen.getByText("Upload…")).toBeTruthy();
  });

  it("no path is chosen when a download is refused", async () => {
    const { ipc, outputs } = await mountLocal();
    outputs[0].onmessage(new TextEncoder().encode("**\x18B00000000000000\r").buffer as ArrayBuffer);
    await flush();
    expect(screen.getByText("Download…")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(chooseDownload).not.toHaveBeenCalled();
    expect(ipc.called("term_zmodem")).toBe(false);
    expect(ipc.argsOf("term_write")).toEqual([stopped]);
  });

  it("ignores the request while the vault is locked", async () => {
    const { ipc, outputs } = await mountLocal();
    app.vault = "locked";
    outputs[0].onmessage(new TextEncoder().encode("**\x18B00000000000000\r").buffer as ArrayBuffer);
    await flush();
    expect(screen.queryByText("Download…")).toBeNull();
    expect(ipc.called("term_zmodem")).toBe(false);
  });
});

describe("TerminalPane — input and output", () => {
  it("reports a dark terminal whatever the app theme is: its background is dark in both", async () => {
    settings.theme = "dark";
    const { term, ipc } = await mountLocal();
    expect(term.csi("?n", 6)).toBe(false);
    expect(term.csi("?n", 996)).toBe(true);
    expect(term.csi("?h", 2031)).toBe(true);
    expect(term.csi("?$p", 2031)).toBe(true);
    settings.theme = "light";
    await flush();
    term.csi("?l", 2031);
    settings.theme = "dark";
    await flush();
    term.csi("?n", 996);
    expect(received(ipc, "t1")).toBe("\x1b[?997;1n\x1b[?2031;1$y\x1b[?997;1n");
  });

  it("the terminal stays dark in the light theme too", async () => {
    settings.theme = "light";
    await waitFor(() => expect(ui.dark).toBe(false));
    const { term } = await mountLocal();
    const theme = () => term.options.theme as { foreground: string };
    expect(theme().foreground).toBe("#F4F4F6");
    expect(document.querySelector(".bg-term-bg")?.classList.contains("dark")).toBe(true);
    // The background is re-read with the theme (a shade lighter in light, in CSS)
    const bg = vi.spyOn(CSSStyleDeclaration.prototype, "getPropertyValue");
    settings.theme = "dark";
    await waitFor(() => expect(bg).toHaveBeenCalledWith("--term-bg"));
    expect(theme().foreground).toBe("#F4F4F6");
    bg.mockRestore();
  });

  it("fontFamily and terminalScheme settings apply live to the terminal", async () => {
    const { term } = await mountLocal();
    settings.fontFamily = "JetBrains Mono";
    settings.terminalScheme = "dracula";
    await flush();
    expect(term.options.fontFamily).toBe('"JetBrains Mono", "Geist Mono Variable", ui-monospace, monospace');
    // A digit makes the bare name invalid CSS: the whole list would be ignored
    settings.fontFamily = "0xProto";
    await flush();
    expect(term.options.fontFamily).toBe('"0xProto", "Geist Mono Variable", ui-monospace, monospace');
    expect((term.options.theme as { background: string }).background).toBe("#282a36");

    settings.terminalScheme = "nord";
    await flush();
    expect((term.options.theme as { background: string }).background).toBe("#2e3440");
  });

  it("the local shell opens with the terminal size; UTF-8 channel output is written to the terminal", async () => {
    const { ipc, pane, term, outputs } = await mountLocal();
    expect(ipc.argsOf("local_open")).toEqual([{ shell: null, cwd: null, cols: 80, rows: 24, onData: outputs[0] }]);
    expect(pane.termId).toBe("t1");

    outputs[0].onmessage(new TextEncoder().encode("héllo wörld").buffer as ArrayBuffer);
    expect(term.writes.at(-1)).toBeInstanceOf(Uint8Array);
    expect(term.text()).toContain("héllo wörld");
  });

  it("on Windows a local shell tells xterm it runs in ConPTY; an SSH shell does not", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    const { term } = await mountLocal();
    expect(term.options.windowsPty).toEqual({ backend: "conpty", buildNumber: 22621 });
    cleanup();
    resetFakes();
    const { term: ssh } = await mountSsh(() => undefined);
    expect(ssh.options.windowsPty).toEqual({});
  });

  it("outside Windows a local shell gets no ConPTY hint", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
    const { term } = await mountLocal();
    expect(term.options.windowsPty).toEqual({});
  });

  it("flow control: bytes are reported with term_ack in 128 KiB steps as xterm processes them", async () => {
    const { ipc, term, outputs } = await mountLocal({ term_ack: () => undefined });
    const chunk = new Uint8Array(64 * 1024).buffer as ArrayBuffer;
    outputs[0].onmessage(chunk);
    outputs[0].onmessage(chunk);
    outputs[0].onmessage(chunk);
    // xterm has not processed yet: no ack
    expect(ipc.argsOf("term_ack")).toEqual([]);
    term.flushWrites();
    // 192 KiB processed: reported once after passing 128 KiB, together with what accumulated
    expect(ipc.argsOf("term_ack")).toEqual([{ termId: "t1", bytes: 128 * 1024, generation: 0 }]);
    outputs[0].onmessage(chunk);
    term.flushWrites();
    expect(ipc.argsOf("term_ack")).toEqual([
      { termId: "t1", bytes: 128 * 1024, generation: 0 },
      { termId: "t1", bytes: 128 * 1024, generation: 0 },
    ]);
  });

  it("output arriving before local_open resolves is written once termId is set (the DA1 reply is not lost)", async () => {
    let resolveOpen!: (id: string) => void;
    let out!: Output;
    const ipc = mockApi({
      local_open: (a) => {
        out = a.onData as Output;
        return new Promise<string>((r) => {
          resolveOpen = r;
        });
      },
    });
    openLocal(null);
    const tab = app.tabs.at(-1)!;
    const pane = tab.panes[0];
    render(TerminalPane, { tab, pane });
    await flush();

    const term = terms[0];
    // Emulate xterm answering the DA1 query (\x1b[0c) immediately via onData during write
    const origWrite = term.write.bind(term);
    term.write = (data: string | Uint8Array) => {
      origWrite(data);
      const s = typeof data === "string" ? data : new TextDecoder().decode(data);
      if (s.includes("\x1b[0c")) term.type("\x1b[?1;2c");
    };

    // The shell sends a DA1 query before the local_open promise resolves
    out.onmessage(new TextEncoder().encode("\x1b[0c").buffer as ArrayBuffer);
    expect(pane.termId).toBeNull();
    expect(term.writes).toHaveLength(0);
    expect(ipc.called("term_write")).toBe(false);

    // Once local_open resolves, buffered data is written and the DA1 reply goes out with the right termId
    resolveOpen("t-early");
    await flush();
    expect(pane.termId).toBe("t-early");
    expect(term.text()).toContain("\x1b[0c");
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t-early", data: "\x1b[?1;2c" }]);
  });

  it("keyboard input is sent to this terminal with term_write", async () => {
    const { ipc, term } = await mountLocal();
    term.type("ls -la\r");
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "ls -la\r" }]);
  });

  it("sends raw mouse report bytes only to the source terminal", async () => {
    const { ipc, term } = await mountLocal();
    const source = app.tabs.at(-1)!;
    openLocal(null);
    const peer = app.tabs.at(-1)!.panes[0];
    peer.termId = "t2";
    app.activeId = source.id;
    setMultiExec(true);
    peer.joined = true;

    term.reportBinary(String.fromCharCode(0x7f, 0x9d, 0xff));
    await flush();

    expect(ipc.argsOf("term_write_raw")).toEqual([{ termId: "t1", data: [0x7f, 0x9d, 0xff] }]);
    expect(ipc.called("term_write")).toBe(false);
  });

  it("sends user input to the group and automatic replies to the source terminal", async () => {
    const { ipc, term } = await mountLocal();
    const sourceTab = app.tabs.at(-1)!;
    openLocal(null);
    const peer = app.tabs.at(-1)!.panes[0];
    peer.termId = "t2";
    app.activeId = sourceTab.id;
    setMultiExec(true);
    peer.joined = true;

    term.reply("reply");
    term.type("input");
    await flush();

    expect(received(ipc, "t1")).toBe("replyinput");
    expect(received(ipc, "t2")).toBe("input");
  });

  it("typing with an ended pane in the group reaches the others whole and does not restart the shell", async () => {
    const { ipc, term, pane } = await mountLocal();
    const sourceTab = app.tabs.at(-1)!;
    openLocal(null);
    const peer = app.tabs.at(-1)!.panes[0];
    peer.termId = "t2";
    app.activeId = sourceTab.id;
    setMultiExec(true);
    peer.joined = true;
    handleTermExit({ termId: "t1", code: 0, reason: null });
    await flush();
    const press = (key: string, code: string) => term.key(new KeyboardEvent("keydown", { key, code, cancelable: true }));
    expect([press("r", "KeyR"), press("Enter", "Enter")]).toEqual([true, true]);
    expect(pane.exited).toBe(true);
    expect(ipc.argsOf("local_open")).toHaveLength(1);
    expect(screen.queryByText(/Press Enter/)).toBeNull();
    app.multiExec = false;
    expect(press("Enter", "Enter")).toBe(false);
  });

  it("does not broadcast mouse reports or wheel cursor keys, but still broadcasts typed keys", async () => {
    const { ipc, term } = await mountLocal();
    const sourceTab = app.tabs.at(-1)!;
    openLocal(null);
    const peer = app.tabs.at(-1)!.panes[0];
    peer.termId = "t2";
    app.activeId = sourceTab.id;
    setMultiExec(true);
    peer.joined = true;

    const mouse = "\x1b[<0;10;5M";
    term.type(mouse);
    term.wheel(-120);
    await Promise.resolve();
    term.type("\x1b[A");
    await flush();

    expect(received(ipc, "t1")).toBe(`${mouse}\x1b[A\x1b[A`);
    expect(received(ipc, "t2")).toBe("\x1b[A");
  });

  it("broadcast input reaches another pane in the encoding its own program asked for", async () => {
    const { ipc, term } = await mountLocal();
    const sourceTab = app.tabs.at(-1)!;
    openLocal(null);
    const peer = app.tabs.at(-1)!.panes[0];
    peer.termId = "t2";
    paneActions.set(peer.id, { ...paneActions.get(sourceTab.panes[0].id)!, modes: () => ({ bracketedPaste: true, appCursor: true }) });
    app.activeId = sourceTab.id;
    setMultiExec(true);
    peer.joined = true;
    term.type("\x1b[A");
    await flush();
    expect(received(ipc, "t1")).toBe("\x1b[A");
    expect(received(ipc, "t2")).toBe("\x1bOA");
    paneActions.delete(peer.id);
  });

  it("sends term_resize after a resize (after 60 ms); the same size is not sent again", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    const { ipc } = await mountLocal();
    expect(ipc.called("term_resize")).toBe(false);

    vi.useFakeTimers();
    Object.assign(fitSize, { cols: 120, rows: 40 });
    resizeCallbacks.forEach((cb) => cb());
    await advance(59);
    expect(ipc.called("term_resize")).toBe(false);
    await advance(1);
    expect(ipc.argsOf("term_resize")).toEqual([{ termId: "t1", cols: 120, rows: 40 }]);

    resizeCallbacks.forEach((cb) => cb());
    await advance(100);
    expect(ipc.argsOf("term_resize")).toHaveLength(1);
  });

  it("sends a size change that happened while opening to the PTY after it opens", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    let resolveOpen!: (id: string) => void;
    const opening = new Promise<string>((resolve) => { resolveOpen = resolve; });
    const { ipc, term } = await mountLocal({ local_open: () => opening });
    expect(ipc.argsOf("local_open")).toEqual([expect.objectContaining({ cols: 80, rows: 24 })]);

    vi.useFakeTimers();
    Object.assign(fitSize, { cols: 120, rows: 40 });
    resizeCallbacks.forEach((cb) => cb());
    await advance(60);
    expect(term.cols).toBe(120);
    expect(ipc.called("term_resize")).toBe(false);

    resolveOpen("t1");
    await advance(60);
    expect(ipc.argsOf("term_resize")).toEqual([{ termId: "t1", cols: 120, rows: 40 }]);
  });

  it("in an SSH tab the shell opens on the connection with ssh_open_shell", async () => {
    const { ipc, tab } = await mountSsh(() => undefined);
    expect(ipc.argsOf("ssh_open_shell")).toEqual([{ connId: "c1", cols: 80, rows: 24, onData: expect.anything() }]);
    expect(tab.panes[0].termId).toBe("s1");
  });

  it("the profile's startup command is written to the opened SSH shell", async () => {
    const ipc = mockApi({ ssh_connect: () => ({ status: "connected", connId: "c1" }), ssh_open_shell: () => "s1" });
    app.profiles = [
      {
        id: "p1",
        name: "web",
        group: null,
        host: "web",
        port: 22,
        username: "root",
        auth: "password",
        keyPath: null,
        jumpProfileId: null,
        startupCommand: "cd /srv && tmux attach",
        hasSecret: false,
      },
    ];
    quickConnect("root@web");
    await flush();
    const tab = app.tabs.at(-1)!;
    tab.req!.profileId = "p1";
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    expect(ipc.argsOf("term_write")).toContainEqual({ termId: "s1", data: "cd /srv && tmux attach\r" });
    app.profiles = [];
  });

  it("a serial port tab opens the device and speed with serial_open", async () => {
    const ipc = mockApi({ serial_open: () => "ser1" });
    openSerial("/dev/ttyUSB0", 9600);
    const tab = app.tabs.at(-1)!;
    expect(tab.title).toBe("ttyUSB0 @ 9600");
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    const settings = { dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" };
    expect(ipc.argsOf("serial_open")).toEqual([{ port: "/dev/ttyUSB0", baud: 9600, settings, onData: expect.anything() }]);
    expect(tab.panes[0].termId).toBe("ser1");
  });

  it("reopens the same path after a serial port disconnects only if that was turned on", async () => {
    const ipc = mockApi({ serial_open: () => "ser1" });
    openSerial("/dev/serial/by-id/device", 9600);
    const tab = app.tabs.at(-1)!;
    const { container } = render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    await fireEvent.contextMenu(container.querySelector('[role="presentation"]')!);
    await fireEvent.click(screen.getByText("Serial port"));
    await fireEvent.click(screen.getByText("Reopen the same port on disconnect"));
    vi.useFakeTimers();
    handleTermExit({ termId: "ser1", code: null, reason: null });
    await vi.advanceTimersByTimeAsync(2100);
    expect(ipc.argsOf("serial_open").map((a) => a.port)).toEqual(["/dev/serial/by-id/device", "/dev/serial/by-id/device"]);
    vi.useRealTimers();
  });

  it("turning auto-reopen off while reopening fails shows that the session ended", async () => {
    let unplugged = false;
    mockApi({ serial_open: () => (unplugged ? Promise.reject("err.serial.open") : "ser1") });
    openSerial("/dev/ttyUSB0", 9600);
    const tab = app.tabs.at(-1)!;
    const { container } = render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    const term = terms.at(-1)!;
    const menu = async () => {
      await fireEvent.contextMenu(container.querySelector('[role="presentation"]')!);
      await fireEvent.click(screen.getByText("Serial port"));
      await fireEvent.click(screen.getByText("Reopen the same port on disconnect"));
    };
    await menu();
    vi.useFakeTimers();
    unplugged = true;
    handleTermExit({ termId: "ser1", code: null, reason: null });
    await advance(2100);
    expect(term.text()).not.toContain("Session ended");
    await menu();
    await advance();
    expect(term.text()).toContain("[Session ended]");
    vi.useRealTimers();
  });

  it("a serial port is connecting, not connected, on every open and reopen; a new reason for failing is shown", async () => {
    vi.useFakeTimers();
    const opens: { ok: (id: string) => void; fail: (e: string) => void }[] = [];
    mockApi({ serial_open: () => new Promise<string>((ok, fail) => opens.push({ ok, fail })) });
    openSerial("/dev/ttyUSB0", 9600);
    const tab = app.tabs.at(-1)!;
    tab.serial!.view = { reopen: true, hex: false, echo: false, lineEnd: "CR" };
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await advance();
    expect(statusText()).toBe("Connecting…");
    expect(tabStatus(tab)).toBe("connecting");
    opens[0].ok("ser1");
    await advance();
    expect(tabStatus(tab)).toBe("connected");
    handleTermExit({ termId: "ser1", code: null, reason: null });
    for (const reason of ["err.serial.busy", "err.serial.busy", "err.serial.denied"]) {
      await advance(2100);
      expect(tabStatus(tab)).toBe("connecting");
      // Trying again in the background does not cover the output
      expect(screen.queryByText("Connecting…")).toBeNull();
      opens.at(-1)!.fail(reason);
      await advance();
      expect(tabStatus(tab)).toBe("closed");
    }
    const text = terms.at(-1)!.text();
    expect(text.split("in use by another tab")).toHaveLength(2);
    expect(text.split("No permission to use the serial port")).toHaveLength(2);
    vi.useRealTimers();
  });

  it("serial local echo starts a new line on Enter; the device still gets the chosen line end", async () => {
    const ipc = mockApi({ serial_open: () => "ser1" });
    openSerial("/dev/ttyUSB0", 9600);
    const tab = app.tabs.at(-1)!;
    tab.serial!.view = { reopen: false, hex: false, echo: true, lineEnd: "LF" };
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    terms.at(-1)!.type("one\r");
    expect(terms.at(-1)!.text()).toContain("one\r\n");
    expect(ipc.argsOf("term_write").map((a) => a.data)).toEqual(["one\n"]);
  });

  it("Telnet: says it is connecting, echoes on request and gives the reason the session ended", async () => {
    let opened = (_: string) => {};
    mockApi({ telnet_open: () => new Promise<string>((done) => (opened = done)) });
    void openProfile({ id: "tel", name: "Switch", protocol: "telnet", host: "switch.example", port: 23 } as Profile);
    const tab = app.tabs.at(-1)!;
    const { container } = render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    expect(statusText()).toBe("Connecting…");
    expect(tabStatus(tab)).toBe("connecting");
    opened("tel1");
    await flush();
    expect(screen.queryByText("Connecting…")).toBeNull();
    const term = terms.at(-1)!;
    term.type("a");
    expect(term.text()).not.toContain("a");
    await fireEvent.contextMenu(container.querySelector('[role="presentation"]')!);
    await fireEvent.click(screen.getByText("Telnet"));
    await fireEvent.click(screen.getByText("Local echo"));
    term.type("b\r");
    expect(term.text()).toContain("b\r\n");
    handleTermExit({ termId: "tel1", code: null, reason: "Connection reset by peer" });
    await flush();
    expect(term.text()).toContain("[Session ended: Connection reset by peer]");
  });

  it("a serial port tab sends its line settings and keeps them on restart", async () => {
    const ipc = mockApi({ serial_open: () => "ser1" });
    const settings = { dataBits: 7, parity: "even", stopBits: 2, flowControl: "hardware" } as const;
    openSerial("COM3", 19200, settings);
    const tab = app.tabs.at(-1)!;
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    handleTermExit({ termId: "ser1", code: null, reason: null });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    await flush();
    const call = { port: "COM3", baud: 19200, settings, onData: expect.anything() };
    expect(ipc.argsOf("serial_open")).toEqual([call, call]);
  });

  it("a link opens in the browser only with Ctrl/Cmd+click", async () => {
    const { ipc, term } = await mountLocal({ open_external_url: () => undefined });
    term.lines = [{ text: "Visit https://example.com now" }];
    const provided: Array<{ text: string; activate: (e: MouseEvent, text: string) => void }> = [];
    term.linkProviders[0].provideLinks(1, (links) => {
      if (links) provided.push(...links);
    });
    expect(provided).toHaveLength(1);
    expect(provided[0].text).toBe("https://example.com");
    provided[0].activate(new MouseEvent("click"), "https://example.com");
    provided[0].activate(new MouseEvent("click", { ctrlKey: true }), "https://example.com");
    await flush();
    expect(ipc.argsOf("open_external_url")).toEqual([{ url: "https://example.com" }]);
  });

  it("an OSC 8 hyperlink opens only with Ctrl/Cmd+click and routes file:// through fs_open_path while other schemes go to open_external_url", async () => {
    const { ipc, term } = await mountLocal({
      open_external_url: () => undefined,
      fs_open_path: () => ({ action: "opened", resolved: "/etc/passwd" }),
    });
    const activate = (term.options.linkHandler as { activate: (e: MouseEvent, uri: string) => void }).activate;
    activate(new MouseEvent("click"), "javascript:alert(1)");
    activate(new MouseEvent("click", { ctrlKey: true }), "javascript:alert(1)");
    activate(new MouseEvent("click", { ctrlKey: true }), "file:///etc/passwd");
    await flush();
    expect(ipc.argsOf("open_external_url")).toEqual([{ url: "javascript:alert(1)" }]);
    expect(ipc.argsOf("fs_open_path")).toEqual([
      expect.objectContaining({ path: "/etc/passwd", revealOnly: false }),
    ]);
  });

  it("if the shell cannot open, the error is written to the terminal and the pane shows as ended", async () => {
    const { pane, term } = await mountLocal({ local_open: () => Promise.reject("shell not found") });
    expect(term.text()).toContain("shell not found");
    expect(pane.exited).toBe(true);
    expect(statusText()).toContain("Session ended");
  });

  it("unmount closes the terminal and disposes xterm", async () => {
    const { ipc, term, unmount } = await mountLocal();
    unmount();
    await flush();
    expect(ipc.argsOf("term_close")).toEqual([{ termId: "t1" }]);
    expect(term.disposed).toBe(true);
  });
});

describe("TerminalPane — search", () => {
  it("Ctrl+Shift+F opens the search bar; other shortcuts are left to xterm", async () => {
    const { term } = await mountLocal();
    expect(screen.queryByRole("search")).toBeNull();
    expect(term.pressCtrlShift("KeyX")).toBe(true);
    await openSearchBar(term);
    expect(screen.getByRole("search", { name: "Search in terminal" })).toBeTruthy();
  });

  it("while typing the newest match is found; Enter finds the next match, Shift+Enter the previous", async () => {
    const { term } = await mountLocal();
    const input = await openSearchBar(term);
    const search = term.search!;

    await fireEvent.input(input, { target: { value: "error" } });
    const base = { caseSensitive: false, regex: false, decorations: expect.any(Object) };
    expect(search.calls.at(-1)).toEqual({ dir: "prev", query: "error", opts: { ...base, incremental: true } });

    await fireEvent.keyDown(input, { key: "Enter" });
    expect(search.calls.at(-1)).toEqual({ dir: "next", query: "error", opts: { ...base, incremental: false } });

    await fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(search.calls.at(-1)).toEqual({ dir: "prev", query: "error", opts: { ...base, incremental: false } });

    await fireEvent.click(screen.getByRole("button", { name: "Previous match" }));
    expect(search.calls.at(-1)?.dir).toBe("prev");
    await fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(search.calls.at(-1)?.dir).toBe("next");
  });

  it("the result counter shows the match the addon reports; an empty query clears highlights", async () => {
    const { term } = await mountLocal();
    const input = await openSearchBar(term);
    const search = term.search!;
    await fireEvent.input(input, { target: { value: "x" } });
    search.emitResults(1, 3);
    await flush();
    expect(screen.getByText("2/3")).toBeTruthy();
    search.emitResults(0, 0);
    await flush();
    expect(screen.getByText("0/0")).toBeTruthy();

    const calls = search.calls.length;
    const clears = search.clears;
    await fireEvent.input(input, { target: { value: "" } });
    expect(search.calls).toHaveLength(calls);
    expect(search.clears).toBe(clears + 1);
    expect(screen.queryByText("0/0")).toBeNull();
  });

  it("option buttons toggle their pressed state and the options reach the addon", async () => {
    const { term } = await mountLocal();
    const input = await openSearchBar(term);
    const search = term.search!;
    await fireEvent.input(input, { target: { value: "word" } });

    const toggles = [
      ["Match case", "caseSensitive"],
      // Searched as a regular expression with word edges
      ["Whole word", "regex"],
      ["Regular expression", "regex"],
    ] as const;
    for (const [name, opt] of toggles) {
      const btn = screen.getByRole("button", { name });
      expect(btn.getAttribute("aria-pressed")).toBe("false");
      const clears = search.clears;
      await fireEvent.click(btn);
      expect(btn.getAttribute("aria-pressed")).toBe("true");
      // The addon does not detect option changes, so the cache is cleared and the search rerun
      expect(search.clears).toBe(clears + 1);
      expect(search.calls.at(-1)?.opts[opt]).toBe(true);
    }
    expect(search.calls.at(-1)).toMatchObject({ query: expect.stringContaining("(?:word)"), opts: { caseSensitive: true, regex: true, incremental: true } });

    await fireEvent.keyDown(input, { key: "Enter" });
    expect(search.calls.at(-1)?.opts).toMatchObject({ caseSensitive: true, regex: true, incremental: false });
  });

  it("a press in the terminal ends the highlighting, so later output does not move the user's selection; matches are not copied", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    settings.copyOnSelect = true;
    const { term, container } = await mountLocal();
    const input = await openSearchBar(term);
    await fireEvent.input(input, { target: { value: "word" } });
    vi.useFakeTimers();
    try {
      term.select("word"); // the addon selecting its match
      await vi.advanceTimersByTimeAsync(200);
      expect(writeText).not.toHaveBeenCalled();
      const clears = term.search!.clears;
      await fireEvent.pointerDown(container.querySelector('[role="presentation"]')!);
      expect(term.search!.clears).toBe(clears + 1);
      term.select("mine");
      await vi.advanceTimersByTimeAsync(200);
      expect(writeText).toHaveBeenCalledWith("mine");
    } finally {
      vi.useRealTimers();
      settings.copyOnSelect = false;
    }
  });

  it("a search left open does not work in a hidden tab and is there again when the tab is shown", async () => {
    const { tab, term } = await mountLocal();
    const input = await openSearchBar(term);
    await fireEvent.input(input, { target: { value: "word" } });
    const search = term.search!;
    const [clears, calls] = [search.clears, search.calls.length];
    app.activeId = "other";
    await flush();
    expect([search.clears, search.calls.length]).toEqual([clears + 1, calls]);
    app.activeId = tab.id;
    await flush();
    expect(search.calls.length).toBe(calls + 1);
  });

  it("an invalid regex shows an error state and clears highlights; fixing it clears the error", async () => {
    const { term } = await mountLocal();
    const input = await openSearchBar(term);
    const search = term.search!;
    await fireEvent.click(screen.getByRole("button", { name: "Regular expression" }));

    const calls = search.calls.length;
    const clears = search.clears;
    await fireEvent.input(input, { target: { value: "(abc" } });
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("error")).toBeTruthy();
    expect(search.calls).toHaveLength(calls);
    expect(search.clears).toBe(clears + 1);

    await fireEvent.keyDown(input, { key: "Enter" });
    expect(input.getAttribute("aria-invalid")).toBe("true");

    await fireEvent.input(input, { target: { value: "(abc)" } });
    expect(input.getAttribute("aria-invalid")).toBe("false");
    expect(screen.queryByText("error")).toBeNull();
    expect(search.calls.at(-1)).toMatchObject({ query: "(abc)", opts: { regex: true } });
  });

  it("ignores Enter, Escape and F3 during IME composition", async () => {
    const { term } = await mountLocal();
    const input = await openSearchBar(term);
    const search = term.search!;
    await fireEvent.input(input, { target: { value: "error" } });
    const calls = search.calls.length;
    // Intermediate composition text is not searched either
    input.value = "err";
    input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    await flush();
    expect(search.calls).toHaveLength(calls);
    await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    await fireEvent.keyDown(input, { key: "F3", isComposing: true });
    await fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    await flush();
    expect(search.calls).toHaveLength(calls);
    expect(screen.getByRole("search")).toBeTruthy();
  });

  it("Esc closes search, clears highlights and focuses the terminal", async () => {
    const { term } = await mountLocal();
    const input = await openSearchBar(term);
    await fireEvent.input(input, { target: { value: "a" } });
    const clears = term.search!.clears;
    const focus = term.focusCount;

    await fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("search")).toBeNull();
    expect(term.search!.clears).toBe(clears + 1);
    expect(term.focusCount).toBe(focus + 1);
  });

  it("the close button closes search too; reopening keeps the previous query", async () => {
    const { term } = await mountLocal();
    const input = await openSearchBar(term);
    await fireEvent.input(input, { target: { value: "ssh" } });
    await fireEvent.click(screen.getByRole("button", { name: "Close search" }));
    expect(screen.queryByRole("search")).toBeNull();
    expect((await openSearchBar(term)).value).toBe("ssh");
  });

  it("opening search fills the query with the selection; F3 / Shift+F3 go to the next/previous match", async () => {
    const { term } = await mountLocal();
    term.selection = "nginx";
    const input = await openSearchBar(term);
    expect(input.value).toBe("nginx");
    const search = term.search!;

    await fireEvent.keyDown(input, { key: "F3" });
    expect(search.calls.at(-1)?.dir).toBe("next");
    await fireEvent.keyDown(input, { key: "F3", shiftKey: true });
    expect(search.calls.at(-1)?.dir).toBe("prev");
  });
});

describe("TerminalPane — session end", () => {
  it("after term-exit the exit code is written and the state shown; Restart resets the pane", async () => {
    const { pane, term } = await mountLocal();
    expect(screen.queryByRole("status")).toBeNull();

    handleTermExit({ termId: "t1", code: 130, reason: null });
    await flush();
    expect(term.text()).toContain("[session ended: code 130]");
    expect(statusText()).toContain("Session ended");
    expect(pane.termId).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    expect(pane.exited).toBe(false);
    expect(pane.key).toBe(1);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("R restarts an ended pane and a hint is shown; while running R goes to the shell", async () => {
    const { ipc, pane, term, outputs } = await mountLocal();
    const r = () => new KeyboardEvent("keydown", { key: "r", code: "KeyR", cancelable: true });
    expect(term.key(r())).toBe(true);

    handleTermExit({ termId: "t1", code: 0, reason: null });
    await flush();
    expect(statusText()).toContain("Press Enter or R to restart");
    // Keys with modifiers such as Ctrl+R do not restart
    expect(term.key(new KeyboardEvent("keydown", { key: "r", code: "KeyR", ctrlKey: true }))).toBe(true);
    const ev = r();
    expect(term.key(ev)).toBe(false);
    expect(ev.defaultPrevented).toBe(true);
    await flush();
    expect(ipc.argsOf("local_open")).toHaveLength(2);
    expect(pane.termId).toBe("t2");
    // The same xterm is used; a separator is written
    expect(terms).toHaveLength(1);
    expect(term.text()).toContain("── restarted ──");
    expect(ipc.argsOf("term_close")).toEqual([{ termId: "t1" }]);
    // Late output from the old shell does not leak into the new session
    outputs[0].onmessage(new TextEncoder().encode("OLD").buffer as ArrayBuffer);
    outputs[1].onmessage(new TextEncoder().encode("NEW").buffer as ArrayBuffer);
    expect(term.text()).not.toContain("OLD");
    expect(term.text()).toContain("NEW");
  });

  it("Enter and R that confirm an IME composition do not restart an ended pane", async () => {
    const { ipc, pane, term } = await mountLocal();
    handleTermExit({ termId: "t1", code: 0, reason: null });
    await flush();
    const enter = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", isComposing: true, cancelable: true });
    expect(term.key(enter)).toBe(true);
    expect(enter.defaultPrevented).toBe(false);
    expect(term.key(new KeyboardEvent("keydown", { key: "r", code: "KeyR", isComposing: true, cancelable: true }))).toBe(true);
    await flush();
    expect(ipc.argsOf("local_open")).toHaveLength(1);
    expect(pane.exited).toBe(true);

    // Once composition ends, Enter restarts as before
    const plain = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", cancelable: true });
    expect(term.key(plain)).toBe(false);
    await flush();
    expect(ipc.argsOf("local_open")).toHaveLength(2);
    expect(pane.exited).toBe(false);
  });

  it("recording stops if the terminal closes while recording", async () => {
    const { ipc, pane } = await mountLocal();
    pane.logging = true;
    handleTermExit({ termId: "t1", code: 0, reason: null });
    await flush();
    expect(pane.logging).toBe(false);
    expect(ipc.argsOf("session_log_stop")).toEqual([{ termId: "t1" }]);
  });
});

describe("TerminalPane — reconnect", () => {
  it("waits with a countdown when the connection drops, then reconnects", async () => {
    const { ipc, tab } = await mountSsh(() => ({ status: "connected", connId: "c2" }));
    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: "timeout" });
    await advance();
    expect(statusText()).toBe("Reconnecting… (attempt 1/6, 2 s)");
    expect(screen.getByRole("button", { name: "Retry now" }).hasAttribute("disabled")).toBe(false);

    await advance(1000);
    expect(statusText()).toBe("Reconnecting… (attempt 1/6, 1 s)");
    expect(ipc.argsOf("ssh_connect")).toHaveLength(1);

    await advance(1000);
    expect(ipc.argsOf("ssh_connect")).toHaveLength(2);
    // Silent attempt: no secret is sent
    expect(ipc.argsOf("ssh_connect")[1]).toMatchObject({ req: { host: "server.example", username: "root", secret: null } });
    expect(tab.reconnect).toBeNull();
    expect(tab.connId).toBe("c2");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("Retry now skips the wait; the button is disabled during the attempt", async () => {
    let resolve!: (v: unknown) => void;
    const { ipc } = await mountSsh(() => new Promise((r) => (resolve = r)));
    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: "eof" });
    await advance();

    await fireEvent.click(screen.getByRole("button", { name: "Retry now" }));
    await advance();
    expect(ipc.argsOf("ssh_connect")).toHaveLength(2);
    expect(statusText()).toBe("Reconnecting… (attempt 1/6)");
    expect(screen.getByRole("button", { name: "Retry now" }).hasAttribute("disabled")).toBe(true);

    resolve({ status: "connected", connId: "c2" });
    await advance();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows 'Connection lost' when attempts run out; Reconnect connects manually", async () => {
    let fail = true;
    let resolve!: (v: unknown) => void;
    const { ipc, tab } = await mountSsh(() =>
      fail ? Promise.reject("network error") : new Promise((r) => (resolve = r)),
    );
    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: "eof" });
    await advance(2000);
    expect(statusText()).toBe("Reconnecting… (attempt 2/6, 5 s)");

    await advance(5000 + 10000 + 20000 + 30000 + 30000);
    expect(ipc.argsOf("ssh_connect")).toHaveLength(1 + 6);
    expect(tab.reconnect).toBeNull();
    expect(statusText()).toContain("Connection lost");

    fail = false;
    await fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await advance();
    expect(screen.getByText("Reconnecting…")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();

    resolve({ status: "connected", connId: "c9" });
    await advance();
    expect(tab.connId).toBe("c9");
    expect(screen.queryByText("Reconnecting…")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("Cancel stops reconnecting", async () => {
    const { ipc, tab } = await mountSsh(() => ({ status: "connected", connId: "c2" }));
    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: "eof" });
    await advance();
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await advance(60_000);
    expect(ipc.argsOf("ssh_connect")).toHaveLength(1);
    expect(tab.reconnect).toBeNull();
    expect(statusText()).toContain("Connection lost");
  });

  it("shows 'Waiting for network' while offline; retries when the network returns", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { ipc } = await mountSsh(() => ({ status: "connected", connId: "c2" }));
    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: "eof" });
    await advance(2000);
    expect(statusText()).toBe("Waiting for network… (attempt 1/6)");
    expect(screen.getByRole("button", { name: "Retry now" }).hasAttribute("disabled")).toBe(true);
    expect(ipc.argsOf("ssh_connect")).toHaveLength(1);

    online.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await advance();
    expect(ipc.argsOf("ssh_connect")).toHaveLength(2);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("does not reconnect if the user closed it (reason null)", async () => {
    const { ipc, tab } = await mountSsh(() => ({ status: "connected", connId: "c2" }));
    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: null });
    await advance(10_000);
    expect(tab.reconnect).toBeNull();
    expect(ipc.argsOf("ssh_connect")).toHaveLength(1);
    expect(statusText()).toContain("Connection lost");
  });
});

describe("TerminalPane — automatic session logs", () => {
  const profile = (extra: Partial<Profile> = {}): Profile => ({
    id: "p1",
    name: "web",
    group: null,
    host: "web.example",
    port: 22,
    username: "root",
    auth: "password",
    keyPath: null,
    jumpProfileId: null,
    autoLog: true,
    hasSecret: false,
    ...extra,
  });
  afterEach(() => {
    app.profiles = [];
  });

  async function mountProfileSsh(logPath: (termId: string) => string | null) {
    let n = 0;
    const ipc = mockApi({
      ssh_connect: () => ({ status: "connected", connId: `c${++n}` }),
      ssh_open_shell: (a) => `s-${a.connId}`,
      session_log_path: (a) => logPath(a.termId as string),
    });
    app.profiles = [profile()];
    quickConnect("root@web.example");
    await flush();
    const tab = app.tabs.at(-1)!;
    tab.req!.profileId = "p1";
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    return { ipc, tab };
  }

  it("SSH: the log request goes with ssh_open_shell, the badge shows the file; a reconnect requests a new log", async () => {
    const { ipc, tab } = await mountProfileSsh((id) => `/home/u/logs/web_${id}.log`);
    expect(ipc.argsOf("ssh_open_shell")).toEqual([
      expect.objectContaining({ connId: "c1", log: expect.objectContaining({ name: "web", dir: "", plain: true, timestamps: true }) }),
    ]);
    expect(tab.panes[0].logging).toBe(true);
    expect(screen.getByTitle("Recording to /home/u/logs/web_s-c1.log")).toBeTruthy();

    vi.useFakeTimers();
    handleSshClosed({ connId: "c1", reason: "timeout" });
    await advance(2000);
    expect(ipc.argsOf("ssh_open_shell").map((a) => [a.connId, !!a.log])).toEqual([
      ["c1", true],
      ["c2", true],
    ]);
    expect(screen.getByTitle("Recording to /home/u/logs/web_s-c2.log")).toBeTruthy();
  });

  it("a log that already ended when the shell opened leaves no false recording badge", async () => {
    const { tab } = await mountProfileSsh(() => null);
    expect(tab.panes[0].logging).toBe(false);
    expect(screen.queryByText("Rec")).toBeNull();
  });

  it("Telnet profile: telnet_open gets the log request", async () => {
    const ipc = mockApi({ telnet_open: () => "tn1", session_log_path: () => "/l/sw.log" });
    const sw = profile({ id: "t1", name: "sw", protocol: "telnet", port: 23 });
    app.profiles = [sw];
    void openProfile(sw);
    const tab = app.tabs.at(-1)!;
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    expect(ipc.argsOf("telnet_open")).toEqual([
      expect.objectContaining({ host: "web.example", port: 23, log: expect.objectContaining({ name: "sw" }) }),
    ]);
    expect(tab.panes[0].logging).toBe(true);
  });

  it("Telnet pane in a local tab: telnet_open gets the pane's host, port and log request", async () => {
    const ipc = mockApi({ telnet_open: () => "tn2", session_log_path: () => "/l/sw.log" });
    const sw = profile({ id: "t1", name: "sw", protocol: "telnet", host: "192.0.2.23", port: 2323 });
    app.profiles = [sw];
    openLocal(null);
    const tab = app.tabs.at(-1)!;
    await launchInNewPane(tab, { kind: "telnet", profile: sw });
    render(TerminalPane, { tab, pane: tab.panes[1] });
    await flush();
    expect(ipc.argsOf("telnet_open")).toEqual([
      expect.objectContaining({ host: "192.0.2.23", port: 2323, log: expect.objectContaining({ name: "sw" }) }),
    ]);
    expect(ipc.argsOf("local_open")).toEqual([]);
  });

  it("local shells and serial ports never send a log request", async () => {
    app.profiles = [profile()];
    const ipc = mockApi({ local_open: () => "l1", serial_open: () => "ser1" });
    openLocal(null);
    render(TerminalPane, { tab: app.tabs.at(-1)!, pane: app.tabs.at(-1)!.panes[0] });
    openSerial("/dev/ttyUSB0", 9600);
    render(TerminalPane, { tab: app.tabs.at(-1)!, pane: app.tabs.at(-1)!.panes[0] });
    await flush();
    expect(ipc.argsOf("local_open")[0]).not.toHaveProperty("log");
    expect(ipc.argsOf("serial_open")[0]).not.toHaveProperty("log");
    expect(ipc.called("session_log_path")).toBe(false);
    expect(app.tabs.flatMap((t) => t.panes.map((p) => p.logging))).toEqual([false, false]);
  });
});

describe("TerminalPane — header, recording and multi-exec", () => {
  it("no header with a single pane; in multi-exec the 'Multi' checkbox toggles joining", async () => {
    const { pane } = await mountLocal();
    expect(screen.queryByRole("button", { name: "Close pane" })).toBeNull();

    setMultiExec(true);
    await flush();
    const box = screen.getByRole("checkbox", { name: "Multi" }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    await fireEvent.click(box);
    expect(pane.joined).toBe(false);
  });

  it("a blue-tagged pane shows a visible blue stripe", async () => {
    const { tab, container } = await mountLocal();
    tab.color = "blue";
    await flush();
    const stripe = container.querySelector("[data-pane-color='blue'] > span[aria-hidden='true']");
    expect(stripe?.classList.contains("bg-blue-500")).toBe(true);
  });

  it("the recording badge shows; the stop button in the header calls session_log_stop", async () => {
    const { ipc, pane } = await mountLocal();
    pane.logging = true;
    await flush();
    expect(screen.getByText("Rec")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Stop session recording" }));
    await flush();
    expect(ipc.argsOf("session_log_stop")).toEqual([{ termId: "t1" }]);
    expect(screen.queryByText("Rec")).toBeNull();
  });

  it("a session-log-error event stops only this terminal's current recording and reports the error", async () => {
    const { pane } = await mountLocal();
    Object.assign(pane, { logging: true, logId: 2 });
    await emit("session-log-error", { termId: "other", logId: 2, message: "x" });
    await flush();
    expect(pane.logging).toBe(true);

    // A replaced log's late error: reported, but the new recording goes on
    await emit("session-log-error", { termId: "t1", logId: 1, message: "Old disk full" });
    await flush();
    expect(pane.logging).toBe(true);
    expect(toasts.map((t) => [t.kind, t.message])).toContainEqual(["error", "Old disk full"]);

    await emit("session-log-error", { termId: "t1", logId: 2, message: "Disk full" });
    await flush();
    expect(pane.logging).toBe(false);
    expect(screen.queryByText("Rec")).toBeNull();
    expect(toasts.map((t) => [t.kind, t.message])).toContainEqual(["error", "Disk full"]);
  });

  it("accessibility: header, search bar and ended state are named", async () => {
    const { pane, term, container } = await mountLocal();
    setMultiExec(true);
    pane.logging = true;
    await openSearchBar(term);
    handleTermExit({ termId: "t1", code: 1, reason: null });
    await flush();
    expect(screen.getByRole("button", { name: "Restart" })).toBeTruthy();
    expectAccessibleNames(container);
  });
});

describe("TerminalPane — clipboard", () => {
  let clipboard: { writeText: ReturnType<typeof vi.fn>; readText: ReturnType<typeof vi.fn> };
  beforeEach(() => {
    clipboard = { writeText: vi.fn(() => Promise.resolve()), readText: vi.fn(() => Promise.resolve("")) };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
  });
  const errorToasts = () => toasts.filter((t) => t.kind === "error").map((t) => t.message);

  it("Ctrl+Shift+C copies the selection; without a selection the clipboard is untouched", async () => {
    const { term } = await mountLocal();
    expect(term.pressCtrlShift("KeyC")).toBe(false);
    expect(term.lastKey!.defaultPrevented).toBe(true);
    expect(clipboard.writeText).not.toHaveBeenCalled();

    term.selection = "selected text";
    term.pressCtrlShift("KeyC");
    expect(clipboard.writeText).toHaveBeenCalledWith("selected text");
  });

  describe("clipboard history", () => {
    beforeEach(() => {
      clipboardLocked();
      app.vault = "unlocked";
    });
    afterEach(() => {
      clipboardLocked();
      app.vault = "loading";
    });
    const recorded = (ipc: { argsOf: (cmd: string) => Record<string, unknown>[] }) =>
      ipc.argsOf("clipboard_add").flatMap((x) => x.entries as { text: string; source: string; target?: string }[]);

    it("a copy is recorded with the pane's target", async () => {
      const { ipc, term } = await mountLocal({ clipboard_add: () => [] });
      term.selection = "tail -f /var/log/syslog";
      term.pressCtrlShift("KeyC");
      await flush();
      await flushClipboard();
      expect(recorded(ipc)).toMatchObject([{ text: "tail -f /var/log/syslog", source: "terminal", target: expect.any(String) }]);
    });

    it("a paste is recorded, but not at a password prompt", async () => {
      settings.confirmMultilinePaste = false;
      const { ipc, term } = await mountLocal({ clipboard_add: () => [], clipboard_concealed: () => false });
      term.lines = [{ text: "[sudo] password for alice: " }];
      clipboard.readText.mockResolvedValue("correct horse battery");
      term.pressCtrlShift("KeyV");
      await flush();
      expect(ipc.argsOf("term_write")).toHaveLength(1);
      term.lines = [{ text: "alice@host:~$ " }];
      clipboard.readText.mockResolvedValue("make build");
      term.pressCtrlShift("KeyV");
      await flush();
      await flushClipboard();
      expect(ipc.argsOf("clipboard_concealed")).toHaveLength(1);
      expect(recorded(ipc)).toMatchObject([{ text: "make build", source: "paste" }]);
      // The concealed check runs only after the text was sent to the terminal
      const cmds = ipc.calls.map((c) => c.cmd).filter((c) => c === "term_write" || c === "clipboard_concealed");
      expect(cmds).toEqual(["term_write", "term_write", "clipboard_concealed"]);
    });

    it("with clipboard history off a paste asks nothing of the backend", async () => {
      settings.confirmMultilinePaste = false;
      settings.clipboardHistory = false;
      try {
        const { ipc, term } = await mountLocal({ clipboard_concealed: () => false });
        clipboard.readText.mockResolvedValue("make build");
        term.pressCtrlShift("KeyV");
        await flush();
        expect(ipc.argsOf("term_write")).toHaveLength(1);
        expect(ipc.called("clipboard_concealed")).toBe(false);
      } finally {
        settings.clipboardHistory = true;
      }
    });

    it("paneActions.paste goes through the multi-line confirmation and is not recorded again", async () => {
      settings.confirmMultilinePaste = true;
      const { ipc, pane } = await mountLocal({ clipboard_add: () => [] });
      paneActions.get(pane.id)!.paste!("echo 1\necho 2\x1b[201~");
      await flush();
      expect(screen.getByRole("alertdialog").textContent).toContain("echo 1");
      expect(ipc.called("term_write")).toBe(false);
      await fireEvent.click(screen.getByRole("button", { name: "Paste" }));
      await flush();
      expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "echo 1\recho 2" }]);
      await flushClipboard();
      expect(ipc.called("clipboard_concealed")).toBe(false);
      expect(recorded(ipc)).toEqual([]);
    });
  });

  it("reports a copy error", async () => {
    clipboard.writeText.mockRejectedValue(new Error("permission denied"));
    const { term } = await mountLocal();
    term.selection = "x";
    term.pressCtrlShift("KeyC");
    await flush();
    expect(errorToasts()).toEqual(["Couldn't copy to clipboard: permission denied"]);
  });

  it("falls back to native desktop_clipboard_write when Web Clipboard writeText is denied", async () => {
    clipboard.writeText.mockRejectedValue(new DOMException("Not allowed", "NotAllowedError"));
    const { ipc, term } = await mountLocal({ desktop_clipboard_write: () => null });
    term.selection = "copied-native";
    term.pressCtrlShift("KeyC");
    await flush();
    expect(ipc.argsOf("desktop_clipboard_write")).toEqual([{ text: "copied-native" }]);
    expect(errorToasts()).toEqual([]);
  });

  describe("OSC 52", () => {
    afterEach(() => {
      settings.osc52Clipboard = "off";
      app.vault = "loading";
    });

    it("does not answer a query when focus, pane, session or vault changed while reading the clipboard", async () => {
      settings.osc52Clipboard = "readwrite";
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      let finish!: (text: string) => void;
      clipboard.readText.mockReturnValue(new Promise<string>((resolve) => { finish = resolve; }));
      const { ipc, tab, pane, term } = await mountLocal();

      // Focus moves to another pane before the clipboard permission resolves
      term.osc(52, "c;?");
      expect(clipboard.readText).toHaveBeenCalledTimes(1);
      tab.focusedPane = "other";
      finish("secret");
      await flush();
      expect(ipc.called("term_write")).toBe(false);

      // The vault locks while the prompt is open
      tab.focusedPane = pane.id;
      clipboard.readText.mockReturnValue(new Promise<string>((resolve) => { finish = resolve; }));
      term.osc(52, "c;?");
      app.vault = "locked";
      finish("secret");
      await flush();
      expect(ipc.called("term_write")).toBe(false);

      // Still the focused pane on an unlocked vault: the reply carries the selection asked for
      app.vault = "unlocked";
      clipboard.readText.mockResolvedValue("hello");
      term.osc(52, "p;?");
      await flush();
      expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: `\x1b]52;p;${btoa("hello")}\x07` }]);
    });

    it("answers through the app's own clipboard read where the web view refuses, and not at all when both fail", async () => {
      settings.osc52Clipboard = "readwrite";
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      app.vault = "unlocked";
      clipboard.readText.mockRejectedValue(new Error("NotAllowedError"));
      let native: () => unknown = () => "hello";
      const { ipc, term } = await mountLocal({ desktop_clipboard_read: () => native() });
      term.osc(52, "c;?");
      await flush();
      expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: `\x1b]52;c;${btoa("hello")}\x07` }]);
      native = () => {
        throw "no clipboard";
      };
      term.osc(52, "c;?");
      await flush();
      expect(ipc.argsOf("term_write")).toHaveLength(1);
    });

    it("answers an empty clipboard with an empty payload only for the focused readwrite pane", async () => {
      settings.osc52Clipboard = "readwrite";
      const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
      clipboard.readText.mockResolvedValue("");
      const { ipc, tab, term } = await mountLocal();

      term.osc(52, "c;?");
      await flush();
      expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "\x1b]52;c;\x07" }]);

      // Write-only mode never answers queries
      settings.osc52Clipboard = "write";
      term.osc(52, "c;?");
      await flush();
      expect(ipc.argsOf("term_write")).toHaveLength(1);

      // Neither an unfocused window nor an unfocused pane gets a reply
      settings.osc52Clipboard = "readwrite";
      focus.mockReturnValue(false);
      term.osc(52, "c;?");
      await flush();
      focus.mockReturnValue(true);
      tab.focusedPane = "other";
      term.osc(52, "c;?");
      await flush();
      expect(ipc.argsOf("term_write")).toHaveLength(1);
    });
  });

  it("a hidden tab is searched for keywords only when a rule notifies", async () => {
    const rules = settings.highlightRules.map((r) => ({ ...r }));
    const dispose = vi.fn();
    const spy = vi.spyOn(keywords, "highlightTerminal").mockReturnValue({ setRules: vi.fn(), scan: vi.fn(), dispose });
    try {
      settings.keywordHighlight = true;
      settings.highlightRules = rules.map((r) => ({ ...r, notify: false }));
      const { tab } = await mountLocal();
      expect(spy).toHaveBeenCalledTimes(1);
      app.activeId = "other";
      await flush();
      expect(dispose).toHaveBeenCalledTimes(1);
      settings.highlightRules = [{ ...rules[0], enabled: true, notify: true }];
      await flush();
      expect(spy).toHaveBeenCalledTimes(2);
      app.activeId = tab.id;
      await flush();
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      settings.highlightRules = rules;
      settings.keywordHighlight = false;
    }
  });

  it("Ctrl+Shift+V pastes the clipboard with term_write and focuses the terminal (confirmation off)", async () => {
    settings.confirmMultilinePaste = false;
    clipboard.readText.mockResolvedValue("echo 1\necho 2");
    const { ipc, term } = await mountLocal();
    const focus = term.focusCount;
    expect(term.pressCtrlShift("KeyV")).toBe(false);
    // The browser's own paste must not type it a second time
    expect(term.lastKey!.defaultPrevented).toBe(true);
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "echo 1\recho 2" }]);
    expect(term.focusCount).toBe(focus + 1);
  });

  it("sends no earlier text to a shell restarted while the clipboard is being read", async () => {
    let finish!: (text: string) => void;
    clipboard.readText.mockReturnValue(new Promise<string>((resolve) => { finish = resolve; }));
    const { ipc, term, tab, pane } = await mountLocal();
    term.pressCtrlShift("KeyV");
    restartPane(tab, pane);
    await flush();
    expect(pane.termId).toBe("t2");
    finish("echo old");
    await flush();
    expect(ipc.called("term_write")).toBe(false);
  });

  it("closes the earlier paste confirmation when the shell is restarted", async () => {
    const { ipc, tab, pane } = await mountLocal();
    paneActions.get(pane.id)!.paste!("echo 1\necho 2");
    await flush();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    restartPane(tab, pane);
    await flush();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(ipc.called("term_write")).toBe(false);
  });

  it("with multi-line paste confirmation on, shows a confirmation bar; Paste or Cancel work", async () => {
    settings.confirmMultilinePaste = true;
    clipboard.readText.mockResolvedValue("echo 1\necho 2");
    const { ipc, term } = await mountLocal();
    term.pressCtrlShift("KeyV");
    await flush();
    expect(ipc.called("term_write")).toBe(false);
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("2");
    expect(dialog.textContent).toContain("echo 1");

    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await flush();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(ipc.called("term_write")).toBe(false);

    term.pressCtrlShift("KeyV");
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Paste" }));
    await flush();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "echo 1\recho 2" }]);
  });

  it("if the program enabled bracketed paste, multi-line text is pasted without confirmation", async () => {
    settings.confirmMultilinePaste = true;
    clipboard.readText.mockResolvedValue("echo 1\necho 2");
    const { ipc, term } = await mountLocal();
    term.modes.bracketedPasteMode = true;
    term.pressCtrlShift("KeyV");
    await flush();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "echo 1\recho 2" }]);
  });

  it("with broadcast input on, multi-line text is confirmed even if this pane has bracketed paste", async () => {
    settings.confirmMultilinePaste = true;
    clipboard.readText.mockResolvedValue("echo 1\necho 2");
    const { ipc, term, pane } = await mountLocal();
    setMultiExec(true);
    pane.joined = true;
    term.modes.bracketedPasteMode = true;
    term.pressCtrlShift("KeyV");
    await flush();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(ipc.called("term_write")).toBe(false);
  });

  it("a native paste event (Shift+Insert, middle click) also goes through multi-line confirmation; a single line is left to xterm", async () => {
    settings.confirmMultilinePaste = true;
    const { ipc, container } = await mountLocal();
    const host = container.querySelector('[role="presentation"][dir="ltr"]')!;
    const pasteEvent = (text: string) => {
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "clipboardData", { value: { getData: () => text } });
      host.dispatchEvent(ev);
      return ev;
    };
    expect(pasteEvent("ls").defaultPrevented).toBe(false);
    expect(pasteEvent("rm a\nrm b").defaultPrevented).toBe(true);
    await flush();
    expect(screen.getByRole("alertdialog").textContent).toContain("rm a");
    expect(ipc.called("term_write")).toBe(false);
  });

  it("multi-line paste can be sent without line breaks (with a note that lines are joined); the dialog counts lines without the trailing newline", async () => {
    settings.confirmMultilinePaste = true;
    clipboard.readText.mockResolvedValue("echo 1\necho 2\n");
    const { ipc, term } = await mountLocal();
    term.pressCtrlShift("KeyV");
    await flush();
    expect(screen.getByRole("alertdialog", { name: "Paste 2 lines?" })).toBeTruthy();
    expect(document.querySelector("[data-paste-join-note]")?.textContent).toContain("joined");
    await fireEvent.click(screen.getByRole("button", { name: "Paste without line breaks" }));
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "echo 1 echo 2" }]);
  });

  it("a second paste does not replace the text the open question is about; an ended pane says so", async () => {
    settings.confirmMultilinePaste = true;
    clipboard.readText.mockResolvedValue("first 1\nfirst 2");
    const { ipc, term, pane } = await mountLocal();
    term.pressCtrlShift("KeyV");
    await flush();
    paneActions.get(pane.id)!.paste!("second 1\nsecond 2");
    await flush();
    expect(screen.getByRole("alertdialog").textContent).toContain("first 1");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
    pane.termId = null;
    await fireEvent.click(screen.getByRole("button", { name: "Paste" }));
    await flush();
    expect(ipc.called("term_write")).toBe(false);
    expect(toasts.at(-1)?.message).toBe("Open a terminal first");
  });

  it.each(["echo 1\recho 2\r", "echo 1\r\necho 2\r", "echo 1\recho 2\n"])(
    "CR ve karma satır sonlarını onay isterken sayar ve tek satırda temizler (%j)",
    async (text) => {
      clipboard.readText.mockResolvedValue(text);
      const { ipc, term } = await mountLocal();
      term.pressCtrlShift("KeyV");
      await flush();
      expect(ipc.called("term_write")).toBe(false);
      expect(screen.getByRole("alertdialog", { name: "Paste 2 lines?" })).toBeTruthy();
      await fireEvent.click(screen.getByRole("button", { name: "Paste without line breaks" }));
      await flush();
      expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "echo 1 echo 2" }]);
    },
  );

  it("while broadcasting, a single-line sudo / rm -rf paste asks first; other lines and non-broadcast panes don't", async () => {
    settings.confirmMultilinePaste = false;
    const { ipc, term, pane } = await mountLocal();
    clipboard.readText.mockResolvedValue("sudo reboot");
    term.pressCtrlShift("KeyV");
    await flush();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(ipc.argsOf("term_write")).toHaveLength(1);

    setMultiExec(true);
    pane.joined = true;
    for (const risky of ["sudo reboot", "cd /tmp && rm -rf build", "rm -fr x"]) {
      clipboard.readText.mockResolvedValue(risky);
      term.pressCtrlShift("KeyV");
      await flush();
      const dialog = screen.getByRole("alertdialog", { name: "Paste a risky command?" });
      expect(dialog.querySelector("[data-paste-danger]")?.textContent).toContain("Multi-exec is on");
      expect(screen.queryByRole("button", { name: "Paste without line breaks" })).toBeNull();
      await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await flush();
    }
    expect(ipc.argsOf("term_write")).toHaveLength(1);
    app.multiExec = false;
    app.tabs[0].color = "red";
    clipboard.readText.mockResolvedValue("sudo reboot");
    term.pressCtrlShift("KeyV");
    await flush();
    expect(document.querySelector("[data-paste-danger]")?.textContent).toBe("This is a production session (red): the commands run on it.");
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    app.tabs[0].color = null;
    setMultiExec(true);
    clipboard.readText.mockResolvedValue("ls -rf; echo sudoers");
    term.pressCtrlShift("KeyV");
    await flush();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(ipc.argsOf("term_write")).toHaveLength(2);
  });

  it("OSC title stays a tooltip by default; when allowed it names the tab and the pane header; panes can be renamed", async () => {
    const { tab, pane, term } = await mountLocal();
    const before = tab.title;
    term.setTitle("htop");
    await flush();
    expect(tab.title).toBe(before);
    expect(pane.termTitle).toBe("htop");
    settings.programTabTitle = true;
    term.setTitle("htop");
    await flush();
    expect(tab.title).toBe("htop");
    splitPane(tab);
    await flush();
    expect(screen.getByText("htop #1")).toBeTruthy();
    await fireEvent.click(screen.getAllByRole("button", { name: "Rename pane" })[0]);
    await flush();
    const input = screen.getByRole("textbox", { name: "Rename pane" });
    await fireEvent.input(input, { target: { value: "monitor" } });
    await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    await fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    expect(screen.getByRole("textbox", { name: "Rename pane" })).toBeTruthy();
    await fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(pane.name).toBe("monitor");
    expect(screen.getByText("monitor")).toBeTruthy();
    // Clicking elsewhere saves without taking the focus from what was clicked
    await fireEvent.dblClick(screen.getByText("monitor"));
    await flush();
    const focused = term.focusCount;
    await fireEvent.blur(screen.getByRole("textbox", { name: "Rename pane" }));
    await flush();
    expect(term.focusCount).toBe(focused);
    // Escape keeps the old name
    await fireEvent.dblClick(screen.getByText("monitor"));
    await flush();
    const again = screen.getByRole("textbox", { name: "Rename pane" });
    await fireEvent.input(again, { target: { value: "other" } });
    await fireEvent.keyDown(again, { key: "Escape" });
    await flush();
    expect(pane.name).toBe("monitor");
  });

  it("a resize shows the columns × rows badge for a moment", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
    const { term, container } = await mountLocal();
    vi.useFakeTimers();
    try {
      term.resize(120, 40);
      await vi.advanceTimersByTimeAsync(0);
      expect(container.querySelector("[data-size-badge]")?.textContent?.trim()).toBe("120×40");
      expect(container.querySelector("[data-size-badge]")?.getAttribute("dir")).toBe("ltr");
      await vi.advanceTimersByTimeAsync(1100);
      expect(container.querySelector("[data-size-badge]")).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("bracketed paste markers are stripped from every paste path so pasted text cannot end the paste early", async () => {
    settings.confirmMultilinePaste = true;
    const evil = "a\x1b[201~b\x1b[20\x1b[201~1~c";
    clipboard.readText.mockResolvedValue(evil);
    const { ipc, term, container } = await mountLocal();
    term.pressCtrlShift("KeyV");
    await flush();
    const host = container.querySelector('[role="presentation"][dir="ltr"]')!;
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { getData: () => evil } });
    host.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    clipboard.readText.mockResolvedValue("x\n\x1b[200~y");
    term.pressCtrlShift("KeyV");
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Paste" }));
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([
      { termId: "t1", data: "abc" },
      { termId: "t1", data: "abc" },
      { termId: "t1", data: "x\ry" },
    ]);
  });

  it("OSC 9;4 sets the pane's progress; other OSC 9 text and OSC 777 go to program notifications", async () => {
    const notify = await import("../lib/notify");
    const spy = vi.spyOn(notify, "notifyOsc").mockImplementation(() => {});
    const { term, pane, tab } = await mountLocal();
    term.osc(9, "4;1;40");
    expect(pane.progress).toEqual({ state: 1, value: 40 });
    term.osc(9, "4;0");
    expect(pane.progress).toBeNull();
    term.osc(9, "Build done");
    term.osc(777, "notify;Agent;needs input; now");
    term.osc(777, "other;x");
    expect(spy.mock.calls).toEqual([
      [tab.id, tab.title, "", "Build done", pane.id],
      [tab.id, tab.title, "Agent", "needs input; now", pane.id],
    ]);
  });

  it("OSC 133 does not add the next prompt to output without a final newline", async () => {
    const { container, term } = await mountLocal();
    term.lines.push({ text: "" });
    term.osc(133, "C");
    term.lines.at(-1)!.text = "son";
    term.osc(133, "D;0");
    term.lines.at(-1)!.text += "$ ";
    await fireEvent.contextMenu(container.querySelector('[role="presentation"]')!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy last command output" }));
    expect(clipboard.writeText).toHaveBeenCalledWith("son");
  });

  it("OSC 133 keeps the unfinished last line of multi-line output", async () => {
    const { container, term } = await mountLocal();
    term.lines.push({ text: "" });
    term.osc(133, "C");
    term.lines.at(-1)!.text = "ilk";
    term.lines.push({ text: "son" });
    term.osc(133, "D;0");
    term.lines.at(-1)!.text += "$ ";
    await fireEvent.contextMenu(container.querySelector('[role="presentation"]')!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy last command output" }));
    expect(clipboard.writeText).toHaveBeenCalledWith("ilk\nson");
  });

  it("OSC 133 marks: jump between prompts, copy the last output, mark failed commands", async () => {
    const { container, term, pane } = await mountLocal();
    const host = container.querySelector('[role="presentation"]')!;
    const labels = () => screen.queryAllByRole("menuitem").map((b) => b.textContent?.trim());
    // Without marks the menu has no command items and the shortcut keys stay the program's
    await fireEvent.contextMenu(host);
    expect(labels()).not.toContain("Copy last command output");
    await fireEvent.keyDown(document.body, { key: "Escape" });
    expect(paneActions.get(pane.id)?.jumpCommand(-1)).toBe(false);

    // The cursor is on the last line; Enter moves it to a new line before the shell sends C
    const line = (text: string) => term.lines.push({ text });
    line("$ ls");
    term.osc(133, "A");
    line("a.txt");
    term.osc(133, "C");
    line("b.txt");
    line("$ false");
    term.osc(133, "D;0");
    term.osc(133, "A");
    line("$ ");
    term.osc(133, "C");
    term.osc(133, "D;1");
    term.osc(133, "A");
    // The failed command's prompt line gets the gutter mark; a successful one does not
    expect(term.decorations.map((d) => d.marker.line)).toEqual([3]);
    expect(term.markers.map((m) => m.line)).toEqual([0, 1, 3, 3, 4, 4, 4]);
    expect(term.decorations[0].elements[0].classList.contains("cmd-failed")).toBe(true);

    term.viewportY = 4;
    expect(paneActions.get(pane.id)?.jumpCommand(-1)).toBe(true);
    expect(term.viewportY).toBe(3);
    expect(paneActions.get(pane.id)?.jumpCommand(-1)).toBe(true);
    expect(term.viewportY).toBe(0);
    expect(paneActions.get(pane.id)?.jumpCommand(1)).toBe(true);
    expect(term.viewportY).toBe(3);

    await fireEvent.contextMenu(host);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy last command output" }));
    // The last finished command with output is "ls" (the failed one printed nothing between C and D)
    expect(clipboard.writeText).toHaveBeenCalledWith("a.txt\nb.txt");

    // A full-screen program's sequences leave the marks alone
    term.bufferType = "alternate";
    term.osc(133, "A");
    expect(term.markers).toHaveLength(7);
  });

  it("keeps the output marks of the last commands only, and the prompts of 500", async () => {
    const { container, term, pane } = await mountLocal();
    for (let i = 0; i < 600; i++) {
      term.lines.push({ text: `$ cmd ${i}` });
      term.osc(133, "A");
      term.lines.push({ text: `out ${i}` });
      term.osc(133, "C");
      term.lines.push({ text: "" });
      term.osc(133, "D;0");
    }
    expect(term.markers.filter((m) => !m.isDisposed)).toHaveLength(500 + 2 * 50);
    expect(paneActions.get(pane.id)?.jumpCommand(-1)).toBe(true);
    await fireEvent.contextMenu(container.querySelector('[role="presentation"]')!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy last command output" }));
    expect(clipboard.writeText).toHaveBeenCalledWith("out 599");
  });

  it("a pane restored where Claude Code ran offers to resume it; the command runs only on that choice", async () => {
    const { ipc, container, pane, term } = await mountLocal();
    const host = container.querySelector('[role="presentation"]')!;
    const offered = async () => {
      await fireEvent.contextMenu(host);
      const item = screen.queryByRole("menuitem", { name: "Resume Claude Code" });
      if (!item) await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      return item;
    };
    expect(await offered()).toBeNull();
    pane.resumeAgent = "claude-code";
    // Not while a program reports its status in the pane: the line would go to it
    pane.agent = { app: "claude-code", state: "idle", since: 0, source: "osc7501" };
    expect(await offered()).toBeNull();
    pane.agent = null;
    expect(ipc.argsOf("term_write")).toEqual([]);
    await fireEvent.click((await offered())!);
    await flush();
    // Waits until the shell reports prompt readiness (OSC 133;A) before sending
    expect(ipc.argsOf("term_write")).toEqual([]);
    term.osc(133, "A");
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "claude --continue\r" }]);
    expect(pane.resumeAgent).toBeNull();
    expect(await offered()).toBeNull();
  });

  it("right-click opens the menu; Copy appears with a selection; items work", async () => {
    clipboard.readText.mockResolvedValue("pwd");
    const { ipc, container, term } = await mountLocal();
    const host = container.querySelector('[role="presentation"]')!;
    expect(await fireEvent.contextMenu(host)).toBe(false);
    const labels = () => screen.queryAllByRole("menuitem").map((b) => b.textContent?.replace(/\s+/g, " ").trim());
    expect(labels()).toEqual(["Paste Ctrl+Shift+V", "Select all", "Find… Ctrl+Shift+F", "Open link or path Ctrl+Shift+S", "Clear", "Reset terminal", "Split side by side Ctrl+Shift+D", "Split top and bottom Ctrl+Shift+O", "Open in this pane…"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Paste" }));
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "pwd" }]);
    expect(screen.queryByRole("menu")).toBeNull();

    term.selection = "selected";
    await fireEvent.contextMenu(host);
    expect(labels()[0]).toBe("Copy Ctrl+Shift+C");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy" }));
    expect(clipboard.writeText).toHaveBeenCalledWith("selected");

    await fireEvent.contextMenu(host);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Split side by side" }));
    await flush();
    expect(app.tabs[0].panes).toHaveLength(2);
  });

  it("Shift+F10 opens the menu from the keyboard, Esc closes it", async () => {
    const { term } = await mountLocal();
    const ev = new KeyboardEvent("keydown", { key: "F10", shiftKey: true, cancelable: true });
    expect(term.key(ev)).toBe(false);
    await flush();
    const menu = screen.getByRole("menu");
    await fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("with right-click paste on, right-click pastes from the clipboard; an empty clipboard writes nothing", async () => {
    settings.rightClickPaste = true;
    clipboard.readText.mockResolvedValue("ls");
    const { ipc, container } = await mountLocal();
    const host = container.querySelector('[role="presentation"]')!;
    expect(await fireEvent.contextMenu(host)).toBe(false);
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "ls" }]);

    clipboard.readText.mockResolvedValue("");
    await fireEvent.contextMenu(host);
    await flush();
    expect(ipc.argsOf("term_write")).toHaveLength(1);
    expect(screen.queryByRole("menu")).toBeNull();

    // Shift+right-click opens the menu even with rightClickPaste on
    await fireEvent.contextMenu(host, { shiftKey: true });
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("in a mouse-tracking program right-click goes to the program; Shift+right-click opens the menu", async () => {
    settings.rightClickPaste = true;
    clipboard.readText.mockResolvedValue("ls");
    const { ipc, term, container } = await mountLocal();
    const host = container.querySelector('[role="presentation"]')!;
    term.modes.mouseTrackingMode = "vt200";
    expect(await fireEvent.contextMenu(host)).toBe(false);
    await flush();
    expect(ipc.called("term_write")).toBe(false);
    expect(screen.queryByRole("menu")).toBeNull();

    await fireEvent.contextMenu(host, { shiftKey: true });
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("reports a clipboard read error", async () => {
    clipboard.readText.mockRejectedValue("access denied");
    const { ipc, term } = await mountLocal();
    term.pressCtrlShift("KeyV");
    await flush();
    expect(ipc.called("term_write")).toBe(false);
    expect(errorToasts()).toEqual(["Couldn't read from clipboard: access denied"]);
  });

  it("falls back to native desktop_clipboard_read when Web Clipboard readText is denied", async () => {
    clipboard.readText.mockRejectedValue(
      new DOMException("The request is not allowed by the user agent or the platform in the current context", "NotAllowedError"),
    );
    const { ipc, term } = await mountLocal({ desktop_clipboard_read: () => "echo native-paste" });
    term.pressCtrlShift("KeyV");
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "echo native-paste" }]);
    expect(errorToasts()).toEqual([]);
  });

  it("with copy on select on, the selection is copied; with it off it is not", async () => {
    const { term } = await mountLocal();
    vi.useFakeTimers();
    term.select("closed");
    await advance(150);
    expect(clipboard.writeText).not.toHaveBeenCalled();

    settings.copyOnSelect = true;
    term.select("enabled");
    // Copied once the selection has settled for 120 ms
    await advance(119);
    expect(clipboard.writeText).not.toHaveBeenCalled();
    await advance(1);
    expect(clipboard.writeText).toHaveBeenCalledWith("enabled");
    // Clearing the selection does not copy empty text
    term.select("");
    await advance(150);
    expect(clipboard.writeText).toHaveBeenCalledTimes(1);
  });

  const ctrl = (code: string) => new KeyboardEvent("keydown", { code, key: code.slice(3).toLowerCase(), ctrlKey: true, cancelable: true });

  it("on macOS both ⌘C and the ⌘⇧C of the shortcut list copy the selection", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const { term } = await mountLocal();
      for (const shiftKey of [false, true]) {
        term.selection = "metin";
        expect(term.key(new KeyboardEvent("keydown", { code: "KeyC", metaKey: true, shiftKey }))).toBe(false);
      }
      expect(clipboard.writeText).toHaveBeenCalledTimes(2);
    } finally {
      platform.mockRestore();
    }
  });

  it("macOS uses the chosen Option side as Meta", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const before = { macOptionIsMeta: settings.macOptionIsMeta, macOptionSide: settings.macOptionSide };
    try {
      settings.macOptionIsMeta = true;
      settings.macOptionSide = "right";
      const { term } = await mountLocal();
      for (const code of ["AltLeft", "AltRight"]) {
        term.key(new KeyboardEvent("keydown", { code, altKey: true }));
        term.key(new KeyboardEvent("keydown", { code: "KeyB", altKey: true }));
        expect(term.options.macOptionIsMeta).toBe(code === "AltRight");
        term.key(new KeyboardEvent("keyup", { code }));
        expect(term.options.macOptionIsMeta).toBe(false);
      }
    } finally {
      platform.mockRestore();
      Object.assign(settings, before);
    }
  });

  it("Windows style: Ctrl+C copies and clears a selection, otherwise ^C goes to the shell; Ctrl+V pastes", async () => {
    settings.ctrlCopyPaste = true;
    clipboard.readText.mockResolvedValue("ls");
    const { ipc, term } = await mountLocal();
    expect(term.key(ctrl("KeyC"))).toBe(true); // no selection: xterm sends ^C
    term.selection = "selected";
    const ev = ctrl("KeyC");
    expect(term.key(ev)).toBe(false);
    expect(ev.defaultPrevented).toBe(true);
    expect(clipboard.writeText).toHaveBeenCalledWith("selected");
    expect(term.hasSelection()).toBe(false);

    expect(term.key(ctrl("KeyV"))).toBe(false);
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "ls" }]);
  });

  it("with Windows-style copy off, Ctrl+C / Ctrl+V are left to xterm", async () => {
    const { term } = await mountLocal();
    term.selection = "selected";
    expect(term.key(ctrl("KeyC"))).toBe(true);
    expect(term.key(ctrl("KeyV"))).toBe(true);
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(clipboard.readText).not.toHaveBeenCalled();
  });

  it("on Linux middle click is left to the native paste event (no double paste)", async () => {
    clipboard.readText.mockResolvedValue("pwd");
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
    const { container } = await mountLocal();
    const host = container.querySelector('[role="presentation"]')!;
    await fireEvent(host, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    await flush();
    expect(clipboard.readText).not.toHaveBeenCalled();
  });

  it("middle click pastes from the clipboard (Windows); not in a mouse-tracking program", async () => {
    clipboard.readText.mockResolvedValue("pwd");
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    const { ipc, term, container } = await mountLocal();
    const host = container.querySelector('[role="presentation"]')!;
    await fireEvent(host, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "pwd" }]);

    term.modes.mouseTrackingMode = "vt200";
    await fireEvent(host, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    await flush();
    expect(ipc.argsOf("term_write")).toHaveLength(1);
  });
});

describe("TerminalPane — font size and pane actions", () => {
  it("Ctrl+wheel changes the font size and blocks page zoom; a plain wheel is untouched", async () => {
    const { container, term } = await mountLocal();
    const host = container.querySelector('[role="presentation"]')!;
    const wheel = (deltaY: number, ctrlKey: boolean) => {
      const ev = new WheelEvent("wheel", { deltaY, ctrlKey, bubbles: true, cancelable: true });
      host.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    const base = settings.fontSize;
    expect(wheel(-100, true)).toBe(true);
    expect(termFontSize()).toBe(base + 1);
    wheel(100, true);
    wheel(100, true);
    expect(termFontSize()).toBe(base - 1);
    expect(wheel(100, false)).toBe(false);
    expect(termFontSize()).toBe(base - 1);
    // Zoom is a session offset: the saved size stays
    expect(settings.fontSize).toBe(base);
    await flush();
    expect(term.options.fontSize).toBe(base - 1);
    zoomFont(0);
    await flush();
    expect(term.options.fontSize).toBe(base);
  });

  it("on macOS Cmd+wheel zooms the terminal font size; on non-macOS Meta+wheel is ignored", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      const { container } = await mountLocal();
      const host = container.querySelector('[role="presentation"]')!;
      const base = settings.fontSize;
      const metaWheel = (deltaY: number) => {
        const ev = new WheelEvent("wheel", { deltaY, metaKey: true, bubbles: true, cancelable: true });
        host.dispatchEvent(ev);
        return ev.defaultPrevented;
      };
      expect(metaWheel(-100)).toBe(true);
      expect(termFontSize()).toBe(base + 1);
      expect(metaWheel(100)).toBe(true);
      expect(termFontSize()).toBe(base);

      platform.mockReturnValue("Linux x86_64");
      const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
      try {
        expect(metaWheel(-100)).toBe(false);
        expect(termFontSize()).toBe(base);
      } finally {
        ua.mockRestore();
      }
      zoomFont(0);
    } finally {
      platform.mockRestore();
    }
  });

  it("clear/reset actions are registered for the command palette and removed on unmount", async () => {
    const { pane, term, unmount } = await mountLocal();
    paneActions.get(pane.id)!.clear();
    paneActions.get(pane.id)!.reset();
    expect([term.clearCount, term.resetCount]).toEqual([1, 1]);
    unmount();
    expect(paneActions.has(pane.id)).toBe(false);
  });

  it("Open in this pane asks before it replaces a running shell", async () => {
    settings.confirmCloseTab = true;
    const { ipc, pane, container } = await mountLocal();
    await fireEvent.contextMenu(container.querySelector('[role="presentation"]')!);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Open in this pane…" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Local terminal" }));
    await flush();
    expect(prompt.current?.type).toBe("confirm");
    answer(prompt.current!, false);
    await flush();
    expect(pane.termId).toBe("t1");
    expect(ipc.argsOf("local_open")).toHaveLength(1);
  });

  it("closing a pane: with the setting on, a live pane asks for confirmation and stays open if declined", async () => {
    settings.confirmCloseTab = true;
    const { tab } = await mountLocal();
    splitPane(tab);
    await flush();
    await fireEvent.click(screen.getAllByRole("button", { name: "Close pane" })[0]);
    await flush();
    expect(prompt.current?.type).toBe("confirm");
    answer(prompt.current!, false);
    await flush();
    expect(tab.panes).toHaveLength(2);

    await fireEvent.click(screen.getAllByRole("button", { name: "Close pane" })[0]);
    await flush();
    answer(prompt.current!, true);
    await flush();
    expect(tab.panes).toHaveLength(1);
  });
});

describe("TerminalPane — agent status (OSC 7501)", () => {
  it("done stays on screen until the user types or pastes into the pane; terminal replies do not end it", async () => {
    const { pane, term } = await mountLocal();
    term.osc(7501, "state=done:app=claude-code");
    expect(term.osc(7501, "?")).toBe(true); // the query reply is sent by the app
    term.reply("\x1b[?1;2c"); // DA1 reply
    term.reply("\x1b[I"); // focus report
    await flush();
    expect(pane.agent?.state).toBe("done");
    term.type("y");
    expect(pane.agent).toMatchObject({ state: "idle", app: "claude-code" });
    term.osc(7501, "state=error:app=claude-code");
    term.paste("retry");
    expect(pane.agent?.state).toBe("idle");
  });

  it("mouse reports and wheel scrolling still reach the shell but do not answer a finished agent; keys do", async () => {
    const { term, pane, ipc } = await mountLocal();
    term.osc(7501, "state=done:app=claude");
    const mouse = ["\x1b[<0;10;5M", "\x1b[<0;10;5m\x1b[<64;3;2M", "\x1b[M !!", "\x1b[32;10;5M"];
    for (const report of mouse) term.type(report);
    term.wheel(-120);
    term.wheel(120);
    await flush();
    expect(pane.agent?.state).toBe("done");
    expect(received(ipc, "t1")).toBe([...mouse, "\x1b[A", "\x1b[B"].join(""));
    // The same cursor key typed on the keyboard counts
    term.type("\x1b[A");
    expect(pane.agent).toMatchObject({ state: "idle", app: "claude" });
  });

  it("applies reports, writes the pane only on a change and ignores malformed ones", async () => {
    const notify = await import("../lib/notify");
    const spy = vi.spyOn(notify, "notifyAgent").mockImplementation(() => {});
    const { term, pane, tab } = await mountLocal();
    expect(term.osc(7501, "state=working:app=codex")).toBe(true);
    expect(pane.agent).toMatchObject({ app: "codex", state: "working", source: "osc7501" });
    const first = pane.agent;
    term.osc(7501, "state=working:app=codex");
    term.osc(7501, "state=sleeping:app=codex");
    expect(pane.agent).toBe(first);
    term.osc(7501, "state=blocked:app=codex:kind=permission");
    term.osc(7501, "state=blocked:app=codex:kind=permission");
    expect(pane.agent).toMatchObject({ state: "blocked", kind: "permission" });
    expect(spy.mock.calls).toEqual([[tab, pane, "working"], [tab, pane, "blocked"]]);
    term.osc(7501, "state=clear");
    expect(pane.agent).toBeNull();
  });

  it("a new prompt or the process exit ends the program (its status goes); an unseen done/error stays until input", async () => {
    const { term, pane } = await mountLocal();
    term.osc(7501, "state=blocked:app=claude:kind=question");
    term.osc(133, "A");
    expect(pane.agent).toBeNull();
    // Exited while "Ready" without clearing
    term.osc(7501, "state=idle:app=claude");
    term.osc(133, "A");
    expect(pane.agent).toBeNull();
    term.osc(7501, "state=done:app=claude");
    term.osc(133, "A");
    expect(pane.agent?.state).toBe("done");
    term.type("ls\r");
    term.osc(133, "A");
    expect(pane.agent).toBeNull();
    term.osc(7501, "state=working:app=claude");
    handleTermExit({ termId: "t1", code: 0, reason: null });
    expect(pane.agent).toBeNull();
  });

  it("is read in SSH panes too", async () => {
    const { tab, term } = await mountSsh(() => undefined);
    term.osc(7501, "state=blocked:app=claude");
    expect(tab.panes[0].agent?.state).toBe("blocked");
  });

  it("a shell command of 10 s or more ends as done/error unless a program reports its own status", async () => {
    const { term, pane } = await mountLocal();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const run = (ms: number, code: number) => {
      term.osc(133, "C");
      now.mockReturnValue(now() + ms);
      term.osc(133, `D;${code}`);
    };
    run(9_999, 0);
    expect(pane.agent).toBeUndefined();
    run(10_000, 2);
    expect(pane.agent).toMatchObject({ app: null, state: "error", source: "command" });
    run(12_000, 0);
    expect(pane.agent).toMatchObject({ state: "done", source: "command" });
    term.osc(7501, "state=working:app=claude");
    run(60_000, 1);
    expect(pane.agent).toMatchObject({ state: "working", source: "osc7501" });
  });
});

describe("TerminalPane — OSC 7 folder reporting", () => {
  it("the folder reported by the SSH shell is stored on the pane (percent-decoded)", async () => {
    const { tab, term } = await mountSsh(() => undefined);
    const pane = tab.panes[0];
    expect(term.osc(7, "file://web-01/home/root/My%20Documents")).toBe(true);
    expect(pane.cwd).toBe("/home/root/My Documents");
    // The shell reports its own HOSTNAME (it cannot be expected to match the connection address): the host part is ignored
    term.osc(7, "file://other-host/var/log");
    expect(pane.cwd).toBe("/var/log");
    term.osc(7, "file:///tmp");
    expect(pane.cwd).toBe("/tmp");
  });

  it("a malformed OSC 7 is ignored but the sequence is consumed", async () => {
    const { tab, term } = await mountSsh(() => undefined);
    const pane = tab.panes[0];
    term.osc(7, "file://web-01/srv");
    for (const bad of ["", "/etc", "http://web-01/etc", "file://web-01", "file:/etc", "FILE://h/etc"]) {
      expect(term.osc(7, bad)).toBe(true);
      expect(pane.cwd).toBe("/srv");
    }
  });

  it("a local shell's OSC 7 sets its local folder (not the file panel's); another host is ssh inside the pane", async () => {
    const { pane, term } = await mountLocal();
    expect(term.osc(7, "file://devbox/home/user/My%20App")).toBe(true);
    expect(pane.cwd).toBeNull();
    expect(pane.localCwd).toBe("/home/user/My App");
    expect(pane.remoteHost ?? null).toBeNull();
    term.osc(7, "file://web-01.example.com/var/www");
    expect(pane).toMatchObject({ localCwd: "/home/user/My App", remoteHost: "web-01.example.com" });
    term.osc(7, "file://DEVBOX/home/user");
    expect(pane).toMatchObject({ localCwd: "/home/user", remoteHost: null });
    // UNC and device paths are never taken as a folder; the last one is then unsure (the shell left it)
    expect(pane.cwdState).toBe("reported");
    term.osc(7, "file:////server/share");
    term.osc(7, "file://devbox//server/share");
    expect(pane).toMatchObject({ localCwd: "/home/user", cwdState: "unsure" });
    term.osc(7, "file://devbox/C:/Users/user");
    expect(pane).toMatchObject({ localCwd: "C:/Users/user", cwdState: "reported" });
  });

  it("OSC 9;9 sets a local folder, quoted or not; UNC is ignored; it is never a notification", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    const notify = await import("../lib/notify");
    const spy = vi.spyOn(notify, "notifyOsc").mockImplementation(() => {});
    const { pane, term } = await mountLocal();
    expect(term.osc(9, '9;"C:\\Users\\user\\app"')).toBe(true);
    expect(pane.localCwd).toBe("C:\\Users\\user\\app");
    term.osc(9, "9;D:\\src");
    expect(pane.localCwd).toBe("D:\\src");
    for (const bad of ["9;\\\\server\\share", '9;"\\\\?\\C:\\x"', "9;relative", "9;"]) term.osc(9, bad);
    expect(pane.localCwd).toBe("D:\\src");
    expect(pane.cwdState).toBe("unsure");
    expect(spy).not.toHaveBeenCalled();
  });

  it("OSC 9;9 counts only from a native Windows shell: not on Linux/macOS, not from a WSL distro", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
    const { pane, term } = await mountLocal();
    term.osc(9, "9;/home/user/app");
    expect(pane.localCwd ?? null).toBeNull();
    cleanup();
    terms.length = 0;
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    const wsl = await mountLocalShell("wsl:Ubuntu");
    wsl.term.osc(9, "9;/home/user/app");
    expect(wsl.pane.localCwd ?? null).toBeNull();
  });

  it("OSC 7 from another host than this machine is ssh, even as the shell's first report", async () => {
    const { pane, term } = await mountLocal();
    term.osc(7, "file://web-01.example.com/var/www");
    expect(pane).toMatchObject({ remoteHost: "web-01.example.com" });
    expect(pane.localCwd ?? null).toBeNull();
    // This machine: its name in any case, as FQDN, localhost or empty
    for (const [host, dir] of [["DEVBOX.example.com", "/a"], ["localhost", "/b"], ["", "/c"]]) {
      term.osc(7, `file://${host}${dir}`);
      expect(pane).toMatchObject({ localCwd: dir, remoteHost: null });
    }
    // Automount folders that reach other machines are never taken
    term.osc(7, "file://devbox/net/fileserver/share");
    term.osc(7, "file://devbox/Network/Servers/nas");
    expect(pane.localCwd).toBe("/c");
  });

  it("WSL: a distro renamed in wsl.conf is its first report before a submitted line, kept on the pane", async () => {
    const { pane, term } = await mountLocalShell("wsl:Ubuntu");
    term.osc(7, "file://ubuntu-box/home/user");
    expect(pane).toMatchObject({ localCwd: "/home/user", cwdHost: "ubuntu-box" });
    term.type("ssh web-01\r");
    term.osc(7, "file://web-01/srv");
    expect(pane).toMatchObject({ localCwd: "/home/user", remoteHost: "web-01" });
    term.osc(7, "file://ubuntu-box/tmp");
    expect(pane).toMatchObject({ localCwd: "/tmp", remoteHost: null });
    // A new shell forgets it; a first report after a submitted line is ssh
    pane.cwdHost = "stale";
    restartPane(app.tabs.at(-1)!, pane);
    await flush();
    expect(pane.cwdHost).toBeNull();
    term.type("ssh web-01\r");
    term.osc(7, "file://web-01/srv");
    expect(pane).toMatchObject({ remoteHost: "web-01", cwdHost: null });
  });

  it("a shell that never reported its folder is unsure of it once a line is submitted; a report or new shell settles it", async () => {
    const { tab, pane, term } = await mountLocalShell("zsh", "/home/user/app");
    expect(pane.cwdState ?? null).toBeNull();
    term.type("cd ~/other-repo\r");
    expect(pane).toMatchObject({ localCwd: "/home/user/app", cwdState: "unsure" });
    term.osc(7, "file://devbox/home/user/other-repo");
    expect(pane).toMatchObject({ localCwd: "/home/user/other-repo", cwdState: "reported" });
    term.type("cd /tmp\r");
    expect(pane.cwdState).toBe("reported");
    restartPane(tab, pane);
    await flush();
    expect(pane.cwdState).toBeNull();
  });

  it("ssh that reported its folder and exited: the next local prompt without a report from it clears the host", async () => {
    const { pane, term } = await mountLocal();
    term.type("ssh web-01\r");
    term.osc(133, "A");
    term.osc(7, "file://web-01/srv");
    expect(pane.remoteHost).toBe("web-01");
    // The host reports at every prompt (before or after its 133;A)
    term.type("ls\r");
    term.osc(7, "file://web-01/srv");
    term.osc(133, "A");
    expect(pane.remoteHost).toBe("web-01");
    term.type("ls\r");
    term.osc(133, "A");
    term.osc(7, "file://web-01/srv");
    expect(pane.remoteHost).toBe("web-01");
    term.type("exit\r");
    term.osc(133, "A");
    expect(pane.remoteHost ?? null).toBeNull();
  });

  it("plain wsl.exe (distro unknown) ignores folder reports and never opens in a saved folder", async () => {
    const { ipc, pane, term } = await mountLocalShell("C:\\Windows\\System32\\wsl.exe", "/x/proj");
    expect(ipc.argsOf("local_open").map((a) => a.cwd)).toEqual([null]);
    term.osc(7, "file://devbox/x/proj");
    expect(pane.localCwd).toBe("/x/proj");
    expect(pane.remoteHost ?? null).toBeNull();
  });

  it("the git HEAD is refreshed once per prompt: by the folder report when there is one, else by OSC 133;A", async () => {
    const projects = await import("../lib/projects.svelte");
    const refresh = vi.spyOn(projects, "refreshHead");
    const { pane, term } = await mountLocal();
    pane.localCwd = "/home/user/app";
    term.osc(133, "A");
    expect(refresh).toHaveBeenCalledTimes(1);
    term.osc(7, "file://devbox/home/user/app");
    term.osc(133, "A");
    term.osc(7, "file://devbox/home/user/app");
    term.osc(133, "A");
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("an SSH pane ignores OSC 9;9 and keeps OSC 7 for the file panel only", async () => {
    const { tab, term } = await mountSsh(() => undefined);
    term.osc(9, "9;/srv");
    term.osc(7, "file://web-01/srv");
    expect(tab.panes[0]).toMatchObject({ cwd: "/srv" });
    expect(tab.panes[0].localCwd ?? null).toBeNull();
  });

  it("a local shell opens in its restored folder; a folder that is gone falls back to home, with a toast", async () => {
    openLocal(null);
    app.tabs.at(-1)!.panes[0].localCwd = "/home/user/app";
    const ipc = mockApi({ local_open: (a) => (a.cwd ? Promise.reject("err.local.cwd") : "t1") });
    const tab = app.tabs.at(-1)!;
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    expect(ipc.argsOf("local_open").map((a) => a.cwd)).toEqual(["/home/user/app", null]);
    expect(tab.panes[0]).toMatchObject({ termId: "t1", exited: false, localCwd: null });
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([
      ["error", "Working folder not found: /home/user/app. Opened in the home folder instead."],
    ]);
  });

  it("a command queued for a folder that is gone is not run in the home folder", async () => {
    openLocal(null);
    const tab = app.tabs.at(-1)!;
    tab.panes[0].localCwd = "/home/user/app";
    queuePaneCommand(tab.panes[0], "npm run dev");
    const ipc = mockApi({ local_open: (a) => (a.cwd ? Promise.reject("err.local.cwd") : "t1") });
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    notifyPaneReady(tab.panes[0], "prompt");
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([]);
    expect(toasts.map((t) => t.message)).toEqual([
      "Working folder not found: /home/user/app. Opened in the home folder instead; the command was not run.",
    ]);
  });

  it("a shell that fails to open for another reason keeps its folder (not marked missing) and says why", async () => {
    missingFolders.clear();
    openLocal(null);
    const pane = app.tabs.at(-1)!.panes[0];
    pane.localCwd = "/home/user/app";
    const ipc = mockApi({ local_open: () => Promise.reject("err.local.shellNotAllowed") });
    const tab = app.tabs.at(-1)!;
    render(TerminalPane, { tab, pane });
    await flush();
    expect(ipc.argsOf("local_open").map((a) => a.cwd)).toEqual(["/home/user/app"]);
    expect(pane).toMatchObject({ localCwd: "/home/user/app", exited: true });
    expect(missingFolders.size).toBe(0);
    expect(toasts).toEqual([]);
    expect(terms.at(-1)!.text()).toContain("Shell not allowed");
  });
});

describe("TerminalPane — focus protection and unmount cleanup", () => {
  it("term.focus() does not steal focus from an interactive control inside the pane", async () => {
    const { tab, term } = await mountLocal();
    setMultiExec(true);
    await flush();
    const box = screen.getByRole("checkbox", { name: "Multi" }) as HTMLInputElement;
    tab.focusedPane = "other";
    await flush();
    const before = term.focusCount;
    box.focus();
    await fireEvent.focusIn(box);
    await flush();
    expect(document.activeElement).toBe(box);
    expect(term.focusCount).toBe(before);
  });

  it("the pane does not steal focus while a dialog is open", async () => {
    const { tab, pane, term } = await mountLocal();
    tab.focusedPane = "other";
    await flush();
    const dlg = document.body.appendChild(document.createElement("dialog"));
    dlg.setAttribute("open", "");
    const before = term.focusCount;
    tab.focusedPane = pane.id;
    await flush();
    expect(term.focusCount).toBe(before);
    dlg.remove();
  });

  it("the active pane takes focus back when another tab/pane closes (focusSeq)", async () => {
    const { term } = await mountLocal();
    const before = term.focusCount;
    app.focusSeq++;
    await flush();
    expect(term.focusCount).toBe(before + 1);
  });

  it("a newly focused pane takes keyboard focus from another pane's terminal", async () => {
    const { tab, pane, term } = await mountLocal();
    splitPane(tab);
    render(TerminalPane, { tab, pane: tab.panes[1] });
    await flush();
    const other = terms.at(-1)!;
    expect(other).not.toBe(term);
    expect(document.activeElement).toBe(other.textarea);
    tab.focusedPane = pane.id;
    await flush();
    expect(document.activeElement).toBe(term.textarea);
  });

  it("does not launch a local shell if the pane closes during hostname lookup", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const load = vi.spyOn(projects, "loadLocalHost").mockReturnValue(pending);
    const { ipc, unmount } = await mountLocal();
    expect(load).toHaveBeenCalled();
    unmount();
    finish();
    await flush();
    expect(ipc.called("local_open")).toBe(false);
  });

  it("does not retry a missing working folder after unmount", async () => {
    let reject!: (reason: string) => void;
    const opening = new Promise<string>((_, fail) => { reject = fail; });
    const ipc = mockApi({ local_open: (a) => a.cwd ? opening : "t2" });
    openLocal(null);
    const tab = app.tabs[0];
    const pane = tab.panes[0];
    pane.localCwd = "/home/user/app";
    const { unmount } = render(TerminalPane, { tab, pane });
    await flush();
    unmount();
    reject("err.local.cwd");
    await flush();
    expect(ipc.argsOf("local_open").map((a) => a.cwd)).toEqual(["/home/user/app"]);
    expect(pane.localCwd).toBe("/home/user/app");
    expect(toasts).toEqual([]);
  });

  it("closes the terminal it opened on unmount even if pane.termId was reset", async () => {
    const { ipc, pane, unmount } = await mountLocal();
    expect(pane.termId).toBe("t1");
    pane.termId = null;
    unmount();
    await flush();
    expect(ipc.argsOf("term_close")).toEqual([{ termId: "t1" }]);
  });
});

describe("TerminalPane — downloading a path selected in an SSH terminal", () => {
  const file = (dir: string, name: string, kind = "file") => ({ name, path: `${dir}/${name}`, kind, size: 10, mtime: 100, perms: null });

  async function download(selection: string, local: unknown[], remoteKind = "file") {
    app.vault = "unlocked";
    const ipc = mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      fs_list: () => {
        if (!local.length) throw "err.fs.denied";
        return local;
      },
      sftp_stat: (a) => (a.paths as string[]).map((p) => file(p.slice(0, p.lastIndexOf("/")), p.slice(p.lastIndexOf("/") + 1), remoteKind)),
      sftp_download: () => undefined,
    });
    vi.mocked(chooseUpload).mockResolvedValue("/home/alice");
    quickConnect("alice@server.example");
    await flush();
    const tab = app.tabs.at(-1)!;
    app.activeId = tab.id;
    const { container } = render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    terms.at(-1)!.selection = selection;
    await fireEvent.contextMenu(container.querySelector('[role="presentation"]')!);
    await flush();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Download" }));
    await flush();
    return () => ipc.argsOf("sftp_download").map((a) => [a.remotePath, a.localPath, a.policy ?? null]);
  }

  afterEach(() => {
    settings.overwriteDownload = "ask";
  });

  it("asks before replacing a local file of the same name", async () => {
    const downloads = await download("/etc/nginx/nginx.conf", [file("/home/alice", "nginx.conf")]);
    expect(screen.getByRole("dialog", { name: "File already exists" }).textContent).toContain("nginx.conf");
    expect(downloads()).toEqual([]);
    await fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await flush();
    expect(downloads()).toEqual([]);
  });

  it("Rename writes next to the existing file", async () => {
    settings.overwriteDownload = "rename";
    const downloads = await download("/etc/nginx/nginx.conf", [file("/home/alice", "nginx.conf")]);
    expect(downloads()).toEqual([["/etc/nginx/nginx.conf", "/home/alice/nginx (1).conf", null]]);
  });

  it("a folder onto a folder passes the rule on to the files inside", async () => {
    settings.overwriteDownload = "skip";
    const downloads = await download("/etc/nginx", [file("/home/alice", "nginx", "dir")], "dir");
    expect(downloads()).toEqual([["/etc/nginx", "/home/alice/nginx", "skip"]]);
  });

  it("without a conflict it starts at once", async () => {
    const downloads = await download("/etc/hosts", [file("/home/alice", "other")]);
    expect(downloads()).toEqual([["/etc/hosts", "/home/alice/hosts", null]]);
  });

  it("a folder that cannot be listed stops the download with an error", async () => {
    const downloads = await download("/etc/hosts", []);
    expect(downloads()).toEqual([]);
    expect(toasts.at(-1)?.kind).toBe("error");
  });
});

describe("TerminalPane — dropping files onto an SSH terminal", () => {
  const file = (dir: string, name: string) => ({ name, path: `${dir}/${name}`, kind: "file", size: 10, mtime: 100, perms: null });

  async function mountDrop(names = ["a.txt"]) {
    osDrop.tauri = true;
    app.vault = "unlocked";
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 500, bottom: 500, width: 500, height: 500, x: 0, y: 0, toJSON() {} });
    const ipc = mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      sftp_home: () => "/srv",
      sftp_list: () => names.map((n) => file("/srv", n)),
      fs_list: () => [...names, "new.txt"].map((n) => file("/home/alice", n)),
      sftp_upload: () => undefined,
    });
    quickConnect("alice@server.example");
    await flush();
    const tab = app.tabs.at(-1)!;
    app.activeId = tab.id;
    const { unmount } = render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    const drop = async (paths: string[]) => {
      osDrop.cb!({ payload: { type: "drop", paths, position: { x: 10, y: 10 } } });
      await flush();
    };
    const uploads = () => ipc.argsOf("sftp_upload").map((a) => [a.localPath, a.remotePath]);
    return { drop, uploads, unmount };
  }

  afterEach(() => {
    osDrop.tauri = false;
    osDrop.cb = null;
    settings.overwriteUpload = "ask";
  });

  it("asks before replacing a same-name remote file; Skip keeps it, Overwrite replaces it", async () => {
    const { drop, uploads } = await mountDrop();
    await drop(["/home/alice/a.txt", "/home/alice/new.txt"]);
    expect(screen.getByRole("dialog", { name: "File already exists" }).textContent).toContain("a.txt already exists in the target folder.");
    expect(uploads()).toEqual([]);
    await fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await flush();
    expect(uploads()).toEqual([["/home/alice/new.txt", "/srv/new.txt"]]);

    await drop(["/home/alice/a.txt"]);
    await fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
    await flush();
    expect(uploads().at(-1)).toEqual(["/home/alice/a.txt", "/srv/a.txt"]);
  });

  it("asks for each of 3 existing files, one after another", async () => {
    const { drop, uploads } = await mountDrop(["a.txt", "b.txt", "c.txt"]);
    await drop(["a.txt", "b.txt", "c.txt"].map((n) => `/home/alice/${n}`));
    for (const [name, answer] of [["a.txt", "Overwrite"], ["b.txt", "Skip"], ["c.txt", "Overwrite"]]) {
      expect(screen.getByRole("dialog", { name: "File already exists" }).textContent).toContain(`${name} already exists`);
      await fireEvent.click(screen.getByRole("button", { name: answer }));
      await flush();
    }
    expect(screen.queryByRole("dialog", { name: "File already exists" })).toBeNull();
    expect(uploads().map(([from]) => from)).toEqual(["/home/alice/a.txt", "/home/alice/c.txt"]);
  });

  it("says how many files the rule left out, and that the connection is gone", async () => {
    const { drop, uploads } = await mountDrop(["a.txt", "b.txt"]);
    settings.overwriteUpload = "skip";
    await drop(["/home/alice/a.txt", "/home/alice/b.txt"]);
    expect(uploads()).toEqual([]);
    expect(toasts.map((x) => x.message)).toEqual(["2 skipped"]);
    toasts.length = 0;
    settings.overwriteUpload = "ask";
    void drop(["/home/alice/a.txt"]);
    await drop(["/home/alice/new.txt"]); // waits for the first one's question
    app.connections.c1.status = "closed";
    await fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await flush();
    expect(uploads()).toEqual([]);
    expect(toasts.map((x) => x.message)).toEqual(["Connection lost"]);
  });

  it("follows the overwrite rule without asking: rename writes under a new name, skip uploads nothing", async () => {
    const { drop, uploads } = await mountDrop();
    settings.overwriteUpload = "rename";
    await drop(["/home/alice/a.txt"]);
    expect(screen.queryByRole("dialog", { name: "File already exists" })).toBeNull();
    expect(uploads()).toEqual([["/home/alice/a.txt", "/srv/a (1).txt"]]);

    settings.overwriteUpload = "skip";
    await drop(["/home/alice/a.txt"]);
    expect(uploads()).toHaveLength(1);
  });

  it("a renamed item reserves its new name: a dropped item with that name is renamed too", async () => {
    const { drop, uploads } = await mountDrop();
    settings.overwriteUpload = "rename";
    await drop(["/home/alice/a.txt", "/home/alice/a (1).txt"]);
    expect(uploads()).toEqual([
      ["/home/alice/a.txt", "/srv/a (1).txt"],
      ["/home/alice/a (1).txt", "/srv/a (1) (1).txt"],
    ]);
  });

  it("a second drop waits for the first one's question; nothing uploads and no toast shows when all are skipped", async () => {
    const { uploads } = await mountDrop();
    // Both arrive before the first one's question opens (the open dialog would reject a later drop)
    const position = { x: 10, y: 10 };
    osDrop.cb!({ payload: { type: "drop", paths: ["/home/alice/a.txt"], position } });
    osDrop.cb!({ payload: { type: "drop", paths: ["/home/alice/new.txt"], position } });
    await flush();
    expect(screen.getByRole("dialog", { name: "File already exists" }).textContent).toContain("a.txt");
    expect(uploads()).toEqual([]);
    await fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await flush(20);
    expect(uploads()).toEqual([["/home/alice/new.txt", "/srv/new.txt"]]);
    expect(toasts.map((x) => x.message)).toEqual(["Uploading new.txt…", "Uploaded to /srv"]);
  });

  it("closing the pane during the question uploads nothing from that drop", async () => {
    const { drop, uploads, unmount } = await mountDrop();
    await drop(["/home/alice/a.txt", "/home/alice/new.txt"]);
    unmount();
    await flush();
    expect(uploads()).toEqual([]);
  });
});

describe("TerminalPane — WebGL contexts", () => {
  /** Live addons with the index of their terminal */
  const live = new Map<object, number>();
  const proto = Terminal.prototype as { refresh?: () => void };
  let created = 0;
  let losses: (() => void)[] = [];
  beforeEach(() => {
    live.clear();
    created = 0;
    losses = [];
    proto.refresh = () => {}; // the fake has none, so the other tests run on the DOM fallback
    vi.spyOn(WebglAddon.prototype, "activate").mockImplementation(function (this: object, ...args: unknown[]) {
      created++;
      live.set(this, terms.indexOf(args[0] as (typeof terms)[number]));
    });
    vi.spyOn(WebglAddon.prototype, "dispose").mockImplementation(function (this: object) {
      live.delete(this);
    });
    vi.spyOn(WebglAddon.prototype, "onContextLoss").mockImplementation((h) => {
      losses.push(h);
      return { dispose() {} };
    });
    let id = 0;
    mockApi({ local_open: () => `t${++id}`, local_hostname: () => "devbox" });
    app.vault = "unlocked";
  });
  afterEach(() => {
    cleanup();
    delete proto.refresh;
    app.vault = "loading";
  });
  const owners = () => [...live.values()].sort((a, b) => a - b);

  /** Opens local tabs with one terminal each; the last one is active */
  async function mountTabs(n: number) {
    const tabs = [];
    for (let i = 0; i < n; i++) {
      openLocal(null);
      const tab = app.tabs.at(-1)!;
      tabs.push({ tab, ...render(TerminalPane, { tab, pane: tab.panes[0] }) });
      await flush();
    }
    return tabs;
  }
  it("turning WebGL off switches open tabs to DOM rendering and refreshes them", async () => {
    const refreshSpy = vi.fn();
    proto.refresh = refreshSpy;
    await mountTabs(2);
    expect(owners()).toEqual([0, 1]);
    refreshSpy.mockClear();
    try {
      settings.terminalWebgl = false;
      await flush();
      expect(owners()).toEqual([]);
      expect(refreshSpy).toHaveBeenCalledTimes(2);
      expect(refreshSpy).toHaveBeenCalledWith(0, terms[0].rows - 1);
      expect(refreshSpy).toHaveBeenCalledWith(0, terms[1].rows - 1);
    } finally {
      settings.terminalWebgl = true;
    }
    await flush();
    expect(owners()).toEqual([1]);
  });

  it("after a failed start, turning WebGL off and on tries again", async () => {
    vi.mocked(WebglAddon.prototype.activate).mockImplementationOnce(() => {
      throw new Error("no context");
    });
    await mountTabs(1);
    expect(owners()).toEqual([]);
    try {
      settings.terminalWebgl = false;
      await flush();
    } finally {
      settings.terminalWebgl = true;
    }
    await flush();
    expect(owners()).toEqual([0]);
  });

  it("gives the context back when WebGL is turned off or the pane closes, not only when the garbage is collected", async () => {
    const lost: number[] = [];
    const activate = vi.mocked(WebglAddon.prototype.activate).getMockImplementation()!;
    vi.mocked(WebglAddon.prototype.activate).mockImplementation(function (this: WebglAddon, ...args: unknown[]) {
      (activate as (...a: unknown[]) => void).apply(this, args);
      const n = created;
      const canvas = document.createElement("canvas");
      canvas.getContext = ((kind: string) =>
        kind === "webgl2" ? { getExtension: () => ({ loseContext: () => lost.push(n) }) } : null) as typeof canvas.getContext;
      const el = (args[0] as (typeof terms)[number]).textarea!.parentElement!;
      // The real addon takes its canvas out of the page when it is disposed
      vi.mocked(WebglAddon.prototype.dispose).mockImplementationOnce(() => canvas.remove());
      el.append(canvas);
    });
    const [a] = await mountTabs(1);
    expect(lost).toEqual([]);
    try {
      settings.terminalWebgl = false;
      await flush();
      expect(lost).toEqual([1]);
    } finally {
      settings.terminalWebgl = true;
    }
    await flush();
    expect(created).toBe(2);
    a.unmount();
    expect(lost).toEqual([1, 2]);
    // Our own release is not a lost context: nothing is built again
    await flush();
    expect(created).toBe(2);
  });

  const show = async (tab: { id: string }) => {
    app.activeId = tab.id;
    await flush();
  };

  it("keeps the context of a hidden tab, so switching back does not build it again", async () => {
    const [a, b] = await mountTabs(2);
    await show(a.tab);
    await show(b.tab);
    await show(a.tab);
    expect(created).toBe(2);
    expect(owners()).toEqual([0, 1]);
  });

  it("an app theme switch redraws only the visible terminal; a hidden one follows when it is shown", async () => {
    settings.theme = "dark";
    await flush();
    const [a] = await mountTabs(3);
    const before = terms.map((x) => x.options.theme);
    const reads = vi.spyOn(CSSStyleDeclaration.prototype, "getPropertyValue").mockReturnValue("#18181b");
    settings.theme = "light";
    await flush();
    const changed = () => terms.map((x, i) => x.options.theme !== before[i]);
    expect(changed()).toEqual([false, false, true]);
    expect(reads.mock.calls.filter(([p]) => p === "--term-bg")).toHaveLength(1);
    await show(a.tab);
    expect(changed()).toEqual([true, false, true]);
    expect(reads.mock.calls.filter(([p]) => p === "--term-bg")).toHaveLength(1);
    settings.theme = "system";
  });

  it("draws a pane again when its tab is shown again", async () => {
    const refreshSpy = vi.fn();
    proto.refresh = refreshSpy;
    const [a] = await mountTabs(2);
    refreshSpy.mockClear();
    await show(a.tab);
    expect(refreshSpy.mock.calls).toEqual([[0, terms[0].rows - 1]]);
  });

  it("holds at most 9 and gives up the least recently shown hidden one", async () => {
    const tabs = await mountTabs(9);
    expect(owners()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    await show(tabs[0].tab);
    await mountTabs(1);
    expect(owners()).toEqual([0, 2, 3, 4, 5, 6, 7, 8, 9]);
    // The pane that lost its context gets a new one when it is shown again
    await show(tabs[1].tab);
    expect(owners()).toEqual([0, 1, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("never takes the context of a visible pane, even when it is the oldest", async () => {
    openLocal(null);
    const tab = app.tabs[0];
    const first = tab.panes[0];
    tab.layout = { cols: 2, rows: 1 };
    const second = splitPane(tab, "row")!;
    tab.zoomed = first.id;
    // The second pane is updated first, so it looks for a place before the first one counts as just shown
    render(TerminalPane, { tab, pane: second });
    render(TerminalPane, { tab, pane: first });
    await flush();
    const firstOnly = owners();
    expect(firstOnly).toHaveLength(1);
    await mountTabs(8);
    expect(owners()).toEqual([...firstOnly, 2, 3, 4, 5, 6, 7, 8, 9]);
    tab.zoomed = null;
    await show(tab);
    expect(owners()).toEqual([0, 1, 3, 4, 5, 6, 7, 8, 9]);
    expect(created).toBe(10);
    // Zooming one pane hides the other without dropping it
    tab.zoomed = second.id;
    await flush();
    tab.zoomed = null;
    await flush();
    expect(created).toBe(10);
  });

  it("drops all contexts when the vault locks and unlocking restores only the visible one", async () => {
    await mountTabs(3);
    app.vault = "locked";
    await flush();
    expect(owners()).toEqual([]);
    app.vault = "unlocked";
    await flush();
    expect(owners()).toEqual([2]);
  });

  it("drops the context of a hidden pane on unmount and on context loss", async () => {
    const [a, b] = await mountTabs(3);
    a.unmount();
    expect(owners()).toEqual([1, 2]);
    losses[1]();
    expect(owners()).toEqual([2]);
    await show(b.tab);
    expect(owners()).toEqual([1, 2]);
  });
});

describe("TerminalPane — moving between windows", () => {
  it.each(["xterm", "hostname"])("closes an adopted session if unmounted while waiting for %s", async (stage) => {
    vi.spyOn(projects, "localHost").mockReturnValue("");
    const load = vi.spyOn(projects, "loadLocalHost").mockReturnValue(new Promise<void>(() => {}));
    const ipc = mockApi({ term_attach: () => 3 });
    openLocal(null);
    const original = app.tabs[0];
    const moved = packTab(original);
    moved.tab.panes[0].termId = "t5";
    closeTab(original.id);
    const finish = await adoptTab(moved);
    finish({});
    const tab = app.tabs[0];
    const pane = tab.panes[0];
    const { unmount } = render(TerminalPane, { tab, pane });
    if (stage === "hostname") {
      await flush();
      expect(load).toHaveBeenCalled();
    }
    unmount();
    await flush();
    expect(ipc.argsOf("term_close")).toEqual([{ termId: "t5" }]);
  });

  it("a pane moved here shows the earlier text and the live output without opening a new shell", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    const ipc = mockApi({ term_attach: () => 3, term_ack: () => undefined });
    openLocal(null);
    const original = app.tabs[0];
    const moved = packTab(original);
    moved.tab.panes[0].termId = "t5";
    const oldPane = original.panes[0].id;
    closeTab(original.id);

    const finish = await adoptTab(moved);
    const tab = app.tabs[0];
    const { unmount } = render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    const [attach] = ipc.argsOf("term_attach");
    expect(attach.termId).toBe("t5");
    // Output after the attach waits for the sender's text, then follows it
    (attach.onData as { onmessage: (b: ArrayBuffer) => void }).onmessage(new TextEncoder().encode("live").buffer);
    const term = terms[0];
    expect(term.text()).not.toContain("live");
    finish({ [oldPane]: "old text" });
    expect(term.text()).toMatch(/old text[^]*live/);
    // Acks carry this window's attachment generation, so the old window's late acks do not count for it
    (attach.onData as { onmessage: (b: ArrayBuffer) => void }).onmessage(new Uint8Array(128 * 1024).buffer as ArrayBuffer);
    term.flushWrites();
    expect(ipc.argsOf("term_ack")).toEqual([{ termId: "t5", bytes: 128 * 1024 + 4, generation: 3 }]);
    expect(ipc.called("local_open")).toBe(false);
    expect(ipc.argsOf("term_resize")).toEqual([{ termId: "t5", cols: 80, rows: 24 }]);

    // Its text for the next move: wrapped lines join, the cursor column comes back (the prompt's space included)
    term.lines = [{ text: "$ echo a" }, { text: "bbbb" }, { text: "cc", wrapped: true }, { text: "$ " }];
    let done = false;
    const text = paneActions.get(tab.panes[0].id)!.text().finally(() => (done = true));
    await flush();
    term.flushWrites();
    await flush();
    // Another window took the terminal over; its last output here may still be on its way
    expect(done).toBe(false);
    (attach.onData as { cleanupCallback: () => void }).cleanupCallback();
    await flush();
    term.flushWrites();
    expect(await text).toBe("$ echo a\r\nbbbbcc\r\n$\x1b[3G");

    // Moved on to another window: unmounting leaves the session running
    movedTerms.add("t5");
    unmount();
    await flush();
    expect(ipc.called("term_close")).toBe(false);
  });
});

describe("TerminalPane — pasting images", () => {
  const LOCAL_TMP = "/tmp/local-test";
  const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "image.png", { type: "image/png" });
  let clipboard: { readText: ReturnType<typeof vi.fn>; read: ReturnType<typeof vi.fn> };
  beforeEach(() => {
    clipboard = {
      readText: vi.fn(() => Promise.resolve("")),
      read: vi.fn(() => Promise.resolve([{ types: ["image/tiff", "image/png"], getType: (type: string) => Promise.resolve(type === "image/png" ? png() : new Blob()) }])),
    };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
  });
  const errorToasts = () => toasts.filter((t) => t.kind === "error").map((t) => t.message);
  const ctrl = (code: string) => new KeyboardEvent("keydown", { code, key: code.slice(3).toLowerCase(), ctrlKey: true, cancelable: true });

  async function mountSshImage(extra: Record<string, Handler> = {}) {
    const ipc = mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      ssh_open_shell: () => "s1",
      fs_write_temp_image: () => `${LOCAL_TMP}/xaxa-paste-0f1e2d3c.png`,
      sftp_upload: () => undefined,
      ...extra,
    });
    quickConnect("alice@server.example");
    await flush();
    const tab = app.tabs.at(-1)!;
    const { container } = render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    return { ipc, container, term: terms[0], writes: () => ipc.argsOf("term_write").map((a) => a.data) };
  }

  it("SSH: Ctrl+Shift+V with an image and no text uploads it to the server's /tmp and pastes its path", async () => {
    const { ipc, term, writes } = await mountSshImage();
    expect(term.pressCtrlShift("KeyV")).toBe(false);
    await flush();
    await flush();
    // The PNG is chosen over the TIFF and sent as the raw request body
    expect(ipc.argsOf("fs_write_temp_image")[0]).toBeInstanceOf(ArrayBuffer);
    expect(ipc.argsOf("sftp_upload").map((a) => [a.connId, a.localPath, a.remotePath])).toEqual([
      ["c1", `${LOCAL_TMP}/xaxa-paste-0f1e2d3c.png`, "/tmp/xaxa-paste-0f1e2d3c.png"],
    ]);
    expect(writes()).toEqual(["/tmp/xaxa-paste-0f1e2d3c.png"]);
    // The local copy is removed
    expect(ipc.argsOf("fs_remove")).toEqual([{ path: `${LOCAL_TMP}/xaxa-paste-0f1e2d3c.png`, recursive: false }]);
    expect(errorToasts()).toEqual([]);
    // The remote copy stays while an agent may still read it; it is deleted when the connection closes
    expect(ipc.called("sftp_remove")).toBe(false);
    closeTab(app.tabs.at(-1)!.id);
    await flush();
    expect(ipc.argsOf("sftp_remove")).toEqual([{ connId: "c1", path: "/tmp/xaxa-paste-0f1e2d3c.png", recursive: false }]);
    expect(ipc.called("ssh_disconnect")).toBe(true);
  });

  it("SSH: a native paste event's image file is used without reading the clipboard", async () => {
    const { ipc, container, writes } = await mountSshImage();
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { getData: () => "", files: [png()] } });
    container.querySelector('[role="presentation"][dir="ltr"]')!.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    await flush();
    await flush();
    expect(clipboard.read).not.toHaveBeenCalled();
    expect(ipc.argsOf("sftp_upload").map((a) => a.remotePath)).toEqual(["/tmp/xaxa-paste-0f1e2d3c.png"]);
    expect(writes()).toEqual(["/tmp/xaxa-paste-0f1e2d3c.png"]);
  });

  it("SSH: with broadcast input on, the uploaded path goes only to the source pane", async () => {
    const { ipc, term } = await mountSshImage();
    const source = app.tabs.at(-1)!;
    openLocal(null);
    const peer = app.tabs.at(-1)!.panes[0];
    peer.termId = "t2";
    app.activeId = source.id;
    setMultiExec(true);
    source.panes[0].joined = true;
    peer.joined = true;
    term.pressCtrlShift("KeyV");
    await flush();
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "s1", data: "/tmp/xaxa-paste-0f1e2d3c.png" }]);
    // Typed input is still broadcast
    term.type("x");
    await flush();
    expect(ipc.argsOf("term_write").slice(1).map((a) => a.termId)).toEqual(["s1", "t2"]);
  });

  it("SSH: text in the clipboard is pasted as before; the image is ignored", async () => {
    clipboard.readText.mockResolvedValue("ls");
    const { ipc, term, writes } = await mountSshImage();
    term.pressCtrlShift("KeyV");
    await flush();
    expect(writes()).toEqual(["ls"]);
    expect(clipboard.read).not.toHaveBeenCalled();
    expect(ipc.called("fs_write_temp_image")).toBe(false);
  });

  it("SSH: a failed upload shows an error and pastes nothing", async () => {
    const { ipc, term, writes } = await mountSshImage({
      sftp_upload: () => {
        throw "err.fs.denied";
      },
    });
    term.pressCtrlShift("KeyV");
    await flush();
    await flush();
    expect(ipc.called("sftp_upload")).toBe(true);
    expect(writes()).toEqual([]);
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0]).toContain("xaxa-paste-0f1e2d3c.png");
    expect(ipc.argsOf("fs_remove")).toEqual([{ path: `${LOCAL_TMP}/xaxa-paste-0f1e2d3c.png`, recursive: false }]);
  });

  it("SSH: an image the backend rejects shows an error and uploads nothing", async () => {
    const { ipc, term, writes } = await mountSshImage({ fs_write_temp_image: () => Promise.reject("err.fs.notImage") });
    term.pressCtrlShift("KeyV");
    await flush();
    await flush();
    expect(ipc.called("fs_write_temp_image")).toBe(true);
    expect(errorToasts()).toEqual(["Couldn't paste the image: Only PNG, JPEG, GIF and WebP images can be pasted"]);
    expect(ipc.called("sftp_upload")).toBe(false);
    expect(writes()).toEqual([]);
  });

  it("local, Windows-style Ctrl+V with no text sends ^V so an AI agent reads the clipboard itself", async () => {
    settings.ctrlCopyPaste = true;
    const { ipc, term } = await mountLocal();
    expect(term.key(ctrl("KeyV"))).toBe(false);
    await flush();
    expect(ipc.argsOf("term_write")).toEqual([{ termId: "t1", data: "\x16" }]);
    expect(clipboard.read).not.toHaveBeenCalled();
    // An image-only clipboard can make readText fail: ^V still goes through, without an error
    clipboard.readText.mockRejectedValue(new DOMException("No text", "NotFoundError"));
    term.key(ctrl("KeyV"));
    await flush();
    expect(ipc.argsOf("term_write").map((a) => a.data)).toEqual(["\x16", "\x16"]);
    expect(errorToasts()).toEqual([]);
    // Ctrl+Shift+V does not send ^V
    clipboard.readText.mockResolvedValue("");
    term.pressCtrlShift("KeyV");
    await flush();
    expect(ipc.argsOf("term_write")).toHaveLength(2);
  });
});

describe("TerminalPane — OSC 133 marker lifecycle", () => {
  it("skips marker allocation on duplicate D marks and disposes prompt, output, and end markers on eviction/trim", async () => {
    const { term } = await mountLocal();
    const created: { line: number; isDisposed: boolean; dispose: ReturnType<typeof vi.fn>; fireDispose: () => void }[] = [];
    vi.spyOn(term, "registerMarker").mockImplementation((offset = 0) => {
      const listeners: (() => void)[] = [];
      const m = {
        line: term.lines.length - 1 + offset,
        isDisposed: false,
        onDispose: (fn: () => void) => {
          listeners.push(fn);
          return { dispose() {} };
        },
        dispose: vi.fn(() => {
          if (m.isDisposed) return;
          m.isDisposed = true;
          for (const fn of listeners) fn();
        }),
        fireDispose: () => {
          m.isDisposed = true;
          for (const fn of listeners) fn();
        },
      };
      created.push(m);
      return m as unknown as ReturnType<typeof term.registerMarker>;
    });

    term.lines = [{ text: "$ cmd" }, { text: "out" }, { text: "$ " }];
    term.osc(133, "A");
    term.osc(133, "C");
    term.osc(133, "D;0");
    expect(created).toHaveLength(3);
    term.osc(133, "D;0");
    expect(created).toHaveLength(3);

    const [promptM, outputM, endM] = created;
    promptM.fireDispose();
    expect(outputM.dispose).toHaveBeenCalledOnce();
    expect(endM.dispose).toHaveBeenCalledOnce();

    created.length = 0;
    for (let i = 0; i <= 2000; i++) {
      term.osc(133, "A");
      term.osc(133, "C");
      term.osc(133, "D;0");
    }
    expect(created[0].dispose).toHaveBeenCalledOnce();
    expect(created[1].dispose).toHaveBeenCalledOnce();
    expect(created[2].dispose).toHaveBeenCalledOnce();
  });

  it("switching tabs does not re-apply xterm theme/options or reload fonts, while deferred refit runs on return", async () => {
    const { ipc, tab, term } = await mountLocal();
    const hostEl = document.querySelector(".xterm")?.parentElement as HTMLElement;
    Object.defineProperty(hostEl, "offsetWidth", { value: 800, configurable: true });
    Object.defineProperty(hostEl, "offsetHeight", { value: 600, configurable: true });

    let themeWrites = 0;
    let currentTheme = term.options.theme;
    Object.defineProperty(term.options, "theme", {
      configurable: true,
      get: () => currentTheme,
      set: (v) => {
        themeWrites++;
        currentTheme = v;
      },
    });
    const fontsSpy = vi.spyOn(document.fonts, "load");

    app.activeId = "other-tab";
    await flush();
    app.activeId = tab.id;
    await flush();
    expect(themeWrites).toBe(0);
    expect(fontsSpy).not.toHaveBeenCalled();

    app.activeId = "other-tab";
    await flush();
    fitSize.cols = 100;
    fitSize.rows = 30;
    settings.fontSize = 15;
    await flush();
    expect(ipc.called("term_resize")).toBe(false);

    app.activeId = tab.id;
    await flush();
    expect(ipc.argsOf("term_resize")).toEqual([{ termId: "t1", cols: 100, rows: 30 }]);
  });
});

describe("TerminalPane: Telnet target, echo and answers", () => {
  const base = { id: "tel", name: "Switch", protocol: "telnet", host: "old.example", port: 23, username: "", telnet: { ttype: "VT100", user: "alice" } } as Profile;
  const target = (a: Record<string, unknown>) => ({ host: a.host, port: a.port, options: (a.screen as { options?: unknown }).options });
  const send = (o: Output, text: string) => o.onmessage(new TextEncoder().encode(text).buffer as ArrayBuffer);

  async function end(id: string) {
    handleTermExit({ termId: id, code: null, reason: null });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    await flush();
  }

  it("a restart goes where the profile points now, with its options; without the profile the old address stays", async () => {
    let n = 0;
    const ipc = mockApi({ telnet_open: () => `tel${++n}` });
    app.profiles = [base];
    void openProfile(base);
    const tab = app.tabs.at(-1)!;
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    app.profiles = [{ ...base, host: "new.example", port: 2323, telnet: { ttype: "ANSI", user: "bob" } }];
    // The running session is still the old one
    expect(paneTarget(tab)).toBe("old.example:23");
    await end("tel1");
    expect(paneTarget(tab)).toBe("new.example:2323");
    app.profiles = [];
    await end("tel2");
    // Now an SSH profile: not where a Telnet session goes
    app.profiles = [{ ...base, protocol: "ssh", host: "ssh.example", port: 22 }];
    await end("tel3");
    expect(ipc.argsOf("telnet_open").map(target)).toEqual([
      { host: "old.example", port: 23, options: { ttype: "VT100", user: "alice" } },
      { host: "new.example", port: 2323, options: { ttype: "ANSI", user: "bob" } },
      { host: "new.example", port: 2323, options: undefined },
      { host: "new.example", port: 2323, options: undefined },
    ]);
  });

  it("a Telnet pane in another tab and a tab restored with an old address follow the profile too", async () => {
    let n = 0;
    const ipc = mockApi({ telnet_open: () => `tel${++n}` });
    const now = { ...base, host: "new.example" };
    openLocal(null);
    const local = app.tabs.at(-1)!;
    await launchInNewPane(local, { kind: "telnet", profile: base });
    app.profiles = [now];
    render(TerminalPane, { tab: local, pane: local.panes[1] });
    void openProfile(now);
    const tab = app.tabs.at(-1)!;
    tab.telnet = { host: "old.example", port: 23, profileId: "tel" };
    render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    const expected = { host: "new.example", port: 23, options: base.telnet };
    expect(ipc.argsOf("telnet_open").map(target)).toEqual([expected, expected]);
  });

  it("local echo pauses while the server echoes, also when it said so first and after a move to another window", async () => {
    mockApi({ telnet_open: () => (handleTermEcho({ termId: "tel1", remote: true }), "tel1"), term_attach: () => 1 });
    void openProfile(base);
    const tab = app.tabs.at(-1)!;
    const { container, unmount } = render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    const echo = async (root: HTMLElement) => {
      await fireEvent.contextMenu(root.querySelector('[role="presentation"]')!);
      await fireEvent.click(screen.getByText("Telnet"));
      await fireEvent.click(screen.getByText("Local echo"));
    };
    await echo(container);
    const term = terms.at(-1)!;
    term.type("fake-pw");
    expect(term.text()).not.toContain("fake-pw");
    handleTermEcho({ termId: "tel1", remote: false });
    term.type("plain");
    expect(term.text()).toContain("plain");
    handleTermEcho({ termId: "tel1", remote: true });
    term.type("fake-pw");
    expect(term.text()).not.toContain("fake-pw");

    const moved = packTab(tab);
    movedTerms.add("tel1");
    closeTab(tab.id);
    unmount();
    (await adoptTab(moved))({});
    const there = app.tabs.at(-1)!;
    const next = render(TerminalPane, { tab: there, pane: there.panes[0] });
    await flush();
    await echo(next.container);
    terms.at(-1)!.type("fake-pw");
    expect(terms.at(-1)!.text()).not.toContain("fake-pw");
  });

  const rules = [{ pattern: "--More--", send: " ", once: false }];
  const callers: [string, string, Partial<Profile>][] = [
    ["ssh", "ssh_open_shell", {}],
    ["telnet", "telnet_open", {}],
    ["serial", "serial_open", { host: "COM3", serial: { baud: 9600, dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" } } as Partial<Profile>],
  ];
  it.each(callers)("%s: a pager that waits is answered after the pause, but not once the session is over", async (protocol, command, extra) => {
    vi.useFakeTimers();
    const outputs: Output[] = [];
    const ipc = mockApi({
      ssh_connect: () => ({ status: "connected", connId: "c1" }),
      [command]: (a) => `x${outputs.push(a.onData as Output)}`,
    });
    const p = { ...base, protocol, username: "root", auth: "password", expectRules: rules, ...extra } as Profile;
    app.profiles = [p];
    void openProfile(p);
    await advance();
    const tab = app.tabs.at(-1)!;
    const { unmount } = render(TerminalPane, { tab, pane: tab.panes[0] });
    await advance();
    const answers = () => ipc.argsOf("term_write").filter((a) => a.data === " ").map((a) => a.termId);
    const pages = () => {
      send(outputs.at(-1)!, "1\r\n--More--");
      send(outputs.at(-1)!, "\b2\r\n--More--");
    };
    pages();
    expect(answers()).toEqual(["x1"]);
    await advance(2000);
    expect(answers()).toEqual(["x1", "x1"]);
    // Asked again right before the session ends
    send(outputs[0], "\b3\r\n--More--");
    handleTermExit({ termId: "x1", code: null, reason: null });
    await advance(3000);
    expect(answers()).toEqual(["x1", "x1"]);
    restartPane(tab, tab.panes[0]);
    await advance();
    pages();
    unmount();
    await advance(3000);
    expect(answers()).toEqual(["x1", "x1", "x2"]);
    vi.useRealTimers();
  });

  it("a session moved to another window does not repeat the answers it gives once", async () => {
    const outputs: Output[] = [];
    const ipc = mockApi({ telnet_open: (a) => (outputs.push(a.onData as Output), "tel1"), term_attach: (a) => (outputs.push(a.onData as Output), 1) });
    const p = { ...base, expectRules: [{ pattern: "Password:", send: "fake-pw\\r", once: true }, ...rules] } as Profile;
    app.profiles = [p];
    void openProfile(p);
    const tab = app.tabs.at(-1)!;
    const { unmount } = render(TerminalPane, { tab, pane: tab.panes[0] });
    await flush();
    send(outputs[0], "Password: ");
    const moved = packTab(tab);
    movedTerms.add("tel1");
    closeTab(tab.id);
    unmount();
    (await adoptTab(moved))({});
    const there = app.tabs.at(-1)!;
    render(TerminalPane, { tab: there, pane: there.panes[0] });
    await flush();
    send(outputs[1], "switch> enable\r\nPassword: ");
    send(outputs[1], "\r\n--More--");
    expect(ipc.argsOf("term_write").map((a) => a.data)).toEqual(["fake-pw\r", " "]);
  });
});

describe("TerminalPane — universal links, link picker, fgProcPoller & signal agents", () => {
  function stubScreenRect(container: HTMLElement): HTMLElement {
    const screenEl = container.querySelector<HTMLElement>(".xterm-screen")!;
    vi.spyOn(screenEl, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 800,
      height: 480,
      right: 800,
      bottom: 480,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    return screenEl;
  }

  it("provideLinks verifies bare relative paths via fs_stat_paths, skips missing ones, and routes remote SSH paths", async () => {
    const { ipc, term, pane } = await mountLocal({
      fs_stat_paths: (a) =>
        (a.paths as string[]).map((raw) => ({
          raw,
          exists: raw === "src/App.svelte" || raw === "./run.sh",
          isDir: false,
          isExecutable: false,
          resolved: raw === "src/App.svelte" ? "/proj/src/App.svelte" : null,
        })),
      fs_open_path: () => ({ action: "revealed", resolved: "/proj/run.sh" }),
    });
    pane.localCwd = "/proj";
    term.lines = [
      { text: "See src/App.svelte:12 and nope/missing.ts:4" },
      { text: "Script ./run.sh" },
    ];

    const row1 = await new Promise<Array<{ text: string; activate: (e: MouseEvent, t: string) => void }> | undefined>(
      (resolve) => term.linkProviders[0].provideLinks(1, resolve),
    );
    expect(row1?.map((l) => l.text)).toEqual(["src/App.svelte:12"]);
    expect(ipc.argsOf("fs_stat_paths")).toEqual([{ paths: ["src/App.svelte", "nope/missing.ts"], cwd: "/proj", distro: null }]);

    // Explicit paths are checked too; revealing an executable shows info toast
    const row2: Array<{ text: string; activate: (e: MouseEvent, t: string) => void }> = [];
    term.linkProviders[0].provideLinks(2, (links) => {
      if (links) row2.push(...links);
    });
    await flush();
    expect(row2.map((l) => l.text)).toEqual(["./run.sh"]);
    row2[0].activate(new MouseEvent("click", { ctrlKey: true }), "./run.sh");
    await flush();
    expect(ipc.argsOf("fs_open_path")).toEqual([
      expect.objectContaining({ path: "./run.sh", cwd: "/proj", revealOnly: false }),
    ]);
    expect(toasts.at(-1)).toMatchObject({ kind: "info" });
  });

  it("Ctrl+Click in TUI mouse tracking intercepts wrapped URLs & OSC 8 links, and does not swallow clicks on non-existent bare paths", async () => {
    const { ipc, term, container, pane } = await mountLocal({
      open_external_url: () => undefined,
      fs_stat_paths: (a) =>
        (a.paths as string[]).map((raw) => ({ raw, exists: false, isDir: false, isExecutable: false, resolved: null })),
    });
    pane.localCwd = "/proj";
    const host = container.querySelector('[role="presentation"]')!;
    stubScreenRect(container);
    term.modes.mouseTrackingMode = "sgr";
    term.lines = [
      { text: "│ https://example.com/a │" },
      { text: "│ b/c                   │" },
      {
        text: "Click doc here",
        cells: { 6: { width: 1, chars: "d", urlId: 7 }, 7: { width: 1, chars: "o", urlId: 7 }, 8: { width: 1, chars: "c", urlId: 7 } },
      },
      { text: "fake/missing.ts:9" },
    ];
    term.oscLinks.set(7, { uri: "https://osc8.example.com/doc" });

    // Row 1 col 5 (x=45, y=5): Ctrl+mousedown intercepts wrapped URL even in mouse tracking mode
    const ev1 = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: 45, clientY: 5 });
    host.dispatchEvent(ev1);
    expect(ev1.defaultPrevented).toBe(true);
    await flush();
    expect(ipc.argsOf("open_external_url")).toEqual([{ url: "https://example.com/ab/c" }]);

    // Row 3 col 7 (x=65, y=45): OSC 8 cell intercepted via osc8AtCell
    const ev2 = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: 65, clientY: 45 });
    host.dispatchEvent(ev2);
    expect(ev2.defaultPrevented).toBe(true);
    await flush();
    expect(ipc.argsOf("open_external_url").at(-1)).toEqual({ url: "https://osc8.example.com/doc" });

    // Prime pathStatCache with exists=false for fake/missing.ts, then Ctrl+mousedown must NOT swallow click
    await new Promise((resolve) => term.linkProviders[0].provideLinks(4, resolve));
    const ev3 = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: 25, clientY: 65 });
    host.dispatchEvent(ev3);
    expect(ev3.defaultPrevented).toBe(false);
  });

  it("rejects non-local file:// hosts on local panes, routes SSH ~/ paths through sftp_home + sftp_stat, and shows SFTP label on SSH file:// right-click", async () => {
    // Local pane rejects remote file://otherhost/...
    const local = await mountLocal({ fs_open_path: () => ({ action: "opened", resolved: "/etc/hosts" }) });
    const activateLocal = (local.term.options.linkHandler as { activate: (e: MouseEvent, uri: string) => void }).activate;
    activateLocal(new MouseEvent("click", { ctrlKey: true }), "file://otherhost/etc/hosts");
    await flush();
    expect(local.ipc.called("fs_open_path")).toBe(false);
    expect(toasts.at(-1)?.kind).toBe("error");
    local.unmount();
    clearMocks();
    resetFakes();

    // SSH pane routes ~/app.log via sftp_home + sftp_stat and opens sidePanel
    const ssh = await mountSsh(() => ({ status: "connected", connId: "c1" }));
    const sshIpc = mockApi({
      sftp_home: () => "/home/deploy",
      sftp_stat: () => [{ name: "logs", path: "/home/deploy/logs", kind: "dir", size: 0, mtime: null, perms: null, linkTarget: null }],
    });
    ssh.term.lines = [
      { text: "Logs in ~/logs" },
      { text: "Link file:///etc/nginx/nginx.conf" },
    ];
    const sshLinks: Array<{ text: string; activate: (e: MouseEvent, t: string) => void }> = [];
    ssh.term.linkProviders[0].provideLinks(1, (list) => {
      if (list) sshLinks.push(...list);
    });
    expect(sshLinks.map((l) => l.text)).toEqual(["~/logs"]);
    sshLinks[0].activate(new MouseEvent("click", { ctrlKey: true }), "~/logs");
    await flush();
    expect(sshIpc.called("sftp_home")).toBe(true);
    expect(sshIpc.argsOf("sftp_stat")).toEqual([{ connId: "c1", paths: ["/home/deploy/logs"] }]);
    expect(ssh.tab.sidePanel).toBe(true);
    // The panel is sent there; the shell's own folder (drops, relative paths) stays
    expect(ssh.tab.panelGoTo).toEqual({ connId: "c1", path: "/home/deploy/logs" });
    expect(ssh.tab.panes[0].cwd ?? null).toBeNull();

    // Right-click over file:// URI on SSH pane shows "Open in SFTP" (no "Reveal in folder") and Copy link works
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const host = document.body.querySelector('[role="presentation"]')!;
    stubScreenRect(document.body);
    await fireEvent.contextMenu(host, { clientX: 85, clientY: 25 });
    expect(screen.getByRole("menuitem", { name: "Open in SFTP" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Reveal in folder" })).toBeNull();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy link / path" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("file:///etc/nginx/nginx.conf");
    expect(toasts.at(-1)?.kind).toBe("success");
  });

  it("paths printed by another machine in a local shell are no local links; web links stay", async () => {
    const { ipc, term, pane } = await mountLocal({
      fs_open_path: () => ({ action: "opened", resolved: "/etc/hosts" }),
      fs_stat_paths: (a) =>
        (a.paths as string[]).map((raw) => ({ raw, exists: true, isDir: false, isExecutable: false, resolved: raw })),
    });
    term.lines = [{ text: "See /etc/hosts and file:///etc/hosts or https://example.com" }];
    const texts = async () => {
      let out: string[] = [];
      term.linkProviders[0].provideLinks(1, (links) => (out = links?.map((l) => l.text) ?? []));
      await flush();
      return out;
    };
    expect(await texts()).toHaveLength(3);
    pane.remoteHost = "web-01";
    expect(await texts()).toEqual(["https://example.com"]);
    const activate = (term.options.linkHandler as { activate: (e: MouseEvent, uri: string) => void }).activate;
    activate(new MouseEvent("click", { ctrlKey: true }), "file:///etc/hosts");
    await flush();
    expect(ipc.called("fs_open_path")).toBe(false);
  });

  it("a link that goes on in the next row is read again after new output", async () => {
    const { term } = await mountLocal();
    const text = () => {
      let out: string | undefined;
      term.linkProviders[0].provideLinks(1, (links) => (out = links?.[0].text));
      return out;
    };
    term.lines = [{ text: "https://example.com/ab" }];
    expect(text()).toBe("https://example.com/ab");
    term.lines.push({ text: "cd", wrapped: true });
    for (const h of term.writeParsed) h();
    expect(text()).toBe("https://example.com/abcd");
  });

  it("Ctrl+Shift+S opens lazy TerminalLinkPicker, opens selected link, and restores terminal focus on close", async () => {
    const { ipc, term } = await mountLocal({ open_external_url: () => undefined });
    term.lines = [{ text: "Docs: https://docs.example.com" }];
    expect(term.pressCtrlShift("KeyS")).toBe(false);
    const combobox = await screen.findByRole("combobox");
    expect(combobox).toBeTruthy();
    const focusBefore = term.focusCount;
    await fireEvent.keyDown(combobox, { key: "Enter" });
    await flush();
    expect(ipc.argsOf("open_external_url")).toEqual([{ url: "https://docs.example.com" }]);
    expect(term.focusCount).toBe(focusBefore + 1);
  });

  it("polls foreground processes on Linux, infers OSC 9/777 signal agent states, and yields to OSC 7501", async () => {
    const uaSpy = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
    try {
      app.vault = "unlocked";
      const { pane, term } = await mountLocal({
        local_term_fg_proc: () => ({ t1: "opencode" }),
      });

      // Simulate fgProcPoller detecting opencode (OSC 9/777 signal inference requires an active process/signal agent)
      const { setProcessAgent } = await import("../lib/app.svelte");
      setProcessAgent(pane, "opencode");
      expect(pane.agent).toMatchObject({ app: "opencode", state: "idle", source: "process" });

      // OSC 9;4;2;50 (error progress) transitions to error signal
      term.osc(9, "4;2;50");
      expect(pane.agent).toMatchObject({ app: "opencode", state: "error", source: "signal" });

      // OSC 9;4;0 (clear progress) transitions to done signal
      term.osc(9, "4;0");
      expect(pane.agent).toMatchObject({ app: "opencode", state: "done", source: "signal" });

      // OSC 777 approval notification transitions to blocked signal
      term.osc(777, "notify;OpenCode;Permission required to run bash");
      expect(pane.agent).toMatchObject({ app: "opencode", state: "blocked", source: "signal" });

      // Native OSC 7501 takes precedence and supersedes process/signal fallback
      term.osc(7501, "app=opencode:state=working");
      expect(pane.agent).toMatchObject({ app: "opencode", state: "working", source: "osc7501" });
    } finally {
      uaSpy.mockRestore();
      app.vault = "loading";
    }
  });
});
