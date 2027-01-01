#!/usr/bin/env node
// Long-running memory/stability soak measurement for XAXA Terminal (Linux).
// Scenarios: local terminal large output, SSH large output, SFTP large transfer, VNC and RDP sessions.
// Each scenario opens/closes N times; app + WebKit process tree is sampled from /proc (USS, RssAnon, threads, fds).
// Runs under dbus-run-session (re-execs itself) and an isolated HOME/XDG + Xvfb so it never hits the single-instance lock.
//
// Usage:
//   node benchmarks/resources/soak.mjs --app src-tauri/target/release/xaxa-terminal --out /tmp/soak.json \
//     [--cycles 10] [--scenarios local,ssh,sftp,vnc,rdp|all] [--require-all] [--max-growth-mb 80]
//     [--max-retention-mb 256] [--max-global-retention-mb 384]
// Protocol env (from src-tauri/tests/docker/lab.sh env):
//   XAXA_E2E_SSH/XAXA_E2E_USER/XAXA_E2E_PASSWORD (SSH + SFTP)
//   XAXA_E2E_VNC/XAXA_E2E_VNC_PASSWORD, XAXA_E2E_RDP/XAXA_E2E_RDP_USER/XAXA_E2E_RDP_PASSWORD
// Missing env skips the scenario (fails with --require-all).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync, openSync, writeSync, closeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(SELF);
  } catch {
    return false;
  }
})();
const ALL_SCENARIOS = ["local", "ssh", "sftp", "vnc", "rdp"];
const PASSWORD = "soak-password-2026";
const HZ = 100; // getconf CLK_TCK on Linux

// ---- D-Bus isolation: run in our own session bus (single-instance lock is D-Bus based) ----
if (isMain && !process.env.XAXA_SOAK_DBUS && !process.argv.includes("--help") && !process.argv.includes("-h")) {
  const child = spawn("dbus-run-session", ["--", process.execPath, SELF, ...process.argv.slice(2)], {
    stdio: ["inherit", "pipe", "pipe"],
    env: { ...process.env, XAXA_SOAK_DBUS: "1" },
  });
  child.stdout.on("data", (chunk) => process.stdout.write(chunk));
  child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
  child.once("error", (err) => {
    console.error(`[soak] dbus-run-session could not start: ${err.message}`);
    process.exit(1);
  });
  // Exit as soon as the soak process ends: dbus-activated helpers (xdg-desktop-portal etc.) may outlive
  // the private bus briefly and must not keep the caller's stdout pipe open.
  child.once("exit", (code, sig) => {
    process.exit(code ?? (sig ? 1 : 0));
  });
  await new Promise(() => {});
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...a) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

function usage() {
  console.log(`Usage: node benchmarks/resources/soak.mjs [options]
  --app <path>                 App binary (default: src-tauri/target/release/xaxa-terminal)
  --out <path>                 JSON report path (default: $TMPDIR/xaxa-soak-report.json)
  --cycles <n>                 Open/close rounds per scenario (default: 10)
  --scenarios <list>           Comma list of: local,ssh,sftp,vnc,rdp or all (default: all)
  --require-all                Fail when a selected scenario's env vars are missing
  --max-growth-mb <n>          Max closed total USS growth, median of the last rounds vs the early ones (default: 80)
  --max-retention-mb <n>       Max last-round closed total USS above baseline (default: 256)
  --max-app-retention-mb <n>   Max last-round closed app (Rust) USS above baseline (default: 64)
  --max-global-retention-mb <n> Max final closed total USS above the initial baseline across all scenarios (default: 384)
  --max-growth-mb-<scenario>   Per-scenario override (e.g. --max-growth-mb-rdp 32)
  --max-retention-mb-<scen>    Per-scenario override
  --max-app-retention-mb-<scen> Per-scenario app retention override
  --local-lines <n>            seq lines for the local scenario (default: 1000000)
  --ssh-lines <n>              seq lines for the SSH scenario (default: 1000000)
  --sftp-size-mb <n>           Upload size for the SFTP scenario (default: 32)
  --close-wait-ms <n>          Wait after tab close before settling (default: 2500)
  --settle-max-ms <n>          Max settle wait (default: 30000)
  --desktop-wait-ms <n>        Observation time while VNC/RDP is connected (default: 2500)
  --action-timeout-ms <n>      Per-action timeout (default: 180000)
  --connect-timeout-ms <n>     Per-connect timeout (default: 90000)
  --vnc-tls                    Create the VNC profile with Require TLS (VeNCrypt X.509)
  --help                       Show this help

XAXA_E2E_* env vars from the protocol lab select SSH/SFTP/VNC/RDP. Without --require-all,
missing env skips that scenario cleanly.`);
}

export function parseArgs(argv) {
  const opts = {
    app: "src-tauri/target/release/xaxa-terminal",
    out: path.join(os.tmpdir(), "xaxa-soak-report.json"),
    cycles: 10,
    scenarios: ALL_SCENARIOS.join(","),
    requireAll: false,
    // Defaults from the 2026-12-19 local/protocol-lab measurements: total USS growth settled at 0-24 MiB
    // (WebKit GC drops can go negative), while one-time lazy chunks + WebKit delayed release measured up to
    // ~213 MiB above the pre-scenario baseline (local seq 1M, 1 cycle). Leave headroom for GC timing;
    // per-scenario flags (--max-*-mb-<scenario>) or the workflow_dispatch inputs can tighten them.
    // A delayed WebKit collection moves a single closed round by ~50 MiB, so growth compares medians (see
    // growthWindows). Over 23 nightly runs of 10 cycles that gave at most 64 MiB (local) and 71 MiB (SSH).
    // Medians catch a slow leak later than single rounds do; the closed-terminals check covers terminals.
    maxGrowthMb: 80,
    maxRetentionMb: 256,
    // The Rust app process is not subject to WebKit's delayed GC. A FreeRDP/frame-buffer arena kept after
    // close measured ~134 MiB (v0.9.33 fix: malloc_trim); the 256 MiB total-USS limit alone missed that,
    // while post-fix app retention stays at 0-6 MiB. Gate the app process separately.
    maxAppRetentionMb: 64,
    // Five scenarios in one run accumulate WebKit lazy chunks and delayed GC (~286 MiB measured on 24.04);
    // 384 leaves headroom while per-round growth and per-scenario retention stay strict.
    maxGlobalRetentionMb: 384,
    growthByScenario: {},
    retentionByScenario: {},
    appRetentionByScenario: {},
    localLines: 1_000_000,
    sshLines: 1_000_000,
    sftpSizeMb: 32,
    closeWaitMs: 2500,
    settleMaxMs: 30_000,
    settleQuietMs: 1000,
    desktopWaitMs: 2500,
    actionTimeoutMs: 180_000,
    connectTimeoutMs: 90_000,
    baselineWaitMs: 2000,
    vncTls: false,
    help: false,
  };
  const num = (name, raw, { int = false, min = 0 } = {}) => {
    const n = int ? Number.parseInt(raw, 10) : Number.parseFloat(raw);
    if (!Number.isFinite(n) || n < min || (int && String(n) !== String(raw).replace(/^\+/, ""))) {
      throw new Error(`Invalid value for --${name}: ${raw}`);
    }
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      opts.help = true;
      continue;
    }
    if (!token.startsWith("--")) throw new Error(`Unknown argument: ${token}`);
    let name = token.slice(2);
    let value;
    const eq = name.indexOf("=");
    if (eq >= 0) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (name === "require-all" || name === "vnc-tls") {
      opts[name === "require-all" ? "requireAll" : "vncTls"] = value === undefined ? true : value !== "false" && value !== "0";
      continue;
    }
    if (value === undefined) {
      value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for --${name}`);
    }
    const growthSc = name.startsWith("max-growth-mb-") ? name.slice("max-growth-mb-".length) : null;
    const retentionSc = name.startsWith("max-retention-mb-") ? name.slice("max-retention-mb-".length) : null;
    const appRetentionSc = name.startsWith("max-app-retention-mb-") ? name.slice("max-app-retention-mb-".length) : null;
    if (growthSc) {
      if (!ALL_SCENARIOS.includes(growthSc)) throw new Error(`Unknown scenario in --${name}`);
      opts.growthByScenario[growthSc] = num(name, value, { min: 0 });
      continue;
    }
    if (retentionSc) {
      if (!ALL_SCENARIOS.includes(retentionSc)) throw new Error(`Unknown scenario in --${name}`);
      opts.retentionByScenario[retentionSc] = num(name, value, { min: 0 });
      continue;
    }
    if (appRetentionSc) {
      if (!ALL_SCENARIOS.includes(appRetentionSc)) throw new Error(`Unknown scenario in --${name}`);
      opts.appRetentionByScenario[appRetentionSc] = num(name, value, { min: 0 });
      continue;
    }
    switch (name) {
      case "app": opts.app = value; break;
      case "out": opts.out = value; break;
      case "cycles": opts.cycles = num(name, value, { int: true, min: 1 }); break;
      case "scenarios": opts.scenarios = value; break;
      case "max-growth-mb": opts.maxGrowthMb = num(name, value, { min: 0 }); break;
      case "max-retention-mb": opts.maxRetentionMb = num(name, value, { min: 0 }); break;
      case "max-app-retention-mb": opts.maxAppRetentionMb = num(name, value, { min: 0 }); break;
      case "max-global-retention-mb": opts.maxGlobalRetentionMb = num(name, value, { min: 0 }); break;
      case "local-lines": opts.localLines = num(name, value, { int: true, min: 1 }); break;
      case "ssh-lines": opts.sshLines = num(name, value, { int: true, min: 1 }); break;
      case "sftp-size-mb": opts.sftpSizeMb = num(name, value, { min: 1 }); break;
      case "close-wait-ms": opts.closeWaitMs = num(name, value, { int: true, min: 0 }); break;
      case "settle-max-ms": opts.settleMaxMs = num(name, value, { int: true, min: 100 }); break;
      case "settle-quiet-ms": opts.settleQuietMs = num(name, value, { int: true, min: 100 }); break;
      case "desktop-wait-ms": opts.desktopWaitMs = num(name, value, { int: true, min: 0 }); break;
      case "action-timeout-ms": opts.actionTimeoutMs = num(name, value, { int: true, min: 1000 }); break;
      case "connect-timeout-ms": opts.connectTimeoutMs = num(name, value, { int: true, min: 1000 }); break;
      case "baseline-wait-ms": opts.baselineWaitMs = num(name, value, { int: true, min: 0 }); break;
      default: throw new Error(`Unknown option: --${name}`);
    }
  }
  opts.app = path.resolve(opts.app);
  opts.out = path.resolve(opts.out);
  const requested = [...new Set(String(opts.scenarios).split(",").map((s) => s.trim()).filter(Boolean))];
  if (!requested.length) throw new Error("--scenarios is empty");
  const scenarios = [];
  for (const s of requested) {
    if (s === "all") {
      for (const id of ALL_SCENARIOS) if (!scenarios.includes(id)) scenarios.push(id);
    } else if (ALL_SCENARIOS.includes(s)) {
      if (!scenarios.includes(s)) scenarios.push(s);
    } else {
      throw new Error(`Unknown scenario: ${s}`);
    }
  }
  opts.selected = scenarios;
  return opts;
}

let CFG;
if (isMain) {
  try {
    CFG = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[soak] ${e.message}`);
    process.exit(2);
  }
  if (CFG.help) {
    usage();
    process.exit(0);
  }
  if (process.env.XAXA_SOAK_DBUS === "1" && !process.env.DBUS_SESSION_BUS_ADDRESS) {
    console.error("[soak] XAXA_SOAK_DBUS=1 requires DBUS_SESSION_BUS_ADDRESS (run under dbus-run-session)");
    process.exit(2);
  }
}

