// Fixture tests for soak.mjs scenario checks. Run: node --test benchmarks/resources/soak-finalize.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { finalizeScenario, parseArgs } from "./soak.mjs";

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
    thresholds: { maxGrowthMb: 96, maxRetentionMb: 256, maxAppRetentionMb: 64 },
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
