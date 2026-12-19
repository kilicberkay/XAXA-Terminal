#!/usr/bin/env node
// Compact table summary for a soak.mjs JSON report.
// Usage: node benchmarks/resources/soak-summary.mjs <soak-report.json>
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("usage: node benchmarks/resources/soak-summary.mjs <soak-report.json>");
  process.exit(2);
}
const r = JSON.parse(readFileSync(file, "utf8"));
const mib = (kb) => (kb === null || kb === undefined ? "-" : (kb / 1024).toFixed(1));
const ids = r.config?.scenarios ?? Object.keys(r.scenarios ?? {});

console.log(`=== soak summary: ${file}`);
console.log(`app: ${r.config?.app ?? "?"}  cycles: ${r.config?.cycles ?? "?"}  thresholds: ${r.thresholds?.default?.maxGrowthMb} / ${r.thresholds?.default?.maxRetentionMb} MiB`);
console.log("scenario  status   cycles  base    first   last    growth  limit  retain  limit  peak    threads            fds              shells  app-ret(grow)  web-ret(grow)");
for (const id of ids) {
  const s = r.scenarios?.[id];
  if (!s) continue;
  if (s.status === "skipped") {
    console.log(`${id.padEnd(9)} SKIPPED  0/${s.cyclesRequested}   ${s.skipReason ?? ""}`);
    continue;
  }
  const c = s.comparisons;
  const base = c?.baseline ?? s.baseline;
  const first = c?.firstClosed;
  const last = c?.lastClosed;
  const peak = s.rounds?.length ? Math.max(...s.rounds.map((x) => x.peak?.total?.ussKb ?? 0)) : null;
  const res = s.resources;
  const byKind = c?.byKind ?? {};
  const app = byKind.app;
  const web = byKind.web;
  console.log(
    [
      id.padEnd(9),
      String(s.status ?? "?").toUpperCase().padEnd(8),
      `${s.cyclesCompleted ?? 0}/${s.cyclesRequested ?? "?"}`.padEnd(7),
      mib(base?.total?.ussKb).padEnd(7),
      mib(first?.total?.ussKb).padEnd(7),
      mib(last?.total?.ussKb).padEnd(7),
      mib(c?.growthKb).padEnd(7),
      String(s.thresholds?.maxGrowthMb ?? "-").padEnd(6),
      mib(c?.retentionKb).padEnd(7),
      String(s.thresholds?.maxRetentionMb ?? "-").padEnd(6),
      mib(peak).padEnd(7),
      (res ? `${res.baseline.threads}→${res.final.threads} (max ${res.peak.threads})` : "-").padEnd(18),
      (res ? `${res.baseline.fds}→${res.final.fds} (max ${res.peak.fds})` : "-").padEnd(16),
      String(res?.leftoverShells ?? "-").padEnd(7),
      (app ? `${mib(app.retentionKb)} (${mib(app.growthKb)})` : "-").padEnd(9),
      web ? `${mib(web.retentionKb)} (${mib(web.growthKb)})` : "-",
    ].join(" "),
  );
}
for (const [id, s] of Object.entries(r.scenarios ?? {})) {
  if (s.status !== "failed") continue;
  if (s.error) console.log(`FAIL ${id}: ${String(s.error).split("\n")[0]}`);
  for (const c of s.checks ?? []) {
    if (!c.pass) {
      const detail = c.actualMiB !== undefined ? `${c.actualMiB.toFixed(1)} MiB > ${c.limitMiB} MiB` : `${c.actual} > ${c.limit}`;
      console.log(`  check ${c.name} (${c.metric}) failed: ${detail}`);
    }
  }
}
const o = r.overall ?? {};
if (o.globalRetention) {
  const g = o.globalRetention;
  console.log(`global retention: ${g.pass ? "PASS" : "FAIL"} (${g.actualMiB.toFixed(1)} MiB over ${g.limitMiB} MiB)`);
}
console.log(
  `overall: ${o.pass ? "PASS" : "FAIL"}  failed: ${(o.failedScenarios ?? []).join(",") || "none"}  skipped: ${(o.skippedScenarios ?? []).join(",") || "none"}  duration: ${((o.durationMs ?? 0) / 1000).toFixed(1)} s`,
);
console.log("columns: base/first/last/growth/retain/peak are total USS MiB; app/web columns are retention (growth) MiB by process kind.");
