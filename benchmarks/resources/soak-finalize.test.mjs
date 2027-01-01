// Fixture tests for soak.mjs scenario checks. Run: node --test benchmarks/resources/soak-finalize.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { finalizeScenario, growthWindows, parseArgs } from "./soak.mjs";

const kib = (mib) => Math.round(mib * 1024);

function bucket([ussMiB, threads, fds], n = 1) {
  const ussKb = kib(ussMiB);
  return { n, pssKb: ussKb, ussKb, rssKb: ussKb * 2, rssAnonKb: ussKb, pssAnonKb: ussKb, threads, fds, ticks: 0 };
}

function sample(parts) {
  const byKind = {
    app: bucket(parts.app),
    web: bucket(parts.web),
    network: bucket(parts.network),
  };
  if (parts.shell) byKind.shell = bucket(parts.shell);
  const total = { n: 0, pssKb: 0, ussKb: 0, rssKb: 0, rssAnonKb: 0, pssAnonKb: 0, threads: 0, fds: 0, ticks: 0 };
  for (const b of Object.values(byKind)) {
    total.n += b.n;
    total.pssKb += b.pssKb;
    total.ussKb += b.ussKb;
    total.rssKb += b.rssKb;
    total.rssAnonKb += b.rssAnonKb;
    total.pssAnonKb += b.pssAnonKb;
    total.threads += b.threads;
    total.fds += b.fds;
  }
  const brief = (b, withN = false) =>
    b ? { ussKb: b.ussKb, rssAnonKb: b.rssAnonKb, threads: b.threads, fds: b.fds, ...(withN ? { n: b.n } : {}) } : null;
  return {
    label: "fixture",
    t: 0,
    total,
    byKind,
    app: brief(byKind.app),
    web: brief(byKind.web, true),
    network: brief(byKind.network),
    shells: byKind.shell?.n ?? 0,
  };
}

function entryWith(base, closed) {
  const peak = sample({
    app: [200, 67, 62],
    web: [230, 65, 40],
    network: [30, 12, 27],
  });
  return {
    id: "rdp",
    status: "pending",
    pass: null,
    error: null,
    thresholds: { maxGrowthMb: 80, maxRetentionMb: 256, maxAppRetentionMb: 64 },
    cyclesRequested: 3,
    cyclesCompleted: 3,
    baseline: null,
    series: [],
    activeSeries: [],
    baselineSample: base,
    rounds: [
      { round: 1, open: peak, closed, peak },
      { round: 2, open: peak, closed, peak },
      { round: 3, open: peak, closed, peak },
    ],
    comparisons: null,
    checks: [],
    resources: null,
    timings: {},
  };
}

const baseRdp = () =>
  sample({ app: [90, 67, 62], web: [191, 65, 40], network: [22, 12, 27] });

test("RDP-style app memory retention fails the app gate while total USS stays under the old limits", () => {
  // Baseline 303 MiB; closed holds a ~134 MiB Rust/FreeRDP arena (224 MiB app) every round.
  const closed = sample({ app: [224, 67, 62], web: [197, 65, 40], network: [21, 12, 27] });
  const entry = entryWith(baseRdp(), closed);
  finalizeScenario(entry);

  const check = (name) => entry.checks.find((c) => c.name === name);
  assert.equal(check("accumulation").pass, true);
  assert.equal(check("retention").pass, true); // 442 - 303 = 139 MiB, below the 256 MiB total limit
  assert.equal(check("app-retention").pass, false); // 224 - 90 = 134 MiB, above the 64 MiB app limit
  assert.equal(entry.pass, false);
  assert.equal(entry.status, "failed");
});

test("one-time app thread/fd retention is caught even when first and last closed rounds are equal", () => {
  // RDP measured after close: app 83 threads / 81 fds vs 67 / 62 baseline, identical on every closed round.
  const closed = sample({ app: [96, 83, 81], web: [197, 65, 40], network: [21, 14, 29] });
  const entry = entryWith(baseRdp(), closed);
  finalizeScenario(entry);

  const check = (name) => entry.checks.find((c) => c.name === name);
  assert.equal(check("thread-accumulation").pass, true);
  assert.equal(check("fd-accumulation").pass, true);
  assert.equal(check("app-thread-retention").actual, 16);
  assert.equal(check("app-thread-retention").pass, false);
  assert.equal(check("app-fd-retention").actual, 19);
  assert.equal(check("app-fd-retention").pass, false);
  assert.equal(entry.pass, false);
});

