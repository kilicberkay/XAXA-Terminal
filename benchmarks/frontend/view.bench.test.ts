import { test } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { makeModel, type E } from "./view.svelte";

const gen = (n: number): E[] =>
  Array.from({ length: n }, (_, i) => ({
    name: `file-${(i * 7919) % n}.log`, path: `/d/file-${i}`, kind: i % 10 ? "file" : "dir",
    size: i * 13, mtime: 1_700_000_000 + i, perms: 0o644,
  }));

function median(a: number[]) { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; }

test("FilePane view: $state vs $state.raw", () => {
  const out: Record<string, unknown> = {};
  for (const n of [1000, 10000, 50000]) {
    const data = gen(n);
    const r: Record<string, { load: number[]; resort: number[] }> = { state: { load: [], resort: [] }, raw: { load: [], resort: [] } };
    for (let rep = 0; rep < 7; rep++) {
      for (const kind of rep % 2 ? ["raw", "state"] : ["state", "raw"]) { // ABAB
        const m = makeModel(kind === "raw");
        let t0 = performance.now(); m.set(data.map((x) => ({ ...x }))); m.read(); r[kind].load.push(performance.now() - t0);
        t0 = performance.now(); m.flip(); m.read(); r[kind].resort.push(performance.now() - t0);
      }
    }
    out[n] = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, {
      load_ms: { median: median(v.load), min: Math.min(...v.load), max: Math.max(...v.load) },
      resort_ms: { median: median(v.resort), min: Math.min(...v.resort), max: Math.max(...v.resort) },
    }]));
  }
  mkdirSync(process.env.OUT_DIR!, { recursive: true });
  writeFileSync(`${process.env.OUT_DIR}/filepane-view.json`, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
});
