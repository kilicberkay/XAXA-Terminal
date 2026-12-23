import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopCanvasRenderer, FrameTiming, orderedFrames, scaleForPixelRatio } from "./desktopRenderer";

import { decodeVncFrame, jpegSize, mapCanvasPoint, mapSlicePoint, rdpWheelEvents, WheelAccumulator, yuvPlanesToRgba } from "./vncKeys";

it("reuses the RGBA buffer of the same size for YUV420 and YUV444", () => {
  const y = Uint8Array.of(0, 64, 128, 255);
  const neutral = Uint8Array.of(128);
  const first = yuvPlanesToRgba(2, 2, y, neutral, neutral, 1, 1);
  expect([...first]).toEqual([0, 0, 0, 255, 64, 64, 64, 255, 128, 128, 128, 255, 255, 255, 255, 255]);
  const second = yuvPlanesToRgba(2, 2, y, new Uint8Array(4), new Uint8Array(4).fill(255), 2, 2, first);
  expect(second).toBe(first);
  expect([...second.slice(8, 12)]).toEqual([255, 82, 0, 255]);
  expect(yuvPlanesToRgba(1, 1, y, neutral, neutral, 1, 1, first)).toHaveLength(4);
});

it("reads the size of a JPEG from its frame header", () => {
  const app0 = [0xff, 0xe0, 0, 4, 0xff, 0xc0];
  const sof = (marker: number) => [0xff, marker, 0, 11, 8, 0x01, 0x02, 0x03, 0x04, 1, 1, 0x11, 0];
  const jpeg = (...bytes: number[]) => jpegSize(Uint8Array.of(0xff, 0xd8, ...bytes));
  // The marker inside APP0 is data; fill bytes may stand before a marker; C2 is progressive
  expect(jpeg(...app0, ...sof(0xc0))).toEqual({ w: 0x304, h: 0x102 });
  expect(jpeg(...app0, 0xff, 0xff, ...sof(0xc2))).toEqual({ w: 0x304, h: 0x102 });
  // C4 is a Huffman table, not a frame header
  expect(jpeg(0xff, 0xc4, 0, 4, 1, 1, ...sof(0xc1))).toEqual({ w: 0x304, h: 0x102 });
  for (const bad of [
    jpeg(),
    jpeg(0xff, 0xd9),
    jpeg(0xff, 0xda, 0, 2, ...sof(0xc0)), // picture data before the frame header
    jpeg(0xff, 0xe0, 0, 0, ...sof(0xc0)), // a segment shorter than its own length field
    jpeg(0xff, 0xe0, 0xff, 0xff, ...sof(0xc0)), // a segment past the end
    jpeg(0, ...sof(0xc0)),
    jpeg(...sof(0xc0).slice(0, 8)),
    jpegSize(Uint8Array.of(...sof(0xc0))),
    jpegSize(new Uint8Array(0)),
  ]) expect(bad).toBeNull();
});

it("rejects an odd-width YUV420 tile with missing chroma samples", () => {
  const packet = new Uint8Array(17);
  packet.set([6, 0, 0, 0, 0, 3, 0, 2, 0]);
  expect(decodeVncFrame(packet)).toBeNull();
});

interface MockWebGL2 {
  VERTEX_SHADER: number;
  FRAGMENT_SHADER: number;
  COMPILE_STATUS: number;
  LINK_STATUS: number;
  TEXTURE0: number;
  TEXTURE_2D: number;
  TEXTURE_MIN_FILTER: number;
  TEXTURE_MAG_FILTER: number;
  TEXTURE_WRAP_S: number;
  TEXTURE_WRAP_T: number;
  LINEAR: number;
  CLAMP_TO_EDGE: number;
  UNPACK_ALIGNMENT: number;
  RGBA: number;
  UNSIGNED_BYTE: number;
  TRIANGLES: number;
  FRAMEBUFFER: number;
  COLOR_ATTACHMENT0: number;
  COLOR_BUFFER_BIT: number;

  createShader: ReturnType<typeof vi.fn>;
  shaderSource: ReturnType<typeof vi.fn>;
  compileShader: ReturnType<typeof vi.fn>;
  getShaderParameter: ReturnType<typeof vi.fn>;
  deleteShader: ReturnType<typeof vi.fn>;
  createProgram: ReturnType<typeof vi.fn>;
  attachShader: ReturnType<typeof vi.fn>;
  linkProgram: ReturnType<typeof vi.fn>;
  getProgramParameter: ReturnType<typeof vi.fn>;
  deleteProgram: ReturnType<typeof vi.fn>;
  useProgram: ReturnType<typeof vi.fn>;
  getUniformLocation: ReturnType<typeof vi.fn>;
  uniform1i: ReturnType<typeof vi.fn>;
  activeTexture: ReturnType<typeof vi.fn>;
  createTexture: ReturnType<typeof vi.fn>;
  bindTexture: ReturnType<typeof vi.fn>;
  texParameteri: ReturnType<typeof vi.fn>;
  pixelStorei: ReturnType<typeof vi.fn>;
  texImage2D: ReturnType<typeof vi.fn>;
  texSubImage2D: ReturnType<typeof vi.fn>;
  deleteTexture: ReturnType<typeof vi.fn>;
  createFramebuffer: ReturnType<typeof vi.fn>;
  bindFramebuffer: ReturnType<typeof vi.fn>;
  framebufferTexture2D: ReturnType<typeof vi.fn>;
  copyTexSubImage2D: ReturnType<typeof vi.fn>;
  deleteFramebuffer: ReturnType<typeof vi.fn>;
  viewport: ReturnType<typeof vi.fn>;
  drawArrays: ReturnType<typeof vi.fn>;
  clearColor: ReturnType<typeof vi.fn>;
  clear: ReturnType<typeof vi.fn>;
  getExtension: (name: string) => { loseContext(): void } | null;
}

