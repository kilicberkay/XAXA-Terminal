// Agent 07: RAM/CPU/fd/thread measurement of the XAXA Terminal process tree (app + WebKitWebProcess/NetworkProcess + shells).
// Under Xvfb with an isolated HOME/XDG; reuses the selector helpers from e2e-ui/helpers.mjs.
// tauri-driver is started on its own port so port 4444 does not clash with other agents.
//
// Usage (locked):
//   flock /tmp/.../bench.lock node benchmarks/resources/measure.mjs --app <ikili> --out benchmarks/results/07/run1.json [--cycles 60] [--idle 60]
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { Builder, By, Capabilities } from "selenium-webdriver";
import * as h from "../../e2e-ui/helpers.mjs";

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const APP = path.resolve(arg("app", "src-tauri/target/release/xaxa-terminal"));
const OUT = path.resolve(arg("out", "benchmarks/results/07/run.json"));
const CYCLES = Number(arg("cycles", "60"));
const IDLE_S = Number(arg("idle", "60"));
const BIG_LINES = Number(arg("big", "3000000"));
const PORT = Number(arg("port", "4571"));
const BIG_REPEAT = Number(arg("bigRepeat", "5"));
// Extra settings (e.g. '{"cursorBlink":false}'), written to localStorage before the vault is created
const EXTRA = JSON.parse(arg("settings", "{}"));
const PASSWORD = "bench-password-2026";
const HZ = 100; // getconf CLK_TCK
const tabs = By.css("header [data-tab]");

// ---------- /proc okuma ----------
const rd = (p) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};
const kb = (txt, key) => {
  const m = txt?.match(new RegExp(`^${key}:\\s+(\\d+)`, "m"));
  return m ? Number(m[1]) : null;
};
function statOf(pid) {
  const s = rd(`/proc/${pid}/stat`);
  if (!s) return null;
  const rest = s.slice(s.lastIndexOf(")") + 2).split(" ");
  // rest[0]=state(3) rest[1]=ppid(4) ... utime=14 stime=15 → rest[11], rest[12]
  return { state: rest[0], ppid: Number(rest[1]), ticks: Number(rest[11]) + Number(rest[12]), comm: s.slice(s.indexOf("(") + 1, s.lastIndexOf(")")) };
}
function children() {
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
  const kids = children();
  const out = [];
  const walk = (p) => {
    out.push(p);
    for (const c of kids.get(p) ?? []) walk(c);
  };
  walk(root);
  return out;
}
function kind(comm, pid, root) {
  if (pid === root) return "app";
  if (/WebKitWebProces|WebKitWebProc/.test(comm)) return "web";
  if (/WebKitNetworkPr/.test(comm)) return "network";
  if (/WebKitGPU/.test(comm)) return "gpu";
  if (comm === "bwrap" || comm === "xdg-dbus-proxy") return "sandbox";
  if (/^(sh|dash|bash|seq|cat|kill)$/.test(comm)) return "shell";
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
    kind: kind(st.comm, pid, root),
    state: st.state,
    rssKb: kb(status, "VmRSS"),
    hwmKb: kb(status, "VmHWM"),
    pssKb: kb(smaps, "Pss"),
    pssAnonKb: kb(smaps, "Pss_Anon"),
    // USS: unaffected by sharing with other processes (e.g. concurrent WebKit instances)
    ussKb: (kb(smaps, "Private_Clean") ?? 0) + (kb(smaps, "Private_Dirty") ?? 0),
    threads: kb(status, "Threads"),
    fds,
    ticks: st.ticks,
  };
}
function sample(root, label) {
  const procs = tree(root).map((p) => sampleProc(p, root)).filter(Boolean);
  const sum = (k, f = () => true) => procs.filter(f).reduce((a, p) => a + (p[k] ?? 0), 0);
  const byKind = {};
  for (const p of procs) {
    const b = (byKind[p.kind] ??= { n: 0, pssKb: 0, ussKb: 0, rssKb: 0, threads: 0, fds: 0, ticks: 0 });
    b.n++;
    for (const k of ["pssKb", "ussKb", "rssKb", "threads", "fds", "ticks"]) b[k] += p[k] ?? 0;
  }
  return {
    label,
    t: Date.now(),
    total: { n: procs.length, pssKb: sum("pssKb"), ussKb: sum("ussKb"), rssKb: sum("rssKb"), threads: sum("threads"), fds: sum("fds"), ticks: sum("ticks") },
    byKind,
    procs,
  };
}
/** Per-process CPU % between two samples (one core = 100%). Dead/new processes use their own records. */
function cpuBetween(a, b) {
  const dt = (b.t - a.t) / 1000;
  const before = new Map(a.procs.map((p) => [p.pid, p.ticks]));
  const per = b.procs.map((p) => ({ pid: p.pid, comm: p.comm, kind: p.kind, cpuPct: (100 * (p.ticks - (before.get(p.pid) ?? 0))) / HZ / dt }));
  const byKind = {};
  for (const p of per) byKind[p.kind] = (byKind[p.kind] ?? 0) + p.cpuPct;
  return { seconds: dt, totalPct: per.reduce((s, p) => s + p.cpuPct, 0), byKind, per };
}

