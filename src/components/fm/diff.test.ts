// @vitest-environment node
import { describe, expect, it } from "vitest";
import { diffLines, type LineDiff } from "./diff";

/** Unified-style rendering of the hunks: " a", "-b", "+c"; hunks separated by "@@". */
function render(d: LineDiff): string[] {
  const out: string[] = [];
  for (const h of d.hunks) {
    out.push(`@@ ${h.oldStart},${h.oldEnd} ${h.newStart},${h.newEnd}`);
    const dels: string[] = [];
    const adds: string[] = [];
    const flush = () => out.push(...dels.splice(0), ...adds.splice(0));
    for (const r of h.rows) {
      if (!r.changed) {
        flush();
        out.push(" " + d.oldLines[r.old!]);
        expect(d.newLines[r.new!]).toBe(d.oldLines[r.old!]);
        continue;
      }
      if (r.old !== null) dels.push("-" + d.oldLines[r.old]);
      if (r.new !== null) adds.push("+" + d.newLines[r.new]);
    }
    flush();
  }
  return out;
}

const lines = (n: number, prefix = "l") => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);
const text = (ls: string[]) => ls.map((l) => l + "\n").join("");

/** Reference LCS length (quadratic DP) for small inputs. */
function lcs(a: string[], b: string[]): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  return dp[0][0];
}

/** Every old and new line appears exactly once across hunks and collapsed gaps, in order. */
function expectCoverage(d: LineDiff) {
  let i = 0;
  let j = 0;
  for (const h of d.hunks) {
    expect(h.oldStart - i).toBe(h.newStart - j);
    expect(h.oldStart).toBeGreaterThanOrEqual(i);
    i = h.oldStart;
    j = h.newStart;
    for (const r of h.rows) {
      if (r.old !== null) expect(r.old).toBe(i++);
      if (r.new !== null) expect(r.new).toBe(j++);
    }
    expect([i, j]).toEqual([h.oldEnd, h.newEnd]);
  }
  expect(d.oldLines.length - i).toBe(d.newLines.length - j);
}

