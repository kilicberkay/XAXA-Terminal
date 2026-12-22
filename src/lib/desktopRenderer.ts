import { yuvPlanesToRgba } from "./vncKeys";

// WebGL2 GPU texture renderer for remote desktop frames with automatic Canvas 2D fallback.

const VERTEX_SHADER_SOURCE = `#version 300 es
uniform vec4 u_crop;
out vec2 v_uv;
void main() {
  float x = float((gl_VertexID & 1) << 2) - 1.0;
  float y = float((gl_VertexID & 2) << 1) - 1.0;
  vec2 baseUv = vec2((x + 1.0) * 0.5, 1.0 - (y + 1.0) * 0.5);
  v_uv = mix(u_crop.xy, u_crop.zw, baseUv);
  gl_Position = vec4(x, y, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SOURCE = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
in vec2 v_uv;
out vec4 fragColor;
void main() {
  fragColor = vec4(texture(u_tex, v_uv).rgb, 1.0);
}
`;

// Renders YUV420 / YUV444 planes directly into the main RGBA texture via FBO (no Y flip).
const YUV_VERTEX_SHADER_SOURCE = `#version 300 es
out vec2 v_uv;
void main() {
  float x = float((gl_VertexID & 1) << 2) - 1.0;
  float y = float((gl_VertexID & 2) << 1) - 1.0;
  v_uv = vec2((x + 1.0) * 0.5, (y + 1.0) * 0.5);
  gl_Position = vec4(x, y, 0.0, 1.0);
}
`;

// Exact MS-RDPEGFX 3.3.8.3.2 full-range BT.601 YUV -> RGB matrix.
const YUV_FRAGMENT_SHADER_SOURCE = `#version 300 es
precision mediump float;
uniform sampler2D u_y;
uniform sampler2D u_u;
uniform sampler2D u_v;
in vec2 v_uv;
out vec4 fragColor;
void main() {
  float y = texture(u_y, v_uv).r;
  float cb = texture(u_u, v_uv).r - 0.5019608;
  float cr = texture(u_v, v_uv).r - 0.5019608;
  float r = clamp(y + 1.402 * cr, 0.0, 1.0);
  float g = clamp(y - 0.344136 * cb - 0.714136 * cr, 0.0, 1.0);
  float b = clamp(y + 1.772 * cb, 0.0, 1.0);
  fragColor = vec4(r, g, b, 1.0);
}
`;

export const desktopPreviews = new Map<string, (target: HTMLCanvasElement) => void>();

export class DesktopCanvasRenderer {
  readonly mode: "webgl2" | "2d";

  private readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private program: WebGLProgram | null = null;
  private cropLoc: WebGLUniformLocation | null = null;
  private crop: { ox: number; oy: number; vw: number; vh: number } | null = null;
  private texture: WebGLTexture | null = null;
  private framebuffer: WebGLFramebuffer | null = null;
  private copyProgram: WebGLProgram | null = null;
  private copyTex: WebGLTexture | null = null;
  private copyTexSize: [number, number] = [0, 0];
  private yuvProgram: WebGLProgram | null = null;
  private yuvTexY: WebGLTexture | null = null;
  private yuvTexU: WebGLTexture | null = null;
  private yuvTexV: WebGLTexture | null = null;
  private yuvLastYSize: [number, number] = [0, 0];
  private yuvLastCSize: [number, number] = [0, 0];
  private yuvRgba?: Uint8Array;
  private yuvInitFailed = false;
  private width = 0;
  private height = 0;
  private rafId: number | null = null;
  private disposed = false;
  private visible = true;
  private presented = 0;

  setVisible(value: boolean): void {
    if (this.visible === value) return;
    this.visible = value;
    if (value) this.schedulePresent();
  }

  takePresentedFrames(): number {
    const frames = this.presented;
    this.presented = 0;
    return frames;
  }

  readonly needsFreshCanvas: boolean;

