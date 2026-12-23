import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emit } from "@tauri-apps/api/event";
import DesktopMonitorWindow from "./DesktopMonitorWindow.svelte";
import { clearMocks, expectAccessibleNames, mockApi } from "./test-utils";

type Internals = { runCallback: (id: number, data: unknown) => void };
const internals = () => (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;

interface MockCanvasCtx {
  putImageData: ReturnType<typeof vi.fn>;
  createImageData: ReturnType<typeof vi.fn>;
  drawImage: ReturnType<typeof vi.fn>;
  clearRect: ReturnType<typeof vi.fn>;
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

describe("DesktopMonitorWindow", () => {
  let ctxMap: WeakMap<HTMLCanvasElement, MockCanvasCtx>;
  let createdCanvases: HTMLCanvasElement[];
  let ctxSpy: ReturnType<typeof vi.spyOn>;
  let closeSpy: ReturnType<typeof vi.spyOn>;

  function getMockCtx(el: HTMLCanvasElement): MockCanvasCtx {
    let ctx = ctxMap.get(el);
    if (!ctx) {
      ctx = {
        putImageData: vi.fn(),
        createImageData: vi.fn((w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) })),
        drawImage: vi.fn(),
        clearRect: vi.fn(),
      };
      ctxMap.set(el, ctx);
      createdCanvases.push(el);
    }
    return ctx;
  }

  beforeEach(() => {
    ctxMap = new WeakMap();
    createdCanvases = [];
    ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      return getMockCtx(this) as unknown as CanvasRenderingContext2D;
    });
    closeSpy = vi.spyOn(window, "close").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    ctxSpy.mockRestore();
    closeSpy.mockRestore();
    clearMocks();
  });

  it("attaches RDP mirror via rdp_add_mirror on mount and removes it via rdp_remove_mirror on unmount", () => {
    const m = mockApi({
      rdp_add_mirror: () => undefined,
      rdp_remove_mirror: () => undefined,
    });

    const { container, unmount } = render(DesktopMonitorWindow, {
      connId: "rdp-42",
      idx: 1,
      ox: 1920,
      oy: 0,
      vw: 2560,
      vh: 1440,
    });

    const canvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
    expect(canvas).toBeTruthy();
    expect(canvas.width).toBe(2560);
    expect(canvas.height).toBe(1440);

    const addCalls = m.argsOf("rdp_add_mirror");
    expect(addCalls).toHaveLength(1);
    expect(addCalls[0].connId).toBe("rdp-42");
    expect(addCalls[0].mirrorId).toMatch(/^mon-1-[a-z0-9]+$/);
    expect(addCalls[0].region).toEqual({ x: 1920, y: 0, w: 2560, h: 1440 });
    expect((addCalls[0].onFrame as { id: number }).id).toEqual(expect.any(Number));
    expect(m.argsOf("rdp_remove_mirror")).toHaveLength(0);

    unmount();

    expect(m.argsOf("rdp_remove_mirror")).toEqual([
      { connId: "rdp-42", mirrorId: addCalls[0].mirrorId },
    ]);
  });

  it("repaints only this window for a copy whose source lies outside its area", async () => {
    let channelId = -1;
    const m = mockApi({
      rdp_add_mirror: (args) => {
        channelId = (args.onFrame as { id: number }).id;
      },
      rdp_remove_mirror: () => undefined,
      rdp_repaint_mirror: () => undefined,
    });
    render(DesktopMonitorWindow, { connId: "rdp-1", idx: 1, ox: 1920, oy: 0, vw: 1280, vh: 720 });
    const mirrorId = m.argsOf("rdp_add_mirror")[0].mirrorId;

    // Source inside the area: no repaint needed
    internals().runCallback(channelId, { index: 0, message: makeCopyRectFrame(2000, 10, 50, 40, 2100, 300).buffer });
    // Source on the primary monitor (outside the area): two copies are merged into one request
    internals().runCallback(channelId, { index: 1, message: makeCopyRectFrame(1950, 10, 50, 40, 100, 300).buffer });
    internals().runCallback(channelId, { index: 2, message: makeCopyRectFrame(1950, 60, 50, 40, 100, 400).buffer });
    await waitFor(() => {
      expect(m.argsOf("rdp_repaint_mirror")).toEqual([{ connId: "rdp-1", mirrorId }]);
    });
  });

  it("receives op=1 dirty rect, op=2 copyRect, and op=3 resize frames and blits only the (ox, oy, vw, vh) slice", () => {
    let channelId = -1;
    mockApi({
      rdp_add_mirror: (args) => {
        channelId = (args.onFrame as { id: number }).id;
      },
      rdp_remove_mirror: () => undefined,
    });

    const { container } = render(DesktopMonitorWindow, {
      connId: "rdp-1",
      idx: 1,
      ox: 1920,
      oy: 100,
      vw: 1280,
      vh: 720,
    });

    const visibleCanvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
    const visibleCtx = getMockCtx(visibleCanvas);

    // 1) op=1 completely outside monitor slice [1920..3200, 100..820] -> updates fbCanvas only, does NOT blit visible canvas
    const outsideRgba = new Array(2 * 2 * 4).fill(255);
    internals().runCallback(channelId, { index: 0, message: makeRectFrame(100, 50, 2, 2, outsideRgba).buffer });

    const fbCanvas = createdCanvases.find((c) => c !== visibleCanvas) as HTMLCanvasElement;
    expect(fbCanvas).toBeTruthy();
    const fbCtx = getMockCtx(fbCanvas);
    expect(fbCtx.putImageData).toHaveBeenCalledTimes(1);
    expect(fbCtx.putImageData.mock.calls[0].slice(1)).toEqual([100, 50]);
    expect(visibleCtx.drawImage).not.toHaveBeenCalled();

    // 2) op=1 partially overlapping left/top edge of slice: rect [1910..1940, 90..120]
    //    Intersection with [1920..3200, 100..820] is [1920..1940, 100..120] => bw=20, bh=20, dst=(0, 0)
    const partialRgba = new Array(30 * 30 * 4).fill(128);
    internals().runCallback(channelId, { index: 1, message: makeRectFrame(1910, 90, 30, 30, partialRgba).buffer });
    expect(fbCtx.putImageData).toHaveBeenCalledTimes(2);
    expect(visibleCtx.drawImage).toHaveBeenCalledTimes(1);
    expect(visibleCtx.drawImage).toHaveBeenLastCalledWith(fbCanvas, 1920, 100, 20, 20, 0, 0, 20, 20);

    // 3) op=1 fully inside slice: rect [2000..2004, 250..253] => dst=(80, 150)
    const insideRgba = new Array(4 * 3 * 4).fill(64);
    internals().runCallback(channelId, { index: 2, message: makeRectFrame(2000, 250, 4, 3, insideRgba).buffer });
    expect(visibleCtx.drawImage).toHaveBeenCalledTimes(2);
    expect(visibleCtx.drawImage).toHaveBeenLastCalledWith(fbCanvas, 2000, 250, 4, 3, 80, 150, 4, 3);

    // 4) op=2 copyRect into slice: dst [2100..2150, 300..340] from src [2000..2050, 200..240]
    internals().runCallback(channelId, { index: 3, message: makeCopyRectFrame(2100, 300, 50, 40, 2000, 200).buffer });
    expect(fbCtx.drawImage).toHaveBeenCalledWith(fbCanvas, 2000, 200, 50, 40, 2100, 300, 50, 40);
    expect(visibleCtx.drawImage).toHaveBeenCalledTimes(3);
    expect(visibleCtx.drawImage).toHaveBeenLastCalledWith(fbCanvas, 2100, 300, 50, 40, 180, 200, 50, 40);

    // 5) op=3 resize frame resets offscreen framebuffer dimensions and clears visible canvas
    internals().runCallback(channelId, { index: 4, message: makeResizeFrame(3840, 1440).buffer });
    expect(fbCanvas.width).toBe(3840);
    expect(fbCanvas.height).toBe(1440);
    expect(visibleCtx.clearRect).toHaveBeenCalledWith(0, 0, 1280, 720);
    expect(visibleCanvas.width).toBe(1280);
    expect(visibleCanvas.height).toBe(720);
  });

  it("translates mouse pointer coordinates by (+ox, +oy) and sends raw RDP button bitmask", async () => {
    const m = mockApi({
      rdp_add_mirror: () => undefined,
      rdp_remove_mirror: () => undefined,
      rdp_pointer: () => undefined,
    });

    const { container } = render(DesktopMonitorWindow, {
      connId: "rdp-2",
      idx: 1,
      ox: 1920,
      oy: 100,
      vw: 1280,
      vh: 720,
    });

    const canvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
    // Canvas rendered at half scale (640x360) offset by (100, 50) in the viewport
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 50,
      right: 740,
      bottom: 410,
      width: 640,
      height: 360,
      x: 100,
      y: 50,
      toJSON: () => ({}),
    });

    // clientX=200 -> localX=(100/640)*1280=200 -> virtualX=1920+200=2120
    // clientY=100 -> localY=(50/360)*720=100   -> virtualY=100+100=200
    // Left click (1), right click (2, NOT VNC 4), middle click (4, NOT VNC 2), X1 (8), masked high bits (0xff -> 0x1f)
    await fireEvent.mouseDown(canvas, { clientX: 200, clientY: 100, buttons: 1 });
    await fireEvent.mouseDown(canvas, { clientX: 200, clientY: 100, buttons: 2 });
    await fireEvent.mouseDown(canvas, { clientX: 200, clientY: 100, buttons: 4 });
    await fireEvent.mouseDown(canvas, { clientX: 200, clientY: 100, buttons: 8 });
    await fireEvent.mouseDown(canvas, { clientX: 200, clientY: 100, buttons: 0xff });
    await fireEvent.mouseUp(canvas, { clientX: 200, clientY: 100, buttons: 0 });

    expect(m.argsOf("rdp_pointer")).toEqual([
      { connId: "rdp-2", x: 2120, y: 200, buttons: 1, wheelDelta: 0 },
      { connId: "rdp-2", x: 2120, y: 200, buttons: 2, wheelDelta: 0 },
      { connId: "rdp-2", x: 2120, y: 200, buttons: 4, wheelDelta: 0 },
      { connId: "rdp-2", x: 2120, y: 200, buttons: 8, wheelDelta: 0 },
      { connId: "rdp-2", x: 2120, y: 200, buttons: 0x1f, wheelDelta: 0 },
      { connId: "rdp-2", x: 2120, y: 200, buttons: 0, wheelDelta: 0 },
    ]);

    // Wheel vertical + horizontal with (+ox, +oy) translation
    await fireEvent.wheel(canvas, { clientX: 200, clientY: 100, deltaY: -120, deltaX: 60, buttons: 2 });
    expect(m.argsOf("rdp_pointer").slice(-1)).toEqual([
      { connId: "rdp-2", x: 2120, y: 200, buttons: 2, wheelDelta: 120, wheelX: 120 },
    ]);

    // Mouse move coalesced via requestAnimationFrame
    let rafCb: FrameRequestCallback | null = null;
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCb = cb;
      return 1;
    });
    await fireEvent.mouseMove(canvas, { clientX: 420, clientY: 230, buttons: 2 });
    expect(rafCb).not.toBeNull();
    rafCb!(16);
    rafSpy.mockRestore();

    // clientX=420 -> localX=(320/640)*1280=640 -> virtualX=1920+640=2560
    // clientY=230 -> localY=(180/360)*720=360 -> virtualY=100+360=460
    expect(m.argsOf("rdp_pointer").slice(-1)).toEqual([
      { connId: "rdp-2", x: 2560, y: 460, buttons: 2, wheelDelta: 0 },
    ]);
  });

  it("a drag that leaves the canvas continues into the next monitor; hover stays clamped to the slice", async () => {
    const m = mockApi({ rdp_add_mirror: () => undefined, rdp_remove_mirror: () => undefined, rdp_pointer: () => undefined });
    const { container } = render(DesktopMonitorWindow, { connId: "rdp-3", idx: 1, ox: 1920, oy: 0, vw: 1280, vh: 720 });
    const canvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 100, top: 50, right: 740, bottom: 410, width: 640, height: 360, x: 100, y: 50, toJSON: () => ({}),
    });
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(16);
      return 1;
    });
    try {
      await fireEvent.mouseDown(canvas, { clientX: 200, clientY: 100, buttons: 1 });
      // The OS keeps sending the drag to this window: clientX=0 is 100 CSS px left of the canvas = 200 remote px
      await fireEvent.mouseMove(window, { clientX: 0, clientY: 100, buttons: 1 });
      expect(m.argsOf("rdp_pointer").slice(-1)).toEqual([{ connId: "rdp-3", x: 1720, y: 100, buttons: 1, wheelDelta: 0 }]);
      // The drop lands where the pointer is, not at the slice edge
      await fireEvent.mouseUp(window, { clientX: 0, clientY: 100, buttons: 0 });
      expect(m.argsOf("rdp_pointer").slice(-1)).toEqual([{ connId: "rdp-3", x: 1720, y: 100, buttons: 0, wheelDelta: 0 }]);
      // Without a held button a window-level move is ignored and a canvas move stays in the slice
      const sent = m.argsOf("rdp_pointer").length;
      await fireEvent.mouseMove(window, { clientX: 0, clientY: 100, buttons: 0 });
      expect(m.argsOf("rdp_pointer")).toHaveLength(sent);
      await fireEvent.mouseMove(canvas, { clientX: 0, clientY: 100, buttons: 0 });
      expect(m.argsOf("rdp_pointer").slice(-1)).toEqual([{ connId: "rdp-3", x: 1920, y: 100, buttons: 0, wheelDelta: 0 }]);
    } finally {
      rafSpy.mockRestore();
    }
  });

  it("a secondary screen closes its image when the vault locks", async () => {
    mockApi();
    const { container } = render(DesktopMonitorWindow, { connId: "r", idx: 1, ox: 0, oy: 0, vw: 800, vh: 600 });
    await emit("vault-locked");
    await waitFor(() => expect(closeSpy).toHaveBeenCalledOnce());
    expect(container.querySelector("canvas")?.hidden).toBe(true);
  });

  it("draws frames also while its own window reports minimized, and never stops the session's output", async () => {
    let onFrameId = -1;
    const m = mockApi({
      "plugin:window|is_minimized": () => true,
      rdp_add_mirror: (args) => {
        onFrameId = (args.onFrame as { id: number }).id;
      },
    });
    const { container } = render(DesktopMonitorWindow, { connId: "c1", idx: 1, ox: 0, oy: 0, vw: 64, vh: 48 });
    window.dispatchEvent(new Event("blur"));
    await new Promise((r) => setTimeout(r));
    internals().runCallback(onFrameId, { index: 0, message: makeRectFrame(0, 0, 1, 1, [1, 2, 3, 255]).buffer });
    const ctx = getMockCtx(container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement);
    expect(ctx.drawImage).toHaveBeenCalled();
    expect(m.called("rdp_set_output_visible")).toBe(false);
  });

  it("a secondary window follows the Unicode, view-only and capture modes of the main window", async () => {
    const m = mockApi();
    const input = { keyboardGrab: false, unicodeInput: true, viewOnly: false };
    const { container } = render(DesktopMonitorWindow, { connId: "r", idx: 1, ox: 0, oy: 0, vw: 800, vh: 600, input });
    const canvas = container.querySelector("canvas")!;
    expect(canvas.hasAttribute("data-desktop-capture")).toBe(false);
    await fireEvent.keyDown(canvas, { key: "ğ", code: "BracketLeft" });
    await fireEvent.keyUp(canvas, { key: "ğ", code: "BracketLeft" });
    expect(m.argsOf("rdp_unicode_key").map(e => e.down)).toEqual([true, false]);
    await emit("rdp-monitor-input", { ...input, connId: "r", viewOnly: true });
    await fireEvent.keyDown(canvas, { key: "b", code: "KeyB" });
    expect(m.argsOf("rdp_unicode_key")).toHaveLength(2);
    expect(m.argsOf("rdp_key")).toEqual([]);
  });

  it("syncs the local clipboard and the lock keys like the main window, but not in view only", async () => {
    const m = mockApi({
      rdp_add_mirror: () => undefined,
      rdp_remove_mirror: () => undefined,
      rdp_key: () => undefined,
      rdp_sync_locks: () => undefined,
      rdp_sync_os_clipboard: () => true,
    });
    const props = { connId: "rdp-9", idx: 1, ox: 0, oy: 0, vw: 1280, vh: 720 };
    const { container, unmount } = render(DesktopMonitorWindow, props);
    const canvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
    await fireEvent.focus(canvas);
    const onFocus = m.argsOf("rdp_sync_os_clipboard").length;
    expect(onFocus).toBeGreaterThan(0);
    await fireEvent.keyDown(canvas, { key: "Control", code: "ControlLeft", ctrlKey: true, modifierCapsLock: true });
    await fireEvent.keyDown(canvas, { key: "a", code: "KeyA", ctrlKey: true });
    expect(m.argsOf("rdp_sync_os_clipboard")).toHaveLength(onFocus + 1);
    expect(m.argsOf("rdp_sync_locks")).toEqual([{ connId: "rdp-9", scrollLock: false, numLock: false, capsLock: true }]);
    unmount();

    m.calls.length = 0;
    const viewer = render(DesktopMonitorWindow, { ...props, input: { keyboardGrab: true, unicodeInput: false, viewOnly: true } });
    const viewCanvas = viewer.container.querySelector("canvas") as HTMLCanvasElement;
    await fireEvent.focus(viewCanvas);
    await fireEvent.keyDown(viewCanvas, { key: "Control", code: "ControlLeft", ctrlKey: true });
    expect(m.argsOf("rdp_sync_os_clipboard")).toEqual([]);
    expect(m.argsOf("rdp_sync_locks")).toEqual([]);
  });

  it("a lock key pressed first after focus is sent once; the next key syncs the lock state", async () => {
    const calls: unknown[] = [];
    mockApi({
      rdp_key: ({ scancode, down }) => void calls.push([scancode, down]),
      rdp_sync_locks: ({ capsLock }) => void calls.push(["sync", capsLock]),
    });
    const { container } = render(DesktopMonitorWindow, { connId: "rdp-9", idx: 1, ox: 0, oy: 0, vw: 1280, vh: 720 });
    const canvas = container.querySelector("canvas")!;
    await fireEvent.focus(canvas);
    await fireEvent.keyDown(canvas, { key: "CapsLock", code: "CapsLock", modifierCapsLock: true });
    await fireEvent.keyUp(canvas, { key: "CapsLock", code: "CapsLock", modifierCapsLock: true });
    await fireEvent.keyDown(canvas, { key: "A", code: "KeyA", modifierCapsLock: true });
    await waitFor(() => expect(calls).toEqual([[0x3a, true], [0x3a, false], ["sync", true], [0x1e, true]]));
  });

  it("on macOS every Caps Lock change is a whole key press for the server", async () => {
    const agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    try {
      const m = mockApi({ rdp_key: () => undefined, rdp_sync_locks: () => undefined });
      const { container } = render(DesktopMonitorWindow, { connId: "rdp-9", idx: 1, ox: 0, oy: 0, vw: 1280, vh: 720 });
      const canvas = container.querySelector("canvas")!;
      // Switching it on sends only keydown, switching it off only keyup
      await fireEvent.keyDown(canvas, { key: "CapsLock", code: "CapsLock", modifierCapsLock: true });
      await waitFor(() => expect(m.argsOf("rdp_key").map((k) => k.down)).toEqual([true, false]));
      await fireEvent.keyUp(canvas, { key: "CapsLock", code: "CapsLock" });
      await waitFor(() => expect(m.argsOf("rdp_key").map((k) => k.down)).toEqual([true, false, true, false]));
    } finally {
      agent.mockRestore();
    }
  });

  it("F11 closes the screens, Ctrl+Alt+Home only releases the keyboard", async () => {
    const m = mockApi({
      rdp_add_mirror: () => undefined,
      rdp_remove_mirror: () => undefined,
      rdp_key: () => undefined,
      desktop_close_monitor_windows: () => undefined,
    });

    const { container } = render(DesktopMonitorWindow, {
      connId: "rdp-9",
      idx: 2,
      ox: 3840,
      oy: 0,
      vw: 1920,
      vh: 1080,
    });

    const canvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;

    // Hold a key first so we verify exit shortcuts release held keys before closing
    await fireEvent.keyDown(canvas, { key: "a", code: "KeyA" });
    expect(m.argsOf("rdp_key")).toEqual([{ connId: "rdp-9", scancode: 0x1e, extended: false, down: true }]);

    // F11 triggers desktop_close_monitor_windows + window.close and releases held key
    await fireEvent.keyDown(canvas, { key: "F11", code: "F11" });
    expect(m.argsOf("rdp_key")).toEqual([
      { connId: "rdp-9", scancode: 0x1e, extended: false, down: true },
      { connId: "rdp-9", scancode: 0x1e, extended: false, down: false },
    ]);
    expect(m.argsOf("desktop_close_monitor_windows")).toEqual([{ connId: "rdp-9" }]);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Ctrl+Alt+Home moves the focus to the toolbar without reaching the remote session.
    await fireEvent.keyDown(canvas, { key: "Home", code: "Home", ctrlKey: true, altKey: true });
    expect(m.argsOf("desktop_close_monitor_windows")).toEqual([{ connId: "rdp-9" }]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
    expect(m.argsOf("rdp_key")).toHaveLength(2);

    // Close button in the hover pill also exits multi-monitor
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(m.argsOf("desktop_close_monitor_windows")).toHaveLength(2);
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });

  it("renders accessible monitor pill and passes accessible name checks", () => {
    mockApi({
      rdp_add_mirror: () => undefined,
      rdp_remove_mirror: () => undefined,
    });

    const { container } = render(DesktopMonitorWindow, {
      connId: "rdp-a11y",
      idx: 1,
      ox: 1920,
      oy: 0,
      vw: 1920,
      vh: 1080,
    });

    expect(screen.getByRole("region", { name: "Monitor 2" })).toBeTruthy();
    expect(screen.getByText("1920×1080")).toBeTruthy();
    const closeBtn = screen.getByRole("button", { name: "Close" });
    expect(closeBtn.classList.contains("ms-1")).toBe(true);
    expect(closeBtn.classList.contains("ml-1")).toBe(false);
    expectAccessibleNames(container);
  });

  it("releases a held drag button on unmount so remote pointer never stays stuck", async () => {
    const m = mockApi({
      rdp_add_mirror: () => undefined,
      rdp_remove_mirror: () => undefined,
      rdp_pointer: () => undefined,
    });
    const { container, unmount } = render(DesktopMonitorWindow, {
      connId: "rdp-drag",
      idx: 1,
      ox: 1920,
      oy: 0,
      vw: 1280,
      vh: 720,
    });
    const canvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 1280, bottom: 720, width: 1280, height: 720, x: 0, y: 0, toJSON: () => ({}),
    });

    await fireEvent.mouseDown(canvas, { clientX: 100, clientY: 50, buttons: 1 });
    expect(m.argsOf("rdp_pointer").slice(-1)).toEqual([
      { connId: "rdp-drag", x: 2020, y: 50, buttons: 1, wheelDelta: 0 },
    ]);

    unmount();

    expect(m.argsOf("rdp_pointer").slice(-1)).toEqual([
      { connId: "rdp-drag", x: 2020, y: 50, buttons: 0, wheelDelta: 0 },
    ]);
  });

  it("re-allocates full desktop WebGL texture extent when a dirty rect arrives after webglcontextrestored", () => {
    let channelId = -1;
    mockApi({
      rdp_add_mirror: (args) => {
        channelId = (args.onFrame as { id: number }).id;
      },
      rdp_remove_mirror: () => undefined,
    });

    const texImageCalls: Array<[number, number]> = [];
    const mockGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TEXTURE0: 0x84c0,
      TEXTURE_2D: 0x0de1,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      LINEAR: 0x2601,
      CLAMP_TO_EDGE: 0x812f,
      UNPACK_ALIGNMENT: 0x0cf5,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      TRIANGLES: 0x0004,
      FRAMEBUFFER: 0x8d40,
      COLOR_ATTACHMENT0: 0x8ce0,
      createShader: vi.fn(() => ({})),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => true),
      deleteShader: vi.fn(),
      createProgram: vi.fn(() => ({})),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn(() => true),
      deleteProgram: vi.fn(),
      useProgram: vi.fn(),
      getUniformLocation: vi.fn(() => ({})),
      uniform1i: vi.fn(),
      uniform4f: vi.fn(),
      activeTexture: vi.fn(),
      createTexture: vi.fn(() => ({})),
      bindTexture: vi.fn(),
      texParameteri: vi.fn(),
      pixelStorei: vi.fn(),
      texImage2D: vi.fn((_t, _l, _if, w: number, h: number) => {
        texImageCalls.push([w, h]);
      }),
      texSubImage2D: vi.fn(),
      deleteTexture: vi.fn(),
      deleteFramebuffer: vi.fn(),
      viewport: vi.fn(),
      bindFramebuffer: vi.fn(),
      drawArrays: vi.fn(),
      getExtension: vi.fn(() => null),
    };
    ctxSpy.mockImplementation((kind: string) => (kind === "webgl2" ? (mockGl as unknown as WebGL2RenderingContext) : null));

    const { container } = render(DesktopMonitorWindow, {
      connId: "rdp-gl",
      idx: 1,
      ox: 1920,
      oy: 0,
      vw: 1280,
      vh: 720,
    });
    const canvas = container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;

    internals().runCallback(channelId, { index: 0, message: makeResizeFrame(3200, 720).buffer });
    expect(texImageCalls).toEqual([[3200, 720]]);

    canvas.dispatchEvent(new Event("webglcontextrestored"));
    texImageCalls.length = 0;
    const rgba = new Array(4 * 4 * 4).fill(255);
    internals().runCallback(channelId, { index: 0, message: makeRectFrame(2000, 10, 4, 4, rgba).buffer });

    expect(texImageCalls).toEqual([[3200, 720]]);
    expect(mockGl.texSubImage2D).toHaveBeenCalledOnce();
  });

  it("draws on a new canvas, attached again once, when a lost WebGL context does not come back", async () => {
    const m = mockApi({ rdp_add_mirror: () => undefined, rdp_remove_mirror: () => undefined });
    vi.useFakeTimers();
    try {
      const { container } = render(DesktopMonitorWindow, { connId: "rdp-gl", idx: 1, ox: 1920, oy: 0, vw: 1280, vh: 720 });
      const canvas = () => container.querySelector("canvas[data-desktop-capture]") as HTMLCanvasElement;
      const first = canvas();
      const attached = m.argsOf("rdp_add_mirror").length;
      first.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
      await vi.advanceTimersByTimeAsync(500);
      first.dispatchEvent(new Event("webglcontextrestored"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(canvas()).toBe(first);
      expect(m.argsOf("rdp_add_mirror")).toHaveLength(attached + 1);

      first.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
      first.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(canvas()).not.toBe(first);
      expect([canvas().width, canvas().height]).toEqual([1280, 720]);
      expect(m.argsOf("rdp_add_mirror")).toHaveLength(attached + 2);
    } finally {
      vi.useRealTimers();
    }
  });
});
