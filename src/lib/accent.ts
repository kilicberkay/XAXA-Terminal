/** Custom accent colour: one picked colour becomes the primary scale the theme tokens read (app.css). */

type Rgb = [number, number, number];

export const DEFAULT_ACCENT = "#f74a87";
export const validAccent = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);

const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const hex = (c: Rgb): string => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const mix = (a: Rgb, b: Rgb, t: number): Rgb => a.map((v, i) => v + (b[i] - v) * t) as Rgb;

/** WCAG relative luminance */
export function luminance(c: Rgb): number {
  const [r, g, b] = c.map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(rgb(a)), luminance(rgb(b))].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

/** Mixes c toward `to` just enough to satisfy ok (binary search on the mix ratio) */
function shift(c: Rgb, to: Rgb, ok: (c: Rgb) => boolean): Rgb {
  if (ok(c)) return c;
  let [lo, hi] = [0, 1];
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2;
    if (ok(mix(c, to, mid))) hi = mid;
    else lo = mid;
  }
  return mix(c, to, hi);
}

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
// Base (500): text on the dark theme's raised surface (#202027) >= 4.5:1 and controls on white >= 3:1
const BASE_MIN_L = 0.25;
const BASE_MAX_L = 0.295;
// Strong (700): links on the light page (#f4f4f6) and white text on primary buttons >= 4.5:1
const STRONG_MAX_L = 0.155;

/**
 * CSS variables for an accent colour, clamped so text and controls keep enough contrast in both themes;
 * empty for the default (the brand scale in app.css).
 */
export function accentVars(color: string): Record<string, string> {
  if (!validAccent(color) || color.toLowerCase() === DEFAULT_ACCENT) return {};
  let base = rgb(color);
  base = shift(base, WHITE, (c) => luminance(c) >= BASE_MIN_L);
  base = shift(base, BLACK, (c) => luminance(c) <= BASE_MAX_L);
  const strong = shift(base, BLACK, (c) => luminance(c) <= STRONG_MAX_L);
  const darker = mix(strong, BLACK, 0.2);
  return {
    "--color-primary-400": hex(mix(base, WHITE, 0.25)),
    "--color-primary-500": hex(base),
    "--color-primary-600": hex(mix(base, strong, 0.5)),
    "--color-primary-700": hex(strong),
    "--color-primary-800": hex(darker),
    "--btn-primary-hover": hex(darker),
    "--primary-rgb": base.map(Math.round).join(" "),
  };
}

/** Every variable accentVars may set (removed again on reset) */
export const ACCENT_VARS = Object.keys(accentVars("#000000"));