  constructor(canvas: HTMLCanvasElement, force2d = false) {
    this.canvas = canvas;

    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = force2d ? null : canvas.getContext("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: "high-performance",
      });
    } catch {
      gl = null;
    }

    if (gl && this.initWebGL2(gl)) {
      this.gl = gl;
      this.mode = "webgl2";
    } else {
      this.mode = "2d";
      try {
        this.ctx2d = canvas.getContext("2d", { alpha: false });
      } catch {
        this.ctx2d = null;
      }
    }
    // After a WebGL context was taken, the same canvas cannot open a 2D context.
    this.needsFreshCanvas = !!gl && !this.gl && !this.ctx2d;
  }

  private initWebGL2(gl: WebGL2RenderingContext): boolean {
    if (typeof gl.createShader !== "function" || typeof gl.createProgram !== "function") {
      return false;
    }
    const vs = this.compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE);
    if (!vs) return false;

    const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SOURCE);
    if (!fs) {
      gl.deleteShader(vs);
      return false;
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return false;
    }

    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);

    const linked = gl.getProgramParameter(program, gl.LINK_STATUS);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!linked) {
      gl.deleteProgram(program);
      return false;
    }

    const texture = gl.createTexture();
    if (!texture) {
      gl.deleteProgram(program);
      return false;
    }

    gl.useProgram(program);
    const texLocation = gl.getUniformLocation(program, "u_tex");
    if (texLocation !== null) {
      gl.uniform1i(texLocation, 0);
    }
    this.cropLoc = gl.getUniformLocation(program, "u_crop");
    if (this.cropLoc !== null && typeof gl.uniform4f === "function") {
      gl.uniform4f(this.cropLoc, 0, 0, 1, 1);
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    this.program = program;
    this.texture = texture;
    return true;
  }

  private compileShader(
    gl: WebGL2RenderingContext,
    type: number,
    source: string,
  ): WebGLShader | null {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  resize(width: number, height: number): void {
    if (this.disposed) return;
    if (!Number.isFinite(width) || !Number.isFinite(height)) return;
    const w = Math.floor(width);
    const h = Math.floor(height);
    if (w <= 0 || h <= 0) return;

    const outW = this.crop ? this.crop.vw : w;
    const outH = this.crop ? this.crop.vh : h;
    if (this.canvas.width !== outW) {
      this.canvas.width = outW;
    }
    if (this.canvas.height !== outH) {
      this.canvas.height = outH;
    }

    const changed = this.width !== w || this.height !== h;
    this.width = w;
    this.height = h;

    if (this.gl && this.texture && changed) {
      const gl = this.gl;
      gl.viewport(0, 0, outW, outH);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
  }

  /** Crops the displayed output on the GPU to a sub-rectangle of the full desktop texture. */
  setCrop(ox: number, oy: number, vw: number, vh: number): void {
    if (this.disposed || vw <= 0 || vh <= 0) return;
    if (this.crop?.ox === ox && this.crop.oy === oy && this.crop.vw === vw && this.crop.vh === vh) return;
    this.crop = { ox, oy, vw, vh };
    if (this.canvas.width !== vw) this.canvas.width = vw;
    if (this.canvas.height !== vh) this.canvas.height = vh;
    if (this.gl) {
      this.schedulePresent();
    }
  }

  clearCrop(): void {
    if (!this.crop) return;
    this.crop = null;
    if (this.width > 0 && this.height > 0) {
      if (this.canvas.width !== this.width) this.canvas.width = this.width;
      if (this.canvas.height !== this.height) this.canvas.height = this.height;
    }
    if (this.gl) {
      this.schedulePresent();
    }
  }

  putRect(x: number, y: number, w: number, h: number, rgba: Uint8Array): void {
    if (this.disposed || w <= 0 || h <= 0) return;
    const byteLen = w * h * 4;
    if (rgba.byteLength < byteLen) return;

    if (this.gl && this.texture) {
      if (this.width === 0 || this.height === 0) {
        if (this.canvas.width > 0 && this.canvas.height > 0) {
          this.resize(this.canvas.width, this.canvas.height);
        } else {
          return;
        }
      }
      if (x < 0 || y < 0 || x + w > this.width || y + h > this.height) return;
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      this.schedulePresent();
      return;
    }

    if (this.ctx2d) {
      let imgData: ImageData;
      if (typeof ImageData !== "undefined") {
        try {
          const clamped =
            rgba.buffer instanceof ArrayBuffer
              ? new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, byteLen)
              : new Uint8ClampedArray(rgba.subarray(0, byteLen));
          imgData = new ImageData(clamped, w, h);
        } catch {
          imgData = this.ctx2d.createImageData(w, h);
          imgData.data.set(rgba.subarray(0, byteLen));
        }
      } else {
        imgData = this.ctx2d.createImageData(w, h);
        imgData.data.set(rgba.subarray(0, byteLen));
      }
      this.ctx2d.putImageData(imgData, x, y);
      this.schedulePresent();
    }
  }

  putRects(rects: ReadonlyArray<{ x: number; y: number; w: number; h: number; rgba: Uint8Array }>): void {
    if (this.disposed || rects.length === 0) return;

    if (this.gl && this.texture) {
      if (this.width === 0 || this.height === 0) {
        if (this.canvas.width > 0 && this.canvas.height > 0) {
          this.resize(this.canvas.width, this.canvas.height);
        } else {
          return;
        }
      }
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      let uploaded = false;
      for (const r of rects) {
        if (
          r.w <= 0 ||
          r.h <= 0 ||
          r.x < 0 ||
          r.y < 0 ||
          r.x + r.w > this.width ||
          r.y + r.h > this.height ||
          r.rgba.byteLength < r.w * r.h * 4
        ) {
          continue;
        }
        gl.texSubImage2D(gl.TEXTURE_2D, 0, r.x, r.y, r.w, r.h, gl.RGBA, gl.UNSIGNED_BYTE, r.rgba);
        uploaded = true;
      }
      if (uploaded) this.schedulePresent();
      return;
    }

    for (const r of rects) {
      this.putRect(r.x, r.y, r.w, r.h, r.rgba);
    }
  }

  /** Draws a decoded image (e.g. a JPEG tile) at (x, y). */
  putImage(x: number, y: number, image: ImageBitmap): void {
    if (this.disposed || image.width <= 0 || image.height <= 0) return;
    if (this.gl && this.texture) {
      if (!this.width || !this.height) this.resize(this.canvas.width, this.canvas.height);
      if (!this.width || !this.height) return;
      if (x < 0 || y < 0 || x + image.width > this.width || y + image.height > this.height) return;
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, gl.RGBA, gl.UNSIGNED_BYTE, image);
      this.schedulePresent();
      return;
    }
    if (this.ctx2d) {
      this.ctx2d.drawImage(image, x, y);
      this.schedulePresent();
    }
  }

  /** Renders the latest texture to the drawing buffer synchronously (used before canvas.toDataURL). */
  flush(): void {
    this.present();
  }

  private ensureYuvPipeline(gl: WebGL2RenderingContext): boolean {
    if (this.yuvProgram && this.yuvTexY && this.yuvTexU && this.yuvTexV) return true;
    if (this.yuvInitFailed) return false;

    const vs = this.compileShader(gl, gl.VERTEX_SHADER, YUV_VERTEX_SHADER_SOURCE);
    const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, YUV_FRAGMENT_SHADER_SOURCE);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      this.yuvInitFailed = true;
      return false;
    }

    const prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      this.yuvInitFailed = true;
      return false;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      this.yuvInitFailed = true;
      return false;
    }

    const mkTex = (): WebGLTexture | null => {
      const t = gl.createTexture();
      if (!t) return null;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };

    const ty = mkTex();
    const tu = mkTex();
    const tv = mkTex();
    if (!ty || !tu || !tv) {
      if (ty) gl.deleteTexture(ty);
      if (tu) gl.deleteTexture(tu);
      if (tv) gl.deleteTexture(tv);
      gl.deleteProgram(prog);
      this.yuvInitFailed = true;
      return false;
    }

    gl.useProgram(prog);
    const locY = gl.getUniformLocation(prog, "u_y");
    const locU = gl.getUniformLocation(prog, "u_u");
    const locV = gl.getUniformLocation(prog, "u_v");
    if (locY !== null) gl.uniform1i(locY, 1);
    if (locU !== null) gl.uniform1i(locU, 2);
    if (locV !== null) gl.uniform1i(locV, 3);

    this.yuvProgram = prog;
    this.yuvTexY = ty;
    this.yuvTexU = tu;
    this.yuvTexV = tv;
    return true;
  }

  /** Uploads Y, U, V planes to GPU R8 textures and converts to RGB directly inside the main texture via FBO. */
  putYuvRect(
    x: number,
    y: number,
    w: number,
    h: number,
    yPlane: Uint8Array,
    uPlane: Uint8Array,
    vPlane: Uint8Array,
    chromaW: number,
    chromaH: number,
  ): void {
    if (this.disposed || w <= 0 || h <= 0 || chromaW <= 0 || chromaH <= 0) return;

    if (this.gl && this.texture && this.ensureYuvPipeline(this.gl)) {
      if (this.width === 0 || this.height === 0) {
        if (this.canvas.width > 0 && this.canvas.height > 0) {
          this.resize(this.canvas.width, this.canvas.height);
        } else {
          return;
        }
      }
      if (x < 0 || y < 0 || x + w > this.width || y + h > this.height) return;
      const gl = this.gl;
      if (!this.framebuffer) {
        this.framebuffer = gl.createFramebuffer();
      }
      if (!this.framebuffer || !this.yuvProgram || !this.yuvTexY || !this.yuvTexU || !this.yuvTexV) {
        return;
      }

      const sameY = this.yuvLastYSize[0] === w && this.yuvLastYSize[1] === h;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.yuvTexY);
      if (sameY) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED, gl.UNSIGNED_BYTE, yPlane);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, yPlane);
        this.yuvLastYSize = [w, h];
      }

      const sameC = this.yuvLastCSize[0] === chromaW && this.yuvLastCSize[1] === chromaH;
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.yuvTexU);
      if (sameC) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, chromaW, chromaH, gl.RED, gl.UNSIGNED_BYTE, uPlane);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, chromaW, chromaH, 0, gl.RED, gl.UNSIGNED_BYTE, uPlane);
      }

      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.yuvTexV);
      if (sameC) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, chromaW, chromaH, gl.RED, gl.UNSIGNED_BYTE, vPlane);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, chromaW, chromaH, 0, gl.RED, gl.UNSIGNED_BYTE, vPlane);
        this.yuvLastCSize = [chromaW, chromaH];
      }

      // Unbind destination texture from TEXTURE0 so WebGL2 never sees a feedback loop.
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, null);

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        this.texture,
        0,
      );
      gl.viewport(x, y, w, h);
      gl.useProgram(this.yuvProgram);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.width, this.height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      this.schedulePresent();
      return;
    }

    this.yuvRgba = yuvPlanesToRgba(w, h, yPlane, uPlane, vPlane, chromaW, chromaH, this.yuvRgba);
    this.putRect(x, y, w, h, this.yuvRgba);
  }

  private ensureCopyPipeline(gl: WebGL2RenderingContext): boolean {
    if (this.copyProgram && this.copyTex) return true;
    const vs = this.compileShader(gl, gl.VERTEX_SHADER, YUV_VERTEX_SHADER_SOURCE);
    const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SOURCE);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return false;
    }
    const prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return false;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return false;
    }
    const tex = gl.createTexture();
    if (!tex) {
      gl.deleteProgram(prog);
      return false;
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.useProgram(prog);
    const loc = gl.getUniformLocation(prog, "u_tex");
    if (loc !== null) gl.uniform1i(loc, 1);
    gl.activeTexture(gl.TEXTURE0);
    this.copyProgram = prog;
    this.copyTex = tex;
    return true;
  }

  copyRect(srcX: number, srcY: number, dstX: number, dstY: number, w: number, h: number): void {
    if (this.disposed || w <= 0 || h <= 0) return;

    if (this.gl && this.texture) {
      if (!this.width || !this.height) this.resize(this.canvas.width, this.canvas.height);
      // Clip to the desktop so a bogus size cannot allocate a huge staging texture.
      w = Math.min(w, this.width - Math.max(srcX, dstX));
      h = Math.min(h, this.height - Math.max(srcY, dstY));
      if (srcX < 0 || srcY < 0 || dstX < 0 || dstY < 0 || w <= 0 || h <= 0) return;
      const gl = this.gl;
      if (!this.framebuffer) {
        this.framebuffer = gl.createFramebuffer();
      }
      if (!this.framebuffer) return;

      // Overlapping scroll copies on the same texture are UB in WebGL2: stage through copyTex.
      const overlaps =
        dstX < srcX + w && srcX < dstX + w && dstY < srcY + h && srcY < dstY + h;
      if (overlaps && this.ensureCopyPipeline(gl) && this.copyProgram && this.copyTex) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
        gl.framebufferTexture2D(
          gl.FRAMEBUFFER,
          gl.COLOR_ATTACHMENT0,
          gl.TEXTURE_2D,
          this.texture,
          0,
        );
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.copyTex);
        if (this.copyTexSize[0] !== w || this.copyTexSize[1] !== h) {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
          this.copyTexSize = [w, h];
        }
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, srcX, srcY, w, h);
        gl.viewport(dstX, dstY, w, h);
        gl.useProgram(this.copyProgram);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, this.width, this.height);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        this.schedulePresent();
        return;
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        this.texture,
        0,
      );
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, dstX, dstY, srcX, srcY, w, h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.schedulePresent();
      return;
    }

    if (this.ctx2d) {
      this.ctx2d.drawImage(this.canvas, srcX, srcY, w, h, dstX, dstY, w, h);
      this.schedulePresent();
    }
  }

  clear(): void {
    if (this.disposed) return;

    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    if (this.gl) {
      const gl = this.gl;
      if (this.texture && this.width > 0 && this.height > 0) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          this.width,
          this.height,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          null,
        );
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }

    if (this.ctx2d) {
      this.ctx2d.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.yuvRgba = undefined;

    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    if (this.gl) {
      const gl = this.gl;
      if (this.framebuffer) {
        gl.deleteFramebuffer(this.framebuffer);
        this.framebuffer = null;
      }
      if (this.texture) {
        gl.deleteTexture(this.texture);
        this.texture = null;
      }
      if (this.program) {
        gl.deleteProgram(this.program);
        this.program = null;
      }
      if (this.copyTex) {
        gl.deleteTexture(this.copyTex);
        this.copyTex = null;
      }
      if (this.copyProgram) {
        gl.deleteProgram(this.copyProgram);
        this.copyProgram = null;
      }
      if (this.yuvTexY) {
        gl.deleteTexture(this.yuvTexY);
        this.yuvTexY = null;
      }
      if (this.yuvTexU) {
        gl.deleteTexture(this.yuvTexU);
        this.yuvTexU = null;
      }
      if (this.yuvTexV) {
        gl.deleteTexture(this.yuvTexV);
        this.yuvTexV = null;
      }
      if (this.yuvProgram) {
        gl.deleteProgram(this.yuvProgram);
        this.yuvProgram = null;
      }
      this.gl = null;
    }

    this.ctx2d = null;
  }

  schedulePresent(): void {
    if (!this.visible || this.disposed || this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      if (!this.visible) return;
      this.presented += 1;
      this.present();
    });
  }

  private present(): void {
    if (this.disposed || !this.gl || !this.program || !this.texture) return;
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.program);
    if (this.cropLoc !== null && typeof gl.uniform4f === "function") {
      if (this.crop && this.width > 0 && this.height > 0) {
        gl.uniform4f(
          this.cropLoc,
          this.crop.ox / this.width,
          this.crop.oy / this.height,
          (this.crop.ox + this.crop.vw) / this.width,
          (this.crop.oy + this.crop.vh) / this.height,
        );
      } else {
        gl.uniform4f(this.cropLoc, 0, 0, 1, 1);
      }
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}