function createMockWebGL2(opts?: { compileOk?: boolean; linkOk?: boolean }): MockWebGL2 {
  const compileOk = opts?.compileOk ?? true;
  const linkOk = opts?.linkOk ?? true;
  let shaderSeq = 0;
  // Like a real WebGL2, a copy into the texture that is also the framebuffer source is refused.
  let unit = 0;
  const bound = new Map<number, unknown>();
  let attached: unknown = null;

  return {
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
    COLOR_BUFFER_BIT: 0x4000,

    createShader: vi.fn((type: number) => ({ id: ++shaderSeq, type })),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => compileOk),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => ({ id: "program-1" })),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => linkOk),
    deleteProgram: vi.fn(),
    useProgram: vi.fn(),
    getUniformLocation: vi.fn(() => ({ id: "u_tex" })),
    uniform1i: vi.fn(),
    activeTexture: vi.fn((next: number) => {
      unit = next;
    }),
    createTexture: vi.fn(() => ({ id: "tex-1" })),
    bindTexture: vi.fn((_target: number, texture: unknown) => {
      bound.set(unit, texture);
    }),
    texParameteri: vi.fn(),
    pixelStorei: vi.fn(),
    texImage2D: vi.fn(),
    texSubImage2D: vi.fn(),
    deleteTexture: vi.fn(),
    createFramebuffer: vi.fn(() => ({ id: "fbo-1" })),
    bindFramebuffer: vi.fn(),
    framebufferTexture2D: vi.fn((_target: number, _attachment: number, _texTarget: number, texture: unknown) => {
      attached = texture;
    }),
    copyTexSubImage2D: vi.fn(() => {
      if (attached && bound.get(unit) === attached) throw new Error("INVALID_OPERATION: feedback loop");
    }),
    deleteFramebuffer: vi.fn(),
    viewport: vi.fn(),
    drawArrays: vi.fn(),
    clearColor: vi.fn(),
    clear: vi.fn(),
    getExtension: vi.fn(() => null),
  };
}

interface MockCtx2D {
  createImageData: ReturnType<typeof vi.fn>;
  putImageData: ReturnType<typeof vi.fn>;
  drawImage: ReturnType<typeof vi.fn>;
  clearRect: ReturnType<typeof vi.fn>;
}

function createMockCtx2D(): MockCtx2D {
  return {
    createImageData: vi.fn((w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    })),
    putImageData: vi.fn(),
    drawImage: vi.fn(),
    clearRect: vi.fn(),
  };
}

function createMockCanvas(gl: MockWebGL2 | null, ctx2d: MockCtx2D | null = null) {
  const getContext = vi.fn((contextId: string) => {
    if (contextId === "webgl2") return gl;
    if (contextId === "2d") return ctx2d;
    return null;
  });

  const canvas = {
    width: 0,
    height: 0,
    getContext,
  } as unknown as HTMLCanvasElement;

  return { canvas, getContext };
}