// ---------- /proc sampling ----------
const rd = (p) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};
const kbField = (txt, key) => {
  const m = txt?.match(new RegExp(`^${key}:\\s+(\\d+)`, "m"));
  return m ? Number(m[1]) : null;
};
function statOf(pid) {
  const s = rd(`/proc/${pid}/stat`);
  if (!s) return null;
  const closeIdx = s.lastIndexOf(")");
  if (closeIdx < 0) return null;
  const rest = s.slice(closeIdx + 2).split(" ");
  // after ") ": fields 3.. ; rest[1]=ppid (4), rest[11]=utime (14), rest[12]=stime (15)
  return {
    state: rest[0],
    ppid: Number(rest[1]),
    ticks: Number(rest[11]) + Number(rest[12]),
    comm: s.slice(s.indexOf("(") + 1, closeIdx),
  };
}
function childrenMap() {
  const map = new Map();
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    const st = statOf(d);
    if (!st) continue;
    if (!map.has(st.ppid)) map.set(st.ppid, []);
    map.get(st.ppid).push(Number(d));
  }
  return map;
}
function tree(root) {
  const kids = childrenMap();
  const out = [];
  const walk = (p) => {
    out.push(p);
    for (const c of kids.get(p) ?? []) walk(c);
  };
  walk(root);
  return out;
}
function kindOf(comm, pid, root) {
  if (pid === root) return "app";
  if (/WebKitWebProces|WebKitWebProc/.test(comm)) return "web";
  if (/WebKitNetworkPr/.test(comm)) return "network";
  if (/WebKitGPU/.test(comm)) return "gpu";
  if (comm === "bwrap" || comm === "xdg-dbus-proxy") return "sandbox";
  if (/^(sh|dash|bash|zsh|fish|seq|cat|printf|kill)$/.test(comm)) return "shell";
  return "other";
}
function sampleProc(pid, root) {
  const st = statOf(pid);
  if (!st) return null;
  const status = rd(`/proc/${pid}/status`);
  const smaps = rd(`/proc/${pid}/smaps_rollup`);
  let fds = null;
  try {
    fds = readdirSync(`/proc/${pid}/fd`).length;
  } catch {}
  return {
    pid,
    comm: st.comm,
    kind: kindOf(st.comm, pid, root),
    state: st.state,
    rssKb: kbField(status, "VmRSS"),
    rssAnonKb: kbField(status, "RssAnon"),
    hwmKb: kbField(status, "VmHWM"),
    pssKb: kbField(smaps, "Pss"),
    pssAnonKb: kbField(smaps, "Pss_Anon"),
    // USS: unaffected by sharing with other processes (other WebKit instances, agents)
    ussKb: (kbField(smaps, "Private_Clean") ?? 0) + (kbField(smaps, "Private_Dirty") ?? 0),
    threads: kbField(status, "Threads"),
    fds,
    ticks: st.ticks,
  };
}
function emptyBucket() {
  return { n: 0, pssKb: 0, ussKb: 0, rssKb: 0, rssAnonKb: 0, pssAnonKb: 0, threads: 0, fds: 0, ticks: 0 };
}
function sampleTree(root, label) {
  const procs = tree(root).map((p) => sampleProc(p, root)).filter(Boolean);
  const total = emptyBucket();
  const byKind = {};
  for (const p of procs) {
    const b = (byKind[p.kind] ??= emptyBucket());
    b.n++;
    for (const k of ["pssKb", "ussKb", "rssKb", "rssAnonKb", "pssAnonKb", "threads", "fds", "ticks"]) b[k] += p[k] ?? 0;
    total.n++;
    for (const k of ["pssKb", "ussKb", "rssKb", "rssAnonKb", "pssAnonKb", "threads", "fds", "ticks"]) total[k] += p[k] ?? 0;
  }
  return { label, t: Date.now(), total, byKind, procs };
}
function cpuBetween(a, b) {
  const dt = (b.t - a.t) / 1000;
  if (!(dt > 0)) return { seconds: 0, totalPct: 0, byKind: {} };
  const before = new Map(a.procs.map((p) => [p.pid, p.ticks]));
  const per = b.procs.map((p) => ({
    pid: p.pid,
    comm: p.comm,
    kind: p.kind,
    cpuPct: (100 * (p.ticks - (before.get(p.pid) ?? 0))) / HZ / dt,
  }));
  const byKind = {};
  for (const p of per) byKind[p.kind] = (byKind[p.kind] ?? 0) + p.cpuPct;
  return { seconds: dt, totalPct: per.reduce((s, p) => s + p.cpuPct, 0), byKind };
}
function compactSample(s, extra = {}) {
  return {
    label: s.label,
    t: s.t,
    total: s.total,
    byKind: s.byKind,
    ...extra,
  };
}
function summarySample(s) {
  const app = s.byKind.app;
  const web = s.byKind.web;
  const net = s.byKind.network;
  return {
    label: s.label,
    t: s.t,
    total: s.total,
    byKind: s.byKind,
    app: app ? { ussKb: app.ussKb, rssAnonKb: app.rssAnonKb, threads: app.threads, fds: app.fds } : null,
    web: web ? { ussKb: web.ussKb, rssAnonKb: web.rssAnonKb, threads: web.threads, fds: web.fds, n: web.n } : null,
    network: net ? { ussKb: net.ussKb, rssAnonKb: net.rssAnonKb, threads: net.threads, fds: net.fds } : null,
    shells: s.byKind.shell?.n ?? 0,
  };
}
function publicSample(s, { processDetails = false, extra = {} } = {}) {
  return {
    ...compactSample(s, extra),
    ...(processDetails
      ? {
          processes: s.procs.map((p) => ({
            pid: p.pid,
            comm: p.comm,
            kind: p.kind,
            ussKb: p.ussKb,
            rssAnonKb: p.rssAnonKb,
            rssKb: p.rssKb,
            pssKb: p.pssKb,
            threads: p.threads,
            fds: p.fds,
          })),
        }
      : {}),
  };
}
function peakTracker() {
  const zero = () => ({ ussKb: 0, rssAnonKb: 0, rssKb: 0, threads: 0, fds: 0, n: 0 });
  return {
    total: zero(),
    byKind: {},
    observe(s) {
      for (const k of ["ussKb", "rssAnonKb", "rssKb", "threads", "fds", "n"]) {
        this.total[k] = Math.max(this.total[k] ?? 0, s.total[k] ?? 0);
      }
      for (const [kind, b] of Object.entries(s.byKind)) {
        const target = (this.byKind[kind] ??= zero());
        for (const k of ["ussKb", "rssAnonKb", "rssKb", "threads", "fds", "n"]) {
          target[k] = Math.max(target[k] ?? 0, b[k] ?? 0);
        }
      }
    },
  };
}
function compactActive(s, elapsedMs) {
  const app = s.byKind.app;
  const web = s.byKind.web;
  const net = s.byKind.network;
  return {
    ms: Math.round(elapsedMs),
    totalUssKb: s.total.ussKb,
    totalRssAnonKb: s.total.rssAnonKb,
    totalRssKb: s.total.rssKb,
    appUssKb: app?.ussKb ?? 0,
    appRssAnonKb: app?.rssAnonKb ?? 0,
    webUssKb: web?.ussKb ?? 0,
    webRssAnonKb: web?.rssAnonKb ?? 0,
    networkUssKb: net?.ussKb ?? 0,
    threads: s.total.threads,
    fds: s.total.fds,
    procs: s.total.n,
  };
}
const mib = (kb) => kb / 1024;

