import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ScreenshotAnnotator from "./ScreenshotAnnotator.svelte";
import { expectAccessibleNames } from "./test-utils";

const MOCK_PNG_DATA_URL = "data:image/png;base64,QUJD";

describe("ScreenshotAnnotator", () => {
  let ctx: Record<string, ReturnType<typeof vi.fn>>;
  let ctxSpy: ReturnType<typeof vi.spyOn>;
  let toDataUrlSpy: ReturnType<typeof vi.spyOn>;
  let origImage: typeof Image;

  beforeEach(() => {
    ctx = {
      drawImage: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      strokeRect: vi.fn(),
      fillRect: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      setLineDash: vi.fn(),
      getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      })),
      putImageData: vi.fn(),
    };

    ctxSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(() => ctx as unknown as CanvasRenderingContext2D);
    toDataUrlSpy = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(MOCK_PNG_DATA_URL);

    origImage = globalThis.Image;
    class MockImage {
      naturalWidth = 800;
      naturalHeight = 600;
      width = 800;
      height = 600;
      onload: (() => void) | null = null;
      private _src = "";
      get src() {
        return this._src;
      }
      set src(val: string) {
        this._src = val;
        queueMicrotask(() => this.onload?.());
      }
    }
    globalThis.Image = MockImage as unknown as typeof Image;
  });

  afterEach(() => {
    cleanup();
    ctxSpy.mockRestore();
    toDataUrlSpy.mockRestore();
    globalThis.Image = origImage;
  });

  function setupCanvasGeometry(canvas: HTMLCanvasElement) {
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const captured = new Set<number>();
    canvas.setPointerCapture = vi.fn((id: number) => {
      captured.add(id);
    });
    canvas.hasPointerCapture = vi.fn((id: number) => captured.has(id));
    canvas.releasePointerCapture = vi.fn((id: number) => {
      captured.delete(id);
    });
  }

  it("renders tool buttons, undo, and footer actions with accessible names", async () => {
    const { container } = render(ScreenshotAnnotator, {
      imageUrl: "data:image/png;base64,source",
      onsave: vi.fn(),
      oncopy: vi.fn(),
      onclose: vi.fn(),
    });

    const arrowBtn = screen.getByRole("button", { name: "Arrow" });
    const rectBtn = screen.getByRole("button", { name: "Rectangle" });
    const blurBtn = screen.getByRole("button", { name: "Redact" });
    const undoBtn = screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement;

    expect(arrowBtn.getAttribute("aria-pressed")).toBe("true");
    expect(rectBtn.getAttribute("aria-pressed")).toBe("false");
    expect(blurBtn.getAttribute("aria-pressed")).toBe("false");
    expect(undoBtn.disabled).toBe(true);
    // Undo arrow follows the reading direction in Arabic RTL
    expect(undoBtn.querySelector("svg")?.classList.contains("rtl:-scale-x-100")).toBe(true);

    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Close" }).length).toBeGreaterThanOrEqual(1);

    expectAccessibleNames(container);

    await waitFor(() => {
      expect(ctx.drawImage).toHaveBeenCalled();
    });
  });

  it("updates aria-pressed state when switching tools", async () => {
    render(ScreenshotAnnotator, {
      imageUrl: "data:image/png;base64,source",
      onsave: vi.fn(),
      oncopy: vi.fn(),
      onclose: vi.fn(),
    });

    const arrowBtn = screen.getByRole("button", { name: "Arrow" });
    const rectBtn = screen.getByRole("button", { name: "Rectangle" });
    const blurBtn = screen.getByRole("button", { name: "Redact" });

    expect(arrowBtn.getAttribute("aria-pressed")).toBe("true");

    await fireEvent.click(rectBtn);
    expect(arrowBtn.getAttribute("aria-pressed")).toBe("false");
    expect(rectBtn.getAttribute("aria-pressed")).toBe("true");
    expect(blurBtn.getAttribute("aria-pressed")).toBe("false");

    await fireEvent.click(blurBtn);
    expect(arrowBtn.getAttribute("aria-pressed")).toBe("false");
    expect(rectBtn.getAttribute("aria-pressed")).toBe("false");
    expect(blurBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("creates an annotation on pointer drag, enables Undo, and reverts on Undo click", async () => {
    const { container } = render(ScreenshotAnnotator, {
      imageUrl: "data:image/png;base64,source",
      onsave: vi.fn(),
      oncopy: vi.fn(),
      onclose: vi.fn(),
    });

    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    expect(canvas).toBeTruthy();
    setupCanvasGeometry(canvas);

    await waitFor(() => {
      expect(ctx.drawImage).toHaveBeenCalled();
    });

    const undoBtn = screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(true);

    // Draw an arrow annotation
    await fireEvent.pointerDown(canvas, { button: 0, pointerId: 1, clientX: 50, clientY: 50 });
    await fireEvent.pointerMove(canvas, { button: 0, pointerId: 1, clientX: 200, clientY: 180 });
    await fireEvent.pointerUp(canvas, { button: 0, pointerId: 1, clientX: 200, clientY: 180 });

    await waitFor(() => {
      expect(undoBtn.disabled).toBe(false);
    });
    expect(ctx.beginPath).toHaveBeenCalled();
    expect(ctx.moveTo).toHaveBeenCalled();
    expect(ctx.lineTo).toHaveBeenCalled();
    expect(ctx.stroke).toHaveBeenCalled();

    // Draw a rectangle annotation
    await fireEvent.click(screen.getByRole("button", { name: "Rectangle" }));
    await fireEvent.pointerDown(canvas, { button: 0, pointerId: 2, clientX: 100, clientY: 100 });
    await fireEvent.pointerMove(canvas, { button: 0, pointerId: 2, clientX: 260, clientY: 220 });
    await fireEvent.pointerUp(canvas, { button: 0, pointerId: 2, clientX: 260, clientY: 220 });

    await waitFor(() => {
      expect(ctx.strokeRect).toHaveBeenCalled();
    });

    // Draw a blur annotation
    await fireEvent.click(screen.getByRole("button", { name: "Redact" }));
    await fireEvent.pointerDown(canvas, { button: 0, pointerId: 3, clientX: 20, clientY: 20 });
    await fireEvent.pointerMove(canvas, { button: 0, pointerId: 3, clientX: 80, clientY: 80 });
    await fireEvent.pointerUp(canvas, { button: 0, pointerId: 3, clientX: 80, clientY: 80 });

    // Redaction is an opaque fill: pixelated text can be reconstructed, so no pixels are read back.
    await waitFor(() => {
      expect(ctx.fillRect).toHaveBeenCalledWith(20, 20, 60, 60);
    });
    expect(ctx.getImageData).not.toHaveBeenCalled();
    expect(ctx.putImageData).not.toHaveBeenCalled();

    // IME composition keys do not undo annotations
    await fireEvent.keyDown(window, { key: "z", code: "KeyZ", ctrlKey: true, isComposing: true });
    expect(undoBtn.disabled).toBe(false);

    // Undo all 3 annotations
    await fireEvent.click(undoBtn);
    expect(undoBtn.disabled).toBe(false);
    await fireEvent.click(undoBtn);
    expect(undoBtn.disabled).toBe(false);
    await fireEvent.click(undoBtn);

    await waitFor(() => {
      expect(undoBtn.disabled).toBe(true);
    });
  });

  it("invokes oncopy, onsave with PNG data URL, and onclose on footer buttons", async () => {
    const oncopy = vi.fn();
    const onsave = vi.fn();
    const onclose = vi.fn();

    render(ScreenshotAnnotator, {
      imageUrl: "data:image/png;base64,source",
      onsave,
      oncopy,
      onclose,
    });
    await waitFor(() => expect(ctx.drawImage).toHaveBeenCalled());

    await fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(oncopy).toHaveBeenCalledTimes(1);
    expect(oncopy).toHaveBeenCalledWith(MOCK_PNG_DATA_URL);

    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onsave).toHaveBeenCalledTimes(1);
    expect(onsave).toHaveBeenCalledWith(MOCK_PNG_DATA_URL);

    const footerCloseBtn = screen.getByText("Close").closest("button") as HTMLButtonElement;
    await fireEvent.click(footerCloseBtn);
    expect(onclose).toHaveBeenCalled();
  });

  it("asks before unsaved annotations are discarded, not after they were copied", async () => {
    const onclose = vi.fn();
    const { container } = render(ScreenshotAnnotator, { imageUrl: "data:image/png;base64,source", onsave: vi.fn(), oncopy: vi.fn(), onclose });
    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    setupCanvasGeometry(canvas);
    await waitFor(() => expect(ctx.drawImage).toHaveBeenCalled());
    const draw = async (pointerId: number) => {
      await fireEvent.pointerDown(canvas, { button: 0, pointerId, clientX: 50, clientY: 50 });
      await fireEvent.pointerMove(canvas, { button: 0, pointerId, clientX: 200, clientY: 180 });
      await fireEvent.pointerUp(canvas, { button: 0, pointerId, clientX: 200, clientY: 180 });
    };
    const close = () => fireEvent.click(screen.getByText("Close").closest("button")!);
    await draw(1);
    await close();
    // The second half of a double click is no answer
    await fireEvent.click(screen.getByText("Close").closest("button")!, { detail: 2 });
    expect(onclose).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await close();
    expect(onclose).toHaveBeenCalled();
  });

  it("saves the source image while it is still loading instead of a blank canvas", async () => {
    globalThis.Image = class {
      onload: (() => void) | null = null;
      src = "";
    } as unknown as typeof Image;
    const onsave = vi.fn();
    render(ScreenshotAnnotator, { imageUrl: "data:image/png;base64,source", onsave, oncopy: vi.fn(), onclose: vi.fn() });

    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onsave).toHaveBeenCalledWith("data:image/png;base64,source");
  });
});