describe("DesktopCanvasRenderer", () => {
  let rafCallbacks: Map<number, FrameRequestCallback>;
  let nextRafId: number;
  let requestAnimationFrameMock: ReturnType<typeof vi.fn>;
  let cancelAnimationFrameMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    rafCallbacks = new Map();
    nextRafId = 1;
    requestAnimationFrameMock = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    cancelAnimationFrameMock = vi.fn((id: number) => {
      rafCallbacks.delete(id);
    });
    vi.stubGlobal("requestAnimationFrame", requestAnimationFrameMock);
    vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrameMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function flushRaf() {
    const pending = Array.from(rafCallbacks.entries());
    rafCallbacks.clear();
    for (const [, cb] of pending) {
      cb(performance.now());
    }
  }

  describe("WebGL2 mode", () => {
    it("creates the texture at canvas size when the first image is a JPEG", () => {
      const gl = createMockWebGL2();
      const { canvas } = createMockCanvas(gl);
      canvas.width = 1024;
      canvas.height = 768;
      const renderer = new DesktopCanvasRenderer(canvas);
      renderer.putImage(0, 0, { width: 32, height: 32 } as ImageBitmap);
      expect(gl.texSubImage2D).toHaveBeenCalledOnce();
    });

    it("skips out-of-bounds WebGL2 rect/batch/image uploads after a shrink resize", () => {
      const gl = createMockWebGL2();
      const { canvas } = createMockCanvas(gl);
      const renderer = new DesktopCanvasRenderer(canvas);
      renderer.resize(64, 64);

      const px = new Uint8Array(16 * 16 * 4);
      renderer.putRect(56, 0, 16, 16, px); // x + w = 72 > 64
      renderer.putRect(-1, 0, 16, 16, px);
      renderer.putImage(60, 0, { width: 16, height: 16 } as ImageBitmap);
      expect(gl.texSubImage2D).not.toHaveBeenCalled();

      renderer.putRects([
        { x: 56, y: 0, w: 16, h: 16, rgba: px },
        { x: 0, y: 0, w: 16, h: 16, rgba: px },
      ]);
      expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);
    });

    it("initializes WebGL2 with zero-copy swapchain, shaders, program, and texture", () => {
      const gl = createMockWebGL2();
      const { canvas, getContext } = createMockCanvas(gl);

      const renderer = new DesktopCanvasRenderer(canvas);

      expect(renderer.mode).toBe("webgl2");
      expect(getContext).toHaveBeenCalledWith("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: "high-performance",
      });

      expect(gl.createShader).toHaveBeenCalledTimes(2);
      expect(gl.createShader).toHaveBeenCalledWith(gl.VERTEX_SHADER);
      expect(gl.createShader).toHaveBeenCalledWith(gl.FRAGMENT_SHADER);
      expect(gl.compileShader).toHaveBeenCalledTimes(2);
      expect(gl.createProgram).toHaveBeenCalledTimes(1);
      expect(gl.linkProgram).toHaveBeenCalledTimes(1);
      expect(gl.useProgram).toHaveBeenCalledTimes(1);
      expect(gl.createTexture).toHaveBeenCalledTimes(1);
      expect(gl.texParameteri).toHaveBeenCalledWith(
        gl.TEXTURE_2D,
        gl.TEXTURE_MIN_FILTER,
        gl.LINEAR,
      );
      expect(gl.texParameteri).toHaveBeenCalledWith(
        gl.TEXTURE_2D,
        gl.TEXTURE_MAG_FILTER,
        gl.LINEAR,
      );
      expect(gl.texParameteri).toHaveBeenCalledWith(
        gl.TEXTURE_2D,
        gl.TEXTURE_WRAP_S,
        gl.CLAMP_TO_EDGE,
      );
      expect(gl.texParameteri).toHaveBeenCalledWith(
        gl.TEXTURE_2D,
        gl.TEXTURE_WRAP_T,
        gl.CLAMP_TO_EDGE,
      );
      expect(gl.pixelStorei).toHaveBeenCalledWith(gl.UNPACK_ALIGNMENT, 1);
    });

    it("does not draw a hidden tab and counts one frame once visible", () => {
      const gl = createMockWebGL2();
      const { canvas } = createMockCanvas(gl);
      const renderer = new DesktopCanvasRenderer(canvas);
      renderer.resize(800, 600);
      renderer.setVisible(false);
      renderer.putRect(0, 0, 1, 1, new Uint8Array(4));
      flushRaf();
      expect(renderer.takePresentedFrames()).toBe(0);
      expect(gl.drawArrays).not.toHaveBeenCalled();
      renderer.setVisible(true);
      renderer.putRect(1, 1, 1, 1, new Uint8Array(4));
      flushRaf();
      expect(renderer.takePresentedFrames()).toBe(1);
      expect(renderer.takePresentedFrames()).toBe(0);
    });

    it("allocates GPU texture and updates viewport on resize", () => {
      const gl = createMockWebGL2();
      const { canvas } = createMockCanvas(gl);
      const renderer = new DesktopCanvasRenderer(canvas);

      renderer.resize(1920, 1080);

      expect(canvas.width).toBe(1920);
      expect(canvas.height).toBe(1080);
      expect(gl.viewport).toHaveBeenCalledWith(0, 0, 1920, 1080);
      expect(gl.texImage2D).toHaveBeenCalledWith(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        1920,
        1080,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        null,
      );

      // Calling resize with identical dimensions is a no-op
      renderer.resize(1920, 1080);
      expect(gl.texImage2D).toHaveBeenCalledTimes(1);
    });

    it("uploads each dirty tile via texSubImage2D and coalesces into a single rAF draw", () => {
      const gl = createMockWebGL2();
      const { canvas } = createMockCanvas(gl);
      const renderer = new DesktopCanvasRenderer(canvas);
      renderer.resize(800, 600);

      const tile1 = new Uint8Array(10 * 10 * 4).fill(255);
      const tile2 = new Uint8Array(20 * 15 * 4).fill(128);
      const tile3 = new Uint8Array(5 * 5 * 4).fill(64);

      renderer.putRect(0, 0, 10, 10, tile1);
      renderer.putRect(100, 50, 20, 15, tile2);
      renderer.putRect(300, 200, 5, 5, tile3);

      expect(gl.texSubImage2D).toHaveBeenCalledTimes(3);
      expect(gl.texSubImage2D).toHaveBeenNthCalledWith(
        1,
        gl.TEXTURE_2D,
        0,
        0,
        0,
        10,
        10,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        tile1,
      );
      expect(gl.texSubImage2D).toHaveBeenNthCalledWith(
        2,
        gl.TEXTURE_2D,
        0,
        100,
        50,
        20,
        15,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        tile2,
      );
      expect(gl.texSubImage2D).toHaveBeenNthCalledWith(
        3,
        gl.TEXTURE_2D,
        0,
        300,
        200,
        5,
        5,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        tile3,
      );

      // Only ONE rAF scheduled for all 3 tiles
      expect(requestAnimationFrameMock).toHaveBeenCalledTimes(1);
      expect(gl.drawArrays).not.toHaveBeenCalled();

      flushRaf();

      expect(gl.drawArrays).toHaveBeenCalledTimes(1);
      expect(gl.drawArrays).toHaveBeenCalledWith(gl.TRIANGLES, 0, 3);

      // Next tick schedules another rAF
      renderer.putRect(10, 10, 5, 5, tile3);
      expect(requestAnimationFrameMock).toHaveBeenCalledTimes(2);
      flushRaf();
      expect(gl.drawArrays).toHaveBeenCalledTimes(2);
    });

    it("clips copies to the desktop so the staging texture never exceeds it", () => {
      const gl = createMockWebGL2();
      const { canvas } = createMockCanvas(gl);
      const renderer = new DesktopCanvasRenderer(canvas);
      renderer.resize(800, 600);
      gl.texImage2D.mockClear();

      renderer.copyRect(0, 0, 1, 1, 16384, 16384);
      expect(gl.texImage2D).toHaveBeenCalledWith(gl.TEXTURE_2D, 0, gl.RGBA, 799, 599, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      expect(gl.copyTexSubImage2D).toHaveBeenLastCalledWith(gl.TEXTURE_2D, 0, 0, 0, 0, 0, 799, 599);

      gl.copyTexSubImage2D.mockClear();
      renderer.copyRect(900, 0, 0, 0, 10, 10);
      renderer.copyRect(-1, 0, 0, 0, 10, 10);
      expect(gl.copyTexSubImage2D).not.toHaveBeenCalled();

      // A canvas sized before the renderer took over still bounds the copy.
      const gl2 = createMockWebGL2();
      const sized = createMockCanvas(gl2).canvas;
      sized.width = 800;
      sized.height = 600;
      new DesktopCanvasRenderer(sized).copyRect(0, 0, 100, 100, 40, 50);
      // Staged although the areas do not overlap: WebGL2 refuses a copy from a texture into itself anywhere.
      expect(gl2.copyTexSubImage2D).toHaveBeenCalledWith(gl2.TEXTURE_2D, 0, 0, 0, 0, 0, 40, 50);
      expect(gl2.viewport).toHaveBeenCalledWith(100, 100, 40, 50);
    });

    it("copies a rectangle via framebuffer + copyTexSubImage2D and schedules present", () => {
      const gl = createMockWebGL2();
      const { canvas } = createMockCanvas(gl);
      const renderer = new DesktopCanvasRenderer(canvas);
      renderer.resize(640, 480);

      renderer.copyRect(10, 20, 30, 40, 100, 80);

      expect(gl.createFramebuffer).toHaveBeenCalledTimes(1);
      expect(gl.bindFramebuffer).toHaveBeenCalledWith(gl.FRAMEBUFFER, expect.anything());
      expect(gl.framebufferTexture2D).toHaveBeenCalledWith(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        expect.anything(),
        0,
      );
      // Overlapping copy stages via copyTex at (0,0) then blits to (30,40) via FBO viewport
      expect(gl.copyTexSubImage2D).toHaveBeenCalledWith(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        10,
        20,
        100,
        80,
      );
      expect(gl.viewport).toHaveBeenCalledWith(30, 40, 100, 80);
      expect(gl.viewport).toHaveBeenLastCalledWith(0, 0, 640, 480);
      expect(gl.bindFramebuffer).toHaveBeenLastCalledWith(gl.FRAMEBUFFER, null);
      expect(requestAnimationFrameMock).toHaveBeenCalledTimes(1);

      flushRaf();
      expect(gl.drawArrays).toHaveBeenCalledWith(gl.TRIANGLES, 0, 3);
    });

    it("clears the canvas and cancels any pending rAF", () => {
      const gl = createMockWebGL2();
      const { canvas } = createMockCanvas(gl);
      const renderer = new DesktopCanvasRenderer(canvas);
      renderer.resize(320, 240);

      const tile = new Uint8Array(4 * 4 * 4);
      renderer.putRect(0, 0, 4, 4, tile);
      expect(requestAnimationFrameMock).toHaveBeenCalledTimes(1);

      renderer.clear();

      expect(cancelAnimationFrameMock).toHaveBeenCalledWith(1);
      expect(gl.clearColor).toHaveBeenCalledWith(0, 0, 0, 1);
      expect(gl.clear).toHaveBeenCalledWith(gl.COLOR_BUFFER_BIT);
    });

    it("gives the WebGL context back on dispose once its canvas has left the page", () => {
      for (const [isConnected, times] of [[true, 0], [false, 1]] as const) {
        const loseContext = vi.fn();
        const gl = { ...createMockWebGL2(), getExtension: () => ({ loseContext }) };
        const { canvas } = createMockCanvas(gl);
        const renderer = new DesktopCanvasRenderer(Object.assign(canvas, { isConnected }));
        renderer.dispose();
        expect(loseContext).toHaveBeenCalledTimes(times);
      }
    });

    it("cancels pending rAF and deletes WebGL resources on dispose", () => {
      const gl = createMockWebGL2();
      const { canvas } = createMockCanvas(gl);
      const renderer = new DesktopCanvasRenderer(canvas);
      renderer.resize(320, 240);

      renderer.copyRect(0, 0, 10, 10, 20, 20);
      expect(requestAnimationFrameMock).toHaveBeenCalledTimes(1);

      renderer.dispose();

      expect(cancelAnimationFrameMock).toHaveBeenCalledWith(1);
      expect(gl.deleteFramebuffer).toHaveBeenCalledTimes(1);
      // Both main texture + overlapping copy staging texture (and their programs) are freed.
      expect(gl.deleteTexture).toHaveBeenCalledTimes(2);
      expect(gl.deleteProgram).toHaveBeenCalledTimes(2);

      // Idempotent dispose and no-op operations after dispose
      renderer.dispose();
      renderer.putRect(0, 0, 4, 4, new Uint8Array(64));
      expect(gl.deleteProgram).toHaveBeenCalledTimes(2);
      expect(gl.texSubImage2D).not.toHaveBeenCalled();
    });

    it("asks for a new canvas when the WebGL context blocks 2D use", () => {
      const gl = createMockWebGL2({ compileOk: false });
      const locked = new DesktopCanvasRenderer(createMockCanvas(gl).canvas);
      expect(locked.needsFreshCanvas).toBe(true);
      const ctx = createMockCtx2D();
      const next = createMockCanvas(gl, ctx);
      const fallback = new DesktopCanvasRenderer(next.canvas, true);
      expect(next.getContext).not.toHaveBeenCalledWith("webgl2", expect.anything());
      expect(fallback.needsFreshCanvas).toBe(false);
      fallback.putRect(0, 0, 1, 1, Uint8Array.of(1, 2, 3, 255));
      expect(ctx.putImageData).toHaveBeenCalledTimes(1);
    });

    it("falls back to 2D if shader compilation fails", () => {
      const gl = createMockWebGL2({ compileOk: false });
      const ctx2d = createMockCtx2D();
      const { canvas } = createMockCanvas(gl, ctx2d);

      const renderer = new DesktopCanvasRenderer(canvas);

      expect(renderer.mode).toBe("2d");
      expect(gl.deleteShader).toHaveBeenCalled();
    });
  });

  describe("Canvas 2D fallback mode", () => {
    it("falls back to 2d when webgl2 context is null and uses putImageData + drawImage", () => {
      const ctx2d = createMockCtx2D();
      const { canvas, getContext } = createMockCanvas(null, ctx2d);

      const renderer = new DesktopCanvasRenderer(canvas);

      expect(renderer.mode).toBe("2d");
      expect(getContext).toHaveBeenCalledWith("2d", { alpha: false });

      renderer.resize(1024, 768);
      expect(canvas.width).toBe(1024);
      expect(canvas.height).toBe(768);

      const rgba = new Uint8Array(4 * 2 * 4).fill(200);
      renderer.putRect(12, 34, 4, 2, rgba);
      expect(ctx2d.putImageData).toHaveBeenCalledTimes(1);
      expect(ctx2d.putImageData).toHaveBeenCalledWith(expect.anything(), 12, 34);

      renderer.copyRect(0, 0, 50, 60, 100, 80);
      expect(ctx2d.drawImage).toHaveBeenCalledWith(canvas, 0, 0, 100, 80, 50, 60, 100, 80);

      renderer.clear();
      expect(ctx2d.clearRect).toHaveBeenCalledWith(0, 0, 1024, 768);
    });

    it("uses ctx.createImageData fallback when ImageData constructor is unavailable", () => {
      vi.stubGlobal("ImageData", undefined);
      const ctx2d = createMockCtx2D();
      const { canvas } = createMockCanvas(null, ctx2d);

      const renderer = new DesktopCanvasRenderer(canvas);
      const rgba = new Uint8Array([255, 0, 128, 255]);
      renderer.putRect(5, 6, 1, 1, rgba);

      expect(ctx2d.createImageData).toHaveBeenCalledWith(1, 1);
      expect(ctx2d.putImageData).toHaveBeenCalledTimes(1);
      const [imgData, x, y] = ctx2d.putImageData.mock.calls[0];
      expect(x).toBe(5);
      expect(y).toBe(6);
      expect(Array.from(imgData.data)).toEqual([255, 0, 128, 255]);
    });
  });
});

