// X11 KeySym mapping and RFB binary frame decoder for VNC remote desktop.

export const XK_CTRL_L = 0xffe3;
export const XK_ALT_L = 0xffe9;
export const XK_DELETE = 0xffff;
export const XK_SUPER_L = 0xffeb;

const SPECIAL_KEYSYMS: Record<string, number> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Pause: 0xff13,
  ScrollLock: 0xff14,
  Escape: 0xff1b,
  Home: 0xff50,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  PrintScreen: 0xff61,
  Insert: 0xff63,
  ContextMenu: 0xff67,
  NumLock: 0xff7f,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
  CapsLock: 0xffe5,
  Delete: 0xffff,
};

/** Maps a DOM KeyboardEvent to an X11 keysym, or null if unmapped. */
export function keyEventToKeysym(e: Pick<KeyboardEvent, "key" | "code" | "location">): number | null {
  if (e.key === "Shift") return e.code === "ShiftRight" || e.location === 2 ? 0xffe2 : 0xffe1;
  if (e.key === "Control") return e.code === "ControlRight" || e.location === 2 ? 0xffe4 : 0xffe3;
  if (e.key === "Alt") return e.code === "AltRight" || e.location === 2 ? 0xffea : 0xffe9;
  if (e.key === "AltGraph") return 0xfe03;
  if (e.key === "Meta" || e.key === "OS") return e.code === "MetaRight" || e.location === 2 ? 0xffec : 0xffeb;

  const special = Object.hasOwn(SPECIAL_KEYSYMS, e.key) ? SPECIAL_KEYSYMS[e.key] : undefined;
  if (special !== undefined) return special;

  if (e.key.length === 1 || (e.key.length === 2 && e.key.codePointAt(0)! > 0xffff)) {
    const cp = e.key.codePointAt(0)!;
    if (cp >= 0x20 && cp <= 0x7e) return cp;
    if (cp >= 0xa0 && cp <= 0xff) return cp;
    if (cp >= 0xd800 && cp <= 0xdfff) return null;
    if (cp > 0xff) return 0x01000000 | cp;
  }
  return null;
}

/** Converts DOM MouseEvent.buttons bitmask to RFB pointer button mask (bit0=left, bit1=middle, bit2=right). */
export function domButtonsToVncMask(buttons: number): number {
  let mask = 0;
  if (buttons & 1) mask |= 1; // left
  if (buttons & 4) mask |= 2; // middle
  if (buttons & 2) mask |= 4; // right
  return mask;
}

