// Gerçek uygulama uçtan uca testleri için ortak yardımcılar: tauri-driver + selenium-webdriver.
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

/** Uygulamanın kasası ve ayarları gerçek kullanıcı klasörlerine değil bu geçici klasöre yazılır. */
export const home = mkdtempSync(path.join(os.tmpdir(), "xaxa-e2e-"));

function isolatedEnv() {
  const env = { ...process.env };
  // Windows'ta Tauri ve WebView2 klasörleri Known Folder API'den gelir, ortam değişkeniyle yalıtılamaz:
  // gerçek kasaya dokunmamak için yalnızca geçici CI makinesinde çalışılır.
  if (win) {
    if (!process.env.CI) throw new Error("Windows'ta yalıtım yok: testler yalnızca CI'da (CI=true) çalışır");
    return env;
  }
  const xdg = { XDG_CONFIG_HOME: ".config", XDG_DATA_HOME: ".local/share", XDG_CACHE_HOME: ".cache", XDG_STATE_HOME: ".local/state" };
  for (const [k, v] of Object.entries(xdg)) {
    env[k] = path.join(home, v);
    mkdirSync(env[k], { recursive: true });
  }
  env.HOME = home;
  // Varsayılan kabuk belirlenimci olsun (fish gibi kabuklarda $((…)) yok)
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
  throw new Error("WebDriver hazır duruma geçmedi");
}

/** tauri-driver'ı yalıtılmış ortamla bir kez başlatır; uygulama süreci bu ortamı devralır. */
export async function startDriver() {
  const bin = process.env.TAURI_DRIVER ?? path.join(os.homedir(), ".cargo", "bin", `tauri-driver${exe}`);
  const [port, nativePort] = await driverPorts();
  const url = `http://127.0.0.1:${port}/`;
  const args = ["--port", String(port), "--native-port", String(nativePort)];
  if (process.env.XAXA_E2E_NATIVE_DRIVER) args.push("--native-driver", process.env.XAXA_E2E_NATIVE_DRIVER);
  // Kendi süreç grubunda: stopDriver WebKitWebDriver ve uygulamayı da kapatabilsin (yoksa stdout açık kalır, CI adımı asılı kalır)
  const child = spawn(bin, args, { env: isolatedEnv(), stdio: ["ignore", "inherit", "inherit"], detached: !win });
  driverProc = child;
  const exited = new AbortController();
  child.once("error", (error) => exited.abort(error));
  child.once("exit", (code, signal) => exited.abort(new Error(`tauri-driver kapandı (${signal ?? code})`)));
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
      // grup zaten kapanmış
    }
  } else driverProc?.kill();
  driverProc = null;
  driverUrl = null;
}

/** Uygulamayı (yeniden) başlatır: her WebDriver oturumu yeni bir uygulama sürecidir. */
export async function launch() {
  if (!driverUrl) throw new Error("WebDriver hazır değil");
  const caps = new Capabilities();
  caps.setBrowserName("wry");
  caps.set("tauri:options", { application });
  const driver = await new Builder().withCapabilities(caps).usingServer(driverUrl).build();
  await driver.manage().setTimeouts({ implicit: 0 });
  return driver;
}

/** Oturumu kapatır (uygulama çıkar). Kalıcı veriler (localStorage, kasa) diske yazılmış olsun diye önce kısa bekler. */
export async function quit(driver) {
  await sleep(1000);
  await driver.quit().catch(() => {});
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Hata olursa ekran görüntüsü alır ve hatayı yeniden fırlatır. */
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
        console.error(`Ekran görüntüsü: ${file}`);
      } catch (se) {
        console.error("Ekran görüntüsü alınamadı:", se.message);
      }
    }
    throw e;
  }
}

/** Koşul doğru (truthy) dönene kadar yoklar; son hatayı veya zaman aşımını fırlatır. */
export async function waitFor(fn, { timeout = 15_000, interval = 200, message = "koşul" } = {}) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`Zaman aşımı: ${message}${last ? ` (${last.message})` : ""}`);
    await sleep(interval);
  }
}

