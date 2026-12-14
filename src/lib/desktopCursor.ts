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

const MAX_CURSOR_DIMENSION = 128;
const MAX_CURSOR_CACHE_SIZE = 32;

const cursorCache = new Map<string, string>();

/** Clears the internal cursor CSS cache (primarily for testing). */
export function clearCursorCache(): void {
  cursorCache.clear();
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

  const hx = Math.max(0, Math.min(width - 1, Number.isFinite(hotspotX) ? Math.trunc(hotspotX) : 0));
  const hy = Math.max(0, Math.min(height - 1, Number.isFinite(hotspotY) ? Math.trunc(hotspotY) : 0));
  const cacheKey = `${width}x${height}:${hx},${hy}:${rgbaBase64}`;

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

  const css = rgbaToCssCursor(width, height, hx, hy, bytes);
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
export function cursorEventToCss(ev: RdpCursorEvent): string {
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
      ) ?? "default"
    );
  }
  return "default";
}

export function rgbaToCssCursor(width: number, height: number, hx: number, hy: number, bytes: Uint8Array): string | null {
  if (!width || !height || width > MAX_CURSOR_DIMENSION || height > MAX_CURSOR_DIMENSION ||
      hx >= width || hy >= height || bytes.length !== width * height * 4) return null;
  if (typeof document === "undefined") {
    return null;
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return null;
  }

  const imageData = ctx.createImageData(width, height);
  imageData.data.set(bytes);
  ctx.putImageData(imageData, 0, 0);

  const dataUrl = canvas.toDataURL("image/png");
  if (!dataUrl) {
    return null;
  }

  return `url(${dataUrl}) ${hx} ${hy}, auto`;
}
