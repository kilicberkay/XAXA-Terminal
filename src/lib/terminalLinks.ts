/**
 * Universal terminal link & path detection engine.
 * Handles:
 * - http(s):// URLs (including URLs wrapped across TUI box-drawing borders like `│ ... │` over 2+ lines)
 * - file:// URIs (including OSC 8 hyperlinks and Windows `file:///C:/...` paths)
 * - POSIX absolute/home/relative paths (`/abs`, `~/dir`, `./rel`, `src/foo.ts:42:10`, `file.rs#L10`, `src/foo.ts(12,4)`)
 * - Windows drive paths (`C:\Users\...`, `D:/proj/...`, quoted `"C:\Program Files\..."`)
 */

export type TerminalLinkKind = "web" | "file-uri" | "local-path" | "remote-path";

export interface LinkCellSpan {
  /** 1-based buffer row index (matching xterm ILinkProvider) */
  y: number;
  /** 1-based inclusive start column */
  startX: number;
  /** 1-based inclusive end column */
  endX: number;
}

export interface TerminalLinkMatch {
  kind: TerminalLinkKind;
  /** Text as shown in the terminal (stitched across wrapped lines) */
  raw: string;
  /** Normalized URL or filesystem path (without trailing :line:col) */
  target: string;
  /** Optional host from `file://host/path` (empty string for local `file:///path`) */
  fileHost?: string;
  line?: number;
  col?: number;
  /** True when the candidate needs `fsStatPaths` verification (every local path) */
  needsStat?: boolean;
  /** Character cell spans across one or more buffer rows */
  spans: LinkCellSpan[];
}

export interface BufferCellLike {
  getWidth?(): number;
  getChars?(): string;
}

export interface BufferLineLike {
  isWrapped: boolean;
  translateToString(trimRight?: boolean): string;
  getCell?(x: number): BufferCellLike | undefined;
}

export interface BufferLike {
  length: number;
  getLine(y: number): BufferLineLike | undefined;
}

/** Box-drawing and border characters commonly used by TUI coding agents (OpenCode, Claude Code, Pi, OMP, etc.) */
const BOX_BORDER_CHARS = new Set([
  "│", "┃", "║", "┆", "┇", "┊", "┋", "╎", "╏", "▕", "▏",
  "╭", "╮", "╰", "╯", "┌", "┐", "└", "┘", "├", "┤", "┬", "┴", "┼",
  "╔", "╗", "╚", "╝", "╠", "╣", "╦", "╩", "╬", "─", "━", "═",
]);

interface SliceColMap {
  starts: Uint16Array;
  ends: Uint16Array;
}

interface LogicalSlice {
  /** 0-based buffer row */
  row0: number;
  /** 0-based UTF-16 offset of `text` within `rawLine` */
  rawStart: number;
  /** Slice text included in `LogicalLine.text` */
  text: string;
  /** Start UTF-16 offset of this slice in `LogicalLine.text` */
  offset: number;
  /** UTF-16 length of `text` */
  len: number;
  /** Full translated row text used for accurate cell-column mapping */
  rawLine: string;
  /** Backing xterm buffer line (for optional `getCell()` wide-char width lookup) */
  line: BufferLineLike;
  /** Lazily cached true when every char in `rawLine` is 1 UTF-16 unit = 1 terminal cell (ASCII or BMP box-drawing) */
  singleWidth?: boolean;
  /** Lazily computed UTF-16 index → 1-based terminal cell columns (only for wide/combining/surrogate rows with matches) */
  colMap?: SliceColMap;
}

export interface LogicalLine {
  text: string;
  slices: LogicalSlice[];
  /** 0-based topmost row included in this logical line */
  topRow0: number;
  /** 0-based bottommost row included in this logical line */
  bottomRow0: number;
  /** The real line goes on above / below what was joined: a link reaching that edge is incomplete */
  cutTop?: boolean;
  cutBottom?: boolean;
}

/** Maximum logical line length scanned for links to avoid stalls on pathological unwrapped mega-lines */
const MAX_SCAN_CHARS = 4096;

/**
 * Extracts the inner content of a terminal row, stripping outer TUI box-drawing borders (`│ ... │`)
 * when present so wrapped URLs inside TUI panels can be stitched cleanly.
 */
