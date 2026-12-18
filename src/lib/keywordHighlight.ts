// Keyword highlighting: user rules recolor matching text with xterm decorations; the byte stream
// (copy, session logs, recordings) is never changed.
// Plain rules are built from escaped words and run on the main thread. User regexes can backtrack
// catastrophically and a running regex cannot be interrupted, so they only run in a worker with a timeout.
import type { IBufferCell, IBufferLine, IDecoration, IMarker, ITheme, Terminal } from "@xterm/xterm";

export const HIGHLIGHT_COLORS = ["red", "yellow", "green", "cyan", "blue", "magenta"] as const;
export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number];

export interface HighlightRule {
  id: string;
  /** Plain: comma-separated words or phrases; regex: a JavaScript regular expression */
  pattern: string;
  regex: boolean;
  caseSensitive: boolean;
  /** Plain rules: a match must not touch a letter, digit or "_" on either side */
  wholeWord: boolean;
  /** Name of an ANSI color of the terminal theme */
  color: HighlightColor;
  enabled: boolean;
  /** OS notification when new output matches in a background tab */
  notify: boolean;
  /** The regex timed out in the worker: the rule stays off until the pattern changes */
  slow: boolean;
}

export const MAX_RULES = 50;
export const MAX_PATTERN_LEN = 200;
/** Only this many characters of a logical line are scanned */
export const MAX_SCAN_CHARS = 1000;
const MAX_MATCHES = 50;
/** A regex rule that takes longer than this on one batch of lines is turned off */
export const REGEX_TIMEOUT_MS = 100;
/** Scanning stops for this frame after this many ms and continues in the next one */
const FRAME_BUDGET_MS = 6;
/** While a whole screen of lines arrives per frame, the screen is checked this often instead of every frame */
const FLOOD_RETRY_MS = 150;

const rule = (id: string, pattern: string, color: HighlightColor, caseSensitive = false): HighlightRule => ({
  id,
  pattern,
  regex: false,
  caseSensitive,
  wholeWord: true,
  color,
  enabled: true,
  notify: false,
  slow: false,
});

export const DEFAULT_HIGHLIGHT_RULES: readonly HighlightRule[] = [
  rule("default-error", "error, errors, fail, failed, failure, fatal, critical, panic", "red"),
  rule("default-warn", "warn, warning, warnings, deprecated", "yellow"),
  rule("default-ok", "success, succeeded, successful, passed", "green"),
  rule("default-ok-caps", "OK", "green", true),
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
      wholeWord: o.wholeWord !== false,
      color: HIGHLIGHT_COLORS.includes(o.color as HighlightColor) ? (o.color as HighlightColor) : "red",
      enabled: o.enabled !== false,
      notify: o.notify === true,
      slow: o.slow === true,
    });
  }
  return out;
}

/** Syntax check only (compiling a regex does not run it); slowness is found by the worker */
export function patternError(pattern: string, regex: boolean): "invalid" | null {
  if (!regex) return null;
  try {
    new RegExp(pattern);
    return null;
  } catch {
    return "invalid";
  }
}