// ---------- environment / app ----------
let h = null;
let By, Key, button, click, field, label, text, type, visible, waitFor;
let typeInTerminal, searchTerminal;
let APP = CFG?.app;
let OUT = CFG?.out;
let xvfbProc = null;
let driver = null;
let rootPid = null;
let baseline = null;
let report;
let exitCode = 1;

function envMissing(id) {
  const missing = (...names) => names.filter((n) => !process.env[n] || !process.env[n].trim());
  if (id === "ssh" || id === "sftp") return missing("XAXA_E2E_SSH", "XAXA_E2E_USER", "XAXA_E2E_PASSWORD");
  if (id === "vnc") return missing("XAXA_E2E_VNC", "XAXA_E2E_VNC_PASSWORD");
  if (id === "rdp") return missing("XAXA_E2E_RDP", "XAXA_E2E_RDP_USER", "XAXA_E2E_RDP_PASSWORD");
  return [];
}
function parseHostPort(value, defaultPort) {
  const v = String(value).trim();
  if (!v) throw new Error("empty host:port");
  let host, port = defaultPort;
  if (v.startsWith("[")) {
    const m = v.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (!m) throw new Error(`invalid host:port: ${v}`);
    host = m[1];
    if (m[2]) port = Number(m[2]);
  } else {
    const first = v.indexOf(":");
    const last = v.lastIndexOf(":");
    if (last > 0 && first === last && /^\d+$/.test(v.slice(last + 1))) {
      host = v.slice(0, last);
      port = Number(v.slice(last + 1));
    } else host = v;
  }
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid host:port: ${v}`);
  return { host, port };
}
function thresholdsFor(id) {
  return {
    maxGrowthMb: CFG.growthByScenario[id] ?? CFG.maxGrowthMb,
    maxRetentionMb: CFG.retentionByScenario[id] ?? CFG.maxRetentionMb,
    maxAppRetentionMb: CFG.appRetentionByScenario[id] ?? CFG.maxAppRetentionMb,
  };
}

function initReport() {
  const scenarios = {};
  const skipped = [];
  const failed = [];
  for (const id of CFG.selected) {
    const entry = {
      id,
      status: "pending",
      engine: null,
      pass: null,
      error: null,
      skipReason: null,
      missingEnv: [],
      thresholds: thresholdsFor(id),
      cyclesRequested: CFG.cycles,
      cyclesCompleted: 0,
      baseline: null,
      series: [],
      activeSeries: [],
      rounds: [],
      comparisons: null,
      checks: [],
      resources: null,
      timings: {},
    };
    for (const name of envMissing(id)) entry.missingEnv.push(name);
    if (entry.missingEnv.length) {
      const reason = `missing env: ${entry.missingEnv.join(", ")}`;
      if (CFG.requireAll) {
        entry.status = "failed";
        entry.pass = false;
        entry.error = `required env missing: ${entry.missingEnv.join(", ")}`;
        entry.skipReason = reason;
        failed.push(id);
      } else {
        entry.status = "skipped";
        entry.pass = null;
        entry.skipReason = reason;
        skipped.push({ scenario: id, reason });
      }
    }
    scenarios[id] = entry;
  }
  return {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    platform: { os: process.platform, arch: process.arch, release: os.release(), node: process.version },
    config: {
      app: APP,
      out: OUT,
      cycles: CFG.cycles,
      scenarios: CFG.selected,
      requireAll: CFG.requireAll,
      localLines: CFG.localLines,
      sshLines: CFG.sshLines,
      sftpSizeMb: CFG.sftpSizeMb,
      closeWaitMs: CFG.closeWaitMs,
      settleMaxMs: CFG.settleMaxMs,
      settleQuietMs: CFG.settleQuietMs,
      desktopWaitMs: CFG.desktopWaitMs,
      actionTimeoutMs: CFG.actionTimeoutMs,
      connectTimeoutMs: CFG.connectTimeoutMs,
      vncTls: CFG.vncTls,
      freerdpBridge: process.env.XAXA_FREERDP_BRIDGE ?? null,
      display: process.env.DISPLAY ?? null,
    },
    thresholds: {
      default: {
        maxGrowthMb: CFG.maxGrowthMb,
        maxRetentionMb: CFG.maxRetentionMb,
        maxAppRetentionMb: CFG.maxAppRetentionMb,
        maxGlobalRetentionMb: CFG.maxGlobalRetentionMb,
      },
      byScenario: Object.fromEntries(CFG.selected.map((id) => [id, thresholdsFor(id)])),
    },
    baseline: null,
    scenarios,
    skipped,
    overall: { pass: null, failedScenarios: failed, skippedScenarios: skipped.map((s) => s.scenario), durationMs: null, error: null },
  };
}

function isReadyToRun(id) {
  return report.scenarios[id].status === "pending";
}

// ---------- settlement/sampling helpers ----------
function assertAppAlive() {
  if (!rootPid || (!statOf(rootPid) && !report.overall.error)) {
    throw new Error("app process is not running");
  }
}
async function settle(label, { quietPct = 3, maxMs = CFG.settleMaxMs, quietMs = CFG.settleQuietMs, interval = 250, onSample } = {}) {
  assertAppAlive();
  const start = Date.now();
  let prev = sampleTree(rootPid, label);
  onSample?.(prev, 0);
  let quietSince = null;
  while (Date.now() - start < maxMs) {
    await sleep(interval);
    assertAppAlive();
    const cur = sampleTree(rootPid, label);
    onSample?.(cur, Date.now() - start);
    const pct = cpuBetween(prev, cur).totalPct;
    if (pct < quietPct) {
      if (quietSince === null) quietSince = Date.now();
      if (Date.now() - quietSince >= quietMs) return { sample: cur, quiet: true, waitedMs: Date.now() - start, cpuPct: cpuBetween(prev, cur).totalPct };
    } else {
      quietSince = null;
    }
    prev = cur;
  }
  assertAppAlive();
  const cur = sampleTree(rootPid, label);
  return { sample: cur, quiet: false, waitedMs: Date.now() - start, cpuPct: null };
}

// ---------- UI helpers ----------
const profileRow = (name) => By.xpath(`//nav[@aria-label="Session list"]//span[normalize-space()="${name}"]`);
const tabsLocator = () => By.css("header [data-tab]");

async function profileMenu(name, item) {
  await click(driver, By.xpath(`//nav[@aria-label="Session list"]//button[.//span[normalize-space()="${name}"]]`));
  await click(driver, label(`More actions: ${name}`));
  await click(driver, h.menuItem(item));
}
async function closeAllTabs() {
  for (let guard = 0; guard < 20; guard++) {
    const els = await driver.findElements(tabsLocator());
    if (!els.length) return;
    const n = els.length;
    await click(driver, By.css('[aria-label^="Close tab"]'));
    await waitFor(async () => (await driver.findElements(tabsLocator())).length < n, { timeout: 10_000, message: "tab closed" });
  }
  throw new Error("could not close all tabs");
}
async function createProfile({ name, protocol = "ssh", host, port, username, vncTls = false }) {
  await click(driver, label("New session"));
  await visible(driver, By.css('dialog[open]'), { timeout: 15_000 });
  await type(driver, field("Name"), name);
  if (protocol !== "ssh") {
    await driver.executeScript(
      "const el = document.getElementById('pf-protocol'); el.value = arguments[0]; el.dispatchEvent(new Event('change', { bubbles: true }));",
      protocol,
    );
    await sleep(200);
    if (protocol === "rdp") await visible(driver, field("Username"), { timeout: 10_000 });
  }
  await type(driver, field("Host"), host);
  await type(driver, field("Port"), String(port));
  if (protocol !== "vnc") await type(driver, field("Username"), username);
  if (protocol === "vnc" && vncTls) {
    // Require TLS (VeNCrypt X.509) checkbox lives in the desktop settings <details>
    const tlsChecked = await driver.executeScript(`
      const label = [...document.querySelectorAll('#profile-form label')].find(l => /Require TLS/i.test(l.textContent || ''));
      const cb = label?.querySelector('input[type="checkbox"]');
      if (!cb) return false;
      if (!cb.checked) cb.click();
      return cb.checked;
    `);
    if (!tlsChecked) throw new Error("--vnc-tls: Require TLS checkbox not found or could not be checked");
    await sleep(100);
  }
  await click(driver, By.css('#profile-form [type="submit"], button[form="profile-form"]'));
  await visible(driver, profileRow(name), { timeout: 15_000 });
  await waitFor(async () => !(await driver.findElements(By.css("dialog[open]"))).length, { message: "profile dialog closed" });
}
async function uiState() {
  return driver.executeScript(`
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
    };
    const dialogs = [...document.querySelectorAll('dialog[open]')].filter(vis);
    const dialog = dialogs[0] || null;
    const connecting = [...document.querySelectorAll('[role=status]')].some(el => vis(el) && /Connecting/i.test(el.textContent || ''));
    const xterm = [...document.querySelectorAll('.xterm-screen')].some(vis);
    const remoteSection = [...document.querySelectorAll('section[aria-label="Remote files"]')].find(vis) || null;
    const remotePathEl = remoteSection ? [...remoteSection.querySelectorAll('[aria-label="Remote path"]')].find(vis) : null;
    const desktopCanvas = [...document.querySelectorAll('canvas[aria-label^="Remote desktop:"]')].some(vis);
    const tabs = [...document.querySelectorAll('header [data-tab]')].length;
    const errors = [...document.querySelectorAll('.toast')].filter(vis).map(el => (el.textContent || '').trim()).join(' | ');
    return {
      dialogCount: dialogs.length,
      dialogLabel: dialog ? (dialog.getAttribute('aria-label') || dialog.querySelector('h2')?.textContent || '') : '',
      dialogs: dialogs.map(d => d.getAttribute('aria-label') || ''),
      connecting, xterm,
      remoteFiles: !!remoteSection,
      remotePath: remotePathEl ? remotePathEl.value : '',
      desktopCanvas, tabs, errors,
    };
  `);
}
async function clickElement(el, message) {
  await waitFor(async () => {
    await el.click();
    return true;
  }, { timeout: 8000, message });
}
async function handleDialogs(secret, state) {
  // Password prompt (#secret-form)
  const secretEls = await driver.findElements(By.css("#secret"));
  for (const el of secretEls) {
    if (!(await el.isDisplayed().catch(() => false))) continue;
    if (Date.now() - state.lastSecretAt < 600) return false;
    state.secretAttempts++;
    if (state.secretAttempts > 4) throw new Error("password prompt repeated too many times");
    await el.clear();
    await el.sendKeys(secret);
    const submit = await visible(driver, By.css('button[type="submit"][form="secret-form"]'), { timeout: 5000 });
    await clickElement(submit, "connect submit");
    state.lastSecretAt = Date.now();
    return true;
  }
  const dialogs = await driver.findElements(By.css("dialog[open]"));
  for (const dlg of dialogs) {
    if (!(await dlg.isDisplayed().catch(() => false))) continue;
    const buttons = await dlg.findElements(By.css("button"));
    for (const b of buttons) {
      if (!(await b.isDisplayed().catch(() => false))) continue;
      const t = (await b.getText()).trim();
      if (t === "Trust and connect" || t === "Replace key and connect" || t === "Trust this certificate") {
        if (t !== "Trust and connect" && !(await b.isEnabled().catch(() => false))) {
          const cbs = await dlg.findElements(By.css('input[type="checkbox"]'));
          for (const cb of cbs) {
            if (await cb.isDisplayed().catch(() => false)) {
              if (!(await cb.isSelected().catch(() => true))) await cb.click().catch(() => {});
            }
          }
        }
        await waitFor(() => b.isEnabled().catch(() => false), { timeout: 5000, message: `enabled: ${t}` });
        await clickElement(b, `dialog action: ${t}`);
        return true;
      }
    }
  }
  return false;
}
async function driveConnection({ secret, success, timeout = CFG.connectTimeoutMs }) {
  const started = Date.now();
  const state = { lastSecretAt: 0, secretAttempts: 0 };
  let stableSince = null;
  while (Date.now() - started < timeout) {
    const st = await uiState();
    if (st.tabs === 0 && Date.now() - started > 1500) {
      throw new Error(`tab closed before connecting (${st.errors || "no error toast"})`);
    }
    if (await handleDialogs(secret, state)) {
      stableSince = null;
      await sleep(250);
      continue;
    }
    if (success(st) && st.dialogCount === 0 && !st.connecting) {
      if (stableSince === null) stableSince = Date.now();
      else if (Date.now() - stableSince >= 400) return st;
    } else stableSince = null;
    await sleep(200);
  }
  throw new Error(`connect timeout; ui=${JSON.stringify(await uiState())}`);
}

function startActiveSampler(roundPeak, activeSeries, roundNo) {
  let stopped = false;
  let lastRecord = 0;
  const started = Date.now();
  const timer = setInterval(() => {
    if (stopped) return;
    try {
      const s = sampleTree(rootPid, `round ${roundNo} active`);
      roundPeak.observe(s);
      const now = Date.now();
      if (now - lastRecord >= 500) {
        lastRecord = now;
        activeSeries.push({ round: roundNo, ...compactActive(s, now - started) });
      }
    } catch {}
  }, 250);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

// ---------- scenarios ----------
async function runLocalRound(roundNo) {
  const t0 = Date.now();
  const flag = path.join(h.home, `soak-local-${process.pid}-${roundNo}.done`);
  try { rmSync(flag, { force: true }); } catch {}
  await click(driver, label("New local terminal"));
  await visible(driver, By.css(".xterm-screen"), { timeout: 20_000 });
  await waitFor(() => sampleTree(rootPid, "wait shell").procs.some((p) => p.kind === "shell"), {
    timeout: 15_000,
    message: "local shell started",
  });
  const openAt = Date.now();
  const roundPeak = peakTracker();
  const activeSamples = [];
  const stopSampler = startActiveSampler(roundPeak, activeSamples, roundNo);
  const cmd = `seq 1 ${CFG.localLines}; : > '${flag.replace(/'/g, `'\\''`)}'\n`;
  await typeInTerminal(driver, cmd);
  const tSend = Date.now();
  let flagAt = null;
  const waitStart = Date.now();
  try {
    while (Date.now() - waitStart < CFG.actionTimeoutMs) {
      await sleep(100);
      if (existsSync(flag)) { flagAt = Date.now(); break; }
    }
    if (flagAt === null) throw new Error("local large output did not finish (flag file missing)");
    stopSampler();
    const settled = await settle(`round ${roundNo} open`, {
      quietPct: 5,
      maxMs: CFG.settleMaxMs,
      onSample(s) { roundPeak.observe(s); },
    });
    const open = settled.sample;
    const tOpen = Date.now();
    await trackTerminals();
    await closeAllTabs();
    await sleep(CFG.closeWaitMs);
    const closedSettled = await settle(`round ${roundNo} closed`, { quietPct: 3 });
    const closed = closedSettled.sample;
    roundPeak.observe(closed);
    return {
      series: [publicSample(open, { extra: { round: roundNo, phase: "open" } }), publicSample(closed, { processDetails: true, extra: { round: roundNo, phase: "closed" } })],
      activeSeries: activeSamples,
      summary: {
        round: roundNo,
        timings: { openMs: openAt - t0, outputMs: tSend - openAt, flagMs: flagAt - t0, settleMs: settled.waitedMs, closeMs: Date.now() - t0 },
        open: summarySample(open),
        closed: summarySample(closed),
        peak: roundPeak,
      },
    };
  } finally {
    stopSampler();
    // make sure the flag is not left around if we failed before creation
    try { rmSync(flag, { force: true }); } catch {}
  }
}

async function runSshRound(roundNo, profileName) {
  const t0 = Date.now();
  await profileMenu(profileName, "SSH terminal");
  await driveConnection({
    secret: process.env.XAXA_E2E_PASSWORD,
    success: (st) => st.xterm && !st.connecting,
  });
  const readyMarker = `soak-ssh-ready-${process.pid}-${Date.now()}`;
  let ready = false;
  const readyEnd = Date.now() + Math.min(CFG.connectTimeoutMs, 45_000);
  while (Date.now() < readyEnd) {
    try {
      await typeInTerminal(driver, `printf '%s\\n' '${readyMarker}'\n`);
      await searchTerminal(driver, readyMarker, 2000);
      ready = true;
      break;
    } catch {}
    await sleep(300);
  }
  if (!ready) throw new Error("SSH shell did not become ready");
  const outputAt = Date.now();
  const doneMarker = `soak-ssh-done-${process.pid}-${roundNo}-${Date.now()}`;
  const roundPeak = peakTracker();
  const activeSamples = [];
  const stopSampler = startActiveSampler(roundPeak, activeSamples, roundNo);
  try {
    await typeInTerminal(driver, `seq 1 ${CFG.sshLines}; printf '%s\\n' '${doneMarker}'\n`);
    await searchTerminal(driver, doneMarker, CFG.actionTimeoutMs);
    const settled = await settle(`round ${roundNo} open`, {
      quietPct: 5,
      maxMs: CFG.settleMaxMs,
      onSample(s) { roundPeak.observe(s); },
    });
    const open = settled.sample;
    stopSampler();
    await trackTerminals();
    await closeAllTabs();
    await sleep(CFG.closeWaitMs);
    const closedSettled = await settle(`round ${roundNo} closed`, { quietPct: 3 });
    const closed = closedSettled.sample;
    roundPeak.observe(closed);
    return {
      series: [publicSample(open, { extra: { round: roundNo, phase: "open" } }), publicSample(closed, { processDetails: true, extra: { round: roundNo, phase: "closed" } })],
      activeSeries: activeSamples,
      summary: {
        round: roundNo,
        timings: { connectMs: outputAt - t0, sshelMs: Date.now() - t0, openMs: Date.now() - t0 },
        open: summarySample(open),
        closed: summarySample(closed),
        peak: roundPeak,
      },
    };
  } finally {
    stopSampler();
  }
}

async function writeLargeFile(file, bytes) {
  const fd = openSync(file, "w");
  try {
    const chunk = Buffer.alloc(Math.min(bytes, 1024 * 1024), 0x5a);
    let left = bytes;
    while (left > 0) {
      const n = Math.min(left, chunk.length);
      writeSync(fd, chunk, 0, n);
      left -= n;
    }
  } finally {
    closeSync(fd);
  }
}
async function runSftpRound(roundNo, profileName, fileBase, localDir) {
  const t0 = Date.now();
  await profileMenu(profileName, "SFTP");
  await driveConnection({
    secret: process.env.XAXA_E2E_PASSWORD,
    success: (st) => st.remoteFiles && st.remotePath.startsWith("/") && !st.connecting,
  });
  const remoteLoadedAt = Date.now();
  // Navigate the local pane to the prepared directory.
  const localPane = await visible(driver, label("Local files"), { timeout: 20_000 });
  await localPane.findElement(label("Edit path")).click();
  const pathInput = await type(driver, label("Local path"), localDir);
  await pathInput.sendKeys(Key.ENTER);
  await visible(driver, By.css(`table[aria-label="Local file list"] td[title="${fileBase}"]`), { timeout: 20_000 });
  const localAt = Date.now();
  // Select the local file and click the center Upload button.
  const cell = await visible(driver, By.css(`table[aria-label="Local file list"] td[title="${fileBase}"]`));
  await clickElement(cell, "select local file");
  await click(driver, label("Upload"));
  await visible(driver, By.css('dialog[aria-label="Confirm upload"]'), { timeout: 10_000 });
  await click(driver, By.xpath('//dialog[@aria-label="Confirm upload"]//button[normalize-space()="Upload 1 item"]'));
  const confirmAt = Date.now();
  const roundPeak = peakTracker();
  const activeSamples = [];
  const stopSampler = startActiveSampler(roundPeak, activeSamples, roundNo);
  try {
    const transferStart = Date.now();
    let completed = false;
    let overwriteClicked = false;
    while (Date.now() - transferStart < CFG.actionTimeoutMs) {
      const owDialogs = await driver.findElements(By.css('dialog[aria-label="File already exists"]'));
      for (const dlg of owDialogs) {
        if (!(await dlg.isDisplayed().catch(() => false))) continue;
        if (!overwriteClicked) {
          const owBtn = await dlg.findElement(By.xpath('.//button[normalize-space()="Overwrite"]'));
          await clickElement(owBtn, "overwrite upload");
          overwriteClicked = true;
          await sleep(200);
        }
        break;
      }
      const status = await driver.executeScript(`
        const isVis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden'; };
        const sections = [...document.querySelectorAll('section[aria-label="Transfers"]')].filter(isVis);
        const txt = sections.map(s => s.textContent || '').join(' | ');
        const live = [...document.querySelectorAll('[aria-live="polite"]')].map(e => e.textContent || '').join(' ');
        return { txt, live };
      `);
      if (
        status.live.includes(`${fileBase} completed`) ||
        (status.txt.includes(fileBase) && /\bCompleted\b/.test(status.txt))
      ) {
        completed = true;
        break;
      }
      if (
        status.live.includes(`${fileBase} failed`) ||
        status.live.includes(`${fileBase} finished with failures`) ||
        /\bError\b/.test(status.txt)
      ) {
        throw new Error(`SFTP upload failed: ${status.live || status.txt}`);
      }
      await sleep(200);
    }
    if (!completed) throw new Error("SFTP transfer did not complete");
    // Ensure the remote listing shows the file (transfer end refreshes the pane).
    await visible(driver, By.css(`table[aria-label="Remote file list"] td[title="${fileBase}"]`), { timeout: 15_000 });
    const transferDoneAt = Date.now();
    const settled = await settle(`round ${roundNo} open`, {
      quietPct: 3,
      maxMs: CFG.settleMaxMs,
      onSample(s) { roundPeak.observe(s); },
    });
    const open = settled.sample;
    stopSampler();
    await closeAllTabs();
    await sleep(CFG.closeWaitMs);
    const closedSettled = await settle(`round ${roundNo} closed`, { quietPct: 3 });
    const closed = closedSettled.sample;
    roundPeak.observe(closed);
    return {
      series: [publicSample(open, { extra: { round: roundNo, phase: "open" } }), publicSample(closed, { processDetails: true, extra: { round: roundNo, phase: "closed" } })],
      activeSeries: activeSamples,
      summary: {
        round: roundNo,
        timings: { connectMs: remoteLoadedAt - t0, localMs: localAt - remoteLoadedAt, uploadMs: transferDoneAt - confirmAt, settleMs: settled.waitedMs },
        open: summarySample(open),
        closed: summarySample(closed),
        peak: roundPeak,
      },
    };
  } finally {
    stopSampler();
  }
}

async function runDesktopRound(roundNo, profileName, protocol, password, entry) {
  const t0 = Date.now();
  await profileMenu(profileName, protocol === "vnc" ? "VNC" : "RDP");
  await driveConnection({
    secret: password,
    success: (st) => st.desktopCanvas && !st.connecting,
  });
  const connectedAt = Date.now();
  if (protocol === "rdp" && entry && !entry.engine) {
    const engine = await driver.executeAsyncScript(
      "const cb = arguments[arguments.length - 1]; try { window.__TAURI_INTERNALS__.invoke('rdp_embedded_engine').then((v) => cb(String(v)), (e) => cb('ERR:' + e)); } catch (e) { cb('ERR:' + e); }",
    );
    entry.engine = String(engine);
    if (process.env.XAXA_REQUIRE_FREERDP3 === "1" && entry.engine !== "FreeRDP 3") {
      await closeAllTabs().catch(() => {});
      throw new Error(`RDP requires the FreeRDP 3 engine, got ${entry.engine}`);
    }
  }
  const roundPeak = peakTracker();
  const activeSamples = [];
  const stopSampler = startActiveSampler(roundPeak, activeSamples, roundNo);
  try {
    await sleep(Math.max(CFG.desktopWaitMs, 300));
    stopSampler();
    const open = sampleTree(rootPid, `round ${roundNo} open`);
    roundPeak.observe(open);
    const openAt = Date.now();
    // Disconnect explicitly (clean session close), then close the tab. A missing/broken Disconnect control fails.
    let disconnectedAt = Date.now();
    let disconnectError = null;
    try {
      const disconnectEl = await visible(driver, label("Disconnect"), { timeout: 5000 });
      await clickElement(disconnectEl, "desktop disconnect");
      await waitFor(async () => !(await uiState()).desktopCanvas, { timeout: 15_000, message: "desktop disconnected" });
    } catch (e) {
      disconnectError = e;
      throw e;
    } finally {
      disconnectedAt = Date.now();
      if (disconnectError) {
        // Best effort on the failure path; the scenario still fails with the original disconnect error.
        await closeAllTabs().catch((e) => log(`round ${roundNo} ${protocol}: tab cleanup failed: ${e.message}`));
      } else {
        // A tab that stays open means the desktop session is still alive; fail the round instead of
        // recording a "closed" sample that still contains it.
        await closeAllTabs();
      }
    }
    await sleep(CFG.closeWaitMs);
    const closedSettled = await settle(`round ${roundNo} closed`, { quietPct: 3 });
    const closed = closedSettled.sample;
    roundPeak.observe(closed);
    return {
      series: [publicSample(open, { extra: { round: roundNo, phase: "open" } }), publicSample(closed, { processDetails: true, extra: { round: roundNo, phase: "closed" } })],
      activeSeries: activeSamples,
      summary: {
        round: roundNo,
        timings: { connectMs: connectedAt - t0, observeMs: openAt - connectedAt, disconnectMs: disconnectedAt - openAt, settleMs: closedSettled.waitedMs },
        open: summarySample(open),
        closed: summarySample(closed),
        peak: roundPeak,
      },
    };
  } finally {
    stopSampler();
  }
}

/** How many closed terminals may still wait for garbage collection at the end of a scenario. */
const MAX_LIVE_TERMINALS = 3;

/** Remembers the open terminals weakly, to see after the scenario whether the closed ones were collected. */
async function trackTerminals() {
  await driver.executeScript(`
    const seen = (window.__soakTerminals ??= []);
    for (const el of document.querySelectorAll('.xterm')) {
      if (!seen.some((ref) => ref.deref() === el)) seen.push(new WeakRef(el));
    }
  `);
}
/** Terminals opened and still in memory with every tab closed. Allocates garbage while over the limit: WebKit collects late when idle. */
async function countTerminals({ timeout = 30_000 } = {}) {
  const until = Date.now() + timeout;
  for (;;) {
    const count = await driver.executeScript(`
      const seen = window.__soakTerminals ?? [];
      return { opened: seen.length, alive: seen.filter((ref) => ref.deref()).length };
    `);
    if (count.alive <= MAX_LIVE_TERMINALS || Date.now() >= until) return count;
    await driver.executeScript("for (let i = 0; i < 20; i++) new Array(500000).fill(i).map((v) => ({ v }));");
    await sleep(1000);
  }
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * Rounds whose medians are compared for growth: up to three from the second round on, and as many at the end.
 * The first round is left out because one-time lazy loading is not finished there. Too few rounds: first vs last.
 */
export function growthWindows(rounds) {
  const size = Math.min(3, Math.floor((rounds.length - 1) / 2));
  if (size < 1) return { early: rounds.slice(0, 1), late: rounds.slice(-1) };
  return { early: rounds.slice(1, 1 + size), late: rounds.slice(-size) };
}

export function finalizeScenario(entry) {
  if (!entry.rounds.length) {
    entry.pass = false;
    if (entry.status !== "failed") entry.status = "failed";
    return;
  }
  const first = entry.rounds[0].closed;
  const last = entry.rounds[entry.rounds.length - 1].closed;
  const base = entry.baselineSample ?? baseline;
  const { early, late } = growthWindows(entry.rounds);
  const medianGrowth = (pick) => Math.round(median(late.map((r) => pick(r.closed))) - median(early.map((r) => pick(r.closed))));
  const growthKb = medianGrowth((s) => s.total.ussKb);
  const retentionKb = last.total.ussKb - base.total.ussKb;
  const anonGrowthKb = last.total.rssAnonKb - first.total.rssAnonKb;
  const anonRetentionKb = last.total.rssAnonKb - base.total.rssAnonKb;
  const limits = entry.thresholds;
  const maxGrowthKb = Math.round(limits.maxGrowthMb * 1024);
  const maxRetentionKb = Math.round(limits.maxRetentionMb * 1024);
  const threadDelta = last.total.threads - first.total.threads;
  const fdDelta = last.total.fds - first.total.fds;
  const leftoverShells = last.byKind.shell?.n ?? 0;
  const THREAD_TOLERANCE = 8;
  const FD_TOLERANCE = 8;
  // Resource retention against the scenario baseline, not just last-vs-first growth: a session that
  // leaks threads/fds/private memory once (first closed already holds it) has zero growth between rounds.
  const appBase = base.byKind.app;
  const appLast = last.byKind.app;
  const appRetentionKb = (appLast?.ussKb ?? 0) - (appBase?.ussKb ?? 0);
  const appThreadRetention = (appLast?.threads ?? 0) - (appBase?.threads ?? 0);
  const appFdRetention = (appLast?.fds ?? 0) - (appBase?.fds ?? 0);
  const maxAppRetentionKb = Math.round((entry.thresholds.maxAppRetentionMb ?? CFG?.maxAppRetentionMb ?? 64) * 1024);
  entry.checks = [
    {
      name: "accumulation",
      metric: "total-uss",
      description: "median closed USS of the last rounds - median closed USS of the early rounds",
      actualKb: growthKb,
      limitKb: maxGrowthKb,
      actualMiB: mib(growthKb),
      limitMiB: limits.maxGrowthMb,
      pass: growthKb <= maxGrowthKb,
    },
    {
      name: "retention",
      metric: "total-uss",
      description: "last round closed USS - baseline USS",
      actualKb: retentionKb,
      limitKb: maxRetentionKb,
      actualMiB: mib(retentionKb),
      limitMiB: limits.maxRetentionMb,
      pass: retentionKb <= maxRetentionKb,
    },
    {
      name: "app-retention",
      metric: "app-uss",
      description: "last round closed app (Rust) USS - baseline app USS",
      actualKb: appRetentionKb,
      limitKb: maxAppRetentionKb,
      actualMiB: mib(appRetentionKb),
      limitMiB: maxAppRetentionKb / 1024,
      pass: appRetentionKb <= maxAppRetentionKb,
    },
    {
      name: "thread-accumulation",
      metric: "threads",
      description: "last round closed threads - first round closed threads",
      actual: threadDelta,
      limit: THREAD_TOLERANCE,
      pass: threadDelta <= THREAD_TOLERANCE,
    },
    {
      name: "fd-accumulation",
      metric: "fds",
      description: "last round closed fds - first round closed fds",
      actual: fdDelta,
      limit: FD_TOLERANCE,
      pass: fdDelta <= FD_TOLERANCE,
    },
    {
      name: "app-thread-retention",
      metric: "app-threads",
      description: "last round closed app threads - baseline app threads",
      actual: appThreadRetention,
      limit: THREAD_TOLERANCE,
      pass: appThreadRetention <= THREAD_TOLERANCE,
    },
    {
      name: "app-fd-retention",
      metric: "app-fds",
      description: "last round closed app fds - baseline app fds",
      actual: appFdRetention,
      limit: FD_TOLERANCE,
      pass: appFdRetention <= FD_TOLERANCE,
    },
    {
      name: "leftover-shells",
      metric: "shells",
      description: "shell processes still alive after closing all tabs",
      actual: leftoverShells,
      limit: 0,
      pass: leftoverShells === 0,
    },
  ];
  if (entry.terminals) {
    entry.checks.push({
      name: "closed-terminals",
      metric: "live-terminals",
      description: "closed terminals still in memory after the last round",
      actual: entry.terminals.alive,
      limit: MAX_LIVE_TERMINALS,
      pass: entry.terminals.alive <= MAX_LIVE_TERMINALS,
    });
    // Without this a tracker that finds no terminal would pass forever
    entry.checks.push({
      name: "tracked-terminals",
      metric: "rounds-without-terminal",
      description: "rounds whose terminal was not tracked",
      actual: Math.max(0, entry.rounds.length - entry.terminals.opened),
      limit: 0,
      pass: entry.terminals.opened >= entry.rounds.length,
    });
  }
  const byKindDelta = {};
  for (const kind of new Set([...Object.keys(first.byKind), ...Object.keys(last.byKind), ...Object.keys(base.byKind)])) {
    const f = first.byKind[kind];
    const l = last.byKind[kind];
    const b = base.byKind[kind];
    if (!f && !l && !b) continue;
    byKindDelta[kind] = {
      firstClosedUssKb: f?.ussKb ?? 0,
      firstClosedRssAnonKb: f?.rssAnonKb ?? 0,
      lastClosedUssKb: l?.ussKb ?? 0,
      lastClosedRssAnonKb: l?.rssAnonKb ?? 0,
      growthKb: medianGrowth((s) => s.byKind[kind]?.ussKb ?? 0),
      retentionKb: (l?.ussKb ?? 0) - (b?.ussKb ?? 0),
    };
  }
  entry.comparisons = {
    baseline: summarySample(base),
    firstClosed: summarySample(first),
    lastClosed: summarySample(last),
    growthKb,
    growthMiB: mib(growthKb),
    retentionKb,
    retentionMiB: mib(retentionKb),
    anonGrowthKb,
    anonGrowthMiB: mib(anonGrowthKb),
    anonRetentionKb,
    anonRetentionMiB: mib(anonRetentionKb),
    byKind: byKindDelta,
  };
  const allRounds = entry.rounds;
  const maxThreads = Math.max(base.total.threads, ...allRounds.map((r) => r.peak.total.threads), ...allRounds.map((r) => r.closed.total.threads));
  const maxFds = Math.max(base.total.fds, ...allRounds.map((r) => r.peak.total.fds), ...allRounds.map((r) => r.closed.total.fds));
  const maxProcs = Math.max(base.total.n, ...allRounds.map((r) => r.peak.total.n), ...allRounds.map((r) => r.closed.total.n));
  entry.resources = {
    baseline: { processes: base.total.n, threads: base.total.threads, fds: base.total.fds, shells: base.byKind.shell?.n ?? 0 },
    final: { processes: last.total.n, threads: last.total.threads, fds: last.total.fds, shells: last.byKind.shell?.n ?? 0 },
    peak: { processes: maxProcs, threads: maxThreads, fds: maxFds },
    leftoverShells: last.byKind.shell?.n ?? 0,
    byKind: {
      baseline: Object.fromEntries(Object.entries(base.byKind).map(([k, v]) => [k, { n: v.n, threads: v.threads, fds: v.fds, ussKb: v.ussKb, rssAnonKb: v.rssAnonKb }])),
      final: Object.fromEntries(Object.entries(last.byKind).map(([k, v]) => [k, { n: v.n, threads: v.threads, fds: v.fds, ussKb: v.ussKb, rssAnonKb: v.rssAnonKb }])),
    },
  };
  if (entry.error) {
    entry.status = "failed";
    entry.pass = false;
  } else {
    const ok = entry.checks.every((c) => c.pass);
    entry.status = ok ? "passed" : "failed";
    entry.pass = ok;
  }
}

async function runScenario(id, entry) {
  const started = Date.now();
  try {
    // Baseline for this scenario: no tabs open, after previous scenarios' cleanup settled.
    if ((await driver.findElements(tabsLocator())).length) await closeAllTabs();
    let base = baseline;
    if (Object.values(report.scenarios).some((s) => s.status !== "pending" && s.id !== id && (s.cyclesCompleted > 0 || s.status === "failed" || s.status === "passed"))) {
      await sleep(500);
      const b = await settle(`${id} baseline`, { quietPct: 3 });
      base = b.sample;
    }
    Object.defineProperty(entry, "baselineSample", { value: base, writable: true, configurable: true, enumerable: false });
    entry.baseline = { ...summarySample(base), byKind: base.byKind };
    log(`${id} baseline: total USS ${mib(base.total.ussKb).toFixed(1)} MiB, RssAnon ${mib(base.total.rssAnonKb).toFixed(1)} MiB, threads ${base.total.threads}, fds ${base.total.fds}`);
    let profileName = null;
    const suffix = process.pid;
    if (id === "ssh" || id === "sftp") {
      const { host, port } = parseHostPort(process.env.XAXA_E2E_SSH, 22);
      profileName = `soak-${id}-${suffix}`;
      await createProfile({ name: profileName, protocol: "ssh", host, port, username: process.env.XAXA_E2E_USER });
    } else if (id === "vnc") {
      const { host, port } = parseHostPort(process.env.XAXA_E2E_VNC, 5900);
      profileName = `soak-vnc-${suffix}`;
      await createProfile({ name: profileName, protocol: "vnc", host, port, username: "", vncTls: CFG.vncTls });
    } else if (id === "rdp") {
      const { host, port } = parseHostPort(process.env.XAXA_E2E_RDP, 3389);
      profileName = `soak-rdp-${suffix}`;
      await createProfile({ name: profileName, protocol: "rdp", host, port, username: process.env.XAXA_E2E_RDP_USER });
    }
    let sftpLocal = null;
    let sftpFile = null;
    if (id === "sftp") {
      const dir = path.join(h.home, "soak-sftp");
      mkdirSync(dir, { recursive: true });
      sftpFile = "soak-large.bin";
      const bytes = Math.max(1, Math.round(CFG.sftpSizeMb * 1024 * 1024));
      await writeLargeFile(path.join(dir, sftpFile), bytes);
      sftpLocal = dir;
    }
    if (id === "local" || id === "ssh") await driver.executeScript("window.__soakTerminals = [];");
    for (let r = 1; r <= CFG.cycles; r++) {
      entry.timings.setupMs = Date.now() - started;
      let result;
      if (id === "local") result = await runLocalRound(r);
      else if (id === "ssh") result = await runSshRound(r, profileName);
      else if (id === "sftp") result = await runSftpRound(r, profileName, sftpFile, sftpLocal);
      else if (id === "vnc") result = await runDesktopRound(r, profileName, "vnc", process.env.XAXA_E2E_VNC_PASSWORD, entry);
      else if (id === "rdp") result = await runDesktopRound(r, profileName, "rdp", process.env.XAXA_E2E_RDP_PASSWORD, entry);
      entry.rounds.push(result.summary);
      entry.series.push(...result.series);
      entry.activeSeries.push(...result.activeSeries);
      entry.cyclesCompleted = r;
      const c = result.summary.closed.total;
      log(
        `${id} round ${r}/${CFG.cycles}: closed total USS ${mib(c.ussKb).toFixed(1)} MiB, RssAnon ${mib(c.rssAnonKb).toFixed(1)} MiB, ` +
          `threads ${c.threads}, fds ${c.fds}, peak USS ${mib(result.summary.peak.total.ussKb).toFixed(1)} MiB`,
      );
    }
    if (id === "local" || id === "ssh") {
      entry.terminals = await countTerminals();
      log(`${id}: ${entry.terminals.alive} of ${entry.terminals.opened} closed terminals still in memory`);
    }
    finalizeScenario(entry);
    if (entry.status === "passed") {
      log(`${id}: PASS (growth ${entry.comparisons.growthMiB.toFixed(1)} MiB, retention ${entry.comparisons.retentionMiB.toFixed(1)} MiB)`);
    } else {
      log(`${id}: FAIL (growth ${entry.comparisons.growthMiB.toFixed(1)} MiB, retention ${entry.comparisons.retentionMiB.toFixed(1)} MiB)`);
    }
  } catch (e) {
    entry.error = String(e?.stack ?? e);
    entry.status = "failed";
    entry.pass = false;
    log(`scenario ${id} ERROR: ${e?.message ?? e}`);
    try {
      const shot = OUT.replace(/\.json$/, "") + `-${id}-fail.png`;
      mkdirSync(path.dirname(shot), { recursive: true });
      writeFileSync(shot, await driver.takeScreenshot(), "base64");
    } catch {}
    try {
      for (let i = 0; i < 3; i++) await driver.actions().sendKeys(Key.ESCAPE).perform().catch(() => {});
      const tabs = await driver.findElements(tabsLocator());
      if (tabs.length) {
        // cancel any in-flight transfer if possible so the close does not open a native dialog
        const cancels = await driver.findElements(By.css('[aria-label^="Cancel transfer"], [aria-label="Cancel all"]'));
        if (cancels.length) await cancels[0].click().catch(() => {});
        await closeAllTabs().catch((ce) => log("cleanup close failed:", ce.message));
        await sleep(CFG.closeWaitMs);
        await settle("cleanup", { quietPct: 3, maxMs: 10_000 }).catch(() => {});
      }
    } catch (ce) {
      log("cleanup error:", ce.message);
    }
    // Try to keep partial comparisons/report useful when at least one round completed.
    if (entry.rounds.length) {
      try { finalizeScenario(entry); } catch {}
      entry.status = "failed";
      entry.pass = false;
    }
  }
  entry.timings.totalMs = Date.now() - started;
}

// ---------- summary ----------
function fmtMiB(kb) {
  return kb === null || kb === undefined ? "-" : mib(kb).toFixed(1);
}
function printSummary(rep) {
  const rows = [];
  for (const id of CFG.selected) {
    const s = rep.scenarios[id];
    if (!s) continue;
    if (s.status === "skipped") {
      rows.push({ scenario: id, status: "SKIPPED", cycles: `0/${s.cyclesRequested}`, detail: s.skipReason });
      continue;
    }
    const comp = s.comparisons;
    const baselineUss = comp?.baseline?.total?.ussKb ?? s.baseline?.total?.ussKb ?? rep.baseline?.total?.ussKb ?? 0;
    const firstUss = comp?.firstClosed?.total?.ussKb;
    const lastUss = comp?.lastClosed?.total?.ussKb;
    const peakUss = s.rounds.length ? Math.max(...s.rounds.map((r) => r.peak.total.ussKb)) : null;
    const res = s.resources;
    rows.push({
      scenario: id,
      status: (s.status || "pending").toUpperCase(),
      cycles: `${s.cyclesCompleted}/${s.cyclesRequested}`,
      first: fmtMiB(firstUss),
      last: fmtMiB(lastUss),
      growth: comp ? fmtMiB(comp.growthKb) : "-",
      growthLimit: s.thresholds.maxGrowthMb.toFixed(1),
      retain: comp ? fmtMiB(comp.retentionKb) : "-",
      retainLimit: s.thresholds.maxRetentionMb.toFixed(1),
      peak: fmtMiB(peakUss),
      base: fmtMiB(baselineUss),
      threads: res ? `${res.baseline.threads}→${res.final.threads} (max ${res.peak.threads})` : "-",
      fds: res ? `${res.baseline.fds}→${res.final.fds} (max ${res.peak.fds})` : "-",
      shells: res ? String(res.leftoverShells) : "-",
    });
  }
  console.log("\n=== soak summary (total USS MiB; growth median of last vs early closed rounds, retain last closed vs baseline) ===");
  console.log("scenario  status   cycles  base    first   last    growth  limit  retain  limit  peak    threads            fds              shells");
  for (const r of rows) {
    if (r.status === "SKIPPED") {
      console.log(`${r.scenario.padEnd(9)} ${r.status.padEnd(8)} ${r.cycles.padEnd(7)} ${r.detail}`);
      continue;
    }
    console.log(
      `${r.scenario.padEnd(9)} ${r.status.padEnd(8)} ${r.cycles.padEnd(7)} ${String(r.base).padEnd(7)} ${String(r.first).padEnd(7)} ${String(r.last).padEnd(7)} ` +
        `${String(r.growth).padEnd(7)} ${String(r.growthLimit).padEnd(6)} ${String(r.retain).padEnd(7)} ${String(r.retainLimit).padEnd(6)} ` +
        `${String(r.peak).padEnd(7)} ${String(r.threads).padEnd(18)} ${String(r.fds).padEnd(16)} ${r.shells}`,
    );
  }
  for (const [id, s] of Object.entries(rep.scenarios)) {
    if (s.status === "failed") {
      if (s.error) console.log(`FAIL ${id}: ${String(s.error).split("\n")[0]}`);
      for (const c of s.checks ?? []) {
        if (!c.pass) {
          const detail = c.actualMiB !== undefined ? `${c.actualMiB.toFixed(1)} MiB > ${c.limitMiB} MiB` : `${c.actual} > ${c.limit}`;
          console.log(`  check ${c.name} (${c.metric}) failed: ${detail}`);
        }
      }
    }
  }
  const o = rep.overall;
  if (o.globalRetention) {
    const g = o.globalRetention;
    console.log(
      `global retention: ${g.pass ? "PASS" : "FAIL"} (${g.actualMiB.toFixed(1)} MiB over ${g.limitMiB} MiB; final closed vs initial baseline)`,
    );
  }
  console.log(
    `overall: ${o.pass ? "PASS" : "FAIL"} (failed: ${o.failedScenarios.join(",") || "none"}; skipped: ${o.skippedScenarios.join(",") || "none"}; ${(o.durationMs / 1000).toFixed(1)} s)`,
  );
}

// ---------- main ----------
async function main() {
  report = initReport();
  const phaseStart = Date.now();
  const runnable = CFG.selected.filter(isReadyToRun);
  if (!existsSync(APP)) {
    throw new Error(`app binary not found: ${APP}`);
  }
  // Cleanly skip everything if no scenario can run and nothing failed (e.g. protocol env missing without --require-all).
  if (!runnable.length) {
    report.finishedAt = new Date().toISOString();
    report.overall.pass = !Object.values(report.scenarios).some((s) => s.status === "failed");
    report.overall.durationMs = Date.now() - phaseStart;
    printSummary(report);
    return;
  }

  // Display: own Xvfb unless the caller runs us under xvfb-run (CI sets XAXA_SOAK_XVFB=1).
  let display = process.env.DISPLAY || "";
  if (process.env.XAXA_SOAK_XVFB === "1") {
    if (!display) throw new Error("XAXA_SOAK_XVFB=1 requires DISPLAY (run under xvfb-run)");
    log(`using existing display ${display}`);
  } else {
    // -displayfd asks Xvfb for a free display atomically (no race between concurrent soak runs)
    xvfbProc = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "1600x1000x24", "-nolisten", "tcp"], {
      stdio: ["ignore", "ignore", "ignore", "pipe"],
      detached: true,
    });
    const displayNum = await new Promise((resolve, reject) => {
      const stream = xvfbProc.stdio[3];
      let buf = "";
      const timer = setTimeout(() => reject(new Error("Xvfb did not report a display")), 8000);
      const onData = (chunk) => {
        buf += chunk.toString();
        const m = buf.match(/^\s*(\d+)\s*$/m);
        if (m) {
          clearTimeout(timer);
          stream.off("data", onData);
          resolve(m[1]);
        }
      };
      xvfbProc.once("error", (e) => { clearTimeout(timer); reject(new Error(`Xvfb could not start: ${e.message}`)); });
      xvfbProc.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Xvfb exited early (${code})`)); });
      stream.on("data", onData);
    });
    display = `:${displayNum}`;
    log(`started Xvfb on ${display}`);
  }
  process.env.DISPLAY = display;
  process.env.GDK_BACKEND = "x11";
  delete process.env.WAYLAND_DISPLAY;
  process.env.XAXA_E2E_APP = APP;
  report.config.display = display;

  h = await import("../../e2e-ui/helpers.mjs");
  ({ By, Key, button, click, field, label, text, type, visible, waitFor } = h);
  typeInTerminal = h.typeInTerminal;
  searchTerminal = h.searchTerminal;

  await h.startDriver();
  log("app", APP);
  driver = await h.launch();
  rootPid = await waitFor(findAppPid, { timeout: 30_000, message: "app process PID" });
  log("app pid", rootPid);

  await driver.executeScript(
    "localStorage.setItem('xaxa.settings', JSON.stringify({ ...JSON.parse(localStorage.getItem('xaxa.settings') || '{}'), language: 'en' })); location.reload();",
  );
  await visible(driver, text("Create a master password"), { timeout: 30_000 });
  await type(driver, field("Master password"), PASSWORD);
  await type(driver, field("Repeat password"), PASSWORD);
  const updates = await visible(driver, By.css('dialog[aria-labelledby="lock-title"] input[type="checkbox"]'));
  if (await updates.isSelected()) await updates.click();
  await click(driver, button("Create vault"));
  await waitMain();
  await sleep(CFG.baselineWaitMs);
  const baseSettled = await settle("baseline", { quietPct: 3 });
  baseline = baseSettled.sample;
  report.baseline = publicSample(baseline, { processDetails: true, extra: { quiet: baseSettled.quiet, waitedMs: baseSettled.waitedMs } });
  log(
    `baseline: total USS ${mib(baseline.total.ussKb).toFixed(1)} MiB, RssAnon ${mib(baseline.total.rssAnonKb).toFixed(1)} MiB, ` +
      `threads ${baseline.total.threads}, fds ${baseline.total.fds}, procs ${baseline.total.n}`,
  );

  for (const id of CFG.selected) {
    const entry = report.scenarios[id];
    if (!isReadyToRun(id)) continue;
    log(`=== scenario ${id} (${CFG.cycles} cycles) ===`);
    await runScenario(id, entry);
  }

  const ranAny = CFG.selected.some((id) => report.scenarios[id]?.cyclesCompleted > 0);
  let globalPass = true;
  if (ranAny) {
    if ((await driver.findElements(tabsLocator())).length) await closeAllTabs();
    await sleep(CFG.closeWaitMs);
    const finalSettled = await settle("global final", { quietPct: 3 });
    const retentionKb = finalSettled.sample.total.ussKb - baseline.total.ussKb;
    const limitKb = Math.round(CFG.maxGlobalRetentionMb * 1024);
    globalPass = retentionKb <= limitKb;
    report.overall.globalRetention = {
      metric: "total-uss",
      description: "final settled closed USS - initial baseline USS (all scenarios)",
      actualKb: retentionKb,
      limitKb,
      actualMiB: mib(retentionKb),
      limitMiB: CFG.maxGlobalRetentionMb,
      finalClosed: summarySample(finalSettled.sample),
      pass: globalPass,
    };
  }
  report.finishedAt = new Date().toISOString();
  const failed = CFG.selected.filter((id) => report.scenarios[id]?.status === "failed");
  if (!globalPass) failed.push("global-retention");
  report.overall.failedScenarios = failed;
  report.overall.skippedScenarios = report.skipped.map((s) => s.scenario);
  report.overall.pass = failed.length === 0;
  report.overall.durationMs = Date.now() - phaseStart;
  report.overall.error = null;
}

