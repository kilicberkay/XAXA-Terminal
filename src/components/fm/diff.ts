// Line diff for review and restore previews: Myers O(ND) in its linear-space form (middle snake, divide and conquer).
// Pure, no DOM; tested with Vitest: diff.test.ts. Callers pass LF text (see toLf in util.ts).

/** One side-by-side row: 0-based line indexes, null where that side has no line. */
export interface DiffRow {
  old: number | null;
  new: number | null;
  changed: boolean;
}

/** Changed lines with context; [start, end) line ranges on both sides. */
export interface DiffHunk {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
  rows: DiffRow[];
}

export interface LineDiff {
  oldLines: string[];
  newLines: string[];
  /** The text does not end with a newline: its last line differs from the same line followed by one. */
  oldNoEol: boolean;
  newNoEol: boolean;
  added: number;
  removed: number;
  hunks: DiffHunk[];
  /** Edit distance or time budget exceeded: no hunks or counts, show a summary only. */
  tooLarge: boolean;
}

export const DIFF_CONTEXT = 3;
const MAX_EDITS = 10_000;
const TIME_BUDGET_MS = 2_000;

class TooLarge extends Error {}

function splitLines(s: string): [string[], boolean] {
  if (s === "") return [[], false];
  const lines = s.split("\n");
  const noEol = lines[lines.length - 1] !== "";
  if (!noEol) lines.pop();
  return [lines, noEol];
}

/** Lines become integer ids so comparisons are cheap; a last line without a newline gets its own id. */
function toIds(lines: string[], noEol: boolean, ids: Map<string, number>): Int32Array {
  const out = new Int32Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const key = noEol && i === lines.length - 1 ? lines[i] + "\n" : lines[i];
    let id = ids.get(key);
    if (id === undefined) ids.set(key, (id = ids.size));
    out[i] = id;
  }
  return out;
}

export function diffLines(
  before: string,
  after: string,
  { context = DIFF_CONTEXT, maxEdits = MAX_EDITS, budgetMs = TIME_BUDGET_MS } = {},
): LineDiff {
  const [oldLines, oldNoEol] = splitLines(before);
  const [newLines, newNoEol] = splitLines(after);
  const ids = new Map<string, number>();
  const a = toIds(oldLines, oldNoEol, ids);
  const b = toIds(newLines, newNoEol, ids);
  const n = a.length;
  const m = b.length;
  const oldChanged = new Uint8Array(n);
  const newChanged = new Uint8Array(m);
  const result: LineDiff = { oldLines, newLines, oldNoEol, newNoEol, added: 0, removed: 0, hunks: [], tooLarge: false };
  const size = 2 * (Math.min(Math.ceil((n + m) / 2), Math.ceil(maxEdits / 2)) + 1) + 1;
  const ctx = {
    a,
    b,
    oldChanged,
    newChanged,
    vf: new Int32Array(size),
    vb: new Int32Array(size),
    // The top-level search finds the whole edit distance; recursive calls only split it further.
    maxD: Math.ceil(maxEdits / 2),
    deadline: Date.now() + budgetMs,
  };
  try {
    compare(ctx, 0, n, 0, m, true);
  } catch (e) {
    if (!(e instanceof TooLarge)) throw e;
    result.tooLarge = true;
    return result;
  }
  for (let i = 0; i < n; i++) result.removed += oldChanged[i];
  for (let j = 0; j < m; j++) result.added += newChanged[j];
  result.hunks = buildHunks(oldChanged, newChanged, context);
  return result;
}

type Ctx = {
  a: Int32Array;
  b: Int32Array;
  oldChanged: Uint8Array;
  newChanged: Uint8Array;
  vf: Int32Array;
  vb: Int32Array;
  maxD: number;
  deadline: number;
};

function compare(c: Ctx, aLo: number, aHi: number, bLo: number, bHi: number, top: boolean): void {
  const { a, b } = c;
  while (aLo < aHi && bLo < bHi && a[aLo] === b[bLo]) {
    aLo++;
    bLo++;
  }
  while (aLo < aHi && bLo < bHi && a[aHi - 1] === b[bHi - 1]) {
    aHi--;
    bHi--;
  }
  if (aLo === aHi || bLo === bHi) {
    c.oldChanged.fill(1, aLo, aHi);
    c.newChanged.fill(1, bLo, bHi);
    return;
  }
  const [x, y] = middleSnake(c, aLo, aHi, bLo, bHi, top);
  compare(c, aLo, x, bLo, y, false);
  compare(c, x, aHi, y, bHi, false);
}

