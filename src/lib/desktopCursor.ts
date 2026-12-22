// Converts RDP server pointer/cursor events into CSS `cursor` values with LRU caching.

export type RdpCursorEvent = {
  connId: string;
  kind: "default" | "hidden" | "bitmap";
  width?: number;
  height?: number;
  hotspotX?: number;
  hotspotY?: number;
  rgbaBase64?: string;
};

/** What the backends pass on (VNC 512, RDP 384) */
const MAX_CURSOR_DIMENSION = 512;
/** Browsers ignore cursors over 128 px: larger ones are shown smaller instead of as the default arrow */
const MAX_SHOWN_DIMENSION = 128;
const MAX_CURSOR_CACHE_SIZE = 32;

const cursorCache = new Map<string, string>();
const rawCursorCache = new Map<string, { bytes: Uint8Array; css: string }>();
let scratchCanvas: HTMLCanvasElement | null = null;
let scratchCtx: CanvasRenderingContext2D | null = null;

/** Clears the internal cursor CSS cache (primarily for testing). */
export function clearCursorCache(): void {
  cursorCache.clear();
  rawCursorCache.clear();
  scratchCanvas = null;
  scratchCtx = null;
}

function clampHotspot(value: number, limit: number): number {
  return Math.max(0, Math.min(limit - 1, Number.isFinite(value) ? Math.trunc(value) : 0));
}

function fnv1a32(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function renderRgbaToCssCursor(
  width: number,
  height: number,
  hx: number,
  hy: number,
  bytes: Uint8Array,
  pixelRatio = 1,
): string | null {
  if (typeof document === "undefined") {
    return null;
  }

  if (!scratchCanvas) {
    scratchCanvas = document.createElement("canvas");
    scratchCtx = scratchCanvas.getContext("2d");
  }
  const canvas = scratchCanvas;
  const ctx = scratchCtx ?? canvas.getContext("2d");
  if (!ctx) {
    scratchCanvas = null;
    scratchCtx = null;
    return null;
  }
  scratchCtx = ctx;

  canvas.width = width;
  canvas.height = height;

  const imageData = ctx.createImageData(width, height);
  imageData.data.set(bytes);
  ctx.putImageData(imageData, 0, 0);

  pixelRatio = Math.max(pixelRatio, width / MAX_SHOWN_DIMENSION, height / MAX_SHOWN_DIMENSION);
  let shown = canvas;
  if (pixelRatio !== 1) {
    // CSS draws a cursor bitmap in CSS pixels: a remote screen shown pixel by pixel needs it that much smaller
    shown = document.createElement("canvas");
    shown.width = Math.max(1, Math.round(width / pixelRatio));
    shown.height = Math.max(1, Math.round(height / pixelRatio));
    shown.getContext("2d")?.drawImage(canvas, 0, 0, shown.width, shown.height);
    hx = clampHotspot(hx / pixelRatio, shown.width);
    hy = clampHotspot(hy / pixelRatio, shown.height);
  }
  const dataUrl = shown.toDataURL("image/png");
  if (!dataUrl) {
    return null;
  }

  return `url(${dataUrl}) ${hx} ${hy}, auto`;
}

function decodeBase64ToBytes(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Converts a base64-encoded RGBA cursor bitmap to a CSS `cursor` property string.
 * Returns `null` if dimensions, base64 payload, or canvas context are invalid.
 */
export function rgbaBase64ToCssCursor(
  width: number,
  height: number,
  hotspotX: number,
  hotspotY: number,
  rgbaBase64: string,
  pixelRatio = 1,
): string | null {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_CURSOR_DIMENSION ||
    height > MAX_CURSOR_DIMENSION ||
    !rgbaBase64
  ) {
    return null;
  }

  const hx = clampHotspot(hotspotX, width);
  const hy = clampHotspot(hotspotY, height);
  const cacheKey = `${width}x${height}@${pixelRatio}:${hx},${hy}:${rgbaBase64}`;

  const cached = cursorCache.get(cacheKey);
  if (cached !== undefined) {
    // Refresh recency for LRU eviction
    cursorCache.delete(cacheKey);
    cursorCache.set(cacheKey, cached);
    return cached;
  }

  const bytes = decodeBase64ToBytes(rgbaBase64);
  if (!bytes || bytes.length !== width * height * 4) {
    return null;
  }

  const css = renderRgbaToCssCursor(width, height, hx, hy, bytes, pixelRatio);
  if (!css) return null;
  if (cursorCache.size >= MAX_CURSOR_CACHE_SIZE) {
    const oldestKey = cursorCache.keys().next().value;
    if (oldestKey !== undefined) {
      cursorCache.delete(oldestKey);
    }
  }
  cursorCache.set(cacheKey, css);

  return css;
}

/** Converts an RDP server cursor event to a CSS `cursor` property string. */
export function cursorEventToCss(ev: RdpCursorEvent, pixelRatio = 1): string {
  if (ev.kind === "hidden") return "none";
  if (ev.kind === "default") return "default";
  if (
    ev.width !== undefined &&
    ev.height !== undefined &&
    ev.rgbaBase64 !== undefined
  ) {
    return (
      rgbaBase64ToCssCursor(
        ev.width,
        ev.height,
        ev.hotspotX ?? 0,
        ev.hotspotY ?? 0,
        ev.rgbaBase64,
        pixelRatio,
      ) ?? "default"
    );
  }
  return "default";
}

export function rgbaToCssCursor(width: number, height: number, hx: number, hy: number, bytes: Uint8Array): string | null {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_CURSOR_DIMENSION ||
    height > MAX_CURSOR_DIMENSION ||
    bytes.length !== width * height * 4
  ) {
    return null;
  }

  const clampedHx = clampHotspot(hx, width);
  const clampedHy = clampHotspot(hy, height);
  const cacheKey = `${width}x${height}:${clampedHx},${clampedHy}:${fnv1a32(bytes)}`;
  const hit = rawCursorCache.get(cacheKey);
  if (hit && bytesEqual(hit.bytes, bytes)) {
    rawCursorCache.delete(cacheKey);
    rawCursorCache.set(cacheKey, hit);
    return hit.css;
  }

  const css = renderRgbaToCssCursor(width, height, clampedHx, clampedHy, bytes);
  if (!css) return null;
  rawCursorCache.delete(cacheKey);
  if (rawCursorCache.size >= MAX_CURSOR_CACHE_SIZE) {
    const oldest = rawCursorCache.keys().next().value;
    if (oldest !== undefined) rawCursorCache.delete(oldest);
  }
  rawCursorCache.set(cacheKey, { bytes: new Uint8Array(bytes), css });
  return css;
}