describe("orderedFrames", () => {
  it("counts handled, waiting and dropped messages separately", () => {
    const receive = orderedFrames(vi.fn(), () => new Promise(() => {}), vi.fn(), 2);
    receive(new Uint8Array([1]));
    receive(new Uint8Array([8]));
    expect(receive.stats()).toEqual({ received: 2, applied: 1, dropped: 0, pending: 1, bytes: 1 });
    receive(new Uint8Array([3]));
    receive(new Uint8Array([1]));
    expect(receive.stats()).toEqual({ received: 4, applied: 2, dropped: 2, pending: 0, bytes: 0 });
  });

  it("closes bitmaps of an old session without drawing them and limits the number of decodes", async () => {
    const draw = Object.assign(vi.fn(), { close: vi.fn() });
    const decode = vi.fn(async () => draw);
    const receive = orderedFrames(vi.fn(), decode);
    for (let i = 0; i < 100; i++) receive(Uint8Array.of(8, i));
    expect(decode).toHaveBeenCalledTimes(4);
    receive.dispose();
    await vi.waitFor(() => expect(draw.close).toHaveBeenCalledTimes(4));
    expect(draw).not.toHaveBeenCalled();
  });

  it("the stream continues after draw and decode errors", async () => {
    const recover = vi.fn();
    const apply = vi.fn();
    const receive = orderedFrames(apply, async d => {
      if (d[1] === 1) throw new Error("decode");
      return () => { throw new Error("draw"); };
    }, recover);
    receive(Uint8Array.of(8, 1));
    receive(Uint8Array.of(8, 2));
    receive(Uint8Array.of(1, 3));
    await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce());
    expect(recover).toHaveBeenCalledTimes(2);
  });

  it("keeps the resize when waiting pixels exceed the byte limit", () => {
    const apply = vi.fn();
    const recover = vi.fn();
    const receive = orderedFrames(apply, () => new Promise(() => {}), recover, 256, 8);
    receive(Uint8Array.of(8, 0));
    receive(Uint8Array.of(3, 1));
    receive(new Uint8Array(6));
    expect(recover).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledWith(Uint8Array.of(3, 1));
  });

  it("holds later frames while a JPEG decodes and keeps the order", async () => {
    const applied: string[] = [];
    const resolvers: Array<() => void> = [];
    const receive = orderedFrames(
      (d) => applied.push(`f${d[1]}`),
      (d) =>
        d[0] === 8
          ? new Promise<() => void>((res) => resolvers.push(() => res(() => applied.push(`j${d[1]}`))))
          : null,
    );
    receive(Uint8Array.of(1, 1)); // directly while the queue is empty
    expect(applied).toEqual(["f1"]);
    receive(Uint8Array.of(8, 2));
    receive(Uint8Array.of(8, 3));
    receive(Uint8Array.of(1, 4));
    expect(applied).toEqual(["f1"]);
    // The second JPEG is not drawn before the first even if it decodes first
    resolvers[1]();
    await Promise.resolve();
    expect(applied).toEqual(["f1"]);
    resolvers[0]();
    await vi.waitFor(() => expect(applied).toEqual(["f1", "j2", "j3", "f4"]));
    receive(Uint8Array.of(1, 5));
    expect(applied.at(-1)).toBe("f5");
  });

  it("an undecodable JPEG does not block the queue", async () => {
    const applied: number[] = [];
    const receive = orderedFrames(
      (d) => applied.push(d[1]),
      (d) => (d[0] === 8 ? Promise.reject(new Error("bozuk")) : null),
    );
    receive(Uint8Array.of(8, 1));
    receive(Uint8Array.of(1, 2));
    await vi.waitFor(() => expect(applied).toEqual([2]));
  });

  it("drops waiting pixels when decoding falls behind, keeps the resize frame and requests a refresh", async () => {
    const applied: string[] = [];
    const overflow = vi.fn();
    let release!: () => void;
    const receive = orderedFrames(
      (d) => applied.push(`f${d[0]}:${d[1]}`),
      (d) =>
        d[0] === 8 ? new Promise<() => void>((res) => (release = () => res(() => applied.push("jpeg")))) : null,
      overflow,
      3,
    );
    receive(Uint8Array.of(8, 0));
    receive(Uint8Array.of(1, 1));
    receive(Uint8Array.of(3, 2));
    expect(overflow).not.toHaveBeenCalled();
    receive(Uint8Array.of(1, 3));
    expect(overflow).toHaveBeenCalledOnce();
    release();
    await vi.waitFor(() => expect(applied).toEqual(["f3:2"]));
    receive(Uint8Array.of(1, 4));
    expect(applied).toEqual(["f3:2", "f1:4"]);
  });

  it("decodes an op=8 JPEG frame", () => {
    const f = decodeVncFrame(Uint8Array.of(8, 1, 0, 2, 0, 3, 0, 4, 0, 0xff, 0xd8));
    expect(f).toEqual({ op: 8, x: 1, y: 2, w: 3, h: 4, jpeg: Uint8Array.of(0xff, 0xd8) });
    expect(decodeVncFrame(Uint8Array.of(8, 1, 0, 2, 0, 3, 0, 4, 0))).toBeNull();
  });

  it("prefetches up to 4 concurrent JPEG decodes across interleaved non-JPEG frames", async () => {
    const started: number[] = [];
    const resolvers: Array<() => void> = [];
    const applied: string[] = [];
    const receive = orderedFrames(
      (d) => applied.push(`r${d[1]}`),
      (d) => {
        if (d[0] !== 8) return null;
        started.push(d[1]);
        return new Promise<() => void>((res) => resolvers.push(() => res(() => applied.push(`j${d[1]}`))));
      },
    );

    receive(Uint8Array.of(8, 1));
    receive(Uint8Array.of(1, 2));
    receive(Uint8Array.of(1, 3));
    receive(Uint8Array.of(1, 4));
    receive(Uint8Array.of(8, 5));
    receive(Uint8Array.of(8, 6));
    receive(Uint8Array.of(8, 7));
    receive(Uint8Array.of(8, 8));

    expect(started).toEqual([1, 5, 6, 7]);
    resolvers.splice(1).forEach((fn) => fn());
    await Promise.resolve();
    expect(started).toEqual([1, 5, 6, 7]);
    resolvers.splice(0).forEach((fn) => fn());
    await vi.waitFor(() => expect(started).toEqual([1, 5, 6, 7, 8]));
    resolvers.splice(0).forEach((fn) => fn());
    await vi.waitFor(() => expect(applied).toEqual(["j1", "r2", "r3", "r4", "j5", "j6", "j7", "j8"]));
  });
});