function innerSlice(rawLine: string): { rawStart: number; text: string; hasBox: boolean } {
  const trimmedRight = rawLine.replace(/\s+$/, "");
  if (!trimmedRight) return { rawStart: 0, text: "", hasBox: false };

  let start = 0;
  let end = trimmedRight.length;
  let hasBox = false;

  // Strip leading whitespace + single box border + single padding space (e.g. `  │ https://...`)
  let i = 0;
  while (i < end && trimmedRight[i] === " ") i++;
  if (i < end && BOX_BORDER_CHARS.has(trimmedRight[i])) {
    hasBox = true;
    i++;
    while (i < end && trimmedRight[i] === " ") i++;
    start = i;
  }

  // Strip trailing box border + preceding padding spaces (e.g. `...foo  │`)
  let j = end - 1;
  if (j >= start && BOX_BORDER_CHARS.has(trimmedRight[j])) {
    hasBox = true;
    j--;
    while (j >= start && trimmedRight[j] === " ") j--;
    end = j + 1;
  }

  return { rawStart: start, text: trimmedRight.slice(start, end), hasBox };
}

const TUI_URL_TAIL_RE = /^(?:https?|file):\/\/\S+$/i;
const TUI_PATH_TAIL_RE = /^(?:\/|~\/|\.\.?\/|[A-Za-z]:[\\/])\S+$/;
const TUI_PATH_HEAD_RE = /^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%\\-]+$/;
const TUI_URL_HEAD_RE = /^[^\s<>"'`\u0000-\u001f│┃║]+$/;
const TUI_LIST_MARKER_RE = /^[-*•>|#](?:\s|$)/;

/** True when `next` plausibly continues a broken URL or path from `prev` inside a TUI panel */
function shouldStitchTui(prev: string, next: string): boolean {
  if (!prev || !next) return false;
  // Never join across sentence terminators or whitespace-ended lines
  if (/[\s;]$/.test(prev) || /^\s/.test(next)) return false;
  if (TUI_LIST_MARKER_RE.test(next)) return false;
  const tail = prev.slice(Math.max(0, prev.lastIndexOf(" ") + 1));
  const spaceIdx = next.indexOf(" ");
  const head = spaceIdx < 0 ? next : next.slice(0, spaceIdx);
  if (!head) return false;
  if (TUI_URL_TAIL_RE.test(tail) && TUI_URL_HEAD_RE.test(head)) return true;
  if (TUI_PATH_TAIL_RE.test(tail) && TUI_PATH_HEAD_RE.test(head)) return true;
  return false;
}

/** True when `prev` is an unbroken single-token middle line inside a TUI box that could bridge an earlier URL/path to `next` */
function isMiddleTuiContinuation(prev: string, next: string): boolean {
  if (!prev || !next) return false;
  if (/[\s;]/.test(prev) || /^\s/.test(next)) return false;
  if (TUI_LIST_MARKER_RE.test(prev) || TUI_LIST_MARKER_RE.test(next)) return false;
  const spaceIdx = next.indexOf(" ");
  const head = spaceIdx < 0 ? next : next.slice(0, spaceIdx);
  return !!head && TUI_URL_HEAD_RE.test(prev) && TUI_URL_HEAD_RE.test(head);
}

/**
 * Builds a stitched logical line covering `centerRow0` (0-based), joining xterm soft-wrapped rows (up to
 * MAX_SCAN_CHARS in total) AND TUI box-wrapped URL/path continuations (up to 4 lines in each direction).
 */
export function buildLogicalLine(buffer: BufferLike, centerRow0: number): LogicalLine {
  const maxTuiRows = 4;
  const center = buffer.getLine(centerRow0);
  if (!center) return { text: "", slices: [], topRow0: centerRow0, bottomRow0: centerRow0 };

  const nextAfterCenter = centerRow0 + 1 < buffer.length ? buffer.getLine(centerRow0 + 1) : undefined;
  const centerFollowedByWrap = !!nextAfterCenter?.isWrapped;
  const centerRawTrimmed = center.translateToString(true);
  const centerInner = innerSlice(centerRawTrimmed);
  /** Characters the soft-wrapped rows on each side may add */
  const sideBudget = (MAX_SCAN_CHARS - center.translateToString(false).length) / 2;

  // Walk upward while soft-wrapped or TUI-box-stitched (supporting 3+ line TUI box wraps via bounded peek)
  let top = centerRow0;
  const upSlices: Array<{ row0: number; rawStart: number; text: string; rawLine: string; line: BufferLineLike }> = [];
  const pendingMiddle: Array<{ row0: number; rawStart: number; text: string; rawLine: string; line: BufferLineLike }> = [];
  let curLine = center;
  let curInner = centerInner;
  let pendingSuffix = centerInner.text;
  let tuiRows = 0;
  let wrappedChars = 0;
  let cutTop = false;

  while (top > 0) {
    const prevLine = buffer.getLine(top - 1);
    if (!prevLine) break;
    if (curLine.isWrapped && pendingMiddle.length === 0) {
      // Soft-wrapped predecessor must keep trailing spaces so words don't merge across the wrap boundary
      const prevRawFull = prevLine.translateToString(false);
      wrappedChars += prevRawFull.length;
      if (wrappedChars > sideBudget) {
        cutTop = true;
        break;
      }
      upSlices.push({ row0: top - 1, rawStart: 0, text: prevRawFull, rawLine: prevRawFull, line: prevLine });
      top--;
      curLine = prevLine;
      curInner = innerSlice(prevRawFull);
      pendingSuffix = curInner.text;
    } else {
      if (tuiRows++ >= maxTuiRows) break;
      const prevRaw = prevLine.translateToString(true);
      const prevInner = innerSlice(prevRaw);
      if (!(curInner.hasBox && prevInner.hasBox)) break;
      if (shouldStitchTui(prevInner.text, pendingSuffix)) {
        for (const mid of pendingMiddle) upSlices.push(mid);
        pendingMiddle.length = 0;
        upSlices.push({
          row0: top - 1,
          rawStart: prevInner.rawStart,
          text: prevInner.text,
          rawLine: prevRaw,
          line: prevLine,
        });
        top--;
        curLine = prevLine;
        curInner = prevInner;
        pendingSuffix = prevInner.text;
      } else if (isMiddleTuiContinuation(prevInner.text, pendingSuffix)) {
        pendingMiddle.push({
          row0: top - 1,
          rawStart: prevInner.rawStart,
          text: prevInner.text,
          rawLine: prevRaw,
          line: prevLine,
        });
        top--;
        curLine = prevLine;
        curInner = prevInner;
        pendingSuffix = prevInner.text + pendingSuffix;
      } else {
        break;
      }
    }
  }
  upSlices.reverse();

  const rawSlices: Array<{ row0: number; rawStart: number; text: string; rawLine: string; line: BufferLineLike }> = [
    ...upSlices,
  ];

  // Center row: preserve trailing spaces when followed by a soft-wrapped line; keep full row when wrapped
  if (centerFollowedByWrap) {
    const centerFull = center.translateToString(false);
    rawSlices.push({ row0: centerRow0, rawStart: 0, text: centerFull, rawLine: centerFull, line: center });
  } else if (center.isWrapped) {
    rawSlices.push({ row0: centerRow0, rawStart: 0, text: centerRawTrimmed, rawLine: centerRawTrimmed, line: center });
  } else {
    rawSlices.push({
      row0: centerRow0,
      rawStart: centerInner.rawStart,
      text: centerInner.text,
      rawLine: centerRawTrimmed,
      line: center,
    });
  }

  // Track accumulated stitched text so 3+ line TUI box continuations see the active URL/path prefix
  let accText = rawSlices.map((s) => s.text).join("");

  // Walk downward while soft-wrapped or TUI-box-stitched
  let bottom = centerRow0;
  let lastInner = centerInner;
  tuiRows = 0;
  wrappedChars = 0;
  let cutBottom = false;
  while (bottom + 1 < buffer.length) {
    const nextLine = buffer.getLine(bottom + 1);
    if (!nextLine) break;
    if (nextLine.isWrapped) {
      const afterNext = bottom + 2 < buffer.length ? buffer.getLine(bottom + 2) : undefined;
      const nextRaw = nextLine.translateToString(!afterNext?.isWrapped);
      wrappedChars += nextRaw.length;
      if (wrappedChars > sideBudget) {
        cutBottom = true;
        break;
      }
      rawSlices.push({ row0: bottom + 1, rawStart: 0, text: nextRaw, rawLine: nextRaw, line: nextLine });
      accText += nextRaw;
      bottom++;
      lastInner = innerSlice(nextRaw);
    } else {
      const nextRaw = nextLine.translateToString(true);
      const nextInner = innerSlice(nextRaw);
      if (lastInner.hasBox && nextInner.hasBox && shouldStitchTui(accText, nextInner.text)) {
        if (tuiRows++ >= maxTuiRows) {
          cutBottom = true;
          break;
        }
        rawSlices.push({
          row0: bottom + 1,
          rawStart: nextInner.rawStart,
          text: nextInner.text,
          rawLine: nextRaw,
          line: nextLine,
        });
        accText += nextInner.text;
        bottom++;
        lastInner = nextInner;
      } else {
        break;
      }
    }
  }

  const slices: LogicalSlice[] = [];
  let offset = 0;
  for (const s of rawSlices) {
    const len = s.text.length;
    slices.push({
      row0: s.row0,
      rawStart: s.rawStart,
      text: s.text,
      offset,
      len,
      rawLine: s.rawLine,
      line: s.line,
    });
    offset += len;
  }

  const topRow0 = slices.length ? slices[0].row0 : centerRow0;
  const bottomRow0 = slices.length ? slices[slices.length - 1].row0 : centerRow0;
  return { text: accText, slices, topRow0, bottomRow0, cutTop, cutBottom };
}

/** True when every UTF-16 code unit maps 1:1 to a 1-cell terminal column (ASCII + BMP box-drawing U+2500..U+257F) */
function isSingleWidth1to1(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const cc = s.charCodeAt(i);
    if (cc >= 0x80 && (cc < 0x2500 || cc > 0x257f)) return false;
  }
  return true;
}

/** Minimal East Asian Wide / Fullwidth / Emoji width classifier for environments without `line.getCell()` */
function fallbackCodePointWidth(cp: number): 0 | 1 | 2 {
  if (
    cp === 0 ||
    cp === 0x200d ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faf8) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function getSliceColMap(slice: LogicalSlice): SliceColMap {
  if (slice.colMap) return slice.colMap;
  const raw = slice.rawLine;
  const n = raw.length;
  const starts = new Uint16Array(n);
  const ends = new Uint16Array(n);

  let u = 0;
  let col0 = 0;

  if (typeof slice.line.getCell === "function") {
    while (u < n) {
      const cell = slice.line.getCell(col0);
      if (!cell) break;
      const w = cell.getWidth?.() ?? 1;
      if (w === 0) {
        col0++;
        continue;
      }
      const chars = cell.getChars?.() ?? "";
      const charLen = chars.length > 0 ? chars.length : 1;
      const cStart = col0 + 1;
      const cEnd = col0 + w;
      for (let k = 0; k < charLen && u < n; k++, u++) {
        starts[u] = cStart;
        ends[u] = cEnd;
      }
      col0 += w;
    }
  }

  let col1 = col0 + 1;
  let prevStart = Math.max(1, col0);
  let prevEnd = Math.max(1, col0);
  while (u < n) {
    const cp = raw.codePointAt(u)!;
    const step = cp > 0xffff ? 2 : 1;
    const w = fallbackCodePointWidth(cp);
    if (w === 0) {
      for (let k = 0; k < step && u < n; k++, u++) {
        starts[u] = prevStart;
        ends[u] = prevEnd;
      }
    } else {
      const cStart = col1;
      const cEnd = col1 + w - 1;
      for (let k = 0; k < step && u < n; k++, u++) {
        starts[u] = cStart;
        ends[u] = cEnd;
      }
      prevStart = cStart;
      prevEnd = cEnd;
      col1 += w;
    }
  }

  const map = { starts, ends };
  slice.colMap = map;
  return map;
}

/** Converts a [start, end) UTF-16 range in a LogicalLine into per-row 1-based terminal cell spans */
function rangeToSpans(slices: readonly LogicalSlice[], start: number, end: number): LinkCellSpan[] {
  const spans: LinkCellSpan[] = [];
  for (let i = 0; i < slices.length; i++) {
    const s = slices[i];
    const sliceEnd = s.offset + s.len;
    if (sliceEnd <= start) continue;
    if (s.offset >= end) break;
    const localStart = Math.max(start, s.offset) - s.offset;
    const localEnd = Math.min(end, sliceEnd) - s.offset;
    if (localEnd <= localStart) continue;

    const rawStartIdx = s.rawStart + localStart;
    const rawLastIdx = s.rawStart + localEnd - 1;
    let startX: number;
    let endX: number;
    if (s.singleWidth === undefined) {
      s.singleWidth = isSingleWidth1to1(s.rawLine);
    }
    if (s.singleWidth) {
      startX = rawStartIdx + 1;
      endX = rawLastIdx + 1;
    } else {
      const colMap = getSliceColMap(s);
      startX = colMap.starts[rawStartIdx] ?? rawStartIdx + 1;
      endX = colMap.ends[rawLastIdx] ?? rawLastIdx + 1;
    }
    spans.push({ y: s.row0 + 1, startX, endX });
  }
  return spans;
}

/** Trims unbalanced trailing punctuation from URLs in O(n) (keeps balanced parens like Wikipedia URLs) */
export function trimUrlPunctuation(raw: string): string {
  let end = raw.length;
  let counted = false;
  let openParen = 0;
  let closeParen = 0;
  let openBrack = 0;
  let closeBrack = 0;
  let openBrace = 0;
  let closeBrace = 0;

  const ensureCounts = () => {
    if (counted) return;
    counted = true;
    for (let i = 0; i < end; i++) {
      const ch = raw[i];
      if (ch === "(") openParen++;
      else if (ch === ")") closeParen++;
      else if (ch === "[") openBrack++;
      else if (ch === "]") closeBrack++;
      else if (ch === "{") openBrace++;
      else if (ch === "}") closeBrace++;
    }
  };

  while (end > 0) {
    const last = raw[end - 1];
    if (".,;:!?\"'<>`*".includes(last)) {
      end--;
      continue;
    }
    if (last === ")") {
      ensureCounts();
      if (closeParen > openParen) {
        closeParen--;
        end--;
        continue;
      }
    } else if (last === "]") {
      ensureCounts();
      if (closeBrack > openBrack) {
        closeBrack--;
        end--;
        continue;
      }
    } else if (last === "}") {
      ensureCounts();
      if (closeBrace > openBrace) {
        closeBrace--;
        end--;
        continue;
      }
    }
    break;
  }
  return end === raw.length ? raw : raw.slice(0, end);
}

/** Drops the closing `_` / `~~` of a Markdown-emphasized URL; without the opening one they belong to the URL */
function trimEmphasis(url: string, before: string): string {
  const opening = /[*_~]+$/.exec(before)?.[0].replaceAll("*", "") ?? "";
  let out = url;
  for (const ch of opening) if (out.endsWith(ch)) out = trimUrlPunctuation(out.slice(0, -1));
  return out;
}

/** Parses `file://[host]/path[#L10 | :10:5]` into normalized filesystem path + optional host & line/col */
export function parseFileUri(uri: string): { host: string; path: string; line?: number; col?: number } | null {
  const m = /^file:\/\/([^/]*)\/(.+)$/i.exec(uri.trim());
  if (!m) return null;
  const host = m[1].toLowerCase();
  let rest = "/" + m[2];
  let line: number | undefined;
  let col: number | undefined;

  const hashLine = /#L(\d+)(?::(\d+))?(?:-L?\d+)?$/i.exec(rest);
  if (hashLine) {
    line = Number(hashLine[1]);
    if (hashLine[2]) col = Number(hashLine[2]);
    rest = rest.slice(0, hashLine.index);
  } else {
    rest = rest.replace(/[#?].*$/, "");
  }

  try {
    rest = decodeURIComponent(rest);
  } catch {
    return null;
  }

  // Strip optional `:line(:col)` suffix on decoded path
  const loc = /:(\d+)(?::(\d+))?$/.exec(rest);
  if (loc && line === undefined) {
    line = Number(loc[1]);
    if (loc[2]) col = Number(loc[2]);
    rest = rest.slice(0, loc.index);
  }

  // Normalize Windows `file:///C:/Users/...` → `C:/Users/...`
  if (/^\/[A-Za-z]:[\\/]/.test(rest)) {
    rest = rest.slice(1);
  }
  if (!rest || /[\x00-\x1f]/.test(rest)) return null;
  return { host, path: rest, ...(line !== undefined ? { line } : {}), ...(col !== undefined ? { col } : {}) };
}

/** Splits optional `:line`, `:line:col`, `(line,col)`, or `#Lline` suffix off a filesystem path */
export function splitPathLocation(raw: string): { path: string; line?: number; col?: number } {
  const hash = /#L(\d+)(?::(\d+))?(?:-L?\d+)?$/i.exec(raw);
  if (hash) {
    return {
      path: raw.slice(0, hash.index),
      line: Number(hash[1]),
      ...(hash[2] ? { col: Number(hash[2]) } : {}),
    };
  }
  const paren = /\((\d+)(?:,(\d+))?\)$/.exec(raw);
  if (paren) {
    return {
      path: raw.slice(0, paren.index),
      line: Number(paren[1]),
      ...(paren[2] ? { col: Number(paren[2]) } : {}),
    };
  }
  const colon = /:(\d+)(?::(\d+))?$/.exec(raw);
  if (colon && colon.index > 2) {
    return {
      path: raw.slice(0, colon.index),
      line: Number(colon[1]),
      ...(colon[2] ? { col: Number(colon[2]) } : {}),
    };
  }
  return { path: raw };
}

/** Cuts the matched text off grep-style output (`/a.ts:42:const x`, `/a.ts:42:7:const x`) */
function cutGrepText(raw: string): string {
  return /^(?:[A-Za-z]:)?[^:]+:\d+(?::\d+)?(?=:(?!\d+$))/.exec(raw)?.[0] ?? raw;
}

const MIME_PREFIXES = new Set([
  "application", "text", "image", "audio", "video", "font", "multipart", "message", "model",
]);

/** Filters obvious non-paths like dates (`12/25`), fractions (`1/2`), or MIME types (`application/json`) */
export function isLikelyPathCandidate(rawPath: string): boolean {
  if (!rawPath || rawPath.length < 2 || rawPath.length > 512) return false;
  if (/^\d+\/\d+(?:\/\d+)?$/.test(rawPath)) return false;
  if (/^\/+$/.test(rawPath)) return false;
  if (/^\/\/+/.test(rawPath) || /^\\\\/.test(rawPath)) return false; // reject UNC / protocol-relative
  const firstSeg = rawPath.split("/")[0].toLowerCase();
  if (MIME_PREFIXES.has(firstSeg) && !rawPath.includes(".") && rawPath.split("/").length === 2) {
    return false;
  }
  return true;
}

// CJK punctuation ends a URL: it is the surrounding sentence, a real one is percent-encoded
const WEB_URL_RE = /https?:\/\/[^\s<>"'`\\|^\u0000-\u001f│┃║。、，；：！？（）「」『』【】《》]+/gi;
// Bare localhost URLs without scheme (`localhost:5173`, `127.0.0.1:8080/api`, `0.0.0.0:3000`)
const LOCALHOST_URL_RE =
  /(?<![A-Za-z0-9_:/.-])((?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})(?:\/[^\s<>"'`\\|^\u0000-\u001f│┃║。、，；：！？（）「」『』【】《》]*)?)/gi;
const FILE_URI_RE = /file:\/\/[^\s<>"'`\u0000-\u001f│┃║]+/gi;
// Quoted Windows paths with spaces, e.g. `"C:\Program Files\Foo\bar.txt"`
const QUOTED_WIN_PATH_RE = /"([A-Za-z]:[\\/][^"\r\n\x00-\x1f]{1,400})"/g;
// Unquoted Windows paths, e.g. `C:\Users\berkay\file.ts:42` or `D:/Projects/xaxa`
const WIN_PATH_RE = /(?<![A-Za-z0-9_:/\\])([A-Za-z]:[\\/][^\s"'<>`|;*?\x00-\x1f│┃║]+)/g;
// POSIX absolute (`/...`), home (`~/...`), explicit relative (`./...`, `../...`), or relative with slash/ext (`src/app.ts:42`, `src/app.ts(12,4)`).
// Excludes `[` and `]` so Markdown links `[./src/foo.ts](https://...)` stop cleanly before `](`.
// The lookbehind takes letters of any script, `)` and `]`: a slash after them continues a path (`Masaüstü/a`, `[id]/a`).
const POSIX_PATH_RE =
  /(?<![\p{L}\p{M}\p{N}_:@.\-)\]])((?:~\/|\.\.?\/|\/[\p{L}\p{N}_.+\-])[^\s"'<>`|;*?[\]\x00-\x1f│┃║]*|[\p{L}\p{M}\p{N}_.\-]+(?:\/[\p{L}\p{M}\p{N}_.+\-]+)+(?:(?::\d+(?::\d+)?)|(?:#L\d+(?::\d+)?)|(?:\(\d+(?:,\d+)?\)))?)/gu;

/**
 * Finds all URL, `file://`, and filesystem path matches inside a LogicalLine.
 * `remote`: true for SSH panes (paths become `"remote-path"` instead of `"local-path"`).
 */
export function findLinksInLogicalLine(logical: LogicalLine, remote: boolean): TerminalLinkMatch[] {
  const { text, slices } = logical;
  if (!text || text.length > MAX_SCAN_CHARS) return [];

  const hasColon = text.includes(":");
  const hasSlash = text.includes("/");
  if (!hasColon && !hasSlash) return [];
  const hasScheme = hasColon && text.includes("://");
  const hasWinDrive = hasColon && (text.includes("\\") || hasSlash);

  // Beyond the last whitespace before a cut the text is part of something longer
  const safeStart = logical.cutTop ? (/\s/.exec(text)?.index ?? text.length) : 0;
  const safeEnd = logical.cutBottom ? text.search(/\s\S*$/) : text.length;

  const matches: TerminalLinkMatch[] = [];
  const occupied: Array<[number, number]> = [];

  const overlaps = (start: number, end: number): boolean =>
    occupied.some(([a, b]) => start < b && end > a);

  const push = (start: number, end: number, match: Omit<TerminalLinkMatch, "spans">) => {
    if (end <= start || start < safeStart || end > safeEnd || overlaps(start, end)) return;
    const spans = rangeToSpans(slices, start, end);
    if (!spans.length) return;
    occupied.push([start, end]);
    matches.push({ ...match, spans });
  };

  // 1. Web URLs (highest priority)
  if (hasScheme) {
    for (const m of text.matchAll(WEB_URL_RE)) {
      const start = m.index ?? 0;
      const trimmed = trimEmphasis(trimUrlPunctuation(m[0]), text.slice(Math.max(0, start - 8), start));
      if (trimmed.length <= 8) continue;
      push(start, start + trimmed.length, {
        kind: "web",
        raw: trimmed,
        target: trimmed,
      });
    }
  }

  // 1b. Bare localhost:PORT / 127.0.0.1:PORT / 0.0.0.0:PORT URLs
  if (hasColon) {
    for (const m of text.matchAll(LOCALHOST_URL_RE)) {
      const start = m.index ?? 0;
      const trimmed = trimUrlPunctuation(m[1]);
      const port = Number(m[2]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      const normalized = trimmed.replace(/^0\.0\.0\.0(?=:)/, "localhost");
      push(start, start + trimmed.length, {
        kind: "web",
        raw: trimmed,
        target: `http://${normalized}`,
      });
    }
  }

  // 2. file:// URIs
  if (hasScheme) {
    for (const m of text.matchAll(FILE_URI_RE)) {
      const start = m.index ?? 0;
      const trimmed = trimUrlPunctuation(m[0]);
      const parsed = parseFileUri(trimmed);
      if (!parsed) continue;
      push(start, start + trimmed.length, {
        kind: "file-uri",
        raw: trimmed,
        target: parsed.path,
        fileHost: parsed.host,
        ...(parsed.line !== undefined ? { line: parsed.line } : {}),
        ...(parsed.col !== undefined ? { col: parsed.col } : {}),
      });
    }
  }

  // 3. Quoted Windows paths (with spaces) & 4. Unquoted Windows paths.
  // In remote SSH mode, still claim their ranges in `occupied` so `POSIX_PATH_RE` never partially
  // matches the tail of a Windows path like `D:/Projects/xaxa/README.md:8`.
  if (hasWinDrive) {
    if (text.includes('"')) {
      for (const m of text.matchAll(QUOTED_WIN_PATH_RE)) {
        const fullStart = m.index ?? 0;
        const innerStart = fullStart + 1;
        const raw = m[1];
        const { path, line, col } = splitPathLocation(raw);
        if (!isLikelyPathCandidate(path)) continue;
        if (remote) {
          if (!overlaps(innerStart, innerStart + raw.length)) {
            occupied.push([innerStart, innerStart + raw.length]);
          }
          continue;
        }
        push(innerStart, innerStart + raw.length, {
          kind: "local-path",
          raw,
          target: path,
          needsStat: true,
          ...(line !== undefined ? { line } : {}),
          ...(col !== undefined ? { col } : {}),
        });
      }
    }

    // 4. Unquoted Windows paths
    for (const m of text.matchAll(WIN_PATH_RE)) {
      const start = m.index ?? 0;
      const trimmed = cutGrepText(trimUrlPunctuation(m[1]));
      const { path, line, col } = splitPathLocation(trimmed);
      if (!isLikelyPathCandidate(path)) continue;
      if (remote) {
        if (!overlaps(start, start + trimmed.length)) {
          occupied.push([start, start + trimmed.length]);
        }
        continue;
      }
      push(start, start + trimmed.length, {
        kind: "local-path",
        raw: trimmed,
        target: path,
        needsStat: true,
        ...(line !== undefined ? { line } : {}),
        ...(col !== undefined ? { col } : {}),
      });
    }
  }

  // 5. POSIX & relative paths
  if (hasSlash) {
    for (const m of text.matchAll(POSIX_PATH_RE)) {
      const start = m.index ?? 0;
      const trimmed = cutGrepText(trimUrlPunctuation(m[1]));
      const { path, line, col } = splitPathLocation(trimmed);
      if (!isLikelyPathCandidate(path)) continue;
      const isExplicit =
        path.startsWith("/") || path.startsWith("~/") || path.startsWith("./") || path.startsWith("../");
      const hasExtOrLoc = line !== undefined || /\.[A-Za-z0-9]{1,10}$/.test(path);
      if (!isExplicit && !hasExtOrLoc) continue;
      push(start, start + trimmed.length, {
        kind: remote ? "remote-path" : "local-path",
        raw: trimmed,
        target: path,
        needsStat: !remote,
        ...(line !== undefined ? { line } : {}),
        ...(col !== undefined ? { col } : {}),
      });
    }
  }

  return matches;
}

/** Finds all links touching `row1Based` (1-based, matching xterm `provideLinks`) */
export function findLinksForRow(buffer: BufferLike, row1Based: number, remote: boolean): TerminalLinkMatch[] {
  const logical = buildLogicalLine(buffer, row1Based - 1);
  return findLinksInLogicalLine(logical, remote).filter((m) => m.spans.some((s) => s.y === row1Based));
}

/** Finds the link directly under cell `(col1Based, row1Based)`, used for Ctrl+Click bypass and right-click menus */
export function findLinkAtCell(
  buffer: BufferLike,
  row1Based: number,
  col1Based: number,
  remote: boolean,
): TerminalLinkMatch | null {
  const links = findLinksForRow(buffer, row1Based, remote);
  return (
    links.find((link) =>
      link.spans.some((s) => s.y === row1Based && col1Based >= s.startX && col1Based <= s.endX),
    ) ?? null
  );
}

/**
 * Extracts unique links/paths from the visible viewport (plus up to 80 scrollback lines above it),
 * ordered newest/bottom-most first for the keyboard picker.
 */
export function extractViewportLinks(
  buffer: BufferLike,
  viewportY: number,
  rows: number,
  remote: boolean,
  lookback = 80,
): TerminalLinkMatch[] {
  const startRow0 = Math.max(0, viewportY - lookback);
  const endRow0 = Math.min(buffer.length - 1, viewportY + rows - 1);
  const seen = new Set<string>();
  const out: TerminalLinkMatch[] = [];

  for (let r = endRow0; r >= startRow0; ) {
    const logical = buildLogicalLine(buffer, r);
    const matches = findLinksInLogicalLine(logical, remote);
    for (let i = matches.length - 1; i >= 0; i--) {
      const m = matches[i];
      const key = `${m.kind}:${m.target}:${m.line ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(m);
      if (out.length >= 100) return out;
    }
    r = Math.min(r - 1, logical.topRow0 - 1);
  }
  return out;
}