async function waitMain() {
  await visible(driver, label("New local terminal"), { timeout: 30_000 });
  await waitFor(async () => !(await driver.findElements(By.css('dialog[aria-labelledby="lock-title"]'))).length, {
    message: "lock screen closed",
  });
}
function findAppPid() {
  let target;
  try { target = realpathSync(APP); } catch { target = APP; }
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const exe = readlinkSync(`/proc/${entry}/exe`);
      if (exe !== target && exe !== APP) continue;
      if (readFileSync(`/proc/${entry}/environ`, "utf8").split("\0").includes(`HOME=${h.home}`)) return Number(entry);
    } catch {}
  }
  return null;
}

async function cleanup() {
  try {
    if (driver) await h.quit(driver).catch(() => {});
  } catch {}
  try {
    if (h) h.stopDriver();
  } catch {}
  if (xvfbProc) {
    try { process.kill(-xvfbProc.pid, "SIGTERM"); } catch {}
    await sleep(500);
    try { process.kill(-xvfbProc.pid, "SIGKILL"); } catch {}
  }
  try { if (h?.home) rmSync(h.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); } catch {}
}

if (isMain) {
  try {
    await main();
    exitCode = report.overall.pass ? 0 : 1;
  } catch (e) {
    log("FATAL", e);
    if (report) {
      report.error = String(e?.stack ?? e);
      report.overall.error = String(e?.message ?? e);
      report.overall.pass = false;
      if (!report.overall.failedScenarios?.length) {
        report.overall.failedScenarios = CFG.selected.filter((id) => report.scenarios[id]?.status === "failed" || report.scenarios[id]?.status === "pending");
      }
    }
    exitCode = 1;
  } finally {
    if (report) {
      report.finishedAt ??= new Date().toISOString();
      try {
        mkdirSync(path.dirname(OUT), { recursive: true });
        writeFileSync(OUT, JSON.stringify(report, null, 1));
        log("report written:", OUT);
        try { printSummary(report); } catch (pe) { log("summary error", pe.message); }
      } catch (we) {
        log("could not write report:", we.message);
      }
    }
    await cleanup();
  }
  process.exit(exitCode);
}