describe("scaleForPixelRatio", () => {
  const opts = [100, 125, 150, 175, 200];
  it("changes the scale with the monitor ratio and rounds to the nearest option", () => {
    expect(scaleForPixelRatio(100, 1, 2, opts)).toBe(200);
    expect(scaleForPixelRatio(200, 2, 1, opts)).toBe(100);
    expect(scaleForPixelRatio(150, 1, 1.25, opts)).toBe(175);
    expect(scaleForPixelRatio(125, 1.25, 1, opts)).toBe(100);
    expect(scaleForPixelRatio(100, 1, 3, opts)).toBe(200);
  });
  it("keeps the scale for an invalid ratio", () => {
    expect(scaleForPixelRatio(125, 0, 2, opts)).toBe(125);
    expect(scaleForPixelRatio(125, 1, Number.NaN, opts)).toBe(125);
  });
});

describe("FrameTiming", () => {
  it("reports percentiles of the last 256 samples and clears them when the session ends", () => {
    const t = new FrameTiming();
    for (let i = 1; i <= 300; i++) {
      t.input(i * 500);
      t.frame(i * 501);
    }
    expect(t.percentiles()).toEqual([172, 288, 298]);
    t.reset();
    expect(t.percentiles()).toEqual([]);
  });

  it("jitter stays zero for even frames and grows for uneven ones", () => {
    const t = new FrameTiming();
    for (let i = 0; i < 10; i += 1) t.frame(1000 + i * 16);
    expect(t.jitterMs).toBe(0);
    t.frame(1000 + 9 * 16 + 48);
    expect(t.jitterMs).toBeCloseTo(32 / 16);
  });

  it("measures the time from an input to the next frame", () => {
    const t = new FrameTiming();
    t.input(100);
    t.input(120); // a new input does not reset the time while one is pending
    t.frame(140);
    expect(t.latencyMs).toBe(40);
    t.frame(200); // a frame without input does not change the latency
    expect(t.latencyMs).toBe(40);
    t.input(300);
    t.frame(380);
    expect(t.latencyMs).toBe(45);
    t.reset();
    expect([t.latencyMs, t.jitterMs]).toEqual([0, 0]);
  });
});