export interface CompiledRule {
  id: string;
  color: HighlightColor;
  notify: boolean;
  regex: boolean;
  /** Regex rules: source and flags for the worker */
  source: string;
  flags: string;
  /** Plain rules: the main-thread regex built from escaped words */
  re?: RegExp;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Words of a plain rule */
export const ruleWords = (pattern: string): string[] =>
  pattern
    .split(",")
    .map((w) => w.trim())
    .filter(Boolean);

/** Enabled, non-empty, valid and not slow rules in priority order */
export function compileRules(rules: readonly HighlightRule[]): CompiledRule[] {
  return rules.flatMap((r): CompiledRule[] => {
    if (!r.enabled || r.slow || !r.pattern || patternError(r.pattern, r.regex)) return [];
    const base = { id: r.id, color: r.color, notify: r.notify, regex: r.regex };
    if (r.regex) return [{ ...base, source: r.pattern, flags: r.caseSensitive ? "g" : "gi" }];
    const words = ruleWords(r.pattern);
    if (!words.length) return [];
    // Longest first, so "errors" wins over "error"; literal alternatives cannot backtrack badly
    const alts = words.sort((a, b) => b.length - a.length).map(escapeRe).join("|");
    const source = r.wholeWord ? `(?<![\\p{L}\\p{N}_])(?:${alts})(?![\\p{L}\\p{N}_])` : alts;
    const flags = r.caseSensitive ? "gu" : "giu";
    return [{ ...base, source, flags, re: new RegExp(source, flags) }];
  });
}

/** A match of one rule; rule is the index in the compiled list */
export interface Match {
  start: number;
  end: number;
  rule: number;
}

function plainMatches(text: string, rules: readonly CompiledRule[]): Match[] {
  const s = text.slice(0, MAX_SCAN_CHARS);
  const out: Match[] = [];
  rules.forEach(({ re }, rule) => {
    if (!re) return;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    for (let n = 0; n < MAX_MATCHES && (m = re.exec(s)); n++) {
      if (m[0]) out.push({ start: m.index, end: m.index + m[0].length, rule });
      else re.lastIndex++;
    }
  });
  return out;
}

/** Non-overlapping matches sorted by start; where matches overlap, the earlier rule wins */
export function resolveMatches(raw: Match[]): Match[] {
  const out: Match[] = [];
  for (const m of [...raw].sort((a, b) => a.rule - b.rule || a.start - b.start)) {
    if (out.length >= MAX_MATCHES) break;
    if (!out.some((o) => m.start < o.end && o.start < m.end)) out.push(m);
  }
  return out.sort((a, b) => a.start - b.start);
}

// ---- Regex worker ----

/** Minimal worker surface: a browser Worker, or Node's worker_threads in tests */
export interface WorkerLike {
  postMessage(msg: unknown): void;
  terminate(): void;
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror?: ((e: unknown) => void) | null;
}

let makeWorker = (): WorkerLike =>
  new Worker(new URL("./regexWorker.ts", import.meta.url), { type: "module" }) as unknown as WorkerLike;

interface Job {
  source: string;
  flags: string;
  texts: string[];
  resolve: (r: [number, number][][] | null) => void;
  isStale?: () => boolean;
}
let worker: WorkerLike | null = null;
let ready = false;
let busy: Job | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let timeoutMs = REGEX_TIMEOUT_MS;
const queue: Job[] = [];

function startWorker(): void {
  const w = makeWorker();
  worker = w;
  ready = false;
  w.onmessage = (e) => {
    if (w !== worker) return;
    if (e.data === "ready") {
      ready = true;
      pump();
    } else if (busy) finish(e.data as [number, number][][]);
  };
  w.onerror = () => {
    if (w !== worker) return;
    clearTimeout(timer);
    w.terminate();
    worker = null;
    ready = false;
    const cur = busy;
    busy = null;
    cur?.resolve(cur.texts.map(() => []));
    for (const job of queue.splice(0)) job.resolve(job.texts.map(() => []));
  };
}

function finish(r: [number, number][][] | null): void {
  clearTimeout(timer);
  const job = busy;
  busy = null;
  job?.resolve(r);
  pump();
}

// One job at a time: the timeout measures exactly one rule on one batch (not worker start-up or queueing)
function pump(): void {
  if (busy || !queue.length) return;
  while (queue.length && queue[0].isStale?.()) {
    const stale = queue.shift()!;
    stale.resolve(stale.texts.map(() => []));
  }
  if (!queue.length) return;
  if (!worker) {
    try {
      startWorker();
    } catch {
      // No worker (unsupported environment): regex rules just don't match
      for (const job of queue.splice(0)) job.resolve(job.texts.map(() => []));
      return;
    }
  }
  if (!ready) return;
  const job = (busy = queue.shift()!);
  worker!.postMessage({ source: job.source, flags: job.flags, texts: job.texts, cap: MAX_SCAN_CHARS, max: MAX_MATCHES });
  timer = setTimeout(() => {
    worker?.terminate();
    worker = null;
    // Queued batches of the same rule would time out too
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].source === job.source && queue[i].flags === job.flags) queue.splice(i, 1)[0].resolve(null);
    }
    finish(null);
  }, timeoutMs);
}

