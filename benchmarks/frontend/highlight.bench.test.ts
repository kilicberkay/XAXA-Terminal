// @vitest-environment jsdom
// Keyword highlighting cost on a flood of output (real xterm buffer, no renderer: jsdom has no canvas).
// Usage (from the worktree root): OUT_DIR=benchmarks/results/15 npx vitest run --config benchmarks/frontend/vitest.config.ts highlight
import { test } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { Terminal } from "@xterm/xterm";
import { compileRules, DEFAULT_HIGHLIGHT_RULES, highlightTerminal, paletteColors } from "../../src/lib/keywordHighlight";

const MB = 1024 * 1024;
const WORDS = ["GET /api/v1/items 200", "connection reset", "build step", "cache miss", "user login"];
const TAGS = ["INFO", "INFO", "INFO", "DEBUG", "WARN", "ERROR", "INFO", "ok"];

type Kind = "3_in_8_lines_match" | "every_line_matches" | "1000_char_lines";
const KINDS: Kind[] = ["3_in_8_lines_match", "every_line_matches", "1000_char_lines"];
const EVENTS = { onNotify() {}, onSlow() {} };

/** Fake log lines in 64 KiB chunks; every 7th line wraps (1000_char_lines: every line, 5 rows) */
function log(bytes: number, kind: Kind): string[] {
  const every = kind !== "3_in_8_lines_match";
  const chunks: string[] = [];
  let chunk = "";
  let size = 0;
  for (let i = 0; size < bytes; i++) {
    const tail = kind === "1000_char_lines" ? " " + "x".repeat(930) : i % 7 ? "" : " " + "x".repeat(220);
    const line = `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}Z ${TAGS[i % TAGS.length]} worker-${i % 16} ${WORDS[i % WORDS.length]}${tail} ${every ? "failed" : "status"}=${i % 3}\r\n`;
    chunk += line;
    size += line.length;
    if (chunk.length >= 64 * 1024) {
      chunks.push(chunk);
      chunk = "";
    }
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

const median = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1];
const write = (t: Terminal, s: string) => new Promise<void>((r) => t.write(s, r));

async function flood(chunks: string[], highlight: boolean): Promise<number> {
  const term = new Terminal({ cols: 200, rows: 50, scrollback: 10000, allowProposedApi: true });
  const h = highlight ? highlightTerminal(term, EVENTS) : null;
  h?.setRules(compileRules(DEFAULT_HIGHLIGHT_RULES), paletteColors({}));
  const t0 = performance.now();
  for (const c of chunks) await write(term, c);
  const total = performance.now() - t0;
  h?.dispose();
  term.dispose();
  return total;
}

/**
 * A scan right after a full screen of new lines (flood: notify rules only), then the settled scan that decorates
 * all 50 rows: short lines, or lines of 1000 characters (5 rows each, matches at both ends)
 */
async function viewportScans(long: boolean): Promise<{ flood: number[]; decorate: number[] }> {
  const term = new Terminal({ cols: 200, rows: 50, scrollback: 1000, allowProposedApi: true });
  const h = highlightTerminal(term, EVENTS);
  h.setRules(compileRules(DEFAULT_HIGHLIGHT_RULES.map((r) => ({ ...r, notify: true }))), paletteColors({}));
  const out = { flood: [] as number[], decorate: [] as number[] };
  for (let i = 0; i < 40; i++) {
    const line = `ERROR warn OK failed ${"y".repeat(long ? 950 : 150)} error ${i}`;
    await write(term, `${line}\r\n`.repeat(50));
    for (const kind of ["flood", "decorate"] as const) {
      const t0 = performance.now();
      h.scan();
      out[kind].push(performance.now() - t0);
    }
  }
  h.dispose();
  term.dispose();
  return out;
}

test("keyword highlighting: flood throughput and per-frame cost", async () => {
  const res: Record<string, unknown> = {};
  for (const kind of KINDS) {
    const chunks = log(20 * MB, kind);
    const off: number[] = [];
    const on: number[] = [];
    for (let rep = 0; rep < 7; rep++) {
      off.push(await flood(chunks, false));
      on.push(await flood(chunks, true));
    }
    res[`flood_20MB_200x50_${kind}`] = {
      off_ms: { median: median(off), all: off },
      on_ms: { median: median(on), all: on },
      overhead_pct: ((median(on) - median(off)) / median(off)) * 100,
    };
  }
  for (const long of [false, true]) {
    const scans = await viewportScans(long);
    res[`scan_200x50_ms${long ? "_1000_char_lines" : ""}`] = {
      flood: { median: median(scans.flood), max: Math.max(...scans.flood) },
      decorate_all_rows: { median: median(scans.decorate), max: Math.max(...scans.decorate) },
    };
  }
  if (process.env.OUT_DIR) {
    mkdirSync(process.env.OUT_DIR, { recursive: true });
    writeFileSync(`${process.env.OUT_DIR}/keyword-highlight.json`, JSON.stringify(res, null, 2));
  }
  console.log(JSON.stringify(res, null, 2));
});