// ---------- ortam ----------
const home = mkdtempSync(path.join(os.tmpdir(), "xaxa-res-"));
const env = { ...process.env };
for (const [k, v] of Object.entries({ XDG_CONFIG_HOME: ".config", XDG_DATA_HOME: ".local/share", XDG_CACHE_HOME: ".cache", XDG_STATE_HOME: ".local/state" })) {
  env[k] = path.join(home, v);
  mkdirSync(env[k], { recursive: true });
}
env.HOME = home;
env.SHELL = "/bin/sh";
delete env.WAYLAND_DISPLAY;
env.GDK_BACKEND = "x11";
let display = 90;
while (existsSync(`/tmp/.X11-unix/X${display}`) || existsSync(`/tmp/.X${display}-lock`)) display++;
env.DISPLAY = `:${display}`;
const xvfb = spawn("Xvfb", [env.DISPLAY, "-screen", "0", "1600x1000x24", "-nolisten", "tcp"], { stdio: "ignore", detached: true });
const driverProc = spawn(path.join(os.homedir(), ".cargo", "bin", "tauri-driver"), ["--port", String(PORT), "--native-port", String(PORT + 1)], {
  env,
  stdio: ["ignore", "ignore", "inherit"],
  detached: true,
});

function waitPort(port, ms) {
  const end = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const s = createConnection({ port, host: "127.0.0.1" }, () => (s.end(), resolve()));
      s.on("error", () => (Date.now() > end ? reject(new Error(`port ${port}`)) : setTimeout(tryOnce, 200)));
    };
    tryOnce();
  });
}
function findApp() {
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      if (readlinkSync(`/proc/${d}/exe`) !== APP) continue;
      if (readFileSync(`/proc/${d}/environ`, "utf8").split("\0").includes(`HOME=${home}`)) return Number(d);
    } catch {}
  }
  return null;
}
const log = (...a) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const settle = async (root, maxMs = 20_000, quietPct = 3) => {
  // Waits until the CPU settles (total < quietPct over a 1 s window); bounded.
  const end = Date.now() + maxMs;
  let prev = sample(root, "settle");
  while (Date.now() < end) {
    await h.sleep(1000);
    const cur = sample(root, "settle");
    if (cpuBetween(prev, cur).totalPct < quietPct) return Date.now();
    prev = cur;
  }
  return null;
};