/** Frames (one screen update can be over a hundred) waiting behind a JPEG decode before the queue gives up and asks for a full repaint. */
export const MAX_PENDING_FRAMES = 1024;

type Draw = (() => void) & { close?: () => void };

/** Only JPEG decodes asynchronously. All drawing, copy commands included, keeps the arrival order. */
export function orderedFrames(
  apply: (data: Uint8Array) => void,
  decodeAsync: (data: Uint8Array) => Promise<Draw> | null,
  recover: (reason: "overflow" | "decode" | "draw") => void = () => {},
  maxPending = MAX_PENDING_FRAMES,
  maxBytes = 64 * 1024 * 1024,
) {
  type Entry = { data: Uint8Array; drawn?: () => void; started?: boolean; draw?: Draw | null };
  const queue: Entry[] = [];
  let bytes = 0;
  let running = 0;
  let received = 0;
  let applied = 0;
  let dropped = 0;
  let disposed = false;

  function paint(data: Uint8Array, drawn?: () => void, draw?: Draw | null): void {
    try {
      if (draw) draw();
      else if (draw === null) {
        dropped++;
        return recover("decode");
      }
      else apply(data);
      applied++;
    } catch {
      dropped++;
      recover("draw");
    } finally {
      draw?.close?.();
      drawn?.();
    }
  }

  function pump(): void {
    while (queue.length) {
      const head = queue[0];
      if (head.data[0] === 8 && head.draw === undefined) break;
      queue.shift();
      bytes -= head.data.byteLength;
      paint(head.data, head.drawn, head.draw);
    }
    // Decoded frames waiting their turn count toward the memory limit too.
    let slots = 4;
    for (const entry of queue) {
      if (!slots || running >= 4) break;
      if (entry.data[0] !== 8) continue;
      slots--;
      if (entry.started) continue;
      entry.started = true;
      running++;
      void decode(entry);
    }
  }

  async function decode(entry: Entry): Promise<void> {
    let draw: Draw | null = null;
    try {
      draw = await decodeAsync(entry.data);
    } catch {
      // null requests a lossless refresh when this frame's turn comes.
    } finally {
      running--;
    }
    if (queue.includes(entry)) entry.draw = draw;
    else draw?.close?.();
    pump();
  }

  function clear(): void {
    for (const entry of queue) {
      entry.draw?.close?.();
      entry.drawn?.();
    }
    queue.length = 0;
    bytes = 0;
  }

  /** `drawn` is called once the frame is painted or given up */
  function receive(data: Uint8Array, drawn?: () => void): void {
    if (disposed) return drawn?.();
    received++;
    if (!queue.length && data[0] !== 8) return paint(data, drawn);
    queue.push({ data, drawn });
    bytes += data.byteLength;
    if (queue.length > maxPending || bytes > maxBytes) {
      const resize = queue.reverse().find(entry => entry.data[0] === 3);
      dropped += queue.length - (resize ? 1 : 0);
      clear();
      if (resize) paint(resize.data);
      recover("overflow");
      return;
    }
    pump();
  }
  receive.stats = () => ({ received, applied, dropped, bytes, pending: queue.length });
  receive.dispose = () => {
    disposed = true;
    clear();
  };
  return receive;
}