/** Runs a regex over texts in the shared worker; null if it timed out */
export function runRegex(
  source: string,
  flags: string,
  texts: string[],
  isStale?: () => boolean,
): Promise<[number, number][][] | null> {
  return new Promise((resolve) => {
    queue.push({ source, flags, texts, resolve, isStale });
    pump();
  });
}

/** Tests: run the worker body elsewhere (e.g. a Node worker thread), with a budget a loaded machine cannot exceed */
export function setRegexWorker(factory: () => WorkerLike, budgetMs = REGEX_TIMEOUT_MS): void {
  worker?.terminate();
  worker = null;
  makeWorker = factory;
  timeoutMs = budgetMs;
}

// Inputs that make common catastrophic patterns blow up: (a|a)*b, (a+)+$, (.*?,){11}P, \w*\w*\w*!
const HOSTILE = [
  "a".repeat(MAX_SCAN_CHARS),
  "a".repeat(MAX_SCAN_CHARS - 1) + "!",
  ",".repeat(MAX_SCAN_CHARS),
  "a ".repeat(MAX_SCAN_CHARS / 2),
  "0".repeat(MAX_SCAN_CHARS - 1) + "x",
];

/** true if the regex times out on hostile input (checked when the pattern is saved) */
export async function regexTooSlow(pattern: string, caseSensitive: boolean): Promise<boolean> {
  return (await runRegex(pattern, caseSensitive ? "g" : "gi", HOSTILE)) === null;
}

/** Matches of the regex rules per text, from the worker; onSlow gets the id of a rule that timed out */
export async function regexMatches(
  texts: string[],
  rules: readonly CompiledRule[],
  onSlow: (id: string) => void,
  isStale?: () => boolean,
): Promise<Match[][]> {
  const out = texts.map((): Match[] => []);
  await Promise.all(
    rules.map(async (r, rule) => {
      if (!r.regex) return;
      const res = await runRegex(r.source, r.flags, texts, isStale);
      if (!res) return onSlow(r.id);
      res.forEach((spans, i) => {
        for (const [start, end] of spans) out[i].push({ start, end, rule });
      });
    }),
  );
  return out;
}

/** All matches of one text (plain on the main thread, regex in the worker) */
export async function matchText(text: string, rules: readonly CompiledRule[], onSlow: (id: string) => void): Promise<Match[]> {
  const [regex] = await regexMatches([text], rules, onSlow);
  return resolveMatches([...plainMatches(text, rules), ...regex]);
}

// ---- Colors ----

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

// ---- xterm decorator ----

/** One decorated logical line (a row and the rows wrapped after it); markers[i] belongs to row i */
interface Scanned {
  markers: IMarker[];
  text: string;
  decos: IDecoration[];
}

interface Logical {
  rows: IBufferLine[];
  /** Offset of each row in text */
  starts: number[];
  text: string;
}

/** The logical line starting at row y, up to MAX_SCAN_CHARS; null past the end of the buffer */
function readLine(buf: Terminal["buffer"]["active"], y: number): Logical | null {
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
  return rows.length ? { rows, starts, text: text.trimEnd() } : null;
}

/**
 * Maps each UTF-16 unit of translateToString(false) to the cells it covers (wide chars take 2 cells).
 * own: the program colored the cell itself (colors or inverse): it is left as the program drew it.
 */
function cellMap(line: IBufferLine, cols: number, cell: IBufferCell): { from: number[]; to: number[]; own: boolean[] } {
  const from: number[] = [];
  const to: number[] = [];
  const own: boolean[] = [];
  for (let x = 0; x < cols; x++) {
    line.getCell(x, cell);
    const w = cell.getWidth();
    if (w === 0) continue; // right half of a wide char
    const colored = !cell.isFgDefault() || !cell.isBgDefault() || !!cell.isInverse();
    const n = cell.getChars().length || 1; // an empty cell is one space in translateToString
    for (let i = 0; i < n; i++) {
      from.push(x);
      to.push(x + w);
      own.push(colored);
    }
  }
  return { from, to, own };
}

