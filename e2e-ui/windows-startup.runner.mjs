// Starting, restarting and showing the real app on Windows, judged by the pixels on the screen: the window must open
// and draw its page without being activated. Only for a throwaway CI machine: it uses the real app folders.
// Run: node --test --test-concurrency=1 e2e-ui/windows-startup.runner.mjs
// XAXA_E2E_APP: the app to test. XAXA_E2E_BASELINE=1: an older version, which writes no frame lines to startup.log.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32" || !process.env.CI) throw new Error("Windows CI only: the app folders cannot be isolated");

const here = path.dirname(fileURLToPath(import.meta.url));
const application = process.env.XAXA_E2E_APP ?? path.join(here, "..", "src-tauri", "target", "debug", "xaxa-terminal.exe");
const baseline = process.env.XAXA_E2E_BASELINE === "1";
const shots = process.env.XAXA_E2E_SHOTS ?? path.join(here, "screenshots");
const marker = path.join(process.env.APPDATA, "com.xaxa.terminal", "start-minimized");
const startupLog = path.join(process.env.LOCALAPPDATA, "com.xaxa.terminal", "logs", "startup.log");
/** What a first start does not have: the browser profile and the remembered theme */
const firstStartState = [
  path.join(process.env.LOCALAPPDATA, "com.xaxa.terminal", "EBWebView"),
  path.join(process.env.APPDATA, "com.xaxa.terminal", "window-background"),
];
/** Page color of the themes (--page in app.css) */
const PAGE = { light: "f4f4f6", dark: "0e0e12" };
const ROUNDS = [1, 2, 3, 4, 5];
const version = JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8")).version;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
/** Theme the app is expected in */
let theme = "light";

const powershell = (...args) => ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(here, "windows-window.ps1"), ...args];
const windowAction = (action) => execFileSync("powershell", powershell("-Action", action), { stdio: "inherit" });

function launch(args = [], env = {}) {
  spawn(application, args, { detached: true, stdio: "ignore", env: { ...process.env, ...env } }).unref();
}

const processes = (image) => execFileSync("tasklist", ["/FI", `IMAGENAME eq ${image}`, "/NH"], { encoding: "utf8" }).includes(image);

async function kill() {
  if (processes("xaxa-terminal.exe")) execFileSync("taskkill", ["/F", "/T", "/IM", "xaxa-terminal.exe"], { stdio: "ignore" });
  await until(() => !processes("xaxa-terminal.exe") && !processes("msedgewebview2.exe"), "the app and its WebView2 processes end");
}

async function until(check, what, timeout = 30_000) {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(250)) {
    const value = await Promise.resolve(check()).catch(() => null);
    if (value) return value;
  }
  throw new Error(`Timeout: ${what}`);
}

const logLength = () => (existsSync(startupLog) ? readFileSync(startupLog, "utf8").length : 0);

/** Watches the screen while `act` runs; the watcher is compiled and ready before. */
async function watch(name, act, options) {
  const shot = path.join(shots, `startup-${baseline ? "baseline-" : ""}${name.replace(/\W+/g, "-")}.png`);
  const watcher = spawn("powershell", powershell("-Action", "watch", "-Shot", shot, "-Page", PAGE[theme], ...options), { stdio: ["ignore", "pipe", "inherit"] });
  const lines = createInterface({ input: watcher.stdout })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, "ready");
  const logged = logLength();
  await act();
  const result = JSON.parse((await lines.next()).value);
  const log = existsSync(startupLog) ? readFileSync(startupLog, "utf8").slice(logged) : "";
  results.push({ name, ...result });
  console.log(`STARTUP ${name} ${JSON.stringify(result)}\n${log.trimEnd()}`);
  return { ...result, log };
}

async function opens(name, act, options = []) {
  const r = await watch(name, act, ["-Seconds", "40", "-UntilContent", ...options]);
  assert.ok(r.shown, "the window opens");
  assert.notEqual(r.contentMs, null, `the page is drawn without activating the window (one color covers ${r.dominant}, covered samples: ${r.coveredSamples})`);
  assert.equal(r.flashMs, 0, `the window is never white, or lighter than its theme (from ${r.flashAt} ms, visible from ${r.visibleMs} ms)`);
  if (!baseline) assert.match(r.log, /frame main Painted/, "the page confirmed its frame");
}

