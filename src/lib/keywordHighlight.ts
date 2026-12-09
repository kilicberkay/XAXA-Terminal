// Keyword highlighting: user rules recolor matching text with xterm decorations; the byte stream
// (copy, session logs, recordings) is never changed.
import type { IBufferCell, IBufferLine, IDecoration, IMarker, ITheme, Terminal } from "@xterm/xterm";

export const HIGHLIGHT_COLORS = ["red", "yellow", "green", "cyan", "blue", "magenta"] as const;
export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number];

export interface HighlightRule {
  id: string;
  pattern: string;
  /** pattern is a JavaScript regular expression (otherwise plain text) */
  regex: boolean;
  caseSensitive: boolean;
  /** Name of an ANSI color of the terminal theme */
  color: HighlightColor;
  enabled: boolean;
  /** OS notification when new output matches in a background tab */
  notify: boolean;
}

export const MAX_RULES = 50;
export const MAX_PATTERN_LEN = 200;
/** Only this many characters of a logical line are scanned: bounds the cost of one regex run */
export const MAX_SCAN_CHARS = 1000;
const MAX_MATCHES = 50;
/** Scanning stops for this frame after this many ms and continues in the next one */
const FRAME_BUDGET_MS = 6;
/** While a whole screen of lines arrives per frame, the screen is checked this often instead of every frame */
const FLOOD_RETRY_MS = 150;

export const DEFAULT_HIGHLIGHT_RULES: readonly HighlightRule[] = [
  {
    id: "default-error",
    pattern: String.raw`\b(error|errors|fail|failed|failure|fatal|critical|panic)\b`,
    regex: true,
    caseSensitive: false,
    color: "red",
    enabled: true,
    notify: false,
  },
  {
    id: "default-warn",
    pattern: String.raw`\b(warn|warning|warnings|deprecated)\b`,
    regex: true,
    caseSensitive: false,
    color: "yellow",
    enabled: true,
    notify: false,
  },
  {
    id: "default-ok",
    pattern: String.raw`\b(ok|success|successful|succeeded|passed)\b`,
    regex: true,
    caseSensitive: false,
    color: "green",
    enabled: true,
    notify: false,
  },
];

export const defaultRules = (): HighlightRule[] => DEFAULT_HIGHLIGHT_RULES.map((r) => ({ ...r }));

/** Validates rules read from storage; anything that is not an array falls back to the defaults */
export function cleanRules(v: unknown): HighlightRule[] {
  if (!Array.isArray(v)) return defaultRules();
  const ids = new Set<string>();
  const out: HighlightRule[] = [];
  for (const r of v.slice(0, MAX_RULES) as unknown[]) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (typeof o.id !== "string" || !o.id || o.id.length > 64 || ids.has(o.id) || typeof o.pattern !== "string") continue;
    ids.add(o.id);
    out.push({
      id: o.id,
      pattern: o.pattern.slice(0, MAX_PATTERN_LEN),
      regex: o.regex === true,
      caseSensitive: o.caseSensitive === true,
      color: HIGHLIGHT_COLORS.includes(o.color as HighlightColor) ? (o.color as HighlightColor) : "red",
      enabled: o.enabled !== false,
      notify: o.notify === true,
    });
  }
  return out;
}

