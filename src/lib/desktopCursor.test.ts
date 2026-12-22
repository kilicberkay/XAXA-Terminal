import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearCursorCache,
  cursorEventToCss,
  rgbaBase64ToCssCursor,
  rgbaToCssCursor,
} from "./desktopCursor";

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

describe("desktopCursor", () => {
  let createImageDataMock: ReturnType<typeof vi.fn>;
  let putImageDataMock: ReturnType<typeof vi.fn>;
  let toDataURLMock: ReturnType<typeof vi.fn>;
  let getContextSpy: ReturnType<typeof vi.spyOn>;
  let toDataURLSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    clearCursorCache();
    createImageDataMock = vi.fn((w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    }));
    putImageDataMock = vi.fn();
    toDataURLMock = vi.fn(() => "data:image/png;base64,MOCKPNG");

    getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(() => ({
        createImageData: createImageDataMock,
        putImageData: putImageDataMock,
        drawImage: vi.fn(),
      }) as unknown as CanvasRenderingContext2D);

    toDataURLSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockImplementation(toDataURLMock as unknown as HTMLCanvasElement["toDataURL"]);
  });

  afterEach(() => {
    getContextSpy.mockRestore();
    toDataURLSpy.mockRestore();
  });

  it("maps default and hidden cursor events", () => {
    expect(cursorEventToCss({ connId: "c1", kind: "default" })).toBe("default");
    expect(cursorEventToCss({ connId: "c1", kind: "hidden" })).toBe("none");
  });

  it("converts a valid RGBA bitmap cursor and clamps hotspots", () => {
    const rgba = new Uint8Array(2 * 2 * 4).fill(255);
    const b64 = bytesToBase64(rgba);

    const css = cursorEventToCss({
      connId: "c1",
      kind: "bitmap",
      width: 2,
      height: 2,
      hotspotX: 10, // clamped to 1
      hotspotY: -5, // clamped to 0
      rgbaBase64: b64,
    });

    expect(css).toBe("url(data:image/png;base64,MOCKPNG) 1 0, auto");
    expect(createImageDataMock).toHaveBeenCalledWith(2, 2);
    expect(putImageDataMock).toHaveBeenCalledTimes(1);
    expect(toDataURLMock).toHaveBeenCalledWith("image/png");
  });

  it("returns null / falls back to default for invalid dimensions or payload length", () => {
    const wrongLen = bytesToBase64(new Uint8Array(3));
    expect(rgbaBase64ToCssCursor(2, 2, 0, 0, wrongLen)).toBeNull();
    expect(
      cursorEventToCss({
        connId: "c1",
        kind: "bitmap",
        width: 2,
        height: 2,
        rgbaBase64: wrongLen,
      }),
    ).toBe("default");

    const valid1x1 = bytesToBase64(new Uint8Array(4));
    expect(rgbaBase64ToCssCursor(0, 1, 0, 0, valid1x1)).toBeNull();
    expect(rgbaBase64ToCssCursor(513, 1, 0, 0, valid1x1)).toBeNull();
    expect(rgbaBase64ToCssCursor(1, 1, 0, 0, "!!!not-base64!!!")).toBeNull();
  });

  it("shrinks cursors over the browsers' 128 px limit with their hotspot", () => {
    const rgba = new Uint8Array(256 * 192 * 4);
    expect(rgbaToCssCursor(256, 192, 200, 100, rgba)).toBe("url(data:image/png;base64,MOCKPNG) 100 50, auto");
    const shown = toDataURLSpy.mock.contexts.at(-1) as HTMLCanvasElement;
    expect([shown.width, shown.height]).toEqual([128, 96]);
  });

  it("serves repeated identical cursors from the LRU cache without re-rendering", () => {
    const rgba = new Uint8Array(4).fill(128);
    const b64 = bytesToBase64(rgba);

    const first = rgbaBase64ToCssCursor(1, 1, 0, 0, b64);
    const second = rgbaBase64ToCssCursor(1, 1, 0, 0, b64);

    expect(first).toBe("url(data:image/png;base64,MOCKPNG) 0 0, auto");
    expect(second).toBe(first);
    expect(putImageDataMock).toHaveBeenCalledTimes(1);
    expect(toDataURLMock).toHaveBeenCalledTimes(1);
  });

  it("evicts least-recently-used entries when cache exceeds 32 entries", () => {
    for (let i = 0; i < 33; i++) {
      const rgba = new Uint8Array([i, 0, 0, 255]);
      rgbaBase64ToCssCursor(1, 1, 0, 0, bytesToBase64(rgba));
    }
    expect(toDataURLMock).toHaveBeenCalledTimes(33);

    // Entry 0 was evicted, so requesting it again should re-render
    rgbaBase64ToCssCursor(1, 1, 0, 0, bytesToBase64(new Uint8Array([0, 0, 0, 255])));
    expect(toDataURLMock).toHaveBeenCalledTimes(34);

    // Entry 32 is still cached, so requesting it should not re-render
    rgbaBase64ToCssCursor(1, 1, 0, 0, bytesToBase64(new Uint8Array([32, 0, 0, 255])));
    expect(toDataURLMock).toHaveBeenCalledTimes(34);
  });

  it("caches raw RGBA cursors (VNC path), clamps hotspots, and reuses one scratch canvas", () => {
    const createElSpy = vi.spyOn(document, "createElement");
    try {
      const arrow = new Uint8Array(2 * 2 * 4).fill(10);
      const ibeam = new Uint8Array(2 * 2 * 4).fill(20);

      const first = rgbaToCssCursor(2, 2, 5, -3, arrow);
      expect(first).toBe("url(data:image/png;base64,MOCKPNG) 1 0, auto");
      expect(toDataURLMock).toHaveBeenCalledTimes(1);

      const second = rgbaToCssCursor(2, 2, 5, -3, new Uint8Array(arrow));
      expect(second).toBe(first);
      expect(toDataURLMock).toHaveBeenCalledTimes(1);

      const third = rgbaToCssCursor(2, 2, 0, 1, ibeam);
      expect(third).toBe("url(data:image/png;base64,MOCKPNG) 0 1, auto");
      expect(toDataURLMock).toHaveBeenCalledTimes(2);
      const canvasCreations = createElSpy.mock.calls.filter(([tag]) => tag === "canvas");
      expect(canvasCreations).toHaveLength(1);
    } finally {
      createElSpy.mockRestore();
    }
  });

  it("evicts least-recently-used raw RGBA cursors past 32 entries", () => {
    for (let i = 0; i < 33; i++) {
      rgbaToCssCursor(1, 1, 0, 0, new Uint8Array([i, 1, 2, 255]));
    }
    expect(toDataURLMock).toHaveBeenCalledTimes(33);

    rgbaToCssCursor(1, 1, 0, 0, new Uint8Array([0, 1, 2, 255]));
    expect(toDataURLMock).toHaveBeenCalledTimes(34);

    rgbaToCssCursor(1, 1, 0, 0, new Uint8Array([32, 1, 2, 255]));
    expect(toDataURLMock).toHaveBeenCalledTimes(34);
  });
});