export interface HighlightEvents {
  /** A notify rule matched new output; text is the matched text */
  onNotify(rule: CompiledRule, text: string): void;
  /** A regex rule timed out in the worker */
  onSlow(id: string): void;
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
 * Notifications check new output on the screen (also while the view is scrolled up).
 * shortcut: lines that scroll past between two scans are not checked during a flood;
 * scanning every written line would be needed for that.
 */
export function highlightTerminal(term: Terminal, events: HighlightEvents): Highlighter {
  let rules: CompiledRule[] = [];
  let colors = FALLBACK;
  let hasRegex = false;
  let lines: Scanned[] = [];
  // Visible lines without matches are remembered by text, not with a marker: every marker costs a callback
  // per line xterm trims from a full scrollback, which adds up during a flood
  let clean = new Set<string>();
  /** Regex matches by text (from the worker) and texts waiting for them */
  const regexCache = new Map<string, Match[]>();
  const requested = new Set<string>();
  /** Texts waiting for regex matches that were new output when requested */
  const notifyWait = new Set<string>();
  /** Screen lines already checked for notifications while the view is not decorating the screen */
  let seen: Set<string> | null = null;
  /** The next complete scan only records what is there: old content must not notify */
  let quiet = true;
  let gen = 0;
  let pending: (() => void) | null = null;
  /** Output was written since the last scan */
  let written = false;
  /** Line feeds since the last scan */
  let fed = 0;

  const drop = (l: Scanned) => {
    for (const d of l.decos) d.dispose();
    for (const m of l.markers) m?.dispose();
  };
  const dropAll = () => {
    lines.forEach(drop);
    lines = [];
    clean = new Set();
  };
  const reset = () => {
    dropAll();
    gen++;
    regexCache.clear();
    requested.clear();
    notifyWait.clear();
    seen = null;
    quiet = true;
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

  /** Matches of a text, or null while the worker has not answered (the text is then requested) */
  function matchesOf(text: string, need: Set<string>): Match[] | null {
    const raw = plainMatches(text, rules);
    if (hasRegex) {
      const regex = regexCache.get(text);
      if (!regex) {
        need.add(text);
        return null;
      }
      raw.push(...regex);
    }
    return resolveMatches(raw);
  }

  let notified = false;
  function maybeNotify(text: string, matches: Match[]): void {
    if (notified) return;
    const hit = matches.find((m) => rules[m.rule].notify);
    if (!hit) return;
    notified = true;
    events.onNotify(rules[hit.rule], text.slice(hit.start, hit.end));
  }

  function request(need: Set<string>): void {
    const texts = [...need].filter((t) => !requested.has(t));
    if (!texts.length) return;
    texts.forEach((t) => requested.add(t));
    const g = gen;
    void regexMatches(texts, rules, events.onSlow, () => g !== gen).then((res) => {
      if (g !== gen) return;
      if (regexCache.size > 4000) regexCache.clear();
      notified = false;
      texts.forEach((t, i) => {
        regexCache.set(t, res[i]);
        requested.delete(t);
        if (notifyWait.delete(t)) maybeNotify(t, resolveMatches([...plainMatches(t, rules), ...res[i]]));
      });
      schedule();
    });
  }

  /** Notification check of the screen rows while the viewport does not decorate them */
  function checkScreen(buf: Terminal["buffer"]["active"], need: Set<string>, record: boolean): void {
    const next = new Set<string>();
    for (let y = buf.baseY; y < buf.baseY + term.rows; ) {
      const l = readLine(buf, y);
      if (!l) break;
      next.add(l.text);
      if (!record && !seen?.has(l.text)) {
        const matches = matchesOf(l.text, need);
        if (matches) maybeNotify(l.text, matches);
        else notifyWait.add(l.text);
      }
      y += l.rows.length;
    }
    seen = next;
  }

  function scan(): void {
    pending?.();
    pending = null;
    const notify = written && rules.some((r) => r.notify);
    written = false;
    const flood = fed >= term.rows;
    fed = 0;
    notified = false;
    const buf = term.buffer.active;
    if (buf.type !== "normal" || !rules.length) return dropAll();
    const need = new Set<string>();
    const atBottom = buf.viewportY === buf.baseY;
    const decorate = !(flood && atBottom);
    if (!decorate) dropAll();
    // Not decorating the screen (flood or scrolled up): check it for notifications only. A flood is all new
    // output; when scrolled up, the first check only records the screen.
    if (!decorate || !atBottom) {
      if (notify || seen === null) checkScreen(buf, need, quiet || (seen === null && !flood));
    } else seen = null;

    let complete = true;
    if (decorate) {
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
      while (y <= bottom) {
        if (performance.now() - t0 > FRAME_BUDGET_MS) {
          written ||= notify && !notified; // rows after the cut still notify in the next frame
          complete = false;
          schedule();
          break;
        }
        const l = readLine(buf, y);
        if (!l) break;
        const { rows, starts, text } = l;
        const old = known.get(y);
        if (!old && clean.has(text)) {
          nextClean.add(text);
        } else if (old?.text !== text) {
          if (old) {
            drop(old);
            lines.splice(lines.indexOf(old), 1);
          }
          const matches = matchesOf(text, need);
          // Only new output on the screen notifies, not scrollback revealed by scrolling or a rule change
          const fresh = notify && !quiet && atBottom && y >= buf.baseY;
          if (!matches) {
            if (fresh) notifyWait.add(text);
          } else if (!matches.length) {
            nextClean.add(text);
          } else {
            if (fresh) maybeNotify(text, matches);
            const entry: Scanned = { markers: [term.registerMarker(y - cursorAbs)], text, decos: [] };
            lines.push(entry);
            const maps: ReturnType<typeof cellMap>[] = [];
            for (const m of matches) {
              rows.forEach((row, i) => {
                const s = Math.max(m.start, starts[i]) - starts[i];
                const e = Math.min(m.end, starts[i + 1] ?? Infinity) - starts[i];
                const map = (maps[i] ??= cellMap(row, term.cols, cell));
                // One decoration per run of cells the program left in default colors
                for (let a = s; a < Math.min(e, map.from.length); ) {
                  if (map.own[a]) {
                    a++;
                    continue;
                  }
                  let b = a;
                  while (b + 1 < Math.min(e, map.from.length) && !map.own[b + 1]) b++;
                  const marker = (entry.markers[i] ??= term.registerMarker(y + i - cursorAbs));
                  const deco = term.registerDecoration({
                    marker,
                    x: map.from[a],
                    width: map.to[b] - map.from[a],
                    foregroundColor: colors[rules[m.rule].color],
                  });
                  if (deco) entry.decos.push(deco);
                  a = b + 1;
                }
              });
            }
          }
        }
        y += rows.length;
      }
      clean = nextClean;
    }
    if (complete) quiet = false;
    if (need.size) request(need);
    if (!decorate && !pending) {
      const id = setTimeout(scan, FLOOD_RETRY_MS);
      pending = () => clearTimeout(id);
    }
  }

  const redo = () => {
    reset();
    schedule();
  };
  const subs = [
    term.onWriteParsed(() => {
      written = true;
      schedule();
    }),
    term.onLineFeed(() => fed++),
    term.onScroll(schedule),
    // Reflow moves text to other rows and columns without changing it
    term.onResize(redo),
    term.buffer.onBufferChange(redo),
  ];

  return {
    setRules(next, palette) {
      rules = next;
      colors = palette;
      hasRegex = next.some((r) => r.regex);
      redo();
    },
    scan,
    dispose() {
      pending?.();
      pending = null;
      subs.forEach((s) => s.dispose());
      reset();
    },
  };
}