/** Maps a client pointer position on a scaled canvas element to framebuffer pixel coordinates. */
export function mapCanvasPoint(
  clientX: number,
  clientY: number,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  fbWidth: number,
  fbHeight: number,
): { x: number; y: number } {
  if (fbWidth <= 0 || fbHeight <= 0 || rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
  const x = Math.round(((clientX - rect.left) / rect.width) * fbWidth);
  const y = Math.round(((clientY - rect.top) / rect.height) * fbHeight);
  return {
    x: Math.max(0, Math.min(fbWidth - 1, x)),
    y: Math.max(0, Math.min(fbHeight - 1, y)),
  };
}

export interface DesktopSlice {
  ox: number;
  oy: number;
  vw: number;
  vh: number;
}

/**
 * Maps a pointer on a canvas that shows one slice (monitor) of a larger remote desktop.
 * While a button is held the OS keeps sending moves to the window where the drag started, even
 * over the next monitor's window, so a drag is clamped to the whole desktop instead of the slice:
 * that lets a remote window be dragged from one monitor to another.
 */
export function mapSlicePoint(
  clientX: number,
  clientY: number,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  slice: DesktopSlice,
  desktopW: number,
  desktopH: number,
  dragging: boolean,
): { x: number; y: number } {
  if (!dragging || slice.vw <= 0 || slice.vh <= 0 || rect.width <= 0 || rect.height <= 0) {
    const local = mapCanvasPoint(clientX, clientY, rect, slice.vw, slice.vh);
    return { x: slice.ox + local.x, y: slice.oy + local.y };
  }
  // shortcut: outside the slice this uses the source window's scale, so with mixed-DPI monitors the
  // point drifts until the button is released; map through each window's screen rect if that bites.
  const x = slice.ox + Math.round(((clientX - rect.left) / rect.width) * slice.vw);
  const y = slice.oy + Math.round(((clientY - rect.top) / rect.height) * slice.vh);
  const maxX = Math.max(slice.ox + slice.vw, desktopW) - 1;
  const maxY = Math.max(slice.oy + slice.vh, desktopH) - 1;
  return { x: Math.max(0, Math.min(maxX, x)), y: Math.max(0, Math.min(maxY, y)) };
}

export interface RectTile {
  x: number;
  y: number;
  w: number;
  h: number;
  rgba: Uint8Array;
}

export type VncFrame =
  | { op: 1 | 9; x: number; y: number; w: number; h: number; rgba: Uint8Array }
  | { op: 2; dstX: number; dstY: number; w: number; h: number; srcX: number; srcY: number }
  | { op: 3; w: number; h: number }
  | { op: 4; sampleRate: number; channels: number; bitsPerSample: number; pcm: Uint8Array }
  | { op: 5; rects: RectTile[] }
  /** Tight JPEG tile, decoded by the browser */
  | { op: 8; x: number; y: number; w: number; h: number; jpeg: Uint8Array }
  | {
      op: 6 | 7;
      x: number;
      y: number;
      w: number;
      h: number;
      yPlane: Uint8Array;
      uPlane: Uint8Array;
      vPlane: Uint8Array;
      chromaW: number;
      chromaH: number;
    };

/** Decodes a little-endian binary VNC frame from the backend Channel<ArrayBuffer>. */
export function decodeVncFrame(data: Uint8Array): VncFrame | null {
  if (data.byteLength < 1) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const op = view.getUint8(0);
  if (op === 1 || op === 9) {
    if (data.byteLength < 9) return null;
    const x = view.getUint16(1, true);
    const y = view.getUint16(3, true);
    const w = view.getUint16(5, true);
    const h = view.getUint16(7, true);
    const expected = w * h * 4;
    if (data.byteLength < 9 + expected) return null;
    return { op, x, y, w, h, rgba: data.subarray(9, 9 + expected) };
  }
  if (op === 2) {
    if (data.byteLength < 13) return null;
    return {
      op: 2,
      dstX: view.getUint16(1, true),
      dstY: view.getUint16(3, true),
      w: view.getUint16(5, true),
      h: view.getUint16(7, true),
      srcX: view.getUint16(9, true),
      srcY: view.getUint16(11, true),
    };
  }
  if (op === 3) {
    if (data.byteLength < 5) return null;
    return {
      op: 3,
      w: view.getUint16(1, true),
      h: view.getUint16(3, true),
    };
  }
  if (op === 4) {
    if (data.byteLength < 8) return null;
    return {
      op: 4,
      channels: view.getUint8(1),
      bitsPerSample: view.getUint8(2),
      sampleRate: view.getUint32(4, true),
      pcm: data.subarray(8),
    };
  }
  if (op === 5) {
    if (data.byteLength < 3) return null;
    const count = view.getUint16(1, true);
    const rects: RectTile[] = [];
    let offset = 3;
    for (let i = 0; i < count; i += 1) {
      if (offset + 8 > data.byteLength) return null;
      const x = view.getUint16(offset, true);
      const y = view.getUint16(offset + 2, true);
      const w = view.getUint16(offset + 4, true);
      const h = view.getUint16(offset + 6, true);
      offset += 8;
      const byteLen = w * h * 4;
      if (offset + byteLen > data.byteLength) return null;
      if (w > 0 && h > 0) {
        rects.push({ x, y, w, h, rgba: data.subarray(offset, offset + byteLen) });
      }
      offset += byteLen;
    }
    return { op: 5, rects };
  }
  if (op === 8) {
    if (data.byteLength < 10) return null;
    return {
      op: 8,
      x: view.getUint16(1, true),
      y: view.getUint16(3, true),
      w: view.getUint16(5, true),
      h: view.getUint16(7, true),
      jpeg: data.subarray(9),
    };
  }
  if (op === 6 || op === 7) {
    if (data.byteLength < 9) return null;
    const x = view.getUint16(1, true);
    const y = view.getUint16(3, true);
    const w = view.getUint16(5, true);
    const h = view.getUint16(7, true);
    if (op === 6 && ((w | h) & 1)) return null;
    const chromaW = op === 6 ? w >> 1 : w;
    const chromaH = op === 6 ? h >> 1 : h;
    const yLen = w * h;
    const cLen = chromaW * chromaH;
    if (yLen === 0 || cLen === 0 || data.byteLength < 9 + yLen + cLen * 2) return null;
    return {
      op,
      x,
      y,
      w,
      h,
      yPlane: data.subarray(9, 9 + yLen),
      uPlane: data.subarray(9 + yLen, 9 + yLen + cLen),
      vPlane: data.subarray(9 + yLen + cLen, 9 + yLen + cLen * 2),
      chromaW,
      chromaH,
    };
  }
  return null;
}

/** Size in a JPEG's frame header (SOF); null when it is missing or malformed. Read before decoding: a tiny file can claim gigabytes. */
export function jpegSize(data: Uint8Array): { w: number; h: number } | null {
  const u16 = (i: number) => (data[i] << 8) | data[i + 1];
  if (data.length < 2 || u16(0) !== 0xffd8) return null;
  let at = 2;
  while (at + 9 <= data.length && data[at] === 0xff) {
    const marker = data[at + 1];
    if (marker === 0xff) {
      at += 1; // fill byte
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { w: u16(at + 7), h: u16(at + 5) };
    }
    const length = u16(at + 2);
    // Without a frame header before the picture data (SOS) or the end there is no size
    if (length < 2 || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xda)) return null;
    at += 2 + length;
  }
  return null;
}