describe("tekerlek birikimi", () => {
  const ev = (deltaY: number, deltaX = 0, deltaMode = 0) => ({ deltaY, deltaX, deltaMode }) as WheelEvent;

  it("a mouse notch is one notch, touchpad fragments add up", () => {
    const acc = new WheelAccumulator();
    expect(rdpWheelEvents(acc, ev(-100), 1)).toEqual([[120, 0]]);
    expect(rdpWheelEvents(acc, ev(53), 1)).toEqual([[-120, 0]]); // WebKit notch
    // 4 px fragments: a quarter notch (25 px) fills up on the seventh event and sends 30 units
    const sent = [1, 2, 3, 4, 5, 6, 7].flatMap(() => rdpWheelEvents(acc, ev(4), 1));
    expect(sent).toEqual([[-30, 0]]);
  });

  it("negative speed inverts the scroll direction", () => {
    const acc = new WheelAccumulator();
    expect(rdpWheelEvents(acc, ev(-100), -1)).toEqual([[-120, 0]]);
    expect(rdpWheelEvents(acc, ev(0, 100), -1)).toEqual([[0, -120]]);
  });

  it("applies line mode, speed and the limit of 240 units", () => {
    const acc = new WheelAccumulator();
    expect(rdpWheelEvents(acc, ev(3, 0, 1), 1)).toEqual([[-120, 0]]); // 3 lines = 57 px: counts as a mouse notch
    expect(rdpWheelEvents(acc, ev(-100), 3)).toEqual([[240, 0], [120, 0]]);
    expect(rdpWheelEvents(acc, ev(0, 100), 0.5)).toEqual([[0, 60]]);
  });

  it("caps one RDP wheel event at 8 notches so a flick cannot flood the server", () => {
    const acc = new WheelAccumulator();
    const out = rdpWheelEvents(acc, ev(1000, -1000, 2), 1);
    expect(out.length).toBeLessThanOrEqual(4);
    expect(out.reduce((sum, [vy]) => sum + vy, 0)).toBe(-960);
    expect(out.reduce((sum, [, vx]) => sum + vx, 0)).toBe(-960);
  });

  it("VNC counts whole clicks and drops the remainder when the direction changes", () => {
    const acc = new WheelAccumulator();
    expect(acc.take(0, 60, 0, 1, 1)).toEqual({ x: 0, y: 1 });
    expect(acc.take(0, 10, 0, 1, 1)).toEqual({ x: 0, y: 0 });
    expect(acc.take(0, -10, 0, 1, 1)).toEqual({ x: 0, y: 0 });
    expect(acc.take(0, -300, 0, 1, 1)).toEqual({ x: 0, y: -3 });
  });
});