describe("diffLines", () => {
  it("empty vs empty, identical texts: no hunks, zero counts", () => {
    for (const [a, b] of [
      ["", ""],
      ["a\nb\n", "a\nb\n"],
      ["x", "x"],
    ]) {
      const d = diffLines(a, b);
      expect(d.hunks).toEqual([]);
      expect([d.added, d.removed, d.tooLarge]).toEqual([0, 0, false]);
    }
  });

  it("empty to text and text to empty", () => {
    expect(render(diffLines("", "a\nb\n"))).toEqual(["@@ 0,0 0,2", "+a", "+b"]);
    expect(diffLines("", "a\nb\n").added).toBe(2);
    const gone = diffLines("a\nb\n", "");
    expect(render(gone)).toEqual(["@@ 0,2 0,0", "-a", "-b"]);
    expect([gone.added, gone.removed]).toEqual([0, 2]);
  });

  it("single line change pairs the old and new line on one row", () => {
    const d = diffLines("a\nb\nc\n", "a\nB\nc\n");
    expect(render(d)).toEqual(["@@ 0,3 0,3", " a", "-b", "+B", " c"]);
    expect(d.hunks[0].rows[1]).toEqual({ old: 1, new: 1, changed: true });
    expect([d.added, d.removed]).toEqual([1, 1]);
  });

  it("insert and delete at the start and the end", () => {
    expect(render(diffLines("a\nb\n", "x\na\nb\n"))).toEqual(["@@ 0,2 0,3", "+x", " a", " b"]);
    expect(render(diffLines("a\nb\n", "a\nb\nx\n"))).toEqual(["@@ 0,2 0,3", " a", " b", "+x"]);
    expect(render(diffLines("x\na\nb\n", "a\nb\n"))).toEqual(["@@ 0,3 0,2", "-x", " a", " b"]);
    expect(render(diffLines("a\nb\nx\n", "a\nb\n"))).toEqual(["@@ 0,3 0,2", " a", " b", "-x"]);
  });

  it("does not mark lines kept after an insertion (the old reviewLines case)", () => {
    const d = diffLines("a\nb\nremoved\nc\n", "a\nadded\nb\nc\n");
    expect([d.added, d.removed]).toEqual([1, 1]);
    const changed = d.hunks.flatMap((h) => h.rows.filter((r) => r.changed));
    expect(changed.map((r) => (r.old !== null ? d.oldLines[r.old] : null)).filter(Boolean)).toEqual(["removed"]);
    expect(changed.map((r) => (r.new !== null ? d.newLines[r.new] : null)).filter(Boolean)).toEqual(["added"]);
  });

  it("a moved block shows as a deletion and an insertion", () => {
    const before = text(["head", "m1", "m2", ...lines(5), "tail"]);
    const after = text(["head", ...lines(5), "m1", "m2", "tail"]);
    const d = diffLines(before, after);
    expect([d.added, d.removed]).toEqual([2, 2]);
    const out = render(d);
    expect(out.filter((l) => l.startsWith("-"))).toEqual(["-m1", "-m2"]);
    expect(out.filter((l) => l.startsWith("+"))).toEqual(["+m1", "+m2"]);
  });

  it("all lines changed", () => {
    const d = diffLines(text(lines(4, "a")), text(lines(4, "b")));
    expect([d.added, d.removed]).toEqual([4, 4]);
    expect(d.hunks).toHaveLength(1);
    expect(d.hunks[0].rows.every((r) => r.changed && r.old !== null && r.new !== null)).toBe(true);
  });

  it("a missing trailing newline changes the last line (git semantics)", () => {
    const d = diffLines("a\nb\n", "a\nb");
    expect(render(d)).toEqual(["@@ 0,2 0,2", " a", "-b", "+b"]);
    expect([d.oldNoEol, d.newNoEol]).toEqual([false, true]);
    expect([d.added, d.removed]).toEqual([1, 1]);
    // Both without a newline and equal: no change
    expect(diffLines("a\nb", "a\nb").hunks).toEqual([]);
    // Only the last line differs in content, both without a newline
    expect(render(diffLines("a\nb", "a\nc"))).toEqual(["@@ 0,2 0,2", " a", "-b", "+c"]);
  });

  it("unicode, RTL text and very long lines", () => {
    const long = "x".repeat(200_000);
    const d = diffLines(`مرحبا\nשלום\n${long}\n😀\n`, `مرحبا بالعالم\nשלום\n${long}y\n😀\n`);
    expect(render(d).map((l) => (l.length > 50 ? l.slice(0, 3) + "…" : l))).toEqual([
      "@@ 0,4 0,4",
      "-مرحبا",
      "+مرحبا بالعالم",
      " שלום",
      "-xx…",
      "+xx…",
      " 😀",
    ]);
  });

  it("hunks keep 3 context lines and merge changes up to 6 unchanged lines apart", () => {
    const base = lines(30);
    const edit = (idx: number[]) => text(base.map((l, i) => (idx.includes(i) ? l + "!" : l)));
    // Two changes 6 unchanged lines apart: one hunk
    let d = diffLines(text(base), edit([10, 17]));
    expect(d.hunks).toHaveLength(1);
    expect([d.hunks[0].oldStart, d.hunks[0].oldEnd]).toEqual([7, 21]);
    // 7 apart: two hunks, 1 unchanged line collapsed between them
    d = diffLines(text(base), edit([10, 18]));
    expect(d.hunks.map((h) => [h.oldStart, h.oldEnd])).toEqual([
      [7, 14],
      [15, 22],
    ]);
    expect(d.hunks[0].rows.filter((r) => !r.changed)).toHaveLength(6);
    // Context is clipped at the file edges
    d = diffLines(text(base), edit([0, 29]));
    expect(d.hunks.map((h) => [h.oldStart, h.oldEnd])).toEqual([
      [0, 4],
      [26, 30],
    ]);
    // Custom context
    d = diffLines(text(base), edit([10]), { context: 0 });
    expect(d.hunks.map((h) => [h.oldStart, h.oldEnd, h.rows.length])).toEqual([[10, 11, 1]]);
    expectCoverage(d);
  });

  it("hunk positions stay aligned when sizes differ", () => {
    const d = diffLines(text(lines(20)), text([...lines(5), "new1", "new2", ...lines(20).slice(5, 15), ...lines(20).slice(16)]));
    expect([d.added, d.removed]).toEqual([2, 1]);
    expect(d.hunks.map((h) => [h.oldStart, h.oldEnd, h.newStart, h.newEnd])).toEqual([
      [2, 8, 2, 10],
      [12, 19, 14, 20],
    ]);
    expectCoverage(d);
  });

  it("finds a shortest edit script on random inputs (matches an LCS reference)", () => {
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    for (let round = 0; round < 400; round++) {
      const a = Array.from({ length: rnd(30) }, () => "abcd"[rnd(4)]);
      const b = Array.from({ length: rnd(30) }, () => "abcd"[rnd(4)]);
      const d = diffLines(text(a), text(b));
      const common = d.oldLines.length - d.removed;
      expect(common, `${a.join("")} → ${b.join("")}`).toBe(lcs(a, b));
      expect(d.newLines.length - d.added).toBe(common);
      expectCoverage(d);
      // Applying the hunks to the old text gives the new text
      const rebuilt: string[] = [];
      let i = 0;
      for (const h of d.hunks) {
        rebuilt.push(...d.oldLines.slice(i, h.oldStart));
        for (const r of h.rows) if (r.new !== null) rebuilt.push(d.newLines[r.new]);
        i = h.oldEnd;
      }
      rebuilt.push(...d.oldLines.slice(i));
      expect(rebuilt).toEqual(b);
    }
  });

  it("handles a 5 MiB file with scattered edits quickly", () => {
    const base = Array.from({ length: 100_000 }, (_, i) => `line ${i} ${"z".repeat(45)}`);
    const before = text(base);
    expect(before.length).toBeGreaterThan(5 * 1024 * 1024);
    const changed = base.slice();
    for (let i = 0; i < changed.length; i += 1000) changed[i] += " edited";
    changed.splice(50_000, 0, "inserted");
    const start = performance.now();
    const d = diffLines(before, text(changed));
    const ms = performance.now() - start;
    expect(d.tooLarge).toBe(false);
    expect([d.added, d.removed]).toEqual([101, 100]);
    expect(d.hunks).toHaveLength(100);
    expect(ms).toBeLessThan(3000);
  });

  it("too many changes gives a summary-only result", () => {
    const d = diffLines(text(lines(200, "a")), text(lines(200, "b")), { maxEdits: 100 });
    expect(d.tooLarge).toBe(true);
    expect(d.hunks).toEqual([]);
    // The same input under the bound is diffed
    expect(diffLines(text(lines(200, "a")), text(lines(200, "b")), { maxEdits: 400 }).tooLarge).toBe(false);
    // An exhausted time budget also stops it
    expect(diffLines(text(lines(5000, "a")), text(lines(5000, "b")), { budgetMs: -1 }).tooLarge).toBe(true);
  });

  it("a fully rewritten 5 MiB file stops within the time budget", () => {
    const a = Array.from({ length: 100_000 }, (_, i) => `old ${i} ${"q".repeat(45)}`);
    const b = Array.from({ length: 100_000 }, (_, i) => `new ${i} ${"q".repeat(45)}`);
    const start = performance.now();
    const d = diffLines(text(a), text(b), { budgetMs: 500 });
    expect(d.tooLarge).toBe(true);
    expect(performance.now() - start).toBeLessThan(2500);
  });
});