/** Görünür ilk eşleşen öğe (gizli sekmeler ve kilitliyken gizlenen arayüz elenir). */
export function visible(driver, locator, opts = {}) {
  return waitFor(
    async () => {
      for (const el of await driver.findElements(locator)) if (await el.isDisplayed().catch(() => false)) return el;
      return null;
    },
    { message: `görünür öğe ${locator}`, ...opts },
  );
}

const q = (s) => (s.includes('"') ? `'${s}'` : `"${s}"`);
/** Erişilebilir adla (aria-label) */
export const label = (name) => By.css(`[aria-label=${q(name)}]`);
/** Görünen metinle düğme (iç boşluklar ve ikonlar yok sayılır) */
export const button = (text) => By.xpath(`//button[normalize-space()=${q(text)}]`);
/** Görünen metni içeren herhangi bir öğe */
export const text = (t) => By.xpath(`//*[contains(normalize-space(text()), ${q(t)})]`);
/** Kendi <label for> etiketiyle form alanı */
export const field = (labelText) => By.xpath(`//*[@id=//label[normalize-space()=${q(labelText)}]/@for]`);

export async function click(driver, locator) {
  const el = await visible(driver, locator);
  await waitFor(() => el.isEnabled(), { message: `etkin ${locator}` });
  await el.click();
  return el;
}

export async function type(driver, locator, value) {
  const el = await visible(driver, locator);
  await el.clear();
  await el.sendKeys(value);
  return el;
}

/** Ctrl+Shift+<harf> kısayolu (odaktaki öğeye) */
export async function ctrlShift(driver, key) {
  await driver.actions().keyDown(Key.CONTROL).keyDown(Key.SHIFT).sendKeys(key).keyUp(Key.SHIFT).keyUp(Key.CONTROL).perform();
}

export const isDark = (driver) => driver.executeScript("return document.documentElement.classList.contains('dark')");

/** Kilit ekranında ana parolayla kilidi açar ve ana pencereyi bekler. */
export async function unlock(driver, password) {
  await type(driver, By.id("lock-pw"), password);
  await click(driver, button("Kilidi aç"));
  await waitMain(driver);
}

/** Ana pencere (kilit ekranı kapalı, sekme çubuğu görünür) */
export async function waitMain(driver) {
  await visible(driver, label("Yeni yerel terminal"), { timeout: 30_000 });
  await waitFor(async () => !(await driver.findElements(By.css('dialog[aria-labelledby="lock-title"]'))).length, {
    message: "kilit ekranı kapandı",
  });
}

/** Etkin sekmedeki terminale metin yazar: klavyeyi xterm'in gizli textarea'sı alır. */
export async function typeInTerminal(driver, value) {
  const screen = await visible(driver, By.css(".xterm-screen"), { timeout: 20_000 });
  await screen.click();
  const input = await screen.findElement(By.xpath("ancestor::div[contains(@class,'xterm')][1]//textarea"));
  await input.sendKeys(value);
}

/**
 * Etkin terminalde aramayı (Ctrl+Shift+F) açıp `needle` arar; eşleşme sayacı 0'dan büyük olana kadar bekler.
 * Arama eklentisi xterm'in gerçek arabelleğini tarar: WebGL ile metin canvas'ta olsa da güvenilir.
 */
export async function searchTerminal(driver, needle, timeout = 20_000) {
  const screen = await visible(driver, By.css(".xterm-screen"));
  await screen.click();
  await ctrlShift(driver, "f");
  const input = await visible(driver, By.css('input[aria-label="Terminalde ara"]'));
  const counter = await input.findElement(By.xpath("following-sibling::span[1]"));
  return waitFor(
    async () => {
      await input.clear();
      await input.sendKeys(needle, Key.ENTER);
      const t = (await counter.getText()).trim();
      return /^[1-9]\d*\+?$|^\d+\/[1-9]\d*$/.test(t) ? t : null;
    },
    { timeout, interval: 500, message: `terminalde "${needle}"` },
  ).finally(() => input.sendKeys(Key.ESCAPE).catch(() => {}));
}

/** DOM çizicisi kullanılıyorsa (WebGL yok) terminal satır metni; WebGL'de boş döner. */
export async function terminalRowsText(driver) {
  return driver.executeScript(
    "return [...document.querySelectorAll('.xterm-rows')].filter(e => e.offsetParent).map(e => e.textContent).join('\\n')",
  );
}