/** CPU BT.601 full-range YUV420/YUV444 -> RGBA fallback (only used on Canvas 2D surfaces). */
export function yuvPlanesToRgba(
  w: number,
  h: number,
  yPlane: Uint8Array,
  uPlane: Uint8Array,
  vPlane: Uint8Array,
  chromaW: number,
  chromaH: number,
  reuse?: Uint8Array,
): Uint8Array {
  const size = w * h * 4;
  const out = reuse?.length === size ? reuse : new Uint8Array(size);
  const subX = chromaW < w ? 1 : 0;
  const subY = chromaH < h ? 1 : 0;
  let dst = 0;
  for (let py = 0; py < h; py += 1) {
    const yRow = py * w;
    const cRow = (py >> subY) * chromaW;
    for (let px = 0; px < w; px += 1) {
      const y = yPlane[yRow + px];
      const ci = cRow + (px >> subX);
      const cb = uPlane[ci] - 128;
      const cr = vPlane[ci] - 128;
      let r = (y + ((359 * cr) >> 8)) | 0;
      let g = (y - ((88 * cb + 183 * cr) >> 8)) | 0;
      let b = (y + ((454 * cb) >> 8)) | 0;
      if (r < 0) r = 0;
      else if (r > 255) r = 255;
      if (g < 0) g = 0;
      else if (g > 255) g = 255;
      if (b < 0) b = 0;
      else if (b > 255) b = 255;
      out[dst] = r;
      out[dst + 1] = g;
      out[dst + 2] = b;
      out[dst + 3] = 255;
      dst += 4;
    }
  }
  return out;
}

const WHEEL_LINE_PX = 19;
const WHEEL_PAGE_PX = 400;
/** Pixels of one mouse-wheel notch (Chromium); WebKit reports 40–53 px per notch. */
const WHEEL_NOTCH_PX = 100;
/** A single event this large is a mouse notch, not a touchpad sliver. */
const WHEEL_DISCRETE_PX = 30;

