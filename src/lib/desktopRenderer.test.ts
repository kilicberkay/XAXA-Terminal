import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopCanvasRenderer } from "./desktopRenderer";

import { decodeVncFrame, yuvPlanesToRgba } from "./vncKeys";

it("YUV420 ve YUV444 için aynı boyuttaki RGBA belleğini yeniden kullanır", () => {
  const y = Uint8Array.of(0, 64, 128, 255);
  const neutral = Uint8Array.of(128);
  const first = yuvPlanesToRgba(2, 2, y, neutral, neutral, 1, 1);
  expect([...first]).toEqual([0, 0, 0, 255, 64, 64, 64, 255, 128, 128, 128, 255, 255, 255, 255, 255]);
  const second = yuvPlanesToRgba(2, 2, y, new Uint8Array(4), new Uint8Array(4).fill(255), 2, 2, first);
  expect(second).toBe(first);
  expect([...second.slice(8, 12)]).toEqual([255, 82, 0, 255]);
  expect(yuvPlanesToRgba(1, 1, y, neutral, neutral, 1, 1, first)).toHaveLength(4);
});

it("eksik renk örneği olan tek genişlikli YUV420 karosunu reddeder", () => {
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
}

function createMockWebGL2(opts?: { compileOk?: boolean; linkOk?: boolean }): MockWebGL2 {
  const compileOk = opts?.compileOk ?? true;
  const linkOk = opts?.linkOk ?? true;
  let shaderSeq = 0;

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
    activeTexture: vi.fn(),
    createTexture: vi.fn(() => ({ id: "tex-1" })),
    bindTexture: vi.fn(),
    texParameteri: vi.fn(),
    pixelStorei: vi.fn(),
    texImage2D: vi.fn(),
    texSubImage2D: vi.fn(),
    deleteTexture: vi.fn(),
    createFramebuffer: vi.fn(() => ({ id: "fbo-1" })),
    bindFramebuffer: vi.fn(),
    framebufferTexture2D: vi.fn(),
    copyTexSubImage2D: vi.fn(),
    deleteFramebuffer: vi.fn(),
    viewport: vi.fn(),
    drawArrays: vi.fn(),
    clearColor: vi.fn(),
    clear: vi.fn(),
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

    it("gizli sekmeyi çizmez ve görünür olduğunda tek kare sayar", () => {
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

    it("WebGL bağlamı 2D kullanımını engelliyorsa yeni tuval ister", () => {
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