/**
 * DPI scale to send after the window moves to a monitor with another pixel ratio: the current scale
 * changes by the same ratio, snapped to the nearest allowed value (so a user's own choice is kept relative).
 */
export function scaleForPixelRatio(current: number, oldRatio: number, newRatio: number, options: readonly number[]): number {
  if (!(oldRatio > 0) || !(newRatio > 0) || options.length === 0) return current;
  const want = (current * newRatio) / oldRatio;
  return options.reduce((best, s) => (Math.abs(s - want) < Math.abs(best - want) ? s : best), options[0]);
}

/**
 * Frame timing for the stats panel: jitter of frame intervals (RFC 3550 style smoothing) and the
 * time from an input event to the next frame.
 * shortcut: latency is input→next frame, so it reads low while the screen is already changing; upgrade
 * with a server round-trip probe if exact numbers are needed.
 */
export class FrameTiming {
  private lastFrame = 0;
  private lastInterval = -1;
  private pendingInput = 0;
  private samples: number[] = [];
  private nextSample = 0;

  percentiles(): number[] {
    const sorted = this.samples.slice().sort((a, b) => a - b);
    if (!sorted.length) return [];
    return [0.5, 0.95, 0.99].map(p => Math.round(sorted[Math.ceil(p * sorted.length) - 1]));
  }
  jitterMs = 0;
  latencyMs = 0;

  input(now: number): void {
    if (this.pendingInput === 0) this.pendingInput = now;
  }

  frame(now: number): void {
    if (this.lastFrame > 0) {
      const interval = now - this.lastFrame;
      if (this.lastInterval >= 0) this.jitterMs += (Math.abs(interval - this.lastInterval) - this.jitterMs) / 16;
      this.lastInterval = interval;
    }
    this.lastFrame = now;
    if (this.pendingInput > 0) {
      const sample = now - this.pendingInput;
      this.samples[this.nextSample] = sample;
      this.nextSample = (this.nextSample + 1) % 256;
      this.latencyMs = this.latencyMs === 0 ? sample : this.latencyMs + (sample - this.latencyMs) / 8;
      this.pendingInput = 0;
    }
  }

  reset(): void {
    this.lastFrame = 0;
    this.lastInterval = -1;
    this.pendingInput = 0;
    this.samples.length = this.nextSample = 0;
    this.jitterMs = 0;
    this.latencyMs = 0;
  }
}