/**
 * Turns wheel events into whole steps: touchpad slivers add up instead of each sending a full notch,
 * and a mouse notch stays one notch. `step` is the step size in notches (1 for VNC buttons; smaller
 * for RDP, which takes fractions of a notch).
 */
export class WheelAccumulator {
  private acc = { x: 0, y: 0 };

  take(dx: number, dy: number, deltaMode: number, speed: number, step: number): { x: number; y: number } {
    const out = { x: 0, y: 0 };
    for (const [axis, delta] of [
      ["x", dx],
      ["y", dy],
    ] as const) {
      const px = deltaMode === 1 ? delta * WHEEL_LINE_PX : deltaMode === 2 ? delta * WHEEL_PAGE_PX : delta;
      let notches = px / WHEEL_NOTCH_PX;
      if (Math.abs(px) >= WHEEL_DISCRETE_PX && Math.abs(notches) < 1) notches = Math.sign(px);
      notches *= speed;
      // The old remainder is dropped when the direction changes
      if (notches !== 0 && Math.sign(notches) !== Math.sign(this.acc[axis])) this.acc[axis] = 0;
      this.acc[axis] += notches;
      const steps = Math.trunc(this.acc[axis] / step + 1e-9 * Math.sign(this.acc[axis])) || 0;
      this.acc[axis] -= steps * step;
      out[axis] = steps;
    }
    return out;
  }

  reset(): void {
    this.acc = { x: 0, y: 0 };
  }
}

/** RDP takes fractions of a notch (120 units each): quarter-notch steps keep touchpads smooth. */
const RDP_WHEEL_STEP = 0.25;
/** One RDP pointer event carries at most 255 rotation units. */
const RDP_WHEEL_MAX = 240;
/** At most this many notches per wheel event. */
const RDP_WHEEL_MAX_NOTCHES = 8;

/** Wheel event → RDP pointer events as [vertical, horizontal] units (up and right positive). */
export function rdpWheelEvents(wheel: WheelAccumulator, e: WheelEvent, speed: number): Array<[number, number]> {
  if (!Number.isFinite(e.deltaX) || !Number.isFinite(e.deltaY) || !Number.isFinite(speed)) return [];
  const steps = wheel.take(e.deltaX, e.deltaY, e.deltaMode, speed, RDP_WHEEL_STEP);
  // Same bound as VNC_WHEEL_MAX: a huge delta (page mode, fast flick) must not queue hundreds of events.
  const cap = RDP_WHEEL_MAX_NOTCHES * 120;
  let y = Math.max(-cap, Math.min(cap, (0 - steps.y) * RDP_WHEEL_STEP * 120));
  let x = Math.max(-cap, Math.min(cap, steps.x * RDP_WHEEL_STEP * 120));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return [];
  const out: Array<[number, number]> = [];
  while (x !== 0 || y !== 0) {
    const vy = Math.max(-RDP_WHEEL_MAX, Math.min(RDP_WHEEL_MAX, y));
    const vx = Math.max(-RDP_WHEEL_MAX, Math.min(RDP_WHEEL_MAX, x));
    out.push([vy, vx]);
    y -= vy;
    x -= vx;
  }
  return out;
}

const KEY_GATE_MS = 700;

/** Input waits behind a clipboard sync: the text must be announced before the V of Ctrl+V arrives. Its order is kept. */
export class KeyGate {
  private gate: Promise<void> | null = null;

  hold(work: Promise<unknown>): void {
    if (this.gate) return;
    this.gate = Promise.race([work, new Promise((resolve) => setTimeout(resolve, KEY_GATE_MS))])
      .catch(() => {})
      .then(() => {
        this.gate = null;
      });
  }

  send(key: () => Promise<unknown>): void {
    if (this.gate) void this.gate.then(key).catch(() => {});
    else void key().catch(() => {});
  }
}
