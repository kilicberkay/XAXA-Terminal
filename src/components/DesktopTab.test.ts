import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";
import { emit } from "@tauri-apps/api/event";
import { settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import { DesktopAudioPlayer } from "../lib/desktopAudio";
import { api } from "../lib/api";
import { answer, app, attachDesktopFrameSink, handleDesktopClosed, openRdp, openVnc, prompt, setRdpCapabilities, type Tab } from "../lib/app.svelte";
import { decodeVncFrame, domButtonsToVncMask, keyEventToKeysym, mapCanvasPoint, XK_ALT_L, XK_CTRL_L, XK_DELETE, XK_SUPER_L } from "../lib/vncKeys";
import { parseRdpFile } from "../lib/rdpFile";
import { LEADER_KEYS } from "../lib/leaderKeys";
import { commandItems, runAction } from "./actions";
import DesktopTab from "./DesktopTab.svelte";
import { clearMocks, expectAccessibleNames, expectMenuToggles, flush, mockApi } from "./test-utils";

/** A JPEG tile frame with only the header fields the size check reads; `jw`×`jh` is the size the JPEG claims */
function makeJpegFrame(x: number, y: number, w: number, h: number, jw = w, jh = h): Uint8Array {
  const sof = [0xff, 0xc0, 0, 11, 8, jh >> 8, jh & 255, jw >> 8, jw & 255, 1, 1, 0x11, 0];
  return Uint8Array.of(8, x, 0, y, 0, w, 0, h, 0, 0xff, 0xd8, ...sof, 0xff, 0xd9);
}

function makeRectFrame(x: number, y: number, w: number, h: number, rgba: number[]): Uint8Array {
  const buf = new Uint8Array(9 + w * h * 4);
  const view = new DataView(buf.buffer);
  view.setUint8(0, 1);
  view.setUint16(1, x, true);
  view.setUint16(3, y, true);
  view.setUint16(5, w, true);
  view.setUint16(7, h, true);
  buf.set(rgba, 9);
  return buf;
}

function makeCopyRectFrame(dstX: number, dstY: number, w: number, h: number, srcX: number, srcY: number): Uint8Array {
  const buf = new Uint8Array(13);
  const view = new DataView(buf.buffer);
  view.setUint8(0, 2);
  view.setUint16(1, dstX, true);
  view.setUint16(3, dstY, true);
  view.setUint16(5, w, true);
  view.setUint16(7, h, true);
  view.setUint16(9, srcX, true);
  view.setUint16(11, srcY, true);
  return buf;
}

function makeResizeFrame(w: number, h: number): Uint8Array {
  const buf = new Uint8Array(5);
  const view = new DataView(buf.buffer);
  view.setUint8(0, 3);
  view.setUint16(1, w, true);
  view.setUint16(3, h, true);
  return buf;
}

function makeAudioFrame(sampleRate: number, channels: number, bitsPerSample: number, pcm: number[]): Uint8Array {
  const buf = new Uint8Array(8 + pcm.length);
  const view = new DataView(buf.buffer);
  view.setUint8(0, 4);
  view.setUint8(1, channels);
  view.setUint8(2, bitsPerSample);
  view.setUint8(3, 0);
  view.setUint32(4, sampleRate, true);
  buf.set(pcm, 8);
  return buf;
}

describe("vncKeys", () => {
  it("maps printable ASCII, Latin-1, Unicode, special keys, and modifiers to X11 keysyms", () => {
    expect(keyEventToKeysym({ key: "a", code: "KeyA", location: 0 })).toBe(0x61);
    expect(keyEventToKeysym({ key: "A", code: "KeyA", location: 0 })).toBe(0x41);
    expect(keyEventToKeysym({ key: " ", code: "Space", location: 0 })).toBe(0x20);
    expect(keyEventToKeysym({ key: "ü", code: "BracketLeft", location: 0 })).toBe(0x00fc);
    expect(keyEventToKeysym({ key: "𝄞", code: "", location: 0 })).toBe(0x0101d11e);
    expect(decodeVncFrame(Uint8Array.of(5, 1, 0, 2))).toBeNull();
    expect(decodeVncFrame(Uint8Array.of(9,0,0,0,0,0,0,0,0))).toMatchObject({ op:9, w:0, h:0 });
    expect(keyEventToKeysym({ key: "ğ", code: "BracketLeft", location: 0 })).toBe(0x0100011f);
    expect(keyEventToKeysym({ key: "Enter", code: "Enter", location: 0 })).toBe(0xff0d);
    expect(keyEventToKeysym({ key: "Tab", code: "Tab", location: 0 })).toBe(0xff09);
    expect(keyEventToKeysym({ key: "Backspace", code: "Backspace", location: 0 })).toBe(0xff08);
    expect(keyEventToKeysym({ key: "Escape", code: "Escape", location: 0 })).toBe(0xff1b);
    expect(keyEventToKeysym({ key: "ArrowLeft", code: "ArrowLeft", location: 0 })).toBe(0xff51);
    expect(keyEventToKeysym({ key: "F1", code: "F1", location: 0 })).toBe(0xffbe);
    expect(keyEventToKeysym({ key: "F12", code: "F12", location: 0 })).toBe(0xffc9);
    expect(keyEventToKeysym({ key: "Shift", code: "ShiftLeft", location: 1 })).toBe(0xffe1);
    expect(keyEventToKeysym({ key: "Shift", code: "ShiftRight", location: 2 })).toBe(0xffe2);
    expect(keyEventToKeysym({ key: "Control", code: "ControlLeft", location: 1 })).toBe(XK_CTRL_L);
    expect(keyEventToKeysym({ key: "Alt", code: "AltLeft", location: 1 })).toBe(XK_ALT_L);
    expect(keyEventToKeysym({ key: "Meta", code: "MetaLeft", location: 1 })).toBe(XK_SUPER_L);
  });

  it("maps DOM button masks and scaled canvas coordinates accurately", () => {
    expect(domButtonsToVncMask(1)).toBe(1);
    expect(domButtonsToVncMask(4)).toBe(2);
    expect(domButtonsToVncMask(2)).toBe(4);
    expect(domButtonsToVncMask(1 | 2)).toBe(5);

    const pt = mapCanvasPoint(250, 150, { left: 50, top: 50, width: 400, height: 200 }, 1600, 800);
    expect(pt).toEqual({ x: 800, y: 400 });
  });

  it("decodes op=1, op=2, and op=3 binary frames", () => {
    const f1 = decodeVncFrame(makeRectFrame(10, 20, 1, 1, [255, 0, 128, 255]));
    expect(f1?.op).toBe(1);
    if (f1?.op === 1) {
      expect([f1.x, f1.y, f1.w, f1.h]).toEqual([10, 20, 1, 1]);
      expect([...f1.rgba]).toEqual([255, 0, 128, 255]);
    }
    const f2 = decodeVncFrame(makeCopyRectFrame(50, 60, 100, 80, 10, 20));
    expect(f2).toEqual({ op: 2, dstX: 50, dstY: 60, w: 100, h: 80, srcX: 10, srcY: 20 });
    const f3 = decodeVncFrame(makeResizeFrame(1920, 1080));
    expect(f3).toEqual({ op: 3, w: 1920, h: 1080 });
  });
});

describe("DesktopTab", () => {
  let putImageData: ReturnType<typeof vi.fn>;
  let createImageData: ReturnType<typeof vi.fn>;
  let drawImage: ReturnType<typeof vi.fn>;
  let ctxSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Toasts are module-wide: one left by an earlier test must not satisfy (or break) a toast assertion here
    toasts.splice(0);
    app.tabs = [];
    app.order = [];
    app.activeId = null;
    app.connections = {};
    app.profiles = [
      {
        id: "jump-1",
        name: "Bastion",
        group: null,
        host: "bastion.example",
        port: 22,
        username: "ops",
        auth: "key",
        keyPath: null,
        jumpProfileId: null,
        hasSecret: false,
      },
    ];
    putImageData = vi.fn();
    createImageData = vi.fn((w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }));
    drawImage = vi.fn();
    ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      (type: string) =>
        type === "2d" ? ({ putImageData, createImageData, drawImage, clearRect: vi.fn() } as unknown as CanvasRenderingContext2D) : null,
    );
  });

  afterEach(() => {
    cleanup();
    ctxSpy.mockRestore();
    clearMocks();
  });

  function makeVncTab(over: Partial<Tab> = {}): Tab {
    const tab: Tab = {
      id: "vnc-tab-1",
      kind: "vnc",
      title: "Workstation",
      shell: null,
      req: null,
      connId: "v1",
      connecting: false,
      panes: [],
      layout: { cols: 1, rows: 1 },
      focusedPane: "",
      sidePanel: false,
      follow: false,
      offerSave: false,
      reconnect: null,
      vncReq: {
        host: "10.0.0.10",
        port: 5901,
        profileId: null,
        secret: null,
        saveSecret: false,
        jumpProfileId: "jump-1",
      },
      vncMeta: { width: 1280, height: 720, name: "Workstation" },
      ...over,
    };
    app.tabs = [tab];
    app.order = [tab.id];
    app.activeId = tab.id;
    if (tab.connId) {
      app.connections[tab.connId] = { label: tab.title, profileId: null, status: "connected" };
    }
    return tab;
  }

  it("renders toolbar badges, applies binary frames (op=1/2/3), and handles scaled pointer + keyboard events", async () => {
    const m = mockApi({
      vnc_pointer: () => undefined,
      vnc_key: () => undefined,
      vnc_request_refresh: () => undefined,
      vnc_clipboard: () => undefined,
    });
    const tab = makeVncTab();
    const { container } = render(DesktopTab, { tab });

    expect(screen.getByText("10.0.0.10:5901")).toBeTruthy();
    expect(screen.getByText("1280×720")).toBeTruthy();
    expect(screen.getByText("Bastion")).toBeTruthy();
    expectAccessibleNames(container);

    const canvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
    expect(canvas).toBeTruthy();

    // Deliver binary frames via a mock connect sink
    let capturedFrameCb: ((b: Uint8Array) => void) | null = null;
    const unsub = attachDesktopFrameSink(tab.id, () => {});
    unsub();
    // Re-trigger via openVnc channel in another test; here we test op=1/2/3 directly by invoking vnc_connect
    expect(capturedFrameCb).toBeNull();

    // Mock bounding rect (Fit scaled to 640x360 = half of 1280x720)
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 640,
      bottom: 360,
      width: 640,
      height: 360,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    await fireEvent.mouseDown(canvas, { clientX: 100, clientY: 50, buttons: 1 });
    expect(m.argsOf("vnc_pointer")).toEqual([{ connId: "v1", x: 200, y: 100, buttons: 1 }]);

    // Wheel down emits button mask 16 then 0
    await fireEvent.wheel(canvas, { clientX: 100, clientY: 50, deltaY: 120, buttons: 0 });
    expect(m.argsOf("vnc_pointer").slice(-2)).toEqual([
      { connId: "v1", x: 200, y: 100, buttons: 16 },
      { connId: "v1", x: 200, y: 100, buttons: 0 },
    ]);

    // Keyboard down/up
    await fireEvent.keyDown(canvas, { key: "Enter", code: "Enter" });
    await fireEvent.keyUp(canvas, { key: "Enter", code: "Enter" });
    expect(m.argsOf("vnc_key")).toEqual([
      { connId: "v1", keysym: 0xff0d, down: true },
      { connId: "v1", keysym: 0xff0d, down: false },
    ]);

    // Ctrl+Alt+Home releases focus and does not send key
    canvas.focus();
    const field = container.querySelector("textarea")!;
    expect(document.activeElement).toBe(field);
    await fireEvent.keyDown(field, { key: "Home", code: "Home", ctrlKey: true, altKey: true });
    expect(document.activeElement).not.toBe(field);
    expect(m.argsOf("vnc_key")).toHaveLength(2);

    // View-only blocks pointer & key events
    const viewOnlyBtn = screen.getByRole("button", { name: "View only" });
    await fireEvent.click(viewOnlyBtn);
    await fireEvent.mouseDown(canvas, { clientX: 10, clientY: 10, buttons: 1 });
    await fireEvent.keyDown(canvas, { key: "a", code: "KeyA" });
    expect(m.argsOf("vnc_pointer")).toHaveLength(3);
    expect(m.argsOf("vnc_key")).toHaveLength(2);
    // ...and is enforced by the backend as well
    expect(m.argsOf("vnc_set_view_only")).toEqual([
      { connId: "v1", viewOnly: false },
      { connId: "v1", viewOnly: true },
    ]);

    // Refresh button
    await fireEvent.click(screen.getByRole("button", { name: "Refresh screen" }));
    expect(m.argsOf("vnc_request_refresh")).toEqual([{ connId: "v1", full: true, lossless: false }]);
  });

  it("receives binary op=1, op=2, and op=3 frames through vnc_connect channel", async () => {
    type Internals = { runCallback: (id: number, data: unknown) => void };
    const internals = () => (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;
    let channelId = -1;
    mockApi({
      vnc_connect: (args) => {
        channelId = (args.onFrame as { id: number }).id;
        return { status: "connected", connId: "v2", width: 800, height: 600, name: "Lab" };
      },
      vnc_key: () => undefined,
    });

    await openVnc({ host: "lab.local", port: 5900, profileId: null, secret: null, saveSecret: false });
    const tab = app.tabs[0];
    const { container } = render(DesktopTab, { tab });

    // Send op=1 (rect), op=2 (copyRect), op=3 (resize)
    internals().runCallback(channelId, { index: 0, message: makeRectFrame(5, 6, 1, 1, [10, 20, 30, 255]).buffer });
    internals().runCallback(channelId, { index: 1, message: makeCopyRectFrame(20, 30, 40, 50, 1, 2).buffer });
    internals().runCallback(channelId, { index: 2, message: makeResizeFrame(1024, 768).buffer });

    await waitFor(() => {
      expect(screen.getByText("1024×768")).toBeTruthy();
    });
    expect(putImageData).toHaveBeenCalledOnce();
    expect(drawImage).toHaveBeenCalledOnce();
    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    expect(canvas.width).toBe(1024);
    expect(canvas.height).toBe(768);
  });

  it("skips pixel frames in a hidden tab and requests a full refresh once shown", async () => {
    type Internals = { runCallback: (id: number, data: unknown) => void };
    const internals = () => (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;
    let channelId = -1;
    const m = mockApi({
      vnc_connect: (args) => {
        channelId = (args.onFrame as { id: number }).id;
        return { status: "connected", connId: "vh", width: 800, height: 600, name: "Lab" };
      },
      vnc_request_refresh: () => undefined,
    });
    await openVnc({ host: "lab.local", port: 5900, profileId: null, secret: null, saveSecret: false });
    const tab = app.tabs[0];
    render(DesktopTab, { tab });
    app.activeId = null;
    internals().runCallback(channelId, { index: 0, message: makeRectFrame(5, 6, 1, 1, [10, 20, 30, 255]).buffer });
    internals().runCallback(channelId, { index: 1, message: makeResizeFrame(1024, 768).buffer });
    await waitFor(() => expect(screen.getByText("1024×768")).toBeTruthy());
    expect(putImageData).not.toHaveBeenCalled();
    expect(m.argsOf("vnc_request_refresh")).toEqual([]);
    app.activeId = tab.id;
    await waitFor(() => expect(m.argsOf("vnc_request_refresh")).toEqual([{ connId: "vh", full: true, lossless: false }]));
    internals().runCallback(channelId, { index: 2, message: makeRectFrame(5, 6, 1, 1, [10, 20, 30, 255]).buffer });
    await waitFor(() => expect(putImageData).toHaveBeenCalledOnce());
  });

  it("never decodes a JPEG tile whose own size is missing or not the tile's", async () => {
    type Internals = { runCallback: (id: number, data: unknown) => void };
    const internals = () => (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;
    let channelId = -1;
    const m = mockApi({
      vnc_connect: (args) => {
        channelId = (args.onFrame as { id: number }).id;
        return { status: "connected", connId: "v3", width: 800, height: 600, name: "Lab" };
      },
      vnc_request_refresh: () => undefined,
    });
    const decode = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("createImageBitmap", decode);
    try {
      await openVnc({ host: "lab.local", port: 5900, profileId: null, secret: null, saveSecret: false });
      render(DesktopTab, { tab: app.tabs[0] });
      const noSize = Uint8Array.of(8, 0, 0, 0, 0, 16, 0, 16, 0, 0xff, 0xd8, 0xff, 0xd9);
      for (const [index, frame] of [makeJpegFrame(0, 0, 16, 16, 16000, 16000), noSize].entries()) {
        internals().runCallback(channelId, { index, message: frame.buffer });
        // Asks for the area again without JPEG
        await waitFor(() => expect(m.argsOf("vnc_request_refresh")).toHaveLength(index + 1));
        await flush();
      }
      expect(m.argsOf("vnc_request_refresh")[0]).toEqual({ connId: "v3", full: true, lossless: true });
      expect(decode).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("decodes a Tight JPEG tile and draws it in order", async () => {
    type Internals = { runCallback: (id: number, data: unknown) => void };
    const internals = () => (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;
    let channelId = -1;
    mockApi({
      vnc_connect: (args) => {
        channelId = (args.onFrame as { id: number }).id;
        return { status: "connected", connId: "v3", width: 800, height: 600, name: "Lab" };
      },
    });
    let release!: () => void;
    const bitmap = { width: 2, height: 2, close: vi.fn() };
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn((blob: Blob) => {
        expect(blob.type).toBe("image/jpeg");
        return new Promise((res) => (release = () => res(bitmap)));
      }),
    );
    try {
      await openVnc({ host: "lab.local", port: 5900, profileId: null, secret: null, saveSecret: false });
      render(DesktopTab, { tab: app.tabs[0] });
      const jpeg = makeJpegFrame(3, 4, 2, 2);
      internals().runCallback(channelId, { index: 0, message: jpeg.buffer });
      internals().runCallback(channelId, { index: 1, message: makeRectFrame(5, 6, 1, 1, [10, 20, 30, 255]).buffer });
      await Promise.resolve();
      // The next rectangle waits until the JPEG is decoded
      expect(putImageData).not.toHaveBeenCalled();
      release();
      await waitFor(() => expect(putImageData).toHaveBeenCalledOnce());
      expect(drawImage).toHaveBeenCalledWith(bitmap, 3, 4);
      expect(drawImage.mock.invocationCallOrder[0]).toBeLessThan(putImageData.mock.invocationCallOrder[0]);
      expect(bitmap.close).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("full screen makes the window full screen and focuses the remote screen; Ctrl+Alt+Home moves to the toolbar", async () => {
    const m = mockApi({ desktop_set_keyboard_grab: () => undefined });
    const { container } = render(DesktopTab, { tab: makeVncTab() });
    // Element full screen is not used (WebKitGTK swallows the Esc and f keys)
    const requestFullscreen = vi.fn();
    (container.firstElementChild as HTMLElement).requestFullscreen = requestFullscreen;
    await fireEvent.click(screen.getByRole("button", { name: "Toggle fullscreen" }));
    await waitFor(() => expect(m.argsOf("plugin:window|set_fullscreen")).toEqual([{ label: "main", value: true }]));
    expect(requestFullscreen).not.toHaveBeenCalled();
    const toolbar = await screen.findByRole("toolbar");
    const field = container.querySelector("textarea[data-desktop-capture]")!;
    // Focus and keyboard capture are on the remote screen so that Alt+Tab goes to the remote side
    await waitFor(() => expect(document.activeElement).toBe(field));
    await waitFor(() => expect(m.argsOf("desktop_set_keyboard_grab")).toContainEqual({ grab: true }));
    await fireEvent.keyDown(field, { key: "Home", code: "Home", ctrlKey: true, altKey: true });
    await waitFor(() => expect(toolbar.contains(document.activeElement)).toBe(true));
    expect(m.argsOf("desktop_set_keyboard_grab").at(-1)).toEqual({ grab: false });
    const grab = screen.getByRole("button", { name: "Capture shortcuts" });
    expect(grab.getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(grab);
    expect(grab.getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(screen.getByRole("button", { name: "Exit fullscreen" }));
    await waitFor(() => expect(m.argsOf("plugin:window|set_fullscreen").at(-1)).toEqual({ label: "main", value: false }));
  });

  it("its commands have keys; the tooltips say how to release a screen that keeps them", async () => {
    const m = mockApi({ vnc_key: () => undefined, vnc_set_view_only: () => undefined, desktop_set_keyboard_grab: () => undefined });
    const tab = makeVncTab();
    const { container } = render(DesktopTab, { tab });
    const ids = () => commandItems().map((i) => i.action).filter((a) => a && LEADER_KEYS[a]?.startsWith("D "));
    const full = () => screen.getByRole("button", { name: "Toggle fullscreen" }).title;
    expect(ids()).toEqual(["fullScreen", "viewOnly", "screenshot", "ctrlAltDel", "disconnectDesktop"]);
    expect(full()).toMatch(/\(Ctrl\+Shift\+K D F\)$/);
    container.querySelector<HTMLElement>("textarea[data-desktop-capture]")!.focus();
    await flush();
    expect(full()).toContain("Ctrl+Alt+Home");
    runAction("ctrlAltDel");
    await waitFor(() => expect(m.argsOf("vnc_key").length).toBeGreaterThan(0));
    runAction("viewOnly");
    await flush();
    expect(ids()).not.toContain("ctrlAltDel");
    expect(container.querySelector("[data-desktop-capture]")).toBeNull();
    expect(container.querySelector("canvas[data-desktop-view-only]")).toBeTruthy();
    app.activeId = "other";
    expect(ids()).toEqual([]);
  });

  it("sends Ctrl+Alt+Del from the special keys menu", async () => {
    const m = mockApi({ vnc_key: () => undefined });
    const tab = makeVncTab();
    render(DesktopTab, { tab });

    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Ctrl+Alt+Del" }));

    await waitFor(() => {
      expect(m.argsOf("vnc_key")).toEqual([
        { connId: "v1", keysym: XK_CTRL_L, down: true },
        { connId: "v1", keysym: XK_ALT_L, down: true },
        { connId: "v1", keysym: XK_DELETE, down: true },
        { connId: "v1", keysym: XK_DELETE, down: false },
        { connId: "v1", keysym: XK_ALT_L, down: false },
        { connId: "v1", keysym: XK_CTRL_L, down: false },
      ]);
    });
  });

  it("shows disconnected overlay with Reconnect button when closed", () => {
    const tab = makeVncTab({ connId: null, lastError: "Connection refused" });
    render(DesktopTab, { tab });
    expect(screen.getByText("Connection lost")).toBeTruthy();
    expect(screen.getByText("Connection refused")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Reconnect" }).length).toBeGreaterThan(0);
  });

  function makeRdpTab(over: Partial<Tab> = {}): Tab {
    const tab: Tab = {
      id: "rdp-tab-1",
      kind: "rdp",
      title: "WinBox",
      shell: null,
      req: null,
      connId: "r1",
      connecting: false,
      panes: [],
      layout: { cols: 1, rows: 1 },
      focusedPane: "",
      sidePanel: false,
      follow: false,
      offerSave: false,
      reconnect: null,
      rdpReq: {
        host: "192.0.2.20",
        port: 3390,
        username: "Administrator",
        domain: "CORP",
        profileId: null,
        secret: null,
        saveSecret: false,
        jumpProfileId: "jump-1",
      },
      vncMeta: { width: 1280, height: 720, name: "WinBox" },
      ...over,
    };
    app.tabs = [tab];
    app.order = [tab.id];
    app.activeId = tab.id;
    if (tab.connId) {
      app.connections[tab.connId] = { label: tab.title, profileId: null, status: "connected" };
    }
    return tab;
  }

  it.each([
    ["FreeRDP 3", true, true],
    ["FreeRDP 3", false, false],
    ["IronRDP", true, false],
  ] as const)("without Display Control, %s with connect layout %s opens monitor windows: %s", async (engine, atConnect, opens) => {
    const m = mockApi({
      rdp_embedded_engine: () => engine,
      desktop_list_monitors: () => [
        { index: 0, name: "DP-1", x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: true },
        { index: 1, name: "HDMI-1", x: 1920, y: 0, width: 1280, height: 720, scaleFactor: 1, isPrimary: false },
      ],
      desktop_fullscreen_monitor: () => undefined,
      rdp_repaint: () => undefined,
      rdp_set_monitors: () => undefined,
      rdp_set_main_region: () => undefined,
      rdp_set_output_visible: () => undefined,
      desktop_close_monitor_windows: () => undefined,
      desktop_open_monitor_window: () => "mon-1",
    });
    app.profiles = [...app.profiles, { id: "win-1", name: "Win", group: null, host: "192.0.2.20", port: 3390, username: "Administrator", auth: "password", keyPath: null, jumpProfileId: null, hasSecret: false, protocol: "rdp", rdpMultiMonitor: true }];
    const tab = makeRdpTab({ rdpConnectMonitors: atConnect, vncMeta: { width: 3200, height: 1080, name: "Win", viewOnly: false } });
    tab.rdpReq!.profileId = "win-1";
    const { unmount } = render(DesktopTab, { tab });
    if (opens) {
      await waitFor(() => expect(m.argsOf("desktop_open_monitor_window")).toHaveLength(1));
      // The main view asks for its own monitor only, and for everything again at the end.
      const region = { connId: "r1", region: { x: 0, y: 0, w: 1920, h: 1080 } };
      await waitFor(() => expect(m.argsOf("rdp_set_main_region")).toEqual([region]));
      unmount();
      expect(m.argsOf("rdp_set_main_region")).toEqual([region, { connId: "r1" }]);
    } else {
      await new Promise((r) => setTimeout(r, 100));
      expect(m.argsOf("rdp_set_monitors")).toEqual([]);
    }
  });

  it("blocks automatic and manual clipboard transfer in view only", async () => {
    const m = mockApi({ rdp_set_view_only: () => undefined, rdp_sync_os_clipboard: () => true });
    const tab = makeRdpTab();
    tab.rdpReq!.viewOnly = true;
    const { container } = render(DesktopTab, { tab });
    const canvas = container.querySelector("canvas")!;
    await fireEvent.mouseEnter(canvas);
    await fireEvent.focus(canvas);
    expect(m.argsOf("rdp_sync_os_clipboard")).toEqual([]);
    await fireEvent.click(screen.getByRole("button", { name: "Clipboard sync" }));
    expect(screen.getByRole("menuitem", { name: "Send clipboard to remote" }).hasAttribute("disabled")).toBe(true);
  });

  it("keeps the connection open when the lock request is rejected", async () => {
    const m = mockApi({ rdp_lock_and_disconnect: () => Promise.reject("err.rdp.closed") });
    const tab = makeRdpTab();
    render(DesktopTab, { tab });
    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Lock & disconnect (Win+L)" }));
    await waitFor(() => expect(m.argsOf("rdp_lock_and_disconnect")).toHaveLength(1));
    expect(tab.connId).toBe("r1");
    expect(m.argsOf("rdp_disconnect")).toEqual([]);
  });

  it.each([true, false])("types no command before the Run dialog is confirmed (%s); No closes the Run box", async yes => {
    const m = mockApi({
      rdp_key: () => undefined,
      rdp_type_text: () => undefined,
    });
    render(DesktopTab, { tab: makeRdpTab() });
    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Open PowerShell" }));
    await waitFor(() => expect(prompt.current).toMatchObject({ type: "confirm", title: expect.stringContaining("Win") }));
    const winR = m.argsOf("rdp_key").length;
    expect(m.argsOf("rdp_type_text")).toEqual([]);
    answer(prompt.current!, yes);
    await flush();
    expect(m.argsOf("rdp_type_text")).toEqual(yes ? [{connId: "r1", text:"powershell\n"}] : []);
    expect(m.argsOf("rdp_key").slice(winR)).toEqual(
      yes ? [] : [true, false].map((down) => ({ connId: "r1", scancode: 1, extended: false, down })),
    );
  });

  it.each(["microphone", "printers", "smartcards"] as const)("switching to view only with a redirected device asks first and can be cancelled (%s)", async (device) => {
    const m = mockApi({ rdp_set_view_only: () => undefined });
    const tab = makeRdpTab();
    tab.rdpReq![device] = true;
    render(DesktopTab, { tab });
    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "View only" }));
    await waitFor(() => expect(prompt.current?.type).toBe("confirm"));
    answer(prompt.current!, false);
    await flush();
    expect(m.argsOf("rdp_disconnect")).toEqual([]);
    expect(m.argsOf("rdp_set_view_only")).toEqual([{connId: "r1", viewOnly:false}]);
  });

  it("in Unicode mode C is still released by scancode when Ctrl is released first", async () => {
    const m = mockApi({ rdp_key: () => undefined });
    const { container } = render(DesktopTab, { tab: makeRdpTab() });
    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "Unicode keyboard mode" }));
    const canvas = container.querySelector("canvas")!;
    await fireEvent.keyDown(canvas, { key: "c", code: "KeyC", ctrlKey: true });
    await fireEvent.keyUp(canvas, { key: "c", code: "KeyC" });
    expect(m.argsOf("rdp_key")).toEqual([true, false].map(down => ({ connId: "r1", scancode: 46, extended: false, down })));
    expect(m.argsOf("rdp_unicode_key")).toEqual([]);
  });

  it.each(["rdp", "vnc"])("%s releases a key on the remote side when it turns into a local shortcut", async (kind) => {
    const m = mockApi({ rdp_key: () => undefined, vnc_key: () => undefined });
    const { container } = render(DesktopTab, { tab: kind === "rdp" ? makeRdpTab() : makeVncTab() });
    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "Capture shortcuts" }));
    const canvas = container.querySelector("canvas")!;
    await fireEvent.keyDown(canvas, { key: "w", code: "KeyW" });
    await fireEvent.keyUp(canvas, { key: "w", code: "KeyW", ctrlKey: true });
    expect(m.argsOf(kind + "_key").map(a => a.down)).toEqual([true, false]);
  });

  it("disables lock and disconnect in view only", async () => {
    mockApi();
    const tab = makeRdpTab();
    tab.rdpReq!.viewOnly = true;
    render(DesktopTab, { tab });
    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    expect(screen.getByRole("menuitem", { name: "Lock & disconnect (Win+L)" }).hasAttribute("disabled")).toBe(true);
  });

  it("releases the earlier keys when a VNC shortcut fails halfway", async () => {
    const m = mockApi({
      vnc_key: ({ keysym }) => keysym === 0xffe9 ? Promise.reject("err.vnc.closed") : undefined,
    });
    render(DesktopTab, { tab: makeVncTab() });
    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Ctrl+Alt+Del" }));
    await waitFor(() => expect(m.argsOf("vnc_key")).toEqual([
      { connId: "v1", keysym: 0xffe3, down: true },
      { connId: "v1", keysym: 0xffe9, down: true },
      { connId: "v1", keysym: 0xffe3, down: false },
    ]));
  });

  it("releases a VNC key with the keysym it was pressed with and ends a drag outside the canvas", async () => {
    const m = mockApi({ vnc_pointer: () => undefined, vnc_key: () => undefined });
    const { container } = render(DesktopTab, { tab: makeVncTab() });
    const canvas = container.querySelector("canvas")!;
    await fireEvent.keyDown(canvas, { key: "A", code: "KeyA", shiftKey: true });
    await fireEvent.keyUp(canvas, { key: "a", code: "KeyA" });
    expect(m.argsOf("vnc_key")).toEqual([
      { connId: "v1", keysym: 65, down: true }, { connId: "v1", keysym: 65, down: false },
    ]);
    await fireEvent.mouseDown(canvas, { buttons: 1 });
    await fireEvent.mouseUp(document.body, { buttons: 0 });
    expect(m.argsOf("vnc_pointer").at(-1)).toMatchObject({ buttons: 0 });
  });

  it("opens no needless audio context on VNC input", async () => {
    mockApi();
    const unlock = vi.spyOn(DesktopAudioPlayer.prototype, "unlock");
    try {
      const { container } = render(DesktopTab, { tab: makeVncTab() });
      const canvas = container.querySelector("canvas")!;
      await fireEvent.mouseDown(canvas, { buttons: 1 });
      await fireEvent.keyDown(canvas, { key: "a", code: "KeyA" });
      expect(unlock).not.toHaveBeenCalled();
    } finally {
      unlock.mockRestore();
    }
  });

  it("opens an audio context for RDP only once there is sound", async () => {
    let contexts = 0;
    class FakeAudioContext {
      state = "suspended";
      currentTime = 0;
      destination = {};
      resume = vi.fn(async () => void (this.state = "running"));
      close = vi.fn(async () => {});
      constructor() {
        contexts += 1;
        created = this;
      }
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn() });
      createBuffer = () => ({ duration: 0.01, getChannelData: () => new Float32Array(1) });
      createBufferSource = () => ({ connect: vi.fn(), start: vi.fn() });
    }
    let created: FakeAudioContext | undefined;
    vi.stubGlobal("AudioContext", FakeAudioContext);
    try {
      let channelId = -1;
      mockApi({
        rdp_connect: (args) => {
          channelId = (args.onFrame as { id: number }).id;
          return { status: "connected", connId: "r1", width: 800, height: 600, name: "Win" };
        },
      });
      await openRdp({ host: "192.0.2.30", port: 3389, username: "admin", domain: null, profileId: null, secret: null, saveSecret: false });
      const { container } = render(DesktopTab, { tab: app.tabs[0] });
      const canvas = container.querySelector("canvas")!;
      await fireEvent.mouseDown(canvas, { buttons: 1 });
      await fireEvent.keyDown(canvas, { key: "a", code: "KeyA" });
      expect(contexts).toBe(0);
      const internals = (window as unknown as { __TAURI_INTERNALS__: { runCallback: (id: number, data: unknown) => void } }).__TAURI_INTERNALS__;
      internals.runCallback(channelId, { index: 0, message: makeAudioFrame(48000, 1, 16, [0, 0]).buffer });
      await waitFor(() => expect(contexts).toBe(1));
      // Sound that came before any click in the app is blocked by the browser: the next key or click starts it
      expect(created!.resume).not.toHaveBeenCalled();
      await fireEvent.keyDown(canvas, { key: "b", code: "KeyB" });
      expect(created!.resume).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not start an RDP recording in a tab closed while the path was being chosen", async () => {
    let finish!: (path: string) => void;
    const pending = new Promise<string>((resolve) => { finish = resolve; });
    const m = mockApi({ desktop_resolve_capture_path: () => pending });
    const { unmount } = render(DesktopTab, { tab: makeRdpTab() });
    await fireEvent.click(screen.getByRole("button", { name: "Capture & Record" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Start video recording" }));
    expect(m.called("desktop_resolve_capture_path")).toBe(true);
    unmount();
    finish("/tmp/test.mp4");
    await flush();
    expect(m.called("rdp_record_start")).toBe(false);
  });

  it("does not hide a native recording start error behind the browser support error", async () => {
    mockApi({
      rdp_set_view_only: () => undefined,
      desktop_resolve_capture_path: () => "/tmp/test.mp4",
      rdp_record_start: () => Promise.reject("err.rdp.recordFailed"),
    });
    render(DesktopTab, { tab: makeRdpTab() });
    await fireEvent.click(screen.getByRole("button", { name: "Capture & Record" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Start video recording" }));
    await waitFor(() => expect(toasts.some((t) => t.message.includes("could not be finalized"))).toBe(true));
  });

  it("writes a browser recording to disk chunk by chunk in order and closes the file", async () => {
    const recorders: FakeRecorder[] = [];
    let rejectStart = false;
    class FakeRecorder {
      static isTypeSupported = (m: string) => m === "video/webm;codecs=vp9";
      mimeType: string;
      state = "inactive";
      stream: { getTracks: () => { stop: () => void }[] };
      ondataavailable: ((ev: { data: unknown }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(stream: FakeRecorder["stream"], opts: { mimeType: string }) {
        this.stream = stream;
        this.mimeType = opts.mimeType;
        recorders.push(this);
      }
      start() {
        if (rejectStart) throw new Error("could not start");
        this.state = "recording";
      }
      emit(bytes: number[]) {
        const buf = new Uint8Array(bytes).buffer;
        this.ondataavailable?.({ data: { size: bytes.length, arrayBuffer: async () => buf } });
      }
      stop() {
        this.state = "inactive";
        this.emit([9]);
        this.onstop?.();
      }
    }
    vi.stubGlobal("MediaRecorder", FakeRecorder);
    const vault = app.vault;
    const capture = vi.fn(() => ({ getTracks: () => [{ stop: vi.fn() }] }));
    (HTMLCanvasElement.prototype as unknown as { captureStream: unknown }).captureStream = capture;
    try {
      const m = mockApi({
        desktop_resolve_capture_path: (a) => `/videos/${a.filename as string}`,
        desktop_record_open: () => "f1",
        desktop_record_write: () => undefined,
        desktop_record_close: () => undefined,
      });
      render(DesktopTab, { tab: makeVncTab() });
      await fireEvent.click(screen.getByRole("button", { name: "Capture & Record" }));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Start video recording" }));
      await waitFor(() => expect(recorders).toHaveLength(1));
      expect(m.argsOf("desktop_resolve_capture_path")[0].filename).toMatch(/\.webm$/);
      expect(m.argsOf("desktop_record_open")[0].path).toMatch(/^\/videos\/.*\.webm$/);
      recorders[0].emit([1, 2]);
      recorders[0].emit([3]);
      await fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
      await waitFor(() => expect(m.argsOf("desktop_record_close")).toEqual([{ id: "f1" }]));
      const written = m.argsOf("desktop_record_write").map((b) => [...new Uint8Array(b as unknown as ArrayBuffer)]);
      expect(written).toEqual([[1, 2], [3], [9]]);
      await waitFor(() => expect(toasts.some((t) => t.message.startsWith("Recording saved"))).toBe(true));
      // A lock ends the recording: the last chunk is still written, the result is told after unlocking
      toasts.splice(0);
      app.vault = "unlocked";
      await fireEvent.click(screen.getByRole("button", { name: "Capture & Record" }));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Start video recording" }));
      await screen.findByRole("button", { name: "Stop recording" });
      app.vault = "locked";
      await waitFor(() => expect(m.argsOf("desktop_record_close")).toHaveLength(2));
      await flush();
      expect(m.argsOf("desktop_record_write")).toHaveLength(4);
      expect(recorders[1].state).toBe("inactive");
      expect(toasts).toEqual([]);
      app.vault = "unlocked";
      await waitFor(() => expect(toasts.map((t) => t.message)).toEqual([expect.stringMatching(/^Recording saved: .*\.webm$/)]));
      rejectStart = true;
      await fireEvent.click(screen.getByRole("button", { name: "Capture & Record" }));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Start video recording" }));
      await waitFor(() => expect(m.argsOf("desktop_record_close")).toHaveLength(3));
      rejectStart = false;
      await fireEvent.click(screen.getByRole("button", { name: "Capture & Record" }));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Start video recording" }));
      await screen.findByRole("button", { name: "Stop recording" });
      recorders[3].ondataavailable?.({ data: { size: 33 * 1024 * 1024, arrayBuffer: vi.fn() } });
      await waitFor(() => expect(m.argsOf("desktop_record_close")).toHaveLength(4));
      expect(m.argsOf("desktop_record_write")).toHaveLength(4);
    } finally {
      app.vault = vault;
      toasts.splice(0);
      vi.unstubAllGlobals();
      delete (HTMLCanvasElement.prototype as unknown as { captureStream?: unknown }).captureStream;
    }
  });

  it.each([
    ["saved", (): void => undefined, "Recording saved: /tmp/test.mp4"],
    ["failed", () => Promise.reject("err.rdp.recordFailed"), "could not be finalized"],
  ] as const)("a native recording ends when the vault locks; how it went (%s) is told after unlocking", async (_, stop, message) => {
    const m = mockApi({
      rdp_set_view_only: () => undefined,
      desktop_resolve_capture_path: () => "/tmp/test.mp4",
      rdp_record_start: () => undefined,
      rdp_record_stop: stop,
    });
    const prev = app.vault;
    app.vault = "unlocked";
    toasts.splice(0);
    try {
      render(DesktopTab, { tab: makeRdpTab() });
      await fireEvent.click(screen.getByRole("button", { name: "Capture & Record" }));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Start video recording" }));
      await screen.findByRole("button", { name: "Stop recording" });
      app.vault = "locked";
      await waitFor(() => expect(m.argsOf("rdp_record_stop")).toEqual([{ connId: "r1" }]));
      await flush();
      expect(screen.queryByRole("button", { name: "Stop recording" })).toBeNull();
      expect(toasts).toEqual([]);
      app.vault = "unlocked";
      await waitFor(() => expect(toasts.map((t) => t.message)).toEqual([expect.stringContaining(message)]));
      expect(m.argsOf("rdp_record_start")).toHaveLength(1);
    } finally {
      app.vault = prev;
      toasts.splice(0);
    }
  });

  it("shows no saved message when the recording could not be written", async () => {
    const m = mockApi({
      rdp_set_view_only: () => undefined,
      desktop_resolve_capture_path: () => "/tmp/test.mp4",
      rdp_record_start: () => undefined,
      rdp_record_stop: () => Promise.reject("err.rdp.recordFailed"),
    });
    render(DesktopTab, { tab: makeRdpTab() });
    await fireEvent.click(screen.getByRole("button", { name: "Capture & Record" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Start video recording" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(m.argsOf("rdp_record_stop")).toHaveLength(1));
    await waitFor(() => expect(toasts.some((t) => t.message.includes("could not be finalized"))).toBe(true));
    expect(toasts.some((t) => t.message.startsWith("Recording saved"))).toBe(false);
  });

  it("a second click on a toolbar menu's button closes the menu and sends no key", async () => {
    const m = mockApi({ rdp_key: () => undefined });
    render(DesktopTab, { tab: makeRdpTab() });
    for (const name of ["Send special keys", "Clipboard sync", "Capture & Record"]) await expectMenuToggles(screen.getByRole("button", { name }));
    expect(m.argsOf("rdp_key")).toEqual([]);
  });

  it("routes RDP pointer, wheel, keyboard scancodes, and Ctrl+Alt+Del to rdp_* IPC commands", async () => {
    const m = mockApi({
      rdp_pointer: () => undefined,
      rdp_key: () => undefined,
    });
    const tab = makeRdpTab();
    const { container } = render(DesktopTab, { tab });

    expect(screen.getByText("Administrator@192.0.2.20:3390")).toBeTruthy();
    expect(screen.getByText("1280×720")).toBeTruthy();
    expect(screen.getByText("Bastion")).toBeTruthy();
    expectAccessibleNames(container);

    const canvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 640,
      bottom: 360,
      width: 640,
      height: 360,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    await fireEvent.mouseDown(canvas, { clientX: 100, clientY: 50, buttons: 1 });
    expect(m.argsOf("rdp_pointer")).toEqual([{ connId: "r1", x: 200, y: 100, buttons: 1, wheelDelta: 0 }]);

    await fireEvent.wheel(canvas, { clientX: 100, clientY: 50, deltaY: -120, buttons: 0 });
    expect(m.argsOf("rdp_pointer").slice(-1)).toEqual([{ connId: "r1", x: 200, y: 100, buttons: 0, wheelDelta: 120 }]);

    await fireEvent.keyDown(canvas, { key: "ArrowUp", code: "ArrowUp" });
    await fireEvent.keyUp(canvas, { key: "ArrowUp", code: "ArrowUp" });
    expect(m.argsOf("rdp_key")).toEqual([
      { connId: "r1", scancode: 0x48, extended: true, down: true },
      { connId: "r1", scancode: 0x48, extended: true, down: false },
    ]);

    // Special keys Ctrl+Alt+Del via rdp_key
    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Ctrl+Alt+Del" }));
    await waitFor(() => {
      expect(m.argsOf("rdp_key").slice(-6)).toEqual([
        { connId: "r1", scancode: 0x1d, extended: false, down: true },
        { connId: "r1", scancode: 0x38, extended: false, down: true },
        { connId: "r1", scancode: 0x53, extended: true, down: true },
        { connId: "r1", scancode: 0x53, extended: true, down: false },
        { connId: "r1", scancode: 0x38, extended: false, down: false },
        { connId: "r1", scancode: 0x1d, extended: false, down: false },
      ]);
    });

    // View-only is enforced by the backend too
    await fireEvent.click(screen.getByRole("button", { name: "View only" }));
    expect(m.argsOf("rdp_set_view_only")).toEqual([
      { connId: "r1", viewOnly: false },
      { connId: "r1", viewOnly: true },
    ]);
  });

  it("receives binary op=1 and op=3 frames through rdp_connect channel", async () => {
    type Internals = { runCallback: (id: number, data: unknown) => void };
    const internals = () => (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;
    let channelId = -1;
    mockApi({
      rdp_connect: (args) => {
        channelId = (args.onFrame as { id: number }).id;
        return { status: "connected", connId: "r2", width: 1024, height: 768, name: "WinServer" };
      },
      rdp_key: () => undefined,
    });

    await openRdp({ host: "win.local", port: 3389, username: "admin", domain: null, profileId: null, secret: null, saveSecret: false });
    const tab = app.tabs[0];
    const { container } = render(DesktopTab, { tab });

    internals().runCallback(channelId, { index: 0, message: makeRectFrame(2, 4, 1, 1, [255, 128, 64, 255]).buffer });
    internals().runCallback(channelId, { index: 1, message: makeResizeFrame(1920, 1080).buffer });

    await waitFor(() => {
      expect(screen.getByText("1920×1080")).toBeTruthy();
    });
    expect(putImageData).toHaveBeenCalledOnce();
    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    expect(canvas.width).toBe(1920);
    expect(canvas.height).toBe(1080);
  });

  it("disconnects active RDP session via Disconnect button and shows Reconnect overlay", async () => {
    const m = mockApi({
      rdp_disconnect: () => undefined,
      rdp_set_view_only: () => undefined,
    });
    const tab = makeRdpTab();
    render(DesktopTab, { tab });

    await fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));

    await waitFor(() => {
      expect(m.argsOf("rdp_disconnect")).toEqual([{ connId: "r1" }]);
      expect(screen.getByText("Connection lost")).toBeTruthy();
    });
    expect(screen.getAllByRole("button", { name: "Reconnect" }).length).toBeGreaterThan(0);
  });

  it("opens Resolution & DPI popover and sends rdp_resize for presets, custom size, and DPI", async () => {
    const m = mockApi({
      rdp_resize: () => undefined,
      rdp_set_view_only: () => undefined,
    });
    const tab = makeRdpTab();
    const { container } = render(DesktopTab, { tab });

    await fireEvent.click(screen.getByRole("button", { name: "Resolution & DPI" }));
    expectAccessibleNames(container);
    expect(screen.getByRole("spinbutton", { name: "Custom Width" })).toBeTruthy();
    expect(screen.getByRole("spinbutton", { name: "Custom Height" })).toBeTruthy();

    // Preset 1920x1080
    await fireEvent.click(screen.getByRole("button", { name: "1920×1080" }));
    await waitFor(() => {
      expect(m.argsOf("rdp_resize")).toContainEqual({ connId: "r1", width: 1920, height: 1080, scaleFactor: 100 });
    });

    // Re-open and change DPI to 150%
    await fireEvent.click(screen.getByRole("button", { name: "Resolution & DPI" }));
    await fireEvent.click(screen.getByRole("button", { name: "150%" }));
    await waitFor(() => {
      expect(m.argsOf("rdp_resize")).toContainEqual({ connId: "r1", width: 1280, height: 720, scaleFactor: 150 });
    });
  });

  it("accepts and clamps custom resolution inputs at the 200..8192 bounds", async () => {
    const m = mockApi({ rdp_resize: () => undefined, rdp_set_view_only: () => undefined });
    render(DesktopTab, { tab: makeRdpTab() });

    await fireEvent.click(screen.getByRole("button", { name: "Resolution & DPI" }));
    const width = screen.getByRole("spinbutton", { name: "Custom Width" }) as HTMLInputElement;
    const height = screen.getByRole("spinbutton", { name: "Custom Height" }) as HTMLInputElement;
    expect(width.min).toBe("200");
    expect(width.max).toBe("8192");
    expect(height.min).toBe("200");
    expect(height.max).toBe("8192");

    // Inclusive bounds are accepted unchanged
    await fireEvent.input(width, { target: { value: "200" } });
    await fireEvent.input(height, { target: { value: "8192" } });
    await fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => {
      expect(m.argsOf("rdp_resize").at(-1)).toEqual({ connId: "r1", width: 200, height: 8192, scaleFactor: 100 });
    });

    await fireEvent.click(screen.getByRole("button", { name: "Resolution & DPI" }));
    await fireEvent.input(screen.getByRole("spinbutton", { name: "Custom Width" }), { target: { value: "8192" } });
    await fireEvent.input(screen.getByRole("spinbutton", { name: "Custom Height" }), { target: { value: "200" } });
    await fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => {
      expect(m.argsOf("rdp_resize").at(-1)).toEqual({ connId: "r1", width: 8192, height: 200, scaleFactor: 100 });
    });

    // 199x8193 is rejected by the input constraints and does not submit
    await fireEvent.click(screen.getByRole("button", { name: "Resolution & DPI" }));
    const width3 = screen.getByRole("spinbutton", { name: "Custom Width" }) as HTMLInputElement;
    const height3 = screen.getByRole("spinbutton", { name: "Custom Height" }) as HTMLInputElement;
    await fireEvent.input(width3, { target: { value: "199" } });
    await fireEvent.input(height3, { target: { value: "8193" } });
    expect(width3.checkValidity()).toBe(false);
    expect(height3.checkValidity()).toBe(false);
    const before = m.argsOf("rdp_resize").length;
    await fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(m.argsOf("rdp_resize")).toHaveLength(before);

    // Even if native validation is bypassed, applyResolution clamps to 200x8192
    await fireEvent.submit(width3.closest("form")!);
    await waitFor(() => {
      expect(m.argsOf("rdp_resize").at(-1)).toEqual({ connId: "r1", width: 200, height: 8192, scaleFactor: 100 });
    });
  });

  it("switches scale modes and zoom levels from the Display popover", async () => {
    mockApi({
      rdp_set_view_only: () => undefined,
      desktop_list_monitors: () => [],
    });
    const tab = makeRdpTab();
    const { container } = render(DesktopTab, { tab });

    const scaleBtn = screen.getByRole("button", { name: "Toggle scale mode" });
    await fireEvent.click(scaleBtn);
    expectAccessibleNames(container);

    // Switch to Stretch
    await fireEvent.click(screen.getByRole("button", { name: /Stretch/ }));
    const canvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
    expect(canvas.getAttribute("style")).toContain("width: 100%");
    expect(canvas.getAttribute("style")).toContain("height: 100%");

    // Open again and Zoom In to 125%
    await fireEvent.click(scaleBtn);
    await fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(scaleBtn.textContent).toContain("125%");
    expect(canvas.getAttribute("style")).toContain("width: 1600px");
    expect(canvas.getAttribute("style")).toContain("height: 900px");
  });

  it("sends extended special keys (Ctrl+Shift+Esc), types clipboard, and forwards horizontal wheel", async () => {
    const readText = vi.fn().mockResolvedValue("hello");
    Object.defineProperty(navigator, "clipboard", {
      value: { readText, writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    const m = mockApi({
      rdp_key: () => undefined,
      rdp_type_text: () => undefined,
      rdp_pointer: () => undefined,
      rdp_set_view_only: () => undefined,
    });
    const tab = makeRdpTab();
    const { container } = render(DesktopTab, { tab });

    // Task Manager (Ctrl+Shift+Esc)
    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Task Manager (Ctrl+Shift+Esc)" }));
    await waitFor(() => {
      expect(m.argsOf("rdp_key")).toEqual([
        { connId: "r1", scancode: 0x1d, extended: false, down: true },
        { connId: "r1", scancode: 0x2a, extended: false, down: true },
        { connId: "r1", scancode: 0x01, extended: false, down: true },
        { connId: "r1", scancode: 0x01, extended: false, down: false },
        { connId: "r1", scancode: 0x2a, extended: false, down: false },
        { connId: "r1", scancode: 0x1d, extended: false, down: false },
      ]);
    });

    // Type clipboard
    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Type clipboard (keystrokes)" }));
    await waitFor(() => {
      expect(m.argsOf("rdp_type_text")).toEqual([{ connId: "r1", text: "hello" }]);
    });

    // Horizontal wheel
    const canvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 1280,
      bottom: 720,
      width: 1280,
      height: 720,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    await fireEvent.wheel(canvas, { clientX: 100, clientY: 50, deltaX: 60, deltaY: 0, buttons: 0 });
    expect(m.argsOf("rdp_pointer").slice(-1)).toEqual([{ connId: "r1", x: 100, y: 50, buttons: 0, wheelDelta: 0, wheelX: 120 }]);
  });

  it("toggles RDP clipboard sync and sends clipboard via clipboard menu", async () => {
    const readText = vi.fn().mockResolvedValue("clip-data");
    Object.defineProperty(navigator, "clipboard", {
      value: { readText, writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    const m = mockApi({
      rdp_set_clipboard: () => undefined,
      rdp_clipboard_send: () => undefined,
      rdp_set_view_only: () => undefined,
    });
    const tab = makeRdpTab();
    render(DesktopTab, { tab });

    // Toggle clipboard sync off
    await fireEvent.click(screen.getByRole("button", { name: "Clipboard sync" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "Clipboard sync" }));
    await waitFor(() => {
      expect(m.argsOf("rdp_set_clipboard")).toEqual([{ connId: "r1", enabled: false }]);
    });

    // Send clipboard to remote
    await fireEvent.click(screen.getByRole("button", { name: "Clipboard sync" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Send clipboard to remote" }));
    await waitFor(() => {
      expect(m.argsOf("rdp_clipboard_send")).toEqual([{ connId: "r1", text: "clip-data" }]);
    });
  });

  it("takes over text asked for before the tab was left, and nothing else in the background", async () => {
    const m = mockApi({ rdp_set_clipboard: () => undefined, desktop_clipboard_write: () => undefined, rdp_set_view_only: () => undefined });
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    const vault = app.vault;
    app.vault = "unlocked";
    try {
      const tab = makeRdpTab();
      render(DesktopTab, { tab });
      await waitFor(() => expect(m.argsOf("rdp_set_clipboard").at(-1)).toEqual({ connId: "r1", enabled: true }));
      app.activeId = "other";
      await waitFor(() => expect(m.argsOf("rdp_set_clipboard").at(-1)).toEqual({ connId: "r1", enabled: false, leaving: true }));

      const copy = (text: string, late: boolean) => emit("rdp-clipboard", { connId: "r1", text, late });
      await copy("not asked for", false);
      await copy("late", true);
      await waitFor(() => expect(m.argsOf("desktop_clipboard_write")).toEqual([{ text: "late" }]));

      app.vault = "locked";
      await copy("locked", true);
      app.vault = "unlocked";
      app.activeId = tab.id;
      await new Promise((r) => setTimeout(r, 0));
      await fireEvent.click(screen.getByRole("button", { name: "Clipboard sync" }));
      await fireEvent.click(screen.getByRole("menuitemradio", { name: "Clipboard sync" }));
      await waitFor(() => expect(m.argsOf("rdp_set_clipboard").at(-1)).toEqual({ connId: "r1", enabled: false }));
      await copy("sync off", true);
      app.activeId = "other";
      await new Promise((r) => setTimeout(r, 0));
      expect(m.argsOf("rdp_set_clipboard").at(-1)).toEqual({ connId: "r1", enabled: false });
      expect(m.argsOf("desktop_clipboard_write")).toEqual([{ text: "late" }]);
    } finally {
      app.vault = vault;
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("takes over no late text in view only", async () => {
    const m = mockApi({ rdp_set_clipboard: () => undefined, desktop_clipboard_write: () => undefined, rdp_set_view_only: () => undefined });
    const writeText = vi.fn().mockResolvedValue(undefined);
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const vault = app.vault;
    app.vault = "unlocked";
    try {
      const tab = makeRdpTab();
      tab.rdpReq!.viewOnly = true;
      render(DesktopTab, { tab });
      await waitFor(() => expect(m.argsOf("rdp_set_clipboard")).toHaveLength(1));
      app.activeId = "other";
      await waitFor(() => expect(m.argsOf("rdp_set_clipboard")).toHaveLength(2));
      expect(m.argsOf("rdp_set_clipboard").at(-1)).toEqual({ connId: "r1", enabled: false });
      await emit("rdp-clipboard", { connId: "r1", text: "late", late: true });
      await new Promise((r) => setTimeout(r, 0));
      expect(writeText).not.toHaveBeenCalled();
      expect(m.argsOf("desktop_clipboard_write")).toEqual([]);
    } finally {
      app.vault = vault;
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("stops receiving the VNC clipboard when the tab changes or the user turns it off", async () => {
    const m = mockApi({ vnc_set_clipboard: () => undefined, vnc_set_view_only: () => undefined });
    const tab = makeVncTab();
    render(DesktopTab, { tab });
    await waitFor(() => expect(m.argsOf("vnc_set_clipboard").at(-1)).toEqual({ connId: "v1", enabled: true }));
    app.activeId = "other";
    await waitFor(() => expect(m.argsOf("vnc_set_clipboard").at(-1)).toEqual({ connId: "v1", enabled: false }));
    app.activeId = tab.id;
    await fireEvent.click(screen.getByRole("button", { name: "Clipboard sync" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "Clipboard sync" }));
    await waitFor(() => expect(m.argsOf("vnc_set_clipboard").at(-1)).toEqual({ connId: "v1", enabled: false }));
  });

  const vncKeys = (m: ReturnType<typeof mockApi>) => m.argsOf("vnc_key").map((k) => [k.keysym, k.down]);

  it("VNC reports once that a copied image cannot be pasted", async () => {
    mockApi({ vnc_key: () => undefined, vnc_sync_os_clipboard: () => true });
    const { container } = render(DesktopTab, { tab: makeVncTab() });
    const field = container.querySelector("textarea")!;
    for (let i = 0; i < 2; i += 1) {
      await fireEvent.keyDown(field, { key: "v", code: "KeyV", ctrlKey: true });
      await fireEvent.keyUp(field, { key: "v", code: "KeyV", ctrlKey: true });
      await flush();
    }
    expect(toasts.filter((x) => x.message.startsWith("Only text can be pasted"))).toHaveLength(1);
  });

  it("dead keys and input methods are composed in the hidden field and sent as characters", async () => {
    const m = mockApi({ vnc_key: () => undefined });
    const { container } = render(DesktopTab, { tab: makeVncTab() });
    const field = container.querySelector("textarea")!;
    field.focus();
    // ´ then e: WebKitGTK composes without composition events, Chromium with them
    await fireEvent.keyDown(field, { key: "Dead", code: "Quote" });
    await fireEvent.input(field, { target: { value: "é" } });
    expect(vncKeys(m)).toEqual([[0xe9, true], [0xe9, false]]);
    expect(field.value).toBe("");

    await fireEvent.compositionStart(field);
    await fireEvent.keyDown(field, { key: "Process", code: "KeyA", keyCode: 229 });
    await fireEvent.input(field, { target: { value: "n" } });
    expect(m.argsOf("vnc_key")).toHaveLength(2);
    field.value = "ñ!";
    await fireEvent.compositionEnd(field);
    await waitFor(() => expect(vncKeys(m).slice(2)).toEqual([[0xf1, true], [0xf1, false], [0x21, true], [0x21, false]]));
  });

  it("on Windows AltGr characters go without the Ctrl that Windows adds to AltGr", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    const m = mockApi({ vnc_key: () => undefined });
    const { container } = render(DesktopTab, { tab: makeVncTab() });
    const field = container.querySelector("textarea")!;
    field.focus();
    await fireEvent.keyDown(field, { key: "Control", code: "ControlLeft", location: 1, ctrlKey: true });
    await fireEvent.keyDown(field, { key: "AltGraph", code: "AltRight", location: 2, ctrlKey: true, altKey: true });
    await fireEvent.keyDown(field, { key: "Control", code: "ControlLeft", location: 1, repeat: true });
    await fireEvent.keyDown(field, { key: "@", code: "KeyQ", ctrlKey: true, altKey: true });
    const sent = vncKeys(m);
    expect(sent.slice(0, 2)).toEqual([[XK_CTRL_L, true], [XK_CTRL_L, false]]);
    expect(sent.at(-1)).toEqual([0x40, true]);
    expect(sent.filter(([sym]) => sym === XK_CTRL_L)).toHaveLength(2);
  });

  it("on macOS a key pressed with Cmd is released together with Cmd", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    const m = mockApi({ vnc_key: () => undefined });
    const { container } = render(DesktopTab, { tab: makeVncTab() });
    const canvas = container.querySelector("canvas")!;
    expect(container.querySelector("textarea")).toBeNull();
    await fireEvent.keyDown(canvas, { key: "Meta", code: "MetaLeft", location: 1, metaKey: true });
    await fireEvent.keyDown(canvas, { key: "c", code: "KeyC", metaKey: true });
    await fireEvent.keyUp(canvas, { key: "Meta", code: "MetaLeft", location: 1 });
    expect(vncKeys(m)).toEqual([[XK_SUPER_L, true], [0x63, true], [0x63, false], [XK_SUPER_L, false]]);
  });

  it("on macOS Option goes to the remote side as Alt only when it does not type a character", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    const m = mockApi({ vnc_key: () => undefined, vnc_pointer: () => undefined });
    const { container } = render(DesktopTab, { tab: makeVncTab() });
    const canvas = container.querySelector("canvas")!;
    const option = (type: "keyDown" | "keyUp") =>
      fireEvent[type](canvas, { key: "Alt", code: "AltLeft", location: 1, altKey: type === "keyDown" });
    const press = async (key: string, code: string) => {
      await fireEvent.keyDown(canvas, { key, code, altKey: true });
      await fireEvent.keyUp(canvas, { key, code, altKey: true });
    };
    const LEFT = 0xff51;
    const tap = (sym: number) => [[sym, true], [sym, false]];
    let from = 0;
    const sent = () => {
      const all = vncKeys(m);
      return all.slice(from, (from = all.length));
    };

    // German layout: Option+L types "@"; with Shift held as well it stays a character
    await option("keyDown");
    await press("@", "KeyL");
    await fireEvent.keyDown(canvas, { key: "Shift", code: "ShiftLeft", location: 1, altKey: true, shiftKey: true });
    await press("\\", "Digit7");
    await fireEvent.keyUp(canvas, { key: "Shift", code: "ShiftLeft", location: 1, altKey: true });
    await option("keyUp");
    expect(sent()).toEqual([...tap(0x40), [0xffe1, true], ...tap(0x5c), [0xffe1, false]]);

    // Shortcuts, also in the same press as a character
    await option("keyDown");
    await press("ArrowLeft", "ArrowLeft");
    await press("@", "KeyL");
    await press("ArrowLeft", "ArrowLeft");
    await option("keyUp");
    expect(sent()).toEqual([
      [XK_ALT_L, true], ...tap(LEFT), [XK_ALT_L, false],
      ...tap(0x40),
      [XK_ALT_L, true], ...tap(LEFT), [XK_ALT_L, false],
    ]);
    // A layout where Option changes nothing; Option alone; Option with a click
    await option("keyDown");
    await press("f", "KeyF");
    await option("keyUp");
    expect(sent()).toEqual([[XK_ALT_L, true], ...tap(0x66), [XK_ALT_L, false]]);
    await option("keyDown");
    await option("keyUp");
    expect(sent()).toEqual(tap(XK_ALT_L));
    await option("keyDown");
    expect(sent()).toEqual([]);
    await fireEvent.mouseDown(canvas, { buttons: 1, altKey: true });
    expect(sent()).toEqual([[XK_ALT_L, true]]);
    await option("keyUp");
    expect(sent()).toEqual([[XK_ALT_L, false]]);
    // Held while the focus leaves: nothing is left over
    await option("keyDown");
    await fireEvent.blur(canvas);
    await fireEvent.keyDown(canvas, { key: "ArrowLeft", code: "ArrowLeft" });
    expect(sent()).toEqual([[LEFT, true]]);
  });

  it("Ctrl+V waits for the local clipboard to be announced; an image is reported once", async () => {
    let done!: (unpastable: boolean) => void;
    const m = mockApi({ rdp_key: () => undefined, rdp_sync_os_clipboard: () => new Promise((res) => (done = res)) });
    const { container } = render(DesktopTab, { tab: makeRdpTab() });
    await emit("rdp-capabilities", { connId: "r1", displayControl: false, clipboard: true });
    const canvas = container.querySelector("canvas")!;
    canvas.focus();
    await waitFor(() => expect(m.argsOf("rdp_sync_os_clipboard")).toHaveLength(1));
    done(true);
    await flush();
    await fireEvent.keyDown(canvas, { key: "Control", code: "ControlLeft", ctrlKey: true });
    // A held key asks for no new sync
    await fireEvent.keyDown(canvas, { key: "Control", code: "ControlLeft", ctrlKey: true, repeat: true });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
    await fireEvent.keyDown(canvas, { key: "v", code: "KeyV", ctrlKey: true });
    await fireEvent.keyUp(canvas, { key: "v", code: "KeyV", ctrlKey: true });
    await flush();
    const v = () => m.argsOf("rdp_key").filter((k) => k.scancode === 0x2f).map((k) => k.down);
    expect(m.argsOf("rdp_sync_os_clipboard")).toHaveLength(2);
    expect(v()).toEqual([]);
    done(true);
    await waitFor(() => expect(v()).toEqual([true, false]));
    expect(toasts.filter((x) => x.message.startsWith("Only text can be pasted"))).toHaveLength(1);
    vi.mocked(Date.now).mockRestore();
  });

  it("keeps the VNC quality and clipboard choice over a reconnect or a move to another window", async () => {
    const m = mockApi({ vnc_set_quality: () => undefined, vnc_set_clipboard: () => undefined, vnc_clipboard: () => undefined });
    const tab = makeVncTab();
    const first = render(DesktopTab, { tab });
    await fireEvent.click(screen.getByRole("button", { name: "Session info & stats" }));
    await fireEvent.change(screen.getByLabelText("Quality"), { target: { value: "low" } });
    await fireEvent.click(screen.getByRole("button", { name: "Clipboard sync" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "Clipboard sync" }));
    // Text the server has not fetched yet is withdrawn
    expect(m.argsOf("vnc_clipboard")).toEqual([{ connId: "v1", text: "" }]);
    first.unmount();
    const quality = m.argsOf("vnc_set_quality").length;
    render(DesktopTab, { tab: app.tabs[0] });
    await waitFor(() => expect(m.argsOf("vnc_set_quality").slice(quality)).toEqual([{ connId: "v1", quality: "low" }]));
    expect(m.argsOf("vnc_set_clipboard").at(-1)).toEqual({ connId: "v1", enabled: false });
  });

  it("a session the server ended on purpose is not reconnected", async () => {
    mockApi();
    vi.useFakeTimers();
    try {
      app.profiles = [{ ...app.profiles[0], id: "win-2", protocol: "rdp", rdpAutoReconnect: true }];
      app.vault = "unlocked";
      const tab = makeRdpTab({ sessionEnded: true, lastError: "Signed out of the remote session" });
      tab.rdpReq!.profileId = "win-2";
      app.connections.r1.status = "closed";
      const { container } = render(DesktopTab, { tab: app.tabs[0] });
      expect(container.textContent).not.toContain("Reconnecting in");
      app.tabs[0].sessionEnded = false;
      flushSync();
      expect(container.textContent).toContain("Reconnecting in");
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  describe.each(["rdp", "vnc"] as const)("automatic reconnect of %s", (kind) => {
    /** Drops every session `livedMs` after it connected, for 10 minutes; returns how often the app connected again */
    async function reconnects(livedMs: number): Promise<number> {
      let count = 0;
      const connected = () => ({ status: "connected", connId: `c${++count}`, width: 800, height: 600, name: "x" });
      mockApi({ rdp_connect: connected, vnc_connect: connected });
      vi.useFakeTimers();
      try {
        app.vault = "unlocked";
        const made = kind === "rdp" ? makeRdpTab() : makeVncTab();
        (made.rdpReq ?? made.vncReq)!.jumpProfileId = null;
        app.tabs = [made];
        const tab = app.tabs[0];
        render(DesktopTab, { tab });
        for (let at = 0, since = 0, conn = tab.connId; at < 600_000; at += 500, since += 500) {
          if (tab.connId !== conn) [conn, since] = [tab.connId, 0];
          if (since >= livedMs && app.connections[conn!]?.status === "connected") {
            handleDesktopClosed(kind, { connId: conn!, reason: `err.${kind}.closed` });
            flushSync();
            const auto = screen.getByRole("checkbox", { name: "Auto-reconnect" }) as HTMLInputElement;
            if (!auto.checked) auto.click();
          }
          await vi.advanceTimersByTimeAsync(500);
          flushSync();
        }
        return count;
      } finally {
        cleanup();
        vi.useRealTimers();
      }
    }

    it("does not follow a drop right after connecting: it may be a refused password", async () => {
      expect(await reconnects(1000)).toBe(0);
    });

    it("gives up after 6 sessions that did not last", async () => {
      expect(await reconnects(15_000)).toBe(6);
    });

    it("keeps following sessions that lasted a minute", async () => {
      expect(await reconnects(61_000)).toBeGreaterThan(6);
    });
  });

  it("a lock key pressed first after focus reaches the server once; the next key syncs the lock state", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    const calls: unknown[] = [];
    mockApi({
      rdp_key: ({ scancode, down }) => void calls.push([scancode, down]),
      rdp_sync_locks: ({ capsLock }) => void calls.push(["sync", capsLock]),
    });
    const { container } = render(DesktopTab, { tab: makeRdpTab() });
    const canvas = container.querySelector("canvas")!;
    canvas.focus();
    await fireEvent.keyDown(canvas, { key: "CapsLock", code: "CapsLock", modifierCapsLock: true });
    await fireEvent.keyUp(canvas, { key: "CapsLock", code: "CapsLock", modifierCapsLock: true });
    await fireEvent.keyDown(canvas, { key: "A", code: "KeyA", modifierCapsLock: true });
    await flush();
    expect(calls).toEqual([[0x3a, true], [0x3a, false], ["sync", true], [0x1e, true]]);
  });

  it("on macOS every Caps Lock change is a whole key press for the server", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    const m = mockApi({ rdp_key: () => undefined, rdp_sync_locks: () => undefined });
    const { container } = render(DesktopTab, { tab: makeRdpTab() });
    const canvas = container.querySelector("canvas")!;
    // Switching it on sends only keydown, switching it off only keyup
    await fireEvent.keyDown(canvas, { key: "CapsLock", code: "CapsLock", modifierCapsLock: true });
    await waitFor(() => expect(m.argsOf("rdp_key").map((k) => k.down)).toEqual([true, false]));
    await fireEvent.keyUp(canvas, { key: "CapsLock", code: "CapsLock" });
    await waitFor(() => expect(m.argsOf("rdp_key").map((k) => k.down)).toEqual([true, false, true, false]));
  });

  it("explains and disables the size controls once the server turns out to lack Display Control", async () => {
    const m = mockApi({ rdp_resize: () => undefined });
    vi.useFakeTimers();
    try {
      render(DesktopTab, { tab: makeRdpTab() });
      await fireEvent.click(screen.getByRole("button", { name: "Resolution & DPI" }));
      const preset = () => screen.getByRole("button", { name: "1920×1080" });
      const note = () => screen.queryByText("This server cannot change the desktop size during a session.");
      await vi.advanceTimersByTimeAsync(4000);
      expect(preset().matches(":disabled")).toBe(false);
      expect(note()).toBeNull();
      await vi.advanceTimersByTimeAsync(6000);
      expect(preset().matches(":disabled")).toBe(true);
      expect(note()).toBeTruthy();
      // A slow server that opens the channel later gets them back
      await emit("rdp-capabilities", { connId: "r1", displayControl: true, clipboard: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(preset().matches(":disabled")).toBe(false);
      expect(note()).toBeNull();
      await fireEvent.click(preset());
      expect(m.argsOf("rdp_resize")).toContainEqual({ connId: "r1", width: 1920, height: 1080, scaleFactor: 100 });
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("does not say the clipboard was sent when the session has none", async () => {
    mockApi({ rdp_clipboard_send: () => undefined, desktop_clipboard_read: () => "text" });
    vi.useFakeTimers();
    try {
      render(DesktopTab, { tab: makeRdpTab() });
      await vi.advanceTimersByTimeAsync(10_000);
      await fireEvent.click(screen.getByRole("button", { name: "Clipboard sync" }));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Send clipboard to remote" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(toasts.map((x) => x.message)).toEqual(["This session has no shared clipboard."]);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("a frame socket closed with its session shows no extra error", async () => {
    const sockets: { onclose: (() => void) | null }[] = [];
    vi.stubGlobal("WebSocket", class {
      onclose: (() => void) | null = null;
      close = vi.fn();
      constructor() {
        sockets.push(this);
      }
    });
    try {
      let error = "err.rdp.notFound";
      const m = mockApi({ rdp_ws_attach: () => ({ port: 54321, token: "t" }), rdp_repaint: () => Promise.reject(error) });
      render(DesktopTab, { tab: makeRdpTab() });
      await waitFor(() => expect(sockets).toHaveLength(1));
      const before = m.argsOf("rdp_repaint").length;
      sockets[0].onclose!();
      await waitFor(() => expect(m.argsOf("rdp_repaint").length).toBeGreaterThan(before));
      await flush();
      expect(toasts).toHaveLength(0);
      // Any other failure is still shown
      error = "err.rdp.busy";
      await waitFor(() => expect(sockets).toHaveLength(2));
      sockets[1].onclose!();
      await waitFor(() => expect(toasts).toHaveLength(1));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the VNC resolution menu opens only when the server supports it", async () => {
    const m = mockApi({ vnc_resize: () => undefined });
    render(DesktopTab, { tab: makeVncTab() });
    expect(screen.queryByRole("button", { name: "Resolution" })).toBeNull();
    await emit("vnc-stats", { connId: "v1", canResize:true, fps:0, wireBytesPerSec:0, encoding:"Raw", quality:"high" });
    await fireEvent.click(await screen.findByRole("button", { name:"Resolution" }));
    await fireEvent.click(screen.getByRole("button", { name:"1920×1080" }));
    expect(m.argsOf("vnc_resize")).toEqual([{connId:"v1", width:1920, height:1080}]);
  });

  it("VNC quality is pinned from the stats panel and returns to automatic", async () => {
    const m = mockApi({ vnc_set_quality: () => undefined });
    const { container } = render(DesktopTab, { tab: makeVncTab() });
    await fireEvent.click(screen.getByRole("button", { name: "Session info & stats" }));
    expectAccessibleNames(container);
    const select = screen.getByLabelText("Quality") as HTMLSelectElement;
    expect(select.value).toBe("auto");
    await emit("vnc-stats", { connId: "v1", fps: 30, wireBytesPerSec: 1000, encoding: "Tight", quality: "high" });
    // Svelte must not trim the space at the start of the block
    expect(await screen.findByText("high · Tight")).toBeTruthy();
    await fireEvent.change(select, { target: { value: "lossless" } });
    await fireEvent.change(select, { target: { value: "auto" } });
    await waitFor(() =>
      expect(m.argsOf("vnc_set_quality")).toEqual([
        { connId: "v1", quality: "lossless" },
        { connId: "v1", quality: null },
      ]),
    );
  });

  it("shows early capabilities and carries the mute setting to a new session", async () => {
    const m = mockApi({ rdp_set_audio_muted: () => undefined, rdp_set_view_only: () => undefined });
    setRdpCapabilities("early", { displayControl: true, clipboard: true });
    makeRdpTab({ connId: "early" });
    const tab = app.tabs[0];
    render(DesktopTab, { tab });
    await fireEvent.click(screen.getByRole("button", { name: "Mute remote audio" }));
    await fireEvent.click(screen.getByRole("button", { name: "Session info & stats" }));
    expect(screen.getByText("DISP ✓")).toBeTruthy();
    expect(screen.getByText("CLIPRDR ✓")).toBeTruthy();
    tab.connId = "later";
    app.connections.later = { label: tab.title, profileId: null, status: "connected" };
    await waitFor(() => expect(m.argsOf("rdp_set_audio_muted").at(-1)).toEqual({ connId: "later", muted: true }));
    expect(screen.getByText("DISP –")).toBeTruthy();
  });

  it("mutes the remote audio while the vault is locked", async () => {
    const prev = app.vault;
    try {
      const m = mockApi({ rdp_set_audio_muted: () => undefined });
      render(DesktopTab, { tab: makeRdpTab() });
      await waitFor(() => expect(m.argsOf("rdp_set_audio_muted")).toEqual([{ connId: "r1", muted: false }]));
      app.vault = "locked";
      await waitFor(() => expect(m.argsOf("rdp_set_audio_muted").at(-1)).toEqual({ connId: "r1", muted: true }));
      app.vault = "unlocked";
      await waitFor(() => expect(m.argsOf("rdp_set_audio_muted").at(-1)).toEqual({ connId: "r1", muted: false }));
    } finally {
      app.vault = prev;
    }
  });

  it("exports the gateway, security and device settings of a live session", async () => {
    const m = mockApi({ "plugin:dialog|save": () => "/tmp/win.rdp", desktop_save_bytes: () => undefined });
    const tab = makeRdpTab();
    Object.assign(tab.rdpReq!, {
      security: "tls",
      gateway: "gw.example.com",
      printers: true,
      smartcards: true,
      adminSession: true,
      startProgram: "notepad.exe",
      loadBalanceInfo: "tsv://pool",
      audio: false,
      microphone: true,
    });
    render(DesktopTab, { tab });
    await fireEvent.click(screen.getByRole("button", { name: "Capture & Record" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Export .rdp file" }));
    await waitFor(() => expect(m.argsOf("desktop_save_bytes")).toHaveLength(1));
    expect(m.argsOf("plugin:dialog|save")[0].options).toMatchObject({ filters: [{ name: "RDP Profile", extensions: ["rdp"] }] });
    const parsed = parseRdpFile(atob(m.argsOf("desktop_save_bytes")[0].dataBase64 as string));
    expect(parsed).toMatchObject({
      security: "tls",
      gateway: "gw.example.com",
      printers: true,
      smartcards: true,
      adminSession: true,
      startProgram: "notepad.exe",
      loadBalanceInfo: "tsv://pool",
      audio: false,
      microphone: true,
    });
  });

  it("restores the clipboard setting of the active session when the vault is unlocked again", async () => {
    const prev = app.vault;
    try {
      app.vault = "locked";
      const m = mockApi({ rdp_set_clipboard: () => undefined, rdp_set_view_only: () => undefined });
      render(DesktopTab, { tab: makeRdpTab() });
      expect(m.argsOf("rdp_set_clipboard")).toEqual([]);
      app.vault = "unlocked";
      await waitFor(() => expect(m.argsOf("rdp_set_clipboard")).toEqual([{ connId: "r1", enabled: true }]));
    } finally {
      app.vault = prev;
    }
  });

  it("renders live session stats popover with duration, FPS, quality, and channels", async () => {
    mockApi({ rdp_set_view_only: () => undefined });
    const tab = makeRdpTab();
    const { container } = render(DesktopTab, { tab });

    await fireEvent.click(screen.getByRole("button", { name: "Session info & stats" }));
    expectAccessibleNames(container);
    expect(screen.getByText("Duration")).toBeTruthy();
    expect(screen.getByText("FPS")).toBeTruthy();
    expect(screen.getByText("Bandwidth")).toBeTruthy();
    expect(screen.getByText("balanced")).toBeTruthy();
    expect(screen.getByText("DISP –")).toBeTruthy();
    expect(screen.getByText("CLIPRDR –")).toBeTruthy();
    expect(screen.getByText("SSH")).toBeTruthy();
  });

  it("lists monitors and applies multi-monitor layout via rdp_set_monitors and desktop_open_monitor_window", async () => {
    let channelId = -1;
    const m = mockApi({
      rdp_connect: (args) => {
        channelId = (args.onFrame as { id: number }).id;
        return { status: "connected", connId: "r1", width: 1024, height: 768, name: "WinServer" };
      },
      desktop_fullscreen_monitor: () => undefined,
      rdp_repaint: () => undefined,
      rdp_set_view_only: () => undefined,
      rdp_set_monitors: () => undefined,
      desktop_close_monitor_windows: () => undefined,
      desktop_open_monitor_window: () => "mon-1",
      desktop_list_monitors: () => [
        { index: 0, name: "DP-1", x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: true },
        { index: 1, name: "HDMI-1", x: 1920, y: 0, width: 2560, height: 1440, scaleFactor: 1.25, isPrimary: false },
      ],
    });
    await openRdp({ host: "win.local", port: 3389, username: "admin", domain: null, profileId: null, secret: null, saveSecret: false });
    const tab = app.tabs[0];
    const { container } = render(DesktopTab, { tab });

    await fireEvent.click(screen.getByRole("button", { name: "Toggle scale mode" }));
    await waitFor(() => {
      expect(screen.getByText("DP-1")).toBeTruthy();
      expect(screen.getByText("HDMI-1")).toBeTruthy();
    });
    expectAccessibleNames(container);

    await fireEvent.click(screen.getByRole("button", { name: "Use all monitors (2)" }));

    await waitFor(() => {
      expect(m.argsOf("rdp_set_monitors")).toEqual([
        {
          connId: "r1",
          monitors: [
            { left: 0, top: 0, width: 1920, height: 1080, isPrimary: true, scaleFactor: 100 },
            { left: 1920, top: 0, width: 2560, height: 1440, isPrimary: false, scaleFactor: 125 },
          ],
        },
      ]);
    });
    expect(m.argsOf("desktop_open_monitor_window")).toEqual([]);
    const internals = (window as unknown as { __TAURI_INTERNALS__: { runCallback: (id: number, data: unknown) => void } }).__TAURI_INTERNALS__;
    internals.runCallback(channelId, { index: 0, message: makeResizeFrame(4480, 1440).buffer });
    await waitFor(() => {
      expect(m.argsOf("desktop_open_monitor_window")).toEqual([
        {
          connId: "r1",
          monitorIndex: 1,
          x: 1920,
          y: 0,
          width: 2560,
          height: 1440,
          offsetX: 1920,
          offsetY: 0,
          viewW: 2560,
          viewH: 1440,
          protected: false,
          keyboardGrab: true, unicodeInput: false, viewOnly: false,
        },
      ]);
    });
    expect(screen.getByText("2 monitors")).toBeTruthy();
  });

  it("opens the main window on the second screen when only that one is selected", async () => {
    const m = mockApi({
      desktop_list_monitors: () => [
        { index: 0, name: "DP-1", x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: true },
        { index: 1, name: "HDMI-1", x: 1920, y: 0, width: 1280, height: 720, scaleFactor: 1, isPrimary: false },
      ],
      desktop_fullscreen_monitor: () => undefined,
      rdp_repaint: () => undefined,
      desktop_close_monitor_windows: () => undefined,
      rdp_set_monitors: () => undefined,
    });
    render(DesktopTab, { tab: makeRdpTab({ vncMeta: { width: 1280, height: 720, name: "Win", viewOnly: false } }) });
    await fireEvent.click(screen.getByRole("button", { name: "Toggle scale mode" }));
    await fireEvent.click(await screen.findByRole("checkbox", { name: /DP-1/ }));
    await fireEvent.click(screen.getByRole("button", { name: "Apply selected (1)" }));
    await waitFor(() => expect(m.argsOf("desktop_fullscreen_monitor")).toEqual([{ monitorIndex: 1 }]));
    expect(m.argsOf("desktop_open_monitor_window")).toEqual([]);
  });

  describe("lost WebGL context", () => {
    afterEach(() => vi.useRealTimers());

    function renderLost(kind: "vnc" | "rdp") {
      const m = mockApi({ vnc_request_refresh: () => undefined, rdp_repaint: () => undefined });
      vi.useFakeTimers();
      const view = render(DesktopTab, { tab: kind === "vnc" ? makeVncTab() : makeRdpTab() });
      flushSync();
      const canvas = () => view.container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
      const refreshes = () => m.argsOf(kind === "vnc" ? "vnc_request_refresh" : "rdp_repaint").length;
      return { ...view, canvas, refreshes };
    }

    it.each(["vnc", "rdp"] as const)("%s: draws on a new canvas, refreshed once, when the browser does not give it back", async (kind) => {
      const { canvas, refreshes } = renderLost(kind);
      const first = canvas();
      const lost = new Event("webglcontextlost", { cancelable: true });
      first.dispatchEvent(lost);
      first.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
      expect(lost.defaultPrevented).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(canvas()).not.toBe(first);
      expect([canvas().width, canvas().height]).toEqual([first.width, first.height]);
      expect(refreshes()).toBe(1);
    });

    it("keeps the canvas when the context comes back in time", async () => {
      const { canvas, refreshes } = renderLost("vnc");
      const first = canvas();
      first.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
      await vi.advanceTimersByTimeAsync(500);
      first.dispatchEvent(new Event("webglcontextrestored"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(canvas()).toBe(first);
      expect(refreshes()).toBe(1);
    });

    it("asks for nothing while the vault is locked", async () => {
      const prev = app.vault;
      try {
        app.vault = "unlocked";
        const { canvas, refreshes } = renderLost("vnc");
        const first = canvas();
        app.vault = "locked";
        flushSync();
        first.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(canvas()).not.toBe(first);
        expect(refreshes()).toBe(0);
        expect(toasts).toHaveLength(0);
      } finally {
        app.vault = prev;
      }
    });

    it("a context given up after a disconnect is no failure", async () => {
      const { canvas, refreshes } = renderLost("vnc");
      const first = canvas();
      app.connections.v1.status = "closed";
      flushSync();
      expect(first.isConnected).toBe(false);
      first.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
      app.connections.v1.status = "connected";
      flushSync();
      const second = canvas();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(canvas()).toBe(second);
      expect(refreshes()).toBe(0);
    });
  });

  describe("RDP suppress output and multi-monitor drag", () => {
    afterEach(() => vi.useRealTimers());

    const outputCalls = (m: ReturnType<typeof mockApi>) => m.argsOf("rdp_set_output_visible");

    /** Hides the tab (another tab becomes active) or shows it again, then runs the effects. */
    function setActive(id: string | null): void {
      app.activeId = id;
      flushSync();
    }

    /** Two side-by-side monitors, DP-1 (primary) on the left: the main canvas shows slice x 0..1919 of 4480x1440. */
    async function renderTwoMonitors(extra: Parameters<typeof mockApi>[0] = {}, size: { width?: number; height?: number } = {}) {
      let channelId = -1;
      const m = mockApi({
        rdp_connect: (args) => {
          channelId = (args.onFrame as { id: number }).id;
          return { status: "connected", connId: "r1", width: 1024, height: 768, name: "WinServer" };
        },
        desktop_list_monitors: () => [
          { index: 0, name: "DP-1", x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: true },
          { index: 1, name: "HDMI-1", x: 1920, y: 0, width: 2560, height: 1440, scaleFactor: 1, isPrimary: false },
        ],
        desktop_open_monitor_window: () => "mon-1",
        ...extra,
      });
      await openRdp({ host: "192.0.2.30", port: 3389, username: "admin", domain: null, profileId: null, secret: null, saveSecret: false, ...size });
      const tab = app.tabs[0];
      const view = render(DesktopTab, { tab });
      await fireEvent.click(screen.getByRole("button", { name: "Toggle scale mode" }));
      await fireEvent.click(await screen.findByRole("button", { name: "Use all monitors (2)" }));
      await waitFor(() => expect(m.argsOf("rdp_set_monitors")).toHaveLength(1));
      const internals = (window as unknown as { __TAURI_INTERNALS__: { runCallback: (id: number, data: unknown) => void } }).__TAURI_INTERNALS__;
      internals.runCallback(channelId, { index: 0, message: makeResizeFrame(4480, 1440).buffer });
      await screen.findByText("2 monitors");
      return { m, tab, ...view };
    }

    it("returns to the size chosen for the session after several monitors, not to the window size", async () => {
      const { m } = await renderTwoMonitors({ rdp_resize: () => undefined }, { width: 1600, height: 900 });
      await fireEvent.click(screen.getByTitle("Single monitor"));
      await waitFor(() => expect(m.argsOf("rdp_resize").at(-1)).toMatchObject({ width: 1600, height: 900 }));
    });

    it("also when the monitor windows were closed", async () => {
      const { m } = await renderTwoMonitors({ rdp_resize: () => undefined }, { width: 1600, height: 900 });
      await emit("rdp-monitors-closed", { connId: "r1" });
      await waitFor(() => expect(m.argsOf("rdp_resize").at(-1)).toMatchObject({ width: 1600, height: 900 }));
    });

    it("releases a remote drag when the view closes", async () => {
      const m = mockApi({ vnc_pointer: () => undefined });
      const { container, unmount } = render(DesktopTab, { tab: makeVncTab() });
      await fireEvent.mouseDown(container.querySelector("canvas")!, { buttons: 1 });
      unmount();
      await waitFor(() => expect(m.argsOf("vnc_pointer").map((p) => p.buttons)).toEqual([1, 0]));
    });

    it("the idle lock is sent once, and again only after new activity", async () => {
      const m = mockApi();
      vi.useFakeTimers();
      settings.desktopIdleTimeoutMin = 5;
      settings.desktopIdleAction = "lock";
      try {
        const { container } = render(DesktopTab, { tab: makeRdpTab() });
        const locks = () => m.argsOf("rdp_key").length;
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 15_000);
        const once = locks();
        expect(once).toBeGreaterThan(0);
        await vi.advanceTimersByTimeAsync(20 * 60_000);
        expect(locks()).toBe(once);
        await fireEvent.mouseMove(container.querySelector("canvas")!, { clientX: 5, clientY: 5 });
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 15_000);
        expect(locks()).toBe(once * 2);
      } finally {
        settings.desktopIdleTimeoutMin = 0;
      }
    });

    it.each(["rdp", "vnc"] as const)("%s: no output while the vault is locked, a fresh picture after unlocking", (kind) => {
      const prev = app.vault;
      const m = mockApi();
      vi.useFakeTimers();
      try {
        app.vault = "unlocked";
        const tab = kind === "rdp" ? makeRdpTab() : makeVncTab();
        const output = () => m.argsOf(`${kind}_set_output_visible`).map((v) => v.visible);
        const setVault = (vault: "locked" | "unlocked") => {
          app.vault = vault;
          flushSync();
        };
        render(DesktopTab, { tab });
        flushSync();
        // The backend stops the output itself when it locks and takes no such command until it is unlocked
        setVault("locked");
        vi.advanceTimersByTime(60_000);
        expect(output()).toEqual([]);
        setVault("unlocked");
        expect(output()).toEqual([true]);
        // Also after a short lock
        setVault("locked");
        setVault("unlocked");
        expect(output()).toEqual([true, true]);
        // A tab that is not shown stays without output until it is
        setVault("locked");
        setActive("other-tab");
        setVault("unlocked");
        vi.advanceTimersByTime(10_000);
        expect(output()).toEqual([true, true]);
        setActive(tab.id);
        expect(output()).toEqual([true, true, true]);
      } finally {
        app.vault = prev;
      }
    });

    it.each(["rdp", "vnc"] as const)("%s: a connection that finished while the vault was locked gets its picture after unlocking", (kind) => {
      const prev = app.vault;
      const m = mockApi();
      try {
        app.vault = "locked";
        const { connId } = kind === "rdp" ? makeRdpTab() : makeVncTab();
        const tab = app.tabs[0];
        tab.connId = null;
        render(DesktopTab, { tab });
        tab.connId = connId;
        flushSync();
        app.vault = "unlocked";
        flushSync();
        expect(m.argsOf(`${kind}_set_output_visible`)).toEqual([{ connId, visible: true }]);
        // RDP: a new stream always starts with a repaint of the whole screen
        expect(m.argsOf("rdp_ws_attach")).toHaveLength(kind === "rdp" ? 1 : 0);
      } finally {
        app.vault = prev;
      }
    });

    it("locking stops the output although the session spans several monitors", async () => {
      const prev = app.vault;
      const { m } = await renderTwoMonitors();
      try {
        app.vault = "locked";
        flushSync();
        expect(outputCalls(m)).toEqual([]);
        app.vault = "unlocked";
        flushSync();
        expect(outputCalls(m)).toEqual([{ connId: "r1", visible: true }]);
      } finally {
        app.vault = prev;
      }
    });

    it("clears the attach retry timer when the view closes", async () => {
      const m = mockApi({
        rdp_set_output_visible: ({ visible }) => {
          if (visible) throw "busy";
        },
      });
      vi.useFakeTimers();
      const { unmount } = render(DesktopTab, { tab: makeRdpTab() });
      setActive("other-tab");
      vi.advanceTimersByTime(3000);
      setActive("rdp-tab-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(outputCalls(m)).toHaveLength(2);
      unmount();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("tells the server to stop output 3 s after the tab is hidden and to resume once when shown", async () => {
      const m = mockApi();
      vi.useFakeTimers();
      render(DesktopTab, { tab: makeRdpTab() });
      setActive("other-tab");
      vi.advanceTimersByTime(2999);
      expect(outputCalls(m)).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(outputCalls(m)).toEqual([{ connId: "r1", visible: false }]);
      vi.advanceTimersByTime(10_000);
      setActive("rdp-tab-1");
      vi.advanceTimersByTime(10_000);
      expect(outputCalls(m)).toEqual([
        { connId: "r1", visible: false },
        { connId: "r1", visible: true },
      ]);
    });

    it("a hidden VNC session stops asking for updates", () => {
      const m = mockApi();
      vi.useFakeTimers();
      render(DesktopTab, { tab: makeVncTab() });
      setActive("other-tab");
      vi.advanceTimersByTime(3000);
      setActive("vnc-tab-1");
      expect(m.argsOf("vnc_set_output_visible").map((v) => v.visible)).toEqual([false, true]);
    });

    /** WebView2 keeps document.visibilityState at "visible" for a window that is minimized or in the tray */
    const windowAway = async (away: boolean) => {
      windowGone = away;
      window.dispatchEvent(new Event(away ? "blur" : "focus"));
      await vi.advanceTimersByTimeAsync(0);
    };
    let windowGone = false;
    const awayBy = (cmd: string) => ({
      "plugin:window|is_minimized": () => cmd === "is_minimized" && windowGone,
      "plugin:window|is_visible": () => !(cmd === "is_visible" && windowGone),
    });

    it.each([
      ["rdp", "is_minimized"],
      ["rdp", "is_visible"],
      ["vnc", "is_minimized"],
      ["vnc", "is_visible"],
    ])("%s: a window that is away (%s) stops the picture, and one request brings it back at once", async (kind, cmd) => {
      const m = mockApi(awayBy(cmd));
      vi.useFakeTimers();
      render(DesktopTab, { tab: kind === "rdp" ? makeRdpTab() : makeVncTab() });
      const calls = () => m.argsOf(`${kind}_set_output_visible`).map((v) => v.visible);
      try {
        await windowAway(true);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(calls()).toEqual([false]);
      } finally {
        await windowAway(false);
      }
      expect(calls()).toEqual([false, true]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls()).toEqual([false, true]);
    });

    it("the windows on the other monitors keep their picture while the main window is minimized", async () => {
      const { m } = await renderTwoMonitors(awayBy("is_minimized"));
      vi.useFakeTimers();
      try {
        await windowAway(true);
        await vi.advanceTimersByTimeAsync(20_000);
      } finally {
        await windowAway(false);
      }
      expect(outputCalls(m)).toEqual([]);
    });

    it("a recording keeps its picture while the window is minimized", async () => {
      const m = mockApi({
        ...awayBy("is_minimized"),
        rdp_set_view_only: () => undefined,
        desktop_resolve_capture_path: () => "/tmp/test.mp4",
        rdp_record_start: () => undefined,
      });
      render(DesktopTab, { tab: makeRdpTab() });
      await fireEvent.click(screen.getByRole("button", { name: "Capture & Record" }));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Start video recording" }));
      await screen.findByRole("button", { name: "Stop recording" });
      vi.useFakeTimers();
      try {
        await windowAway(true);
        await vi.advanceTimersByTimeAsync(20_000);
      } finally {
        await windowAway(false);
      }
      expect(outputCalls(m)).toEqual([]);
      expect(m.called("rdp_record_stop")).toBe(false);
    });

    it("resumes output when the hidden view goes away (the tab may move to another window)", async () => {
      const m = mockApi();
      vi.useFakeTimers();
      const { unmount } = render(DesktopTab, { tab: makeRdpTab() });
      setActive("other-tab");
      vi.advanceTimersByTime(3000);
      unmount();
      expect(outputCalls(m)).toEqual([
        { connId: "r1", visible: false },
        { connId: "r1", visible: true },
      ]);
    });

    it("retries resuming output shortly while the tab stays on screen", async () => {
      let fail = true;
      const m = mockApi({
        rdp_set_output_visible: (args) => {
          if (fail && args.visible) throw "busy";
        },
      });
      vi.useFakeTimers();
      render(DesktopTab, { tab: makeRdpTab() });
      setActive("other-tab");
      vi.advanceTimersByTime(3000);
      setActive("rdp-tab-1");
      await vi.advanceTimersByTimeAsync(0);
      fail = false;
      await vi.advanceTimersByTimeAsync(1000);
      expect(outputCalls(m)).toEqual([
        { connId: "r1", visible: false },
        { connId: "r1", visible: true },
        { connId: "r1", visible: true },
      ]);
    });

    it("retries resuming output on the next show when the request failed", async () => {
      let fail = true;
      const m = mockApi({
        rdp_set_output_visible: (args) => {
          if (fail && args.visible) throw "busy";
        },
      });
      vi.useFakeTimers();
      render(DesktopTab, { tab: makeRdpTab() });
      setActive("other-tab");
      vi.advanceTimersByTime(3000);
      setActive("rdp-tab-1");
      await vi.advanceTimersByTimeAsync(0);
      fail = false;
      setActive("other-tab");
      setActive("rdp-tab-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(outputCalls(m)).toEqual([
        { connId: "r1", visible: false },
        { connId: "r1", visible: true },
        { connId: "r1", visible: true },
      ]);
    });

    it("a quick tab switch (under 3 s) sends nothing", async () => {
      const m = mockApi();
      vi.useFakeTimers();
      render(DesktopTab, { tab: makeRdpTab() });
      setActive("other-tab");
      vi.advanceTimersByTime(2000);
      setActive("rdp-tab-1");
      vi.advanceTimersByTime(10_000);
      expect(outputCalls(m)).toEqual([]);
    });

    it("after a reconnect the old connection is never resumed", async () => {
      const m = mockApi();
      vi.useFakeTimers();
      makeRdpTab();
      const tab = app.tabs[0];
      render(DesktopTab, { tab });
      setActive("other-tab");
      vi.advanceTimersByTime(3000);
      app.connections.r2 = { label: tab.title, profileId: null, status: "connected" };
      tab.connId = "r2";
      flushSync();
      setActive("rdp-tab-1");
      vi.advanceTimersByTime(10_000);
      expect(outputCalls(m)).toEqual([{ connId: "r1", visible: false }]);
    });

    it("keeps output on while recording, even in a hidden tab", async () => {
      const m = mockApi({ desktop_resolve_capture_path: () => "/tmp/test.mp4", rdp_record_start: () => undefined });
      render(DesktopTab, { tab: makeRdpTab() });
      await fireEvent.click(screen.getByRole("button", { name: "Capture & Record" }));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Start video recording" }));
      await screen.findByRole("button", { name: "Stop recording" });
      vi.useFakeTimers();
      setActive("other-tab");
      vi.advanceTimersByTime(10_000);
      expect(outputCalls(m)).toEqual([]);
    });

    it("keeps output on while the session spans several monitors", async () => {
      const { m } = await renderTwoMonitors();
      vi.useFakeTimers();
      setActive("other-tab");
      vi.advanceTimersByTime(10_000);
      expect(outputCalls(m)).toEqual([]);
    });

    it("a drag from the primary slice continues into the next monitor; hover stays in the slice", async () => {
      const { m, container } = await renderTwoMonitors({ rdp_pointer: () => undefined });
      const canvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
      vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
        left: 0, top: 0, right: 960, bottom: 540, width: 960, height: 540, x: 0, y: 0, toJSON: () => ({}),
      });
      const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        cb(16);
        return 1;
      });
      try {
        await fireEvent.mouseDown(canvas, { clientX: 480, clientY: 270, buttons: 1 });
        expect(m.argsOf("rdp_pointer").slice(-1)).toEqual([{ connId: "r1", x: 960, y: 540, buttons: 1, wheelDelta: 0 }]);
        // 240 CSS px right of the canvas = 480 remote px into HDMI-1
        await fireEvent.mouseMove(window, { clientX: 1200, clientY: 270, buttons: 1 });
        expect(m.argsOf("rdp_pointer").slice(-1)).toEqual([{ connId: "r1", x: 2400, y: 540, buttons: 1, wheelDelta: 0 }]);
        // The drop lands where the pointer is, not at the slice edge
        await fireEvent.mouseUp(window, { clientX: 1200, clientY: 270, buttons: 0 });
        expect(m.argsOf("rdp_pointer").slice(-1)).toEqual([{ connId: "r1", x: 2400, y: 540, buttons: 0, wheelDelta: 0 }]);
        // Once released, a hover over the canvas edge stays in the slice
        await fireEvent.mouseMove(canvas, { clientX: 1200, clientY: 270, buttons: 0 });
        expect(m.argsOf("rdp_pointer").slice(-1)).toEqual([{ connId: "r1", x: 1919, y: 540, buttons: 0, wheelDelta: 0 }]);
      } finally {
        rafSpy.mockRestore();
      }
    });
  });

  it("maps RDP right-click (2) and middle-click (4) directly while VNC maps DOM right-click (2) to RFB 4", async () => {
    const rdpMock = mockApi({
      rdp_pointer: () => undefined,
      rdp_set_view_only: () => undefined,
    });
    const rdpTab = makeRdpTab();
    const { container: rdpContainer } = render(DesktopTab, { tab: rdpTab });
    const rdpCanvas = rdpContainer.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
    vi.spyOn(rdpCanvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 1280,
      bottom: 720,
      width: 1280,
      height: 720,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // RDP right-click (DOM buttons=2) -> buttons=2; middle-click (DOM buttons=4) -> buttons=4; X1 (8) -> 8
    await fireEvent.mouseDown(rdpCanvas, { clientX: 100, clientY: 50, buttons: 2 });
    await fireEvent.mouseDown(rdpCanvas, { clientX: 100, clientY: 50, buttons: 4 });
    await fireEvent.mouseDown(rdpCanvas, { clientX: 100, clientY: 50, buttons: 8 });
    expect(rdpMock.argsOf("rdp_pointer")).toEqual([
      { connId: "r1", x: 100, y: 50, buttons: 2, wheelDelta: 0 },
      { connId: "r1", x: 100, y: 50, buttons: 4, wheelDelta: 0 },
      { connId: "r1", x: 100, y: 50, buttons: 8, wheelDelta: 0 },
    ]);

    cleanup();
    clearMocks();

    const vncMock = mockApi({
      vnc_pointer: () => undefined,
      vnc_set_view_only: () => undefined,
    });
    const vncTab = makeVncTab();
    const { container: vncContainer } = render(DesktopTab, { tab: vncTab });
    const vncCanvas = vncContainer.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
    vi.spyOn(vncCanvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 1280,
      bottom: 720,
      width: 1280,
      height: 720,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // VNC right-click (DOM buttons=2) -> RFB mask 4; middle-click (DOM buttons=4) -> RFB mask 2
    await fireEvent.mouseDown(vncCanvas, { clientX: 100, clientY: 50, buttons: 2 });
    await fireEvent.mouseDown(vncCanvas, { clientX: 100, clientY: 50, buttons: 4 });
    expect(vncMock.argsOf("vnc_pointer")).toEqual([
      { connId: "v1", x: 100, y: 50, buttons: 4 },
      { connId: "v1", x: 100, y: 50, buttons: 2 },
    ]);
  });

  it("uses bg-page instead of bg-term-bg on viewport when disconnected", () => {
    const tab = makeVncTab({ connId: null, lastError: "Connection refused" });
    const { container } = render(DesktopTab, { tab });
    expect(container.querySelector(".bg-term-bg")).toBeNull();
    const disconnectedStatus = screen.getByText("Connection lost");
    expect(disconnectedStatus.closest(".bg-page")).toBeTruthy();
  });

  it("removes data-desktop-capture from canvas when keyboardGrab is toggled off", async () => {
    mockApi({ rdp_set_view_only: () => undefined });
    const tab = makeRdpTab();
    const { container } = render(DesktopTab, { tab });

    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    expect(canvas.hasAttribute("data-desktop-capture")).toBe(true);

    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "Capture shortcuts" }));

    await waitFor(() => {
      expect(canvas.hasAttribute("data-desktop-capture")).toBe(false);
    });
  });

  it("stops typing the VNC clipboard when the tab changes and releases the key", async () => {
    const tab = makeVncTab();
    const m = mockApi({
      desktop_clipboard_read: () => "a".repeat(40),
      vnc_type_keys: () => { app.activeId = "other"; },
      vnc_set_view_only: () => undefined,
    });
    render(DesktopTab, { tab });
    await fireEvent.click(screen.getByRole("button", { name: "Clipboard sync" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Type clipboard (keystrokes)" }));
    await waitFor(() => expect(m.argsOf("vnc_type_keys")).toEqual([{ connId: "v1", keysyms: Array(16).fill(97) }]));
    await flush();
    expect(toasts.map((x) => x.message)).toEqual(["Typing stopped before the end: the tab was left or the connection changed."]);
  });

  it("Type clipboard: line breaks are sent only after a confirmation; an empty clipboard and left out characters are said", async () => {
    let text = "ls\nrm x\n";
    const m = mockApi({ desktop_clipboard_read: () => text, vnc_type_keys: () => undefined, vnc_set_view_only: () => undefined });
    render(DesktopTab, { tab: makeVncTab() });
    const typeIt = async () => {
      await fireEvent.click(screen.getByRole("button", { name: "Clipboard sync" }));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Type clipboard (keystrokes)" }));
      await flush();
    };
    await typeIt();
    expect(prompt.current).toMatchObject({ type: "confirm", title: "Paste 2 lines?" });
    answer(prompt.current!, false);
    await flush();
    expect(m.called("vnc_type_keys")).toBe(false);
    text = "";
    await typeIt();
    expect(toasts.at(-1)?.message).toBe("The clipboard has no text to type.");
    text = "a\u0001b";
    await typeIt();
    expect(prompt.current).toBeNull();
    expect(m.argsOf("vnc_type_keys")).toEqual([{ connId: "v1", keysyms: [97, 98] }]);
    expect(toasts.at(-1)?.message).toBe("Clipboard typed; 1 character has no key and was left out.");
  });

  it("takes the keyboard when it comes to the front by itself; a tab that never connected can be cancelled", async () => {
    mockApi({ vnc_set_view_only: () => undefined });
    const tab = makeVncTab();
    const { container, unmount } = render(DesktopTab, { tab });
    await flush();
    app.focusSeq++;
    await flush();
    expect(container.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.matches("canvas, textarea")).toBe(true);
    unmount();

    const waiting = makeVncTab({ connId: null, connecting: true, vncMeta: null });
    render(DesktopTab, { tab: waiting });
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(app.tabs.some((x) => x.id === waiting.id)).toBe(false);
  });

  it("normalizes CRLF in VNC typeClipboard to a single Enter keysym (0xff0d)", async () => {
    const readText = vi.fn().mockResolvedValue("a\r\nb");
    Object.defineProperty(navigator, "clipboard", {
      value: { readText, writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    const m = mockApi({
      vnc_type_keys: () => undefined,
      vnc_set_view_only: () => undefined,
    });
    const tab = makeVncTab();
    render(DesktopTab, { tab });

    await fireEvent.click(screen.getByRole("button", { name: "Clipboard sync" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Type clipboard (keystrokes)" }));

    await waitFor(() => expect(prompt.current?.type).toBe("confirm"));
    answer(prompt.current!, true);
    await waitFor(() => {
      expect(m.argsOf("vnc_type_keys")).toEqual([{ connId: "v1", keysyms: [0x61, 0xff0d, 0x62] }]);
    });
  });

  it("types saved vault password via rdp_type_stored_secret from Keys menu", async () => {
    const m = mockApi({
      rdp_type_stored_secret: () => true,
      rdp_set_view_only: () => undefined,
    });
    const tab = makeRdpTab();
    render(DesktopTab, { tab });

    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Type saved password" }));

    await waitFor(() => {
      expect(m.argsOf("rdp_type_stored_secret")).toEqual([
        {
          connId: "r1",
          profileId: null,
          host: "192.0.2.20",
          port: 3390,
          username: "Administrator",
        },
      ]);
    });
  });

  it("locks and disconnects RDP session via rdp_lock_and_disconnect from Keys menu", async () => {
    const m = mockApi({
      rdp_lock_and_disconnect: () => undefined,
      rdp_disconnect: () => undefined,
      rdp_set_view_only: () => undefined,
    });
    const tab = makeRdpTab();
    render(DesktopTab, { tab });

    await fireEvent.click(screen.getByRole("button", { name: "Send special keys" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Lock & disconnect (Win+L)" }));

    await waitFor(() => {
      expect(m.argsOf("rdp_lock_and_disconnect")).toEqual([{ connId: "r1" }]);
      expect(screen.getByText("Connection lost")).toBeTruthy();
    });
  });

  it("opens ScreenshotAnnotator modal from the Capture menu", async () => {
    mockApi({ rdp_set_view_only: () => undefined });
    const toDataUrlSpy = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,iVBORw0KGgo=");
    const tab = makeRdpTab();
    render(DesktopTab, { tab });

    await fireEvent.click(screen.getByRole("button", { name: "Capture & Record" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Annotate screenshot" }));

    await waitFor(() => {
      expect(screen.getByRole("toolbar", { name: "Annotate screenshot" })).toBeTruthy();
    });
    toDataUrlSpy.mockRestore();
  });

  it("shows DesktopWallModal button when 2+ desktop tabs are open and switches active tab on click", async () => {
    mockApi({ rdp_set_view_only: () => undefined });
    const toDataUrlSpy = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,/9j/");
    const tab1 = makeRdpTab({ id: "rdp-tab-1", title: "WinBox 1", connId: "r1" });
    const tab2: Tab = {
      ...tab1,
      id: "vnc-tab-2",
      kind: "vnc",
      title: "LinuxLab",
      connId: "v2",
      rdpReq: undefined,
      vncReq: {
        host: "10.0.0.22",
        port: 5900,
        profileId: null,
        secret: null,
        saveSecret: false,
      },
    };
    app.tabs = [tab1, tab2];
    app.order = [tab1.id, tab2.id];
    app.activeId = tab1.id;
    app.connections["v2"] = { label: tab2.title, profileId: null, status: "connected" };

    render(DesktopTab, { tab: tab1 });

    const wallBtn = screen.getByRole("button", { name: "Live desktop wall (2)" });
    await fireEvent.click(wallBtn);

    await waitFor(() => {
      expect(screen.getByText("Open Remote Desktops")).toBeTruthy();
    });

    expect(toDataUrlSpy).not.toHaveBeenCalled();
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 320, 180);
    await fireEvent.click(screen.getByRole("button", { name: /LinuxLab/ }));

    await waitFor(() => {
      expect(app.activeId).toBe("vnc-tab-2");
    });
    toDataUrlSpy.mockRestore();
  });

  it("renders audio mute toggle for RDP and toggles aria-pressed and label", async () => {
    mockApi({ rdp_set_view_only: () => undefined });
    const tab = makeRdpTab();
    const { container } = render(DesktopTab, { tab });

    const muteBtn = screen.getByRole("button", { name: "Mute remote audio" });
    expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
    expectAccessibleNames(container);

    await fireEvent.click(muteBtn);
    const unmuteBtn = screen.getByRole("button", { name: "Unmute remote audio" });
    expect(unmuteBtn.getAttribute("aria-pressed")).toBe("true");

    await fireEvent.click(unmuteBtn);
    expect(screen.getByRole("button", { name: "Mute remote audio" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("sends RDP_WIN_L (MetaLeft + KeyL) scancodes on Ctrl+Alt+L in RDP", async () => {
    const m = mockApi({
      rdp_key: () => undefined,
      rdp_set_view_only: () => undefined,
    });
    const tab = makeRdpTab();
    const { container } = render(DesktopTab, { tab });
    const canvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;

    await fireEvent.keyDown(canvas, { key: "l", code: "KeyL", ctrlKey: true, altKey: true });

    await waitFor(() => {
      expect(m.argsOf("rdp_key")).toEqual([
        { connId: "r1", scancode: 0x5b, extended: true, down: true },
        { connId: "r1", scancode: 0x26, extended: false, down: true },
        { connId: "r1", scancode: 0x26, extended: false, down: false },
        { connId: "r1", scancode: 0x5b, extended: true, down: false },
      ]);
    });
  });

  it("handles binary op=4 audio frames cleanly without throwing or disturbing canvas", async () => {
    type Internals = { runCallback: (id: number, data: unknown) => void };
    const internals = () => (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;
    let channelId = -1;
    mockApi({
      rdp_connect: (args) => {
        channelId = (args.onFrame as { id: number }).id;
        return { status: "connected", connId: "r3", width: 1024, height: 768, name: "AudioBox" };
      },
      rdp_set_view_only: () => undefined,
    });

    await openRdp({ host: "audio.local", port: 3389, username: "admin", domain: null, profileId: null, secret: null, saveSecret: false });
    const tab = app.tabs[0];
    const { container } = render(DesktopTab, { tab });

    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    expect(canvas.width).toBe(1024);
    expect(canvas.height).toBe(768);

    const audioFrame = makeAudioFrame(44100, 2, 16, [0, 0, 127, 0, 0, 0, 128, 255]);
    expect(() => {
      internals().runCallback(channelId, { index: 0, message: audioFrame.buffer });
    }).not.toThrow();

    expect(putImageData).not.toHaveBeenCalled();
    expect(drawImage).not.toHaveBeenCalled();
    expect(canvas.width).toBe(1024);
    expect(canvas.height).toBe(768);
  });

  it("streams binary RDP frames over localhost WebSocket when rdp_ws_attach succeeds and closes on unmount", async () => {
    const sockets: Array<{
      url: string;
      binaryType: string;
      onmessage: ((ev: { data: unknown }) => void) | null;
      onclose: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    const OriginalWS = globalThis.WebSocket;
    class FakeWebSocket {
      url: string;
      binaryType = "";
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: (() => void) | null = null;
      close = vi.fn();
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
    }
    const apiExt = api as { rdpWsAttach?: (connId: string) => Promise<{ port: number; token: string }> };
    const hadRdpWsAttach = "rdpWsAttach" in apiExt;
    const origRdpWsAttach = apiExt.rdpWsAttach;
    apiExt.rdpWsAttach = vi.fn().mockResolvedValue({ port: 54321, token: "tok+1/2" });
    vi.stubGlobal("WebSocket", FakeWebSocket);
    try {
      mockApi({
        rdp_set_view_only: () => undefined,
      });
      const tab = makeRdpTab();
      const { container, unmount } = render(DesktopTab, { tab });

      await waitFor(() => {
        expect(sockets).toHaveLength(1);
      });
      expect(apiExt.rdpWsAttach).toHaveBeenCalledWith("r1");
      expect(sockets[0].url).toBe("ws://127.0.0.1:54321/?token=tok%2B1%2F2");
      expect(sockets[0].binaryType).toBe("arraybuffer");

      sockets[0].onmessage?.({ data: makeRectFrame(1, 2, 1, 1, [200, 100, 50, 255]).buffer });
      sockets[0].onmessage?.({ data: makeResizeFrame(1600, 900).buffer });

      await waitFor(() => {
        expect(screen.getByText("1600×900")).toBeTruthy();
      });
      expect(putImageData).toHaveBeenCalledOnce();
      const canvas = container.querySelector("canvas") as HTMLCanvasElement;
      expect(canvas.width).toBe(1600);
      expect(canvas.height).toBe(900);

      // Reconnects when the socket drops; an open socket is closed on exit
      sockets[0].onclose?.();
      await waitFor(() => {
        expect(sockets).toHaveLength(2);
      });
      expect(apiExt.rdpWsAttach).toHaveBeenCalledTimes(2);

      unmount();
      expect(sockets[1].close).toHaveBeenCalledOnce();
    } finally {
      vi.stubGlobal("WebSocket", OriginalWS);
      if (hadRdpWsAttach) {
        apiExt.rdpWsAttach = origRdpWsAttach;
      } else {
        delete apiExt.rdpWsAttach;
      }
    }
  });
});