describe("mapCanvasPoint", () => {
  it("gives the remote pixel under the pointer, up to both edges, at any scale", () => {
    for (const [shown, remote] of [[1600, 800], [1200, 800], [800, 800], [533, 800], [1, 800], [777, 1023]]) {
      const rect = { left: 10, top: 20, width: shown, height: shown };
      const at = (px: number) => mapCanvasPoint(10 + px, 20 + px, rect, remote, remote);
      for (let px = 0; px < shown; px += 1) {
        // Integer division: no rounding of its own
        const want = Number((BigInt(px) * BigInt(remote)) / BigInt(shown));
        expect(at(px)).toEqual({ x: want, y: want });
      }
      expect(at(0)).toEqual({ x: 0, y: 0 });
      expect(at(shown - 0.001)).toEqual({ x: remote - 1, y: remote - 1 });
      expect(at(shown)).toEqual({ x: remote - 1, y: remote - 1 });
      expect(at(-3)).toEqual({ x: 0, y: 0 });
    }
  });
});

describe("mapSlicePoint", () => {
  // Right monitor: remote slice x 1920..3839 shown in a 960 CSS px wide window (2x DPR).
  const rect = { left: 0, top: 0, width: 960, height: 540 };
  const slice = { ox: 1920, oy: 0, vw: 1920, vh: 1080 };

  it("hover stays inside its own monitor", () => {
    expect(mapSlicePoint(-200, 100, rect, slice, 3840, 1080, false)).toEqual({ x: 1920, y: 200 });
    expect(mapSlicePoint(480, 270, rect, slice, 3840, 1080, false)).toEqual({ x: 2880, y: 540 });
  });

  it("a drag gives the same pixels as the hover before it", () => {
    const zoomed = { left: 0, top: 0, width: 3840, height: 2160 };
    for (const px of [0, 1, 2, 3, 3839]) {
      const hover = mapSlicePoint(px, 1, zoomed, slice, 3840, 1080, false);
      expect(hover).toEqual({ x: 1920 + (px >> 1), y: 0 });
      expect(mapSlicePoint(px, 1, zoomed, slice, 3840, 1080, true)).toEqual(hover);
    }
  });

  it("a drag continues into the left monitor", () => {
    expect(mapSlicePoint(-200, 100, rect, slice, 3840, 1080, true)).toEqual({ x: 1520, y: 200 });
  });

  it("a drag is still clamped to the whole desktop", () => {
    expect(mapSlicePoint(-5000, -50, rect, slice, 3840, 1080, true)).toEqual({ x: 0, y: 0 });
    expect(mapSlicePoint(5000, 5000, rect, slice, 3840, 1080, true)).toEqual({ x: 3839, y: 1079 });
  });

  it("an unknown desktop size falls back to the slice", () => {
    expect(mapSlicePoint(5000, 100, rect, slice, 0, 0, true)).toEqual({ x: 3839, y: 200 });
  });
});
