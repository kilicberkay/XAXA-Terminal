// Large output in a local shell: time from Enter until the xterm parser reaches the trailing BEL.
// End marker: with bellStyle=visual, xterm onBell -> the "ring-2" class on the pane (TerminalPane.svelte onBell).
// Also: the shell's own `time` measurement (producer time), channel fetch count (messages >= 1 KiB), RSS peaks.
// Usage: node benchmarks/terminal/flood.mjs [reps] ['command' ...]   (e.g. flood.mjs 3 'seq 1 2000000')
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { h, start, stop, firstRun, APP } from "./lib.mjs";

const reps = Number(process.argv[2] ?? 3);
const cmds = process.argv.slice(3).length ? process.argv.slice(3) : ["seq 1 2000000"];
const label = process.env.BENCH_LABEL ?? "baseline";
const bg = process.env.BENCH_BG === "1";

function procTree() {
  const kids = new Map();
  for (const p of readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
    try {
      const st = readFileSync(`/proc/${p}/stat`, "utf8");
      const ppid = Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]);
      const comm = st.slice(st.indexOf("(") + 1, st.lastIndexOf(")"));
      kids.set(Number(p), { ppid, comm });
    } catch {}
  }
  return kids;
}
function rssByComm(rootPid) {
  const t = procTree();
  const out = {};
  const desc = (pid) => [...t].filter(([, v]) => v.ppid === pid).map(([k]) => k);
  const stack = [rootPid];
  while (stack.length) {
    const p = stack.pop();
    for (const c of desc(p)) {
      stack.push(c);
      try {
        const kb = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${c}/status`, "utf8"))?.[1] ?? 0);
        const name = t.get(c).comm;
        out[name] = (out[name] ?? 0) + kb;
      } catch {}
    }
  }
  return out;
}

const d = await start();
const results = [];
try {
  await d.executeScript(
    "localStorage.setItem('xaxa.settings', JSON.stringify({ ...JSON.parse(localStorage.getItem('xaxa.settings') || '{}'), bellStyle: 'visual' }));",
  );
  await firstRun(d);
  console.error("bellStyle:", await d.executeScript("return JSON.parse(localStorage.getItem('xaxa.settings')||'{}').bellStyle"));
  await h.click(d, h.label("New local terminal"));
  await h.typeInTerminal(d, "PS1='$ '; export PS1\n");
  await h.sleep(1000);
  const renderer = await d.executeScript("return document.querySelectorAll('.xterm canvas').length > 1 ? 'webgl' : 'dom'");
  for (let i = 0; i < reps; i++) {
    for (const cmd of cmds) {
      // In-page measurement: Enter keydown -> ring-2 class; channel fetches are counted with a PerformanceObserver.
      await d.executeScript(`
        window.__b = { t0: 0, t1: 0, fetches: 0, fetchBytes: 0, discards: 0 };
        // xterm WriteBuffer throws from write() with >50 MB pending ("write data discarded"): Channel catches and rethrows it.
        if (!window.__berr) { window.__berr = 1; window.addEventListener('error', (e) => { if (/discarded/.test(String(e.message))) window.__b.discards++; }); }
        const host = document.querySelector('.xterm').parentElement;
        window.__bmo?.disconnect();
        window.__bmo = new MutationObserver(() => { if (host.classList.contains('ring-2') && window.__b.t0 && !window.__b.t1) window.__b.t1 = performance.now(); });
        window.__bmo.observe(host, { attributes: true, attributeFilter: ['class'] });
        window.__bpo?.disconnect();
        window.__bpo = new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name.includes('fetch') || e.name.includes('CHANNEL')) { window.__b.fetches++; window.__b.fetchBytes += e.decodedBodySize || 0; } });
        window.__bpo.observe({ type: 'resource' });
        performance.clearResourceTimings?.();
      `);
      const rootPid = Number(readFileSync("/proc/self/stat", "utf8").split(" ")[0]);
      let peak = {};
      const sampler = setInterval(() => {
        for (const [k, v] of Object.entries(rssByComm(rootPid))) peak[k] = Math.max(peak[k] ?? 0, v);
      }, 200);
      const before = rssByComm(rootPid);
      // The command is typed and Enter is sent separately; t0 is right before Enter (WebDriver round trip ~ms, included).
      // BENCH_BG=1: the command waits 2 s before starting; a new tab opens meanwhile, so the measured pane stays in the background.
      await h.typeInTerminal(d, `clear; ${bg ? "sleep 2; " : ""}time ${cmd} ; printf '\\a'`);
      await d.executeScript("window.__b.t0 = performance.now()");
      await h.typeInTerminal(d, "\n");
      if (bg) {
        await d.executeScript("window.__b.t0 += 2000");
        await h.click(d, h.label("New local terminal"));
      }
      const tEnd = Date.now() + 900_000;
      let r;
      while (Date.now() < tEnd) {
        r = await d.executeScript("return window.__b");
        if (r.t1) break;
        await h.sleep(100);
      }
      clearInterval(sampler);
      await h.sleep(500);
      // The shell's time output (real) is on the WebGL canvas; it cannot be found by search, so it is not written to a separate file either.
      const res = {
        label, app: APP, renderer, background: bg, cmd, rep: i,
        render_ms: r.t1 ? Math.round(r.t1 - r.t0) : null,
        channel_fetches: r.fetches, xterm_discards: r.discards, rss_before_kb: before, rss_peak_kb: peak,
      };
      console.log(JSON.stringify(res));
      results.push(res);
      if (bg) {
        const closers = await d.findElements(h.By.css('[aria-label^="Sekmeyi kapat"]'));
        await closers.at(-1).click();
        await h.sleep(1000);
      }
      await h.sleep(1500);
    }
  }
} finally {
  await stop(d);
}
mkdirSync("benchmarks/results/05", { recursive: true });
writeFileSync(`benchmarks/results/05/flood-${label}-${Date.now()}.json`, JSON.stringify(results, null, 1));