// A group with a quantifier inside that is itself repeated, e.g. (a+)+ or (\w*){2,}: exponential backtracking
// shortcut: catches the common shape only (not nested groups or overlapping alternations); MAX_SCAN_CHARS bounds the rest.
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[*+}](?:[^()\\]|\\.)*\)(?:[*+]|\{\d*,)/;

/** null if the pattern can be used; "invalid" for a syntax error, "slow" for a pattern that can hang the terminal */
export function patternError(pattern: string, regex: boolean): "invalid" | "slow" | null {
  if (!regex) return null;
  try {
    new RegExp(pattern);
  } catch {
    return "invalid";
  }
  return NESTED_QUANTIFIER.test(pattern) ? "slow" : null;
}

export interface CompiledRule {
  re: RegExp;
  color: HighlightColor;
  notify: boolean;
  pattern: string;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Enabled, non-empty and valid rules in priority order */
export function compileRules(rules: readonly HighlightRule[]): CompiledRule[] {
  return rules.flatMap((r) =>
    r.enabled && r.pattern && !patternError(r.pattern, r.regex)
      ? [
          {
            re: new RegExp(r.regex ? r.pattern : escapeRe(r.pattern), r.caseSensitive ? "g" : "gi"),
            color: r.color,
            notify: r.notify,
            pattern: r.pattern,
          },
        ]
      : [],
  );
}

export interface Match {
  start: number;
  end: number;
  /** Index in the compiled rule list */
  rule: number;
}

/** Non-overlapping matches sorted by start; where matches overlap, the earlier rule wins */
export function findMatches(text: string, rules: readonly CompiledRule[]): Match[] {
  const s = text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text;
  const out: Match[] = [];
  rules.forEach(({ re }, rule) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while (out.length < MAX_MATCHES && (m = re.exec(s))) {
      if (!m[0]) {
        re.lastIndex++;
        continue;
      }
      const start = m.index;
      const end = start + m[0].length;
      if (!out.some((o) => start < o.end && o.start < end)) out.push({ start, end, rule });
    }
  });
  return out.sort((a, b) => a.start - b.start);
}

// XAXA Ink ANSI colors: used when the theme has no usable #RRGGBB value
const FALLBACK: Record<HighlightColor, string> = {
  red: "#FD9A77",
  yellow: "#DDAB48",
  green: "#4FC798",
  cyan: "#0DC4D5",
  blue: "#8BB4FE",
  magenta: "#D89DEF",
};
const HEX = /^#[0-9a-f]{6}$/i;

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/**
 * Rule colors from the terminal theme's ANSI palette, so they follow the color scheme. The bright variant
 * (then the XAXA palette) is used when the normal one has less than 4.5:1 contrast on the background.
 * Decorations only accept #RRGGBB.
 */
export function paletteColors(theme: ITheme): Record<HighlightColor, string> {
  const bg = theme.background && HEX.test(theme.background) ? theme.background : "#000000";
  const out = {} as Record<HighlightColor, string>;
  for (const c of HIGHLIGHT_COLORS) {
    const bright = theme[`bright${c[0].toUpperCase()}${c.slice(1)}` as keyof ITheme];
    const options = [theme[c], bright, FALLBACK[c]].filter((v): v is string => typeof v === "string" && HEX.test(v));
    out[c] =
      options.find((v) => contrast(v, bg) >= 4.5) ??
      options.reduce((a, b) => (contrast(b, bg) > contrast(a, bg) ? b : a));
  }
  return out;
}

/** One scanned logical line (a row and the rows wrapped after it); markers[i] belongs to row i */
interface Scanned {
  markers: IMarker[];
  text: string;
  decos: IDecoration[];
}

/** Maps each UTF-16 unit of translateToString(false) to the cells it covers (wide chars take 2 cells) */
function cellMap(line: IBufferLine, cols: number, cell: IBufferCell): { from: number[]; to: number[] } {
  const from: number[] = [];
  const to: number[] = [];
  for (let x = 0; x < cols; x++) {
    line.getCell(x, cell);
    const w = cell.getWidth();
    if (w === 0) continue; // right half of a wide char
    const n = cell.getChars().length || 1; // an empty cell is one space in translateToString
    for (let i = 0; i < n; i++) {
      from.push(x);
      to.push(x + w);
    }
  }
  return { from, to };
}

export interface Highlighter {
  /** New rules or colors: all decorations are redrawn */
  setRules(rules: CompiledRule[], colors: Record<HighlightColor, string>): void;
  /** Scans the viewport now (normally batched per animation frame) */
  scan(): void;
  dispose(): void;
}

/**
 * Decorates rule matches in the visible rows only: the cost per frame depends on the terminal size, not on
 * the output rate, and decorations of rows that leave the viewport are disposed. Alternate-screen programs
 * (vim, less, htop) are not highlighted: xterm decorations only exist in the normal buffer.
 * During a flood (a whole screen of new lines since the last scan, view at the bottom) nothing is decorated:
 * the text is unreadable anyway and markers slow down xterm's scrolling. The screen is decorated once output settles.
 * onNotify runs for a notify rule matching in a line that changed through new output on the screen.
 * shortcut: lines that scroll past between two frames are not scanned for notifications during a flood;
 * scanning every written line would be needed for that.
 */
export function highlightTerminal(term: Terminal, onNotify: (rule: CompiledRule) => void): Highlighter {
  let rules: CompiledRule[] = [];
  let colors = FALLBACK;
  let lines: Scanned[] = [];
  // Visible lines without matches are remembered by text, not with a marker: every marker costs a callback
  // per line xterm trims from a full scrollback, which adds up during a flood
  let clean = new Set<string>();
  let pending: (() => void) | null = null;
  /** Output was written since the last scan */
  let written = false;
  /** Line feeds since the last scan */
  let fed = 0;

  const drop = (l: Scanned) => {
    for (const d of l.decos) d.dispose();
    for (const m of l.markers) m?.dispose();
  };
  const clear = () => {
    lines.forEach(drop);
    lines = [];
    clean = new Set();
  };

  // A hidden window does not run animation frames, but background notifications still need scanning
  function schedule(): void {
    if (pending) return;
    if (document.visibilityState === "hidden") {
      const id = setTimeout(scan, 250);
      pending = () => clearTimeout(id);
    } else {
      const id = requestAnimationFrame(scan);
      pending = () => cancelAnimationFrame(id);
    }
  }

  function scan(): void {
    pending?.();
    pending = null;
    const notify = written && rules.some((r) => r.notify);
    written = false;
    const flood = fed >= term.rows;
    fed = 0;
    const buf = term.buffer.active;
    if (buf.type !== "normal" || !rules.length) return clear();
    const decorate = !flood || buf.viewportY !== buf.baseY;
    if (!decorate) clear();
    const bottom = buf.viewportY + term.rows - 1;
    // Start at the logical line the top row belongs to (a few rows back at most)
    let y = buf.viewportY;
    for (let i = 0; i < 8 && y > 0 && buf.getLine(y)?.isWrapped; i++) y--;
    const top = y;
    const known = new Map<number, Scanned>();
    lines = lines.filter((l) => {
      const line = l.markers[0].line;
      const keep = !l.markers[0].isDisposed && line >= top && line <= bottom && !known.has(line);
      if (keep) known.set(line, l);
      else drop(l);
      return keep;
    });
    const nextClean = new Set<string>();
    const cell = buf.getNullCell();
    const cursorAbs = buf.baseY + buf.cursorY;
    const t0 = performance.now();
    let notified = false;
    while (y <= bottom) {
      if (performance.now() - t0 > FRAME_BUDGET_MS) {
        schedule();
        break;
      }
      const rows: IBufferLine[] = [];
      const starts: number[] = [];
      let text = "";
      for (let r = y; r < buf.length && text.length < MAX_SCAN_CHARS; r++) {
        const line = buf.getLine(r);
        if (!line || (r > y && !line.isWrapped)) break;
        rows.push(line);
        starts.push(text.length);
        text += line.translateToString(false);
      }
      if (!rows.length) break;
      text = text.trimEnd();
      const old = known.get(y);
      let matches: Match[] = [];
      if (!decorate) {
        if (notify && !notified) matches = findMatches(text, rules);
      } else if (!old && clean.has(text)) {
        nextClean.add(text);
      } else if (old?.text !== text) {
        if (old) {
          drop(old);
          lines.splice(lines.indexOf(old), 1);
        }
        matches = findMatches(text, rules);
        if (!matches.length) nextClean.add(text);
        const entry: Scanned = { markers: matches.length ? [term.registerMarker(y - cursorAbs)] : [], text, decos: [] };
        if (matches.length) lines.push(entry);
        const maps: { from: number[]; to: number[] }[] = [];
        for (const m of matches) {
          rows.forEach((row, i) => {
            const s = Math.max(m.start, starts[i]) - starts[i];
            const e = Math.min(m.end, starts[i + 1] ?? Infinity) - starts[i];
            if (s >= e) return;
            const map = (maps[i] ??= cellMap(row, term.cols, cell));
            if (s >= map.from.length) return;
            const x = map.from[s];
            const marker = (entry.markers[i] ??= term.registerMarker(y + i - cursorAbs));
            const deco = term.registerDecoration({
              marker,
              x,
              width: map.to[Math.min(e, map.to.length) - 1] - x,
              foregroundColor: colors[rules[m.rule].color],
            });
            if (deco) entry.decos.push(deco);
          });
        }
      }
      // Only new output on the screen notifies, not scrollback revealed by scrolling or a rule change
      if (notify && !notified && y >= buf.baseY) {
        const hit = matches.find((m) => rules[m.rule].notify);
        if (hit) {
          notified = true;
          onNotify(rules[hit.rule]);
        }
      }
      y += rows.length;
    }
    clean = nextClean;
    if (!decorate && !pending) {
      const id = setTimeout(scan, FLOOD_RETRY_MS);
      pending = () => clearTimeout(id);
    }
  }

  const subs = [
    term.onWriteParsed(() => {
      written = true;
      schedule();
    }),
    term.onLineFeed(() => fed++),
    term.onScroll(schedule),
    term.onResize(schedule),
    term.buffer.onBufferChange(() => {
      clear();
      schedule();
    }),
  ];

  return {
    setRules(next, palette) {
      rules = next;
      colors = palette;
      clear();
      schedule();
    },
    scan,
    dispose() {
      pending?.();
      pending = null;
      subs.forEach((s) => s.dispose());
      clear();
    },
  };
}
