// Shared helpers for real app end-to-end tests: tauri-driver + selenium-webdriver.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Builder, By, Capabilities, Key } from "selenium-webdriver";

export { By, Key };

const root = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const win = process.platform === "win32";
const exe = win ? ".exe" : "";
export const application =
  process.env.XAXA_E2E_APP ?? path.join(root, "src-tauri", "target", "debug", `xaxa-terminal${exe}`);
const shotDir = process.env.XAXA_E2E_SHOTS ?? path.join(root, "e2e-ui", "screenshots");

/** The app's vault and settings go to this temp dir, not the real user dirs. */
export const home = mkdtempSync(path.join(os.tmpdir(), "xaxa-e2e-"));

function isolatedEnv() {
  const env = { ...process.env };
  // On Windows the Tauri and WebView2 dirs come from the Known Folder API and cannot be isolated via env vars:
  // to keep away from the real vault, tests only run on a throwaway CI machine.
  if (win) {
    if (!process.env.CI) throw new Error("No isolation on Windows: tests only run in CI (CI=true)");
    return env;
  }
  const xdg = { XDG_CONFIG_HOME: ".config", XDG_DATA_HOME: ".local/share", XDG_CACHE_HOME: ".cache", XDG_STATE_HOME: ".local/state" };
  for (const [k, v] of Object.entries(xdg)) {
    env[k] = path.join(home, v);
    mkdirSync(env[k], { recursive: true });
  }
  env.HOME = home;
  // Deterministic default shell (shells like fish have no $((…)))
  env.SHELL = "/bin/sh";
  return env;
}

let driverProc = null;
let driverUrl = null;

async function driverPorts() {
  const listeners = [createServer(), createServer()];
  try {
    await Promise.all(listeners.map((listener) => {
      const listening = once(listener, "listening");
      listener.listen(0, "127.0.0.1");
      return listening;
    }));
    return listeners.map((listener) => listener.address().port);
  } finally {
    await Promise.all(listeners.map((listener) => new Promise((resolve) => listener.close(() => resolve()))));
  }
}

async function waitDriver(url, signal) {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    signal.throwIfAborted();
    try {
      const reply = await fetch(new URL("status", url), {
        signal: AbortSignal.any([signal, AbortSignal.timeout(500)]),
      });
      const ready = reply.ok && (await reply.json()).value?.ready === true;
      if (ready) {
        signal.throwIfAborted();
        return;
      }
    } catch {
      signal.throwIfAborted();
    }
    await sleep(150);
  }
  throw new Error("WebDriver did not become ready");
}

/** Starts tauri-driver once with the isolated env; the app process inherits it. */
export async function startDriver() {
  const bin = process.env.TAURI_DRIVER ?? path.join(os.homedir(), ".cargo", "bin", `tauri-driver${exe}`);
  const [port, nativePort] = await driverPorts();
  const url = `http://127.0.0.1:${port}/`;
  const args = ["--port", String(port), "--native-port", String(nativePort)];
  if (process.env.XAXA_E2E_NATIVE_DRIVER) args.push("--native-driver", process.env.XAXA_E2E_NATIVE_DRIVER);
  // In its own process group so stopDriver can also stop WebKitWebDriver and the app (otherwise stdout stays open and the CI step hangs)
  const child = spawn(bin, args, { env: isolatedEnv(), stdio: ["ignore", "inherit", "inherit"], detached: !win });
  driverProc = child;
  const exited = new AbortController();
  child.once("error", (error) => exited.abort(error));
  child.once("exit", (code, signal) => exited.abort(new Error(`tauri-driver exited (${signal ?? code})`)));
  try {
    await waitDriver(url, exited.signal);
    driverUrl = url;
  } catch (error) {
    stopDriver();
    throw error;
  }
}

export function stopDriver() {
  if (driverProc && !win) {
    try {
      process.kill(-driverProc.pid, "SIGTERM");
    } catch {
      // group already gone
    }
  } else driverProc?.kill();
  driverProc = null;
  driverUrl = null;
}

/** How long a new session may take; an app that dies on startup otherwise hangs the session request until the job timeout */
const LAUNCH_TIMEOUT_MS = 60_000;

/** (Re)starts the app: every WebDriver session is a new app process. */
export async function launch() {
  if (!driverUrl) throw new Error("WebDriver not ready");
  const caps = new Capabilities();
  caps.setBrowserName("wry");
  caps.set("tauri:options", { application });
  // An app started right after the previous one quit has been seen to fail GTK init once on CI; a second try is fresh
  let driver = null;
  for (let attempt = 1; !driver; attempt++) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`app did not start within ${LAUNCH_TIMEOUT_MS / 1000} s`)), LAUNCH_TIMEOUT_MS);
    });
    try {
      const started = await Promise.race([new Builder().withCapabilities(caps).usingServer(driverUrl).build(), timeout]);
      await started.manage().setTimeouts({ implicit: 0 });
      driver = started;
    } catch (e) {
      if (attempt >= 2) throw e;
      console.warn(`launch attempt ${attempt} failed (${e.message}); retrying`);
      await sleep(2000);
    } finally {
      clearTimeout(timer);
    }
  }
  // The session can start on about:blank, where localStorage throws
  await waitFor(() => driver.executeScript("return location.protocol.startsWith('http') || location.protocol === 'tauri:'"), {
    timeout: 30_000,
    message: "app page loaded",
  });
  return driver;
}