test("post-fix RDP-like closed memory and resources pass all checks", () => {
  const closed = sample({ app: [95, 67, 62], web: [197, 65, 40], network: [21, 12, 27] });
  const entry = entryWith(baseRdp(), closed);
  finalizeScenario(entry);

  const failing = entry.checks.filter((c) => !c.pass).map((c) => c.name);
  assert.deepEqual(failing, []);
  assert.equal(entry.pass, true);
  assert.equal(entry.status, "passed");
  assert.equal(entry.checks.find((c) => c.name === "app-thread-retention").limit, 8);
});

test("app retention threshold defaults to 64 MiB and accepts global/per-scenario overrides", () => {
  const defaults = parseArgs(["--scenarios", "rdp"]);
  assert.equal(defaults.maxAppRetentionMb, 64);
  const overridden = parseArgs(["--scenarios", "rdp", "--max-app-retention-mb", "48", "--max-app-retention-mb-rdp", "16"]);
  assert.equal(overridden.maxAppRetentionMb, 48);
  assert.equal(overridden.appRetentionByScenario.rdp, 16);
});

/** Closed rounds of the local scenario with the given total USS; only the WebView part differs. */
function localEntry(totals) {
  const entry = entryWith(baseRdp(), sample({ app: [45, 67, 62], web: [300, 65, 40], network: [10, 12, 27] }));
  entry.id = "local";
  entry.rounds = totals.map((total, i) => {
    const closed = sample({ app: [45, 67, 62], web: [total - 55, 65, 40], network: [10, 12, 27] });
    return { round: i + 1, open: closed, closed, peak: closed };
  });
  entry.thresholds.maxRetentionMb = 1000;
  return entry;
}
// Nightly run 53128268448 (2027-01-01): the last round was 100.3 MiB above the first only because of GC timing.
const noisyNight = [507.5, 578.8, 591.3, 538.1, 540.9, 584.0, 546.1, 547.4, 601.4, 607.8];
const accumulation = (entry) => entry.checks.find((c) => c.name === "accumulation");

test("a late garbage collection in the last round does not count as growth", () => {
  const entry = localEntry(noisyNight);
  finalizeScenario(entry);
  assert.equal(accumulation(entry).actualMiB.toFixed(1), "22.6"); // median(547.4, 601.4, 607.8) - median(578.8, 591.3, 538.1)
  assert.equal(entry.pass, true);
});

test("a leak in every round still fails under the same noise", () => {
  const entry = localEntry(noisyNight.map((total, i) => total + 15 * i));
  finalizeScenario(entry);
  assert.equal(accumulation(entry).pass, false);
  assert.equal(entry.pass, false);
});

test("growth windows never overlap and short runs compare first and last", () => {
  const windows = (n) => {
    const { early, late } = growthWindows(Array.from({ length: n }, (_, i) => i + 1));
    return [early, late];
  };
  assert.deepEqual(windows(10), [[2, 3, 4], [8, 9, 10]]);
  assert.deepEqual(windows(7), [[2, 3, 4], [5, 6, 7]]);
  assert.deepEqual(windows(5), [[2, 3], [4, 5]]);
  assert.deepEqual(windows(3), [[2], [3]]);
  assert.deepEqual(windows(2), [[1], [2]]);
  assert.deepEqual(windows(1), [[1], [1]]);
});

test("closed terminals that stay in memory fail the scenario, and so does a tracker that saw none", () => {
  const failing = (terminals) => {
    const entry = localEntry(noisyNight);
    entry.terminals = terminals;
    finalizeScenario(entry);
    return entry.checks.filter((c) => !c.pass).map((c) => c.name);
  };
  assert.deepEqual(failing({ opened: 10, alive: 2 }), []);
  assert.deepEqual(failing({ opened: 10, alive: 10 }), ["closed-terminals"]);
  assert.deepEqual(failing({ opened: 0, alive: 0 }), ["tracked-terminals"]);
});

test("the growth limit defaults to 80 MiB", () => {
  assert.equal(parseArgs(["--scenarios", "local"]).maxGrowthMb, 80);
});