const result = { settings: EXTRA, bigRepeat: BIG_REPEAT, app: APP, cycles: CYCLES, idleSeconds: IDLE_S, bigLines: BIG_LINES, env: { display: env.DISPLAY, gdk: "x11 (Xvfb)" }, phases: {}, series: {} };
let d;
let root;
try {
  await waitPort(PORT, 15_000);
  const caps = new Capabilities();
  caps.setBrowserName("wry");
  caps.set("tauri:options", { application: APP });
  const tLaunch = Date.now();
  d = await new Builder().withCapabilities(caps).usingServer(`http://127.0.0.1:${PORT}/`).build();
  await d.manage().setTimeouts({ implicit: 0 });
  root = await h.waitFor(findApp, { message: "uygulama PID" });
  log("app pid", root);
  await d.executeScript(
    "localStorage.setItem('xaxa.settings', JSON.stringify({ ...JSON.parse(localStorage.getItem('xaxa.settings') || '{}'), ...arguments[0], language: 'en' })); location.reload();",
    EXTRA,
  );
  await h.visible(d, h.text("Create a master password"), { timeout: 30_000 });
  result.phases.lockScreenMs = Date.now() - tLaunch;
  await h.type(d, h.field("Master password"), PASSWORD);
  await h.type(d, h.field("Repeat password"), PASSWORD);
  const updates = await h.visible(d, By.css('dialog[aria-labelledby="lock-title"] input[type="checkbox"]'));
  if (await updates.isSelected()) await updates.click(); // no network access
  await h.click(d, h.button("Create vault"));
  await h.waitMain(d);
  await settle(root);
  await h.sleep(5000);
  result.phases.fresh = sample(root, "fresh (vault created, no tabs)");
  log("fresh", result.phases.fresh.total);

  // Idle, no tabs
  const idle = async (label) => {
    const a = sample(root, `${label}:start`);
    const mem = [];
    for (let s = 0; s < IDLE_S; s += 5) {
      await h.sleep(5000);
      mem.push({ s: s + 5, pssKb: sample(root, "").total.pssKb });
    }
    const b = sample(root, `${label}:end`);
    return { start: a.total, end: b, cpu: cpuBetween(a, b), pssSeries: mem };
  };
  result.phases.idleNoTab = await idle("idleNoTab");
  log("idle no tab cpu%", result.phases.idleNoTab.cpu.totalPct.toFixed(2));

  // One local tab open, idle
  await h.click(d, h.label("New local terminal"));
  await h.typeInTerminal(d, "echo ready_$((2+3))\n");
  await h.searchTerminal(d, "ready_5");
  await settle(root);
  await h.sleep(3000);
  result.phases.oneTab = sample(root, "one local tab open");
  result.phases.idleOneTab = await idle("idleOneTab");
  log("idle one tab cpu%", result.phases.idleOneTab.cpu.totalPct.toFixed(2));

  // Tab open/close cycle
  const closeAll = async () => {
    while ((await d.findElements(tabs)).length) {
      const n = (await d.findElements(tabs)).length;
      await h.click(d, By.css('[aria-label^="Sekmeyi kapat"]'));
      await h.waitFor(async () => (await d.findElements(tabs)).length < n, { message: "tab closed" });
    }
  };
  await closeAll();
  await h.sleep(3000); // let the 2 s SIGKILL thread finish
  await settle(root);
  const cyc = [sample(root, "cycle 0")];
  const cycStart = cyc[0];
  for (let i = 1; i <= CYCLES; i++) {
    await h.click(d, h.label("New local terminal"));
    await h.visible(d, By.css(".xterm-screen"), { timeout: 20_000 });
    // The shell really started (PTY + sh): wait until a shell shows up in the tree
    await h.waitFor(() => sample(root, "").procs.some((p) => p.kind === "shell"), { message: "shell started" });
    await closeAll();
    await h.sleep(400);
    const s = sample(root, `cycle ${i}`);
    cyc.push(s);
    if (i % 10 === 0) log("cycle", i, s.total);
  }
  await h.sleep(3000);
  await settle(root);
  const cycEnd = sample(root, "cycles end (settled)");
  result.series.cycles = cyc.map((s) => ({
    label: s.label,
    ...s.total,
    appPss: s.byKind.app?.pssKb,
    webPss: s.byKind.web?.pssKb,
    appUss: s.byKind.app?.ussKb,
    webUss: s.byKind.web?.ussKb,
    netPss: s.byKind.network?.pssKb,
    appThreads: s.byKind.app?.threads,
    appFds: s.byKind.app?.fds,
    webFds: s.byKind.web?.fds,
    shells: s.byKind.shell?.n ?? 0,
  }));
  result.phases.cyclesStart = cycStart;
  result.phases.cyclesEnd = cycEnd;
  result.phases.cyclesCpu = cpuBetween(cycStart, cycEnd);

  // Large output
  await h.click(d, h.label("New local terminal"));
  await h.typeInTerminal(d, "echo ready_$((3+4))\n");
  await h.searchTerminal(d, "ready_7");
  await settle(root);
  await h.sleep(2000);
  const flag = path.join(home, "big.done");
  const bigBefore = sample(root, "big:before");
  const peak = {};
  const bigSeries = [];
  await h.typeInTerminal(d, `seq 1 ${BIG_LINES}; : > ${flag}\n`);
  const tBig = Date.now();
  let shellDoneMs = null;
  let drained = null;
  let prev = bigBefore;
  while (Date.now() - tBig < 180_000) {
    await h.sleep(250);
    const s = sample(root, "");
    for (const p of s.procs) {
      const k = `${p.kind}:${p.pid}`;
      peak[k] = Math.max(peak[k] ?? 0, p.pssKb ?? 0);
    }
    bigSeries.push({ ms: Date.now() - tBig, pssKb: s.total.pssKb, ussKb: s.total.ussKb, webUss: s.byKind.web?.ussKb, appPss: s.byKind.app?.pssKb, webPss: s.byKind.web?.pssKb, ticks: s.total.ticks });
    if (shellDoneMs === null && existsSync(flag)) shellDoneMs = Date.now() - tBig;
    // Shell finished and the tree stayed quiet for 1 s (< 5%): the frontend consumed the output
    if (shellDoneMs !== null && Date.now() - prev.t >= 1000) {
      if (cpuBetween(prev, s).totalPct < 5) {
        drained = Date.now() - tBig;
        break;
      }
      prev = s;
    } else if (shellDoneMs === null) prev = s;
  }
  const bigAfter = sample(root, "big:after (sakin)");
  await h.sleep(10_000);
  const bigAfter10 = sample(root, "big:+10s");
  await closeAll();
  await h.sleep(3000);
  await settle(root);
  await h.sleep(10_000);
  const bigClosed = sample(root, "big: tab closed +10s");
  result.phases.big = {
    lines: BIG_LINES,
    bytes: Number(spawnSync("sh", ["-c", `seq 1 ${BIG_LINES} | wc -c`]).stdout.toString().trim()),
    shellDoneMs,
    drainedMs: drained,
    cpu: cpuBetween(bigBefore, bigAfter),
    peakPssKbByProc: peak,
    before: bigBefore,
    after: bigAfter,
    after10s: bigAfter10,
    afterClose: bigClosed,
  };
  result.series.big = bigSeries;
  log("big", { shellDoneMs, drained, peakTotal: Math.max(...bigSeries.map((x) => x.pssKb)) });

  // Large output repeat: open tab → seq → close; leak (linear growth) or retention (plateau)?
  const rep = [sample(root, "bigRepeat 0")];
  for (let i = 1; i <= BIG_REPEAT; i++) {
    const f = path.join(home, `rep${i}.done`);
    await h.click(d, h.label("New local terminal"));
    await h.typeInTerminal(d, `seq 1 ${BIG_LINES}; : > ${f}\n`);
    await h.waitFor(() => existsSync(f), { timeout: 120_000, message: "seq bitti" });
    await settle(root, 60_000, 5);
    const open = sample(root, `bigRepeat ${i} open`);
    await closeAll();
    await h.sleep(3000);
    await settle(root);
    const closed = sample(root, `bigRepeat ${i} closed`);
    rep.push(open, closed);
    log("bigRepeat", i, open.total.pssKb, closed.total.pssKb);
  }
  result.series.bigRepeat = rep.map((s) => ({ label: s.label, ...s.total, appPss: s.byKind.app?.pssKb, webPss: s.byKind.web?.pssKb, appUss: s.byKind.app?.ussKb, webUss: s.byKind.web?.ussKb, webAnon: s.procs.find((p) => p.kind === "web")?.pssAnonKb, appThreads: s.byKind.app?.threads, appFds: s.byKind.app?.fds }));
} catch (e) {
  result.error = String(e?.stack ?? e);
  log("HATA", e);
  if (d) {
    try {
      writeFileSync(OUT.replace(/\.json$/, "-fail.png"), await d.takeScreenshot(), "base64");
    } catch {}
  }
} finally {
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(result, null, 1));
  log("written", OUT);
  if (d) await d.quit().catch(() => {});
  for (const p of [driverProc, xvfb]) {
    try {
      process.kill(-p.pid, "SIGTERM");
    } catch {}
  }
  await h.sleep(3000);
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  rmSync(h.home, { recursive: true, force: true });
  process.exit(result.error ? 1 : 0);
}