async function staysHidden(name, act) {
  const r = await watch(name, act, ["-Seconds", "12"]);
  assert.equal(r.visibleMs, null, "the window stays hidden");
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

/** WebView2 appends the variable to the app's own browser arguments. DevTools listens on 127.0.0.1 only. */
const devtools = (port) => ({ WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` });

async function run(port, expression) {
  const page = await until(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    return targets.find((t) => t.type === "page" && t.url.startsWith("http://tauri.localhost"));
  }, "the page's DevTools target");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("DevTools connection failed"));
  });
  try {
    const reply = new Promise((resolve) => (socket.onmessage = (e) => resolve(JSON.parse(e.data))));
    socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
    const { result } = await reply;
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  } finally {
    socket.close();
  }
}

/** Runs in the loaded page: before that, its target already has the address but the document has no storage yet. */
async function evaluate(port, expression) {
  await until(() => run(port, 'document.readyState === "complete" && localStorage.length >= 0'), "the page is loaded");
  return run(port, expression);
}

const setSystemTheme = (dark) =>
  execFileSync("reg", ["add", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", "/v", "AppsUseLightTheme", "/t", "REG_DWORD", "/d", dark ? "0" : "1", "/f"]);

/** Changes the settings like a user would before the next login. */
async function setSettings(patch) {
  await kill();
  const port = await freePort();
  launch([], devtools(port));
  await evaluate(
    port,
    `localStorage.setItem("xaxa.settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("xaxa.settings") ?? "{}"), ...${JSON.stringify(patch)} })); location.reload()`,
  );
  await until(
    () => evaluate(port, `Object.entries(${JSON.stringify(patch)}).every(([key, value]) => JSON.parse(localStorage.getItem("xaxa.settings"))[key] === value)`),
    "the app keeps the settings",
  );
  // Chromium writes localStorage to the disk every few seconds
  await sleep(8000);
  assert.equal(existsSync(marker), patch.startMinimized, "the app follows the setting");
  await kill();
}

before(async () => {
  mkdirSync(shots, { recursive: true });
  setSystemTheme(false);
  await kill();
});

after(async () => {
  await kill();
  const rows = results.map((r) => `| ${r.name} | ${r.shown} | ${r.visibleMs} | ${r.contentMs} | ${r.flashMs} | ${Object.entries(r.blankMs).map(([color, ms]) => `${color}: ${ms}`).join(", ")} | ${r.foreground} |`);
  const table = ["| Case | Shown | Visible ms | Content ms | White ms | One color, ms | Foreground |", "|---|---|---|---|---|---|---|", ...rows].join("\n");
  console.log(table);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${baseline ? "Baseline" : "This branch"}\n\n${table}\n\n`);
});

const secondLaunch = () => launch();
const restart = (port) => evaluate(port, 'setTimeout(() => window.__TAURI_INTERNALS__.invoke("plugin:process|restart"), 200)');

test("normal start", () => opens("normal start", () => launch()));

for (const round of [1, 2, 3]) {
  test(`close to the tray and open again, round ${round}`, async () => {
    windowAction("close");
    await sleep(2000 * round);
    await opens(`show from tray ${round}`, secondLaunch);
  });
}

test("minimize and restore", async () => {
  windowAction("minimize");
  await opens("restore", () => windowAction("restore"));
});

test("start at login without start-minimized", async () => {
  await kill();
  await opens("login start", () => launch(["--autostart"]));
});

test("start at login with a marker the setting no longer matches", async () => {
  await kill();
  mkdirSync(path.dirname(marker), { recursive: true });
  writeFileSync(marker, version);
  await opens("stale marker", () => launch(["--autostart"]));
});

test("start at login with start-minimized stays hidden and opens on a second launch", async () => {
  await setSettings({ closeToTray: true, startMinimized: true });
  await staysHidden("login start minimized", () => launch(["--autostart"]));
  await opens("show after hidden start", secondLaunch);
});

test("relaunch by the updater of an older version, which passes --autostart on", async () => {
  await kill();
  // What 0.9.38 and older leave behind when start-minimized is on
  writeFileSync(marker, "1");
  await opens("update relaunch", () => launch(["--autostart"]));
});

test("restart from the app after a hidden login start", async () => {
  await setSettings({ closeToTray: true, startMinimized: true });
  const port = await freePort();
  await staysHidden("hidden before restart", () => launch(["--autostart"], devtools(port)));
  await opens("restart", () => restart(port));
});

for (const next of ["light", "dark"]) {
  for (const round of ROUNDS) {
    test(`first start with a new browser profile, ${next}, round ${round}`, async () => {
      await kill();
      for (const p of firstStartState) rmSync(p, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
      setSystemTheme(next === "dark");
      theme = next;
      await opens(`first start ${next} ${round}`, () => launch());
    });
  }
}

for (const next of ["light", "dark"]) {
  test(`restart from the app in the ${next} theme while the system has the other one`, async (t) => {
    setSystemTheme(next === "light");
    theme = next;
    await setSettings({ closeToTray: true, startMinimized: false, theme: next });
    for (const round of ROUNDS) {
      await t.test(`round ${round}`, async () => {
        await kill();
        const port = await freePort();
        launch([], devtools(port));
        await until(() => evaluate(port, "true"), "the app runs");
        await opens(`restart ${next} ${round}`, () => restart(port), ["-NewWindow"]);
      });
    }
  });
}