/**
 * Splits the box at the middle snake of a shortest edit script (Myers 1986, section 4b). Prefix and suffix are already
 * trimmed, so the split point is strictly inside and both halves are smaller.
 * vf[k]: furthest x on diagonal k = x - y going forward; vb[r]: furthest distance back from the end on reverse diagonal r.
 */
function middleSnake(c: Ctx, aLo: number, aHi: number, bLo: number, bHi: number, top: boolean): [number, number] {
  const { a, b, vf, vb } = c;
  const n = aHi - aLo;
  const m = bHi - bLo;
  const delta = n - m;
  const odd = (delta & 1) !== 0;
  const off = (vf.length - 1) >> 1;
  const limit = Math.ceil((n + m) / 2);
  vf[off + 1] = 0;
  vb[off + 1] = 0;
  for (let d = 0; d <= limit; d++) {
    if (top && d > c.maxD) throw new TooLarge();
    if (Date.now() > c.deadline) throw new TooLarge();
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && vf[off + k - 1] < vf[off + k + 1]) ? vf[off + k + 1] : vf[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[aLo + x] === b[bLo + y]) {
        x++;
        y++;
      }
      vf[off + k] = x;
      const r = delta - k;
      if (odd && r >= -(d - 1) && r <= d - 1 && x + vb[off + r] >= n) return [aLo + x, bLo + y];
    }
    for (let r = -d; r <= d; r += 2) {
      let x = r === -d || (r !== d && vb[off + r - 1] < vb[off + r + 1]) ? vb[off + r + 1] : vb[off + r - 1] + 1;
      let y = x - r;
      while (x < n && y < m && a[aHi - 1 - x] === b[bHi - 1 - y]) {
        x++;
        y++;
      }
      vb[off + r] = x;
      const k = delta - r;
      if (!odd && k >= -d && k <= d && vf[off + k] + x >= n) return [aHi - x, bHi - y];
    }
  }
  // Unreachable: a path of at most n + m edits always meets.
  throw new Error("diff: no middle snake");
}

/** Groups changed lines into hunks; changes at most 2 × context unchanged lines apart share one hunk. */
function buildHunks(oldChanged: Uint8Array, newChanged: Uint8Array, context: number): DiffHunk[] {
  const n = oldChanged.length;
  const m = newChanged.length;
  // Changed blocks: unchanged lines pair up in order on both sides, so blocks sit between them.
  const blocks: { i: number; j: number; dels: number; adds: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && !oldChanged[i] && !newChanged[j]) {
      i++;
      j++;
      continue;
    }
    const bi = i;
    const bj = j;
    while (i < n && oldChanged[i]) i++;
    while (j < m && newChanged[j]) j++;
    blocks.push({ i: bi, j: bj, dels: i - bi, adds: j - bj });
  }
  const hunks: DiffHunk[] = [];
  for (let s = 0; s < blocks.length; ) {
    let e = s;
    while (e + 1 < blocks.length && blocks[e + 1].i - (blocks[e].i + blocks[e].dels) <= 2 * context) e++;
    const first = blocks[s];
    const last = blocks[e];
    const pre = Math.min(context, first.i, first.j);
    const post = Math.min(context, n - last.i - last.dels);
    const rows: DiffRow[] = [];
    const same = (from: number, to: number, shift: number) => {
      for (let o = from; o < to; o++) rows.push({ old: o, new: o + shift, changed: false });
    };
    same(first.i - pre, first.i, first.j - first.i);
    for (let q = s; q <= e; q++) {
      const blk = blocks[q];
      for (let r = 0; r < Math.max(blk.dels, blk.adds); r++)
        rows.push({ old: r < blk.dels ? blk.i + r : null, new: r < blk.adds ? blk.j + r : null, changed: true });
      const next = q < e ? blocks[q + 1].i : blk.i + blk.dels + post;
      same(blk.i + blk.dels, next, blk.j + blk.adds - blk.i - blk.dels);
    }
    hunks.push({
      oldStart: first.i - pre,
      oldEnd: last.i + last.dels + post,
      newStart: first.j - pre,
      newEnd: last.j + last.adds + post,
      rows,
    });
    s = e + 1;
  }
  return hunks;
}
