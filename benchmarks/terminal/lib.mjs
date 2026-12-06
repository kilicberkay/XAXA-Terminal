// Uygulamayı Xvfb + tauri-driver altında yalıtılmış HOME ile başlatır (e2e-ui/helpers.mjs yardımcılarını kullanır).
// helpers.mjs sabit 4444 portunu kullanır; diğer ajanlarla çakışmasın diye burada ayrı port.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Builder, Capabilities } from "selenium-webdriver";
import * as h from "../../e2e-ui/helpers.mjs";

export { h };
const PORT = Number(process.env.BENCH_PORT ?? 4471);
const DISPLAY = process.env.BENCH_DISPLAY ?? ":97";
export const APP = process.env.XAXA_BENCH_APP ?? path.resolve("benchmarks/bin/baseline/xaxa-terminal");
const scratch = process.env.BENCH_TMP ?? os.tmpdir();
export const home = mkdtempSync(path.join(scratch, "xaxa-bench-"));
let procs = [];

function env() {
  const e = { ...process.env, DISPLAY, GDK_BACKEND: "x11", SHELL: "/bin/sh", HOME: home };
  delete e.WAYLAND_DISPLAY;
  for (const [k, v] of Object.entries({ XDG_CONFIG_HOME: ".config", XDG_DATA_HOME: ".local/share", XDG_CACHE_HOME: ".cache", XDG_STATE_HOME: ".local/state" })) {
    e[k] = path.join(home, v);
    mkdirSync(e[k], { recursive: true });
  }
  return e;
}

export async function start() {
  const x = spawn("Xvfb", [DISPLAY, "-screen", "0", "1600x1000x24", "-nolisten", "tcp"], { stdio: "ignore", detached: true });
  procs.push(x);
  await h.sleep(800);
  const bin = path.join(os.homedir(), ".cargo", "bin", "tauri-driver");
  const d = spawn(bin, ["--port", String(PORT), "--native-port", String(PORT + 1)], { env: env(), stdio: ["ignore", "ignore", "inherit"], detached: true });
  procs.push(d);
  await h.sleep(1500);
  const caps = new Capabilities();
  caps.setBrowserName("wry");
  caps.set("tauri:options", { application: APP });
  const driver = await new Builder().withCapabilities(caps).usingServer(`http://127.0.0.1:${PORT}/`).build();
  await driver.manage().setTimeouts({ implicit: 0, script: 600_000 });
  return driver;
}

export async function stop(driver) {
  await driver?.quit().catch(() => {});
  for (const p of procs.reverse()) {
    try { process.kill(-p.pid, "SIGTERM"); } catch {}
  }
  procs = [];
  await h.sleep(1500);
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}

/** İlk açılış: kasa oluştur, dil tr, ana pencere. */
export async function firstRun(d) {
  const { By, visible, type, click, field, text, button } = h;
  await d.executeScript(
    "localStorage.setItem('xaxa.settings', JSON.stringify({ ...JSON.parse(localStorage.getItem('xaxa.settings') || '{}'), language: 'tr' })); location.reload();",
  );
  await visible(d, text("Ana parola oluşturun"), { timeout: 30_000 });
  await type(d, field("Ana parola"), "Bench-Parola-2026!x");
  await type(d, field("Parolayı tekrarla"), "Bench-Parola-2026!x");
  const updates = await visible(d, By.css('dialog[aria-labelledby="lock-title"] input[type="checkbox"]'));
  if (await updates.isSelected()) await updates.click();
  await click(d, button("Kasayı oluştur"));
  await h.waitMain(d);
}