/** Ends the session (the app exits). Waits briefly first so persistent data (localStorage, vault) reaches disk. */
export async function quit(driver) {
  await sleep(1000);
  await driver.quit().catch(() => {});
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** On error takes a screenshot and rethrows. */
export async function shotOnFail(getDriver, name, fn) {
  try {
    await fn();
  } catch (e) {
    const d = getDriver();
    if (d) {
      try {
        mkdirSync(shotDir, { recursive: true });
        const file = path.join(shotDir, `${name.replace(/[^\p{L}\p{N}.-]+/gu, "_")}.png`);
        writeFileSync(file, await d.takeScreenshot(), "base64");
        console.error(`Screenshot: ${file}`);
      } catch (se) {
        console.error("Could not take a screenshot:", se.message);
      }
    }
    throw e;
  }
}

/** Polls until the condition returns truthy; throws the last error or a timeout. */
export async function waitFor(fn, { timeout = 15_000, interval = 200, message = "condition" } = {}) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`Timeout: ${message}${last ? ` (${last.message})` : ""}`);
    await sleep(interval);
  }
}

/** First visible matching element (hidden tabs and UI hidden while locked are skipped). */
export function visible(driver, locator, opts = {}) {
  return waitFor(
    async () => {
      for (const el of await driver.findElements(locator)) if (await el.isDisplayed().catch(() => false)) return el;
      return null;
    },
    { message: `visible element ${locator}`, ...opts },
  );
}

const q = (s) => (s.includes('"') ? `'${s}'` : `"${s}"`);
/** By accessible name (aria-label) */
export const label = (name) => By.css(`[aria-label=${q(name)}]`);
/** Button by visible text (inner whitespace and icons ignored) */
export const button = (text) => By.xpath(`//button[normalize-space()=${q(text)}]`);
/** Any element containing the visible text */
export const text = (t) => By.xpath(`//*[contains(normalize-space(text()), ${q(t)})]`);
/** Context menu item by its label (its text also has the item's keys) */
export const menuItem = (name) => By.xpath(`//*[@role="menuitem"][.//span[@title=${q(name)}]]`);
/** Form field by its own <label for> */
export const field = (labelText) => By.xpath(`//*[@id=//label[normalize-space()=${q(labelText)}]/@for]`);

export async function click(driver, locator) {
  const el = await visible(driver, locator);
  await waitFor(() => el.isEnabled(), { message: `enabled ${locator}` });
  // The driver rejects the click (ElementNotInteractable) while an overlay such as a View Transition covers it; retry
  await waitFor(
    async () => {
      await el.click();
      return true;
    },
    { message: `click ${locator}` },
  );
  return el;
}

export async function type(driver, locator, value) {
  const el = await visible(driver, locator);
  await el.clear();
  await el.sendKeys(value);
  return el;
}

/** Ctrl+Shift+<letter> shortcut (to the focused element) */
export async function ctrlShift(driver, key) {
  await driver.actions().keyDown(Key.CONTROL).keyDown(Key.SHIFT).sendKeys(key).keyUp(Key.SHIFT).keyUp(Key.CONTROL).perform();
}

export const isDark = (driver) => driver.executeScript("return document.documentElement.classList.contains('dark')");

/** Unlocks the lock screen with the master password and waits for the main window. */
export async function unlock(driver, password) {
  await type(driver, By.id("lock-pw"), password);
  await click(driver, button("Unlock"));
  await waitMain(driver);
}

/** Main window (lock screen closed, tab bar visible) */
export async function waitMain(driver) {
  await visible(driver, label("New local terminal"), { timeout: 30_000 });
  await waitFor(async () => !(await driver.findElements(By.css('dialog[aria-labelledby="lock-title"]'))).length, {
    message: "lock screen closed",
  });
}

/** Types into the active tab's terminal: xterm's hidden textarea takes the keyboard input. */
export async function typeInTerminal(driver, value) {
  const screen = await visible(driver, By.css(".xterm-screen"), { timeout: 20_000 });
  await screen.click();
  const input = await screen.findElement(By.xpath("ancestor::div[contains(@class,'xterm')][1]//textarea"));
  await input.sendKeys(value);
}

/**
 * Opens search (Ctrl+Shift+F) in the active terminal and looks for `needle`; waits until the match counter is above 0.
 * The search addon scans xterm's real buffer: reliable even when WebGL draws the text on a canvas.
 */
export async function searchTerminal(driver, needle, timeout = 20_000) {
  const screen = await visible(driver, By.css(".xterm-screen"));
  await screen.click();
  await ctrlShift(driver, "f");
  const input = await visible(driver, By.css('input[aria-label="Search in terminal"]'));
  const counter = await input.findElement(By.xpath("following-sibling::span[1]"));
  return waitFor(
    async () => {
      await input.clear();
      await input.sendKeys(needle, Key.ENTER);
      const t = (await counter.getText()).trim();
      return /^[1-9]\d*\+?$|^\d+\/[1-9]\d*$/.test(t) ? t : null;
    },
    { timeout, interval: 500, message: `terminal shows "${needle}"` },
  ).finally(() => input.sendKeys(Key.ESCAPE).catch(() => {}));
}

/** Terminal row text with the DOM renderer (no WebGL); empty with WebGL. */
export async function terminalRowsText(driver) {
  return driver.executeScript(
    "return [...document.querySelectorAll('.xterm-rows')].filter(e => e.offsetParent).map(e => e.textContent).join('\\n')",
  );
}
