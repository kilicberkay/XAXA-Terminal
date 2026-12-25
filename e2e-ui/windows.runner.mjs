// Focused UI e2e suite for the Windows runner (also runnable on Linux for debugging).
// Covers 5 main flows: first launch/vault, local terminal, SSH + SFTP against a real OpenSSH server,
// settings/lock/tabs, and language/RTL. Run: node --test e2e-ui/windows.runner.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { By, Key, button, click, field, label, text, type, visible, waitFor } from "./helpers.mjs";
import * as h from "./helpers.mjs";
import { gitKeys, tabKeys } from "./keys.mjs";

const PASSWORD = "Win-E2e-Password-2026!";
const tabs = By.css("header [data-tab]");
let d = null;

const step = (name, ...rest) => {
  const fn = rest.pop();
  return test(name, rest[0] ?? {}, (context) => h.shotOnFail(() => d, name, () => fn(context)));
};

async function closeAllTabs() {
  while ((await d.findElements(tabs)).length) {
    const n = (await d.findElements(tabs)).length;
    await click(d, By.css('[aria-label^="Close tab"]'));
    await waitFor(async () => (await d.findElements(tabs)).length < n, { message: "tab closed" });
  }
}

async function profileMenu(name, item) {
  await click(d, By.xpath(`//nav[@aria-label="Session list"]//button[.//span[normalize-space()="${name}"]]`));
  await click(d, label(`More actions: ${name}`));
  await click(d, h.menuItem(item));
}

async function openSettings() {
  await click(d, By.css('button[aria-label="Settings"]'));
  await visible(d, By.css('dialog[aria-label="Settings"]'));
}

async function closeDialog(title) {
  await click(d, By.css(`dialog[aria-label="${title}"] [aria-label="Close"]`));
  await waitFor(async () => !(await d.findElement(By.css(`dialog[aria-label="${title}"]`)).isDisplayed()), {
    message: `${title} closed`,
  });
}

const sshEnv = process.env.XAXA_E2E_SSH;
const sshUser = process.env.XAXA_E2E_USER;
const sshPassword = process.env.XAXA_E2E_PASSWORD;
const sshKey = process.env.XAXA_E2E_KEY;
// The workflows set XAXA_E2E_REQUIRE=1: a missing lab variable must fail instead of silently
// skipping the only protocol flow in this runner (same guard as app.test.mjs).
const skipSsh = (() => {
  if (sshEnv && sshUser && (sshPassword || sshKey)) return false;
  const message = "XAXA_E2E_SSH, XAXA_E2E_USER and XAXA_E2E_PASSWORD (or XAXA_E2E_KEY) are not set";
  if (process.env.XAXA_E2E_REQUIRE === "1") throw new Error(`Required protocol lab env missing: ${message}`);
  return message;
})();

before(async () => {
  await h.startDriver();
});

after(async () => {
  if (d) await h.quit(d);
  h.stopDriver();
  await h.sleep(3000);
  rmSync(h.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
});

describe("XAXA Terminal (Windows runner subset)", () => {
  step("first launch: create the vault and open the main window", async () => {
    d = await h.launch();
    await d.executeScript(
      "localStorage.setItem('xaxa.settings', JSON.stringify({ ...JSON.parse(localStorage.getItem('xaxa.settings') || '{}'), language: 'en' })); location.reload();",
    );
    await visible(d, text("Create a master password"), { timeout: 30_000 });
    await type(d, field("Master password"), PASSWORD);
    await type(d, field("Repeat password"), PASSWORD);
    const updates = await visible(d, By.css('dialog[aria-labelledby="lock-title"] input[type="checkbox"]'));
    if (await updates.isSelected()) await updates.click();
    await click(d, button("Create vault"));
    await h.waitMain(d);
    await visible(d, text("Your server. Direct."));
  });

  step("local terminal: command output and search", async () => {
    await click(d, label("New local terminal"));
    await h.typeInTerminal(d, "echo xaxa-$((6*7))\n");
    const found = await h.searchTerminal(d, "xaxa-42");
    assert.ok(found);
  });

  step("lock/unlock and settings language/RTL", async () => {
    await h.ctrlShift(d, "l");
    await visible(d, text("Vault locked"));
    await h.unlock(d, PASSWORD);
    await openSettings();
    const pick = (code) => click(d, By.css(`#st-language option[value="${code}"]`));
    const html = (attr) => d.executeScript(`return document.documentElement.${attr}`);
    await pick("tr");
    await waitFor(async () => (await html("lang")) === "tr", { message: "html lang=tr" });
    await visible(d, By.css('dialog[aria-label="Ayarlar"]'));
    await pick("ar");
    await waitFor(async () => (await html("dir")) === "rtl", { message: "html dir=rtl" });
    await pick("en");
    await waitFor(async () => (await html("dir")) === "ltr" && (await html("lang")) === "en", { message: "English, ltr" });
    await closeDialog("Settings");
  });

  step("tabs: open, pin/unpin via keyboard menu, close and reopen", async () => {
    await closeAllTabs();
    for (let i = 0; i < 2; i++) await click(d, label("New local terminal"));
    await waitFor(async () => (await d.findElements(tabs)).length === 2, { message: "2 tabs" });
    const activeId = () =>
      d.executeScript(
        'return document.querySelector(\'header [data-tab] button[aria-current="page"]\')?.closest("[data-tab]")?.dataset.tab ?? null',
      );
    const tabText = (id) =>
      d.executeScript('return document.querySelector(`header [data-tab="${CSS.escape(arguments[0])}"] button`)?.textContent ?? ""', id);
    await d.executeScript('document.querySelector(\'header [data-tab] button[aria-current="page"]\')?.focus()');
    await d.actions().keyDown(Key.SHIFT).sendKeys(Key.F10).keyUp(Key.SHIFT).perform();
    await click(d, h.menuItem("Pin tab"));
    const pinnedId = await activeId();
    await waitFor(async () => /\(Pinned\)/.test(await tabText(pinnedId)), { message: "pinned tab" });
    await d.executeScript('document.querySelector(\'header [data-tab] button[aria-current="page"]\')?.focus()');
    await d.actions().keyDown(Key.SHIFT).sendKeys(Key.F10).keyUp(Key.SHIFT).perform();
    await click(d, h.menuItem("Unpin tab"));
    await waitFor(async () => !/\(Pinned\)/.test(await tabText(pinnedId)), { message: "unpinned tab" });
    const n = (await d.findElements(tabs)).length;
    const closingId = await activeId();
    await click(d, By.css(`header [data-tab="${closingId}"] [data-tab-close]`));
    await waitFor(async () => (await d.findElements(tabs)).length === n - 1, { message: "tab closed" });
    await h.ctrlShift(d, "y");
    await waitFor(async () => (await d.findElements(tabs)).length === n, { message: "tab reopened" });
    await closeAllTabs();
  });

  step("keyboard: the key menu and Ctrl+Shift+arrows walk the tabs", () => tabKeys(d));

  // The driver's keys enter the page directly. These come from the system, through WebView2's own shortcuts.
  step("keyboard: keys from the system reach the app", { skip: process.platform !== "win32" }, async () => {
    const powershell = (script) => execFileSync("powershell", ["-NoProfile", "-Command", `$ErrorActionPreference = 'Stop'; ${script}`], { encoding: "utf8" }).trim();
    const win = `Add-Type -Namespace Native -Name Win -MemberDefinition '
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int t, uint flags);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, int x, int y, int data, IntPtr extra);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, int[] r);';
[void][Native.Win]::SetProcessDPIAware();
$app = (Get-Process | Where-Object { $_.MainWindowTitle -like 'XAXA Terminal*' } | Select-Object -First 1).MainWindowHandle;
if (-not $app) { throw 'No app window' };`;
    // A real click: Windows gives a background process no other way to bring a window to the front. 3 = keep place and size.
    powershell(`${win} $r = New-Object int[] 4; [void][Native.Win]::GetWindowRect($app, $r);
[void][Native.Win]::SetWindowPos($app, [IntPtr](-1), 0, 0, 0, 0, 3);
[void][Native.Win]::SetCursorPos(($r[0] + $r[2]) / 2, ($r[1] + $r[3]) / 2);
[Native.Win]::mouse_event(2, 0, 0, 0, [IntPtr]::Zero); [Native.Win]::mouse_event(4, 0, 0, 0, [IntPtr]::Zero); Start-Sleep -Milliseconds 300;
[void][Native.Win]::SetWindowPos($app, [IntPtr](-2), 0, 0, 0, 0, 3);
if ([Native.Win]::GetForegroundWindow() -ne $app) { throw 'The app window is not in front' }`);
    // What arrived, for the message of a failure
    await d.executeScript("window.__keys = []; addEventListener('keydown', (e) => window.__keys.push(e.code), true)");
    const send = (keys) => powershell(`(New-Object -ComObject WScript.Shell).SendKeys('${keys}')`);
    const open = (title) => d.executeScript("return !!document.querySelector(`dialog[aria-label=\"${arguments[0]}\"]`)?.open", title);
    const active = () => d.executeScript('return [...document.querySelectorAll("header [data-tab]")].findIndex((t) => t.querySelector(\'button[aria-current="page"]\'))');
    await (await visible(d, By.css(".xterm-screen"))).click();
    const before = await active();
    send("^+k");
    await waitFor(() => open("Key menu"), { message: "Ctrl+Shift+K opened the key menu" }).catch(async (e) => {
      const seen = await d.executeScript("return JSON.stringify({ keys: window.__keys, focus: document.hasFocus(), at: document.activeElement?.className })");
      throw new Error(`${e.message}; the page saw ${seen}`);
    });
    send("t{LEFT}");
    await waitFor(async () => (await active()) === before - 1, { message: "T and Left moved one tab" });
    send("{ENTER}");
    await waitFor(async () => !(await open("Key menu")), { message: "key menu closed" });
    send("^+{RIGHT}");
    await waitFor(async () => (await active()) === before, { message: "Ctrl+Shift+Right moved back" });
    send("^+p");
    await waitFor(() => d.executeScript("return !!document.querySelector('dialog[open]')"), { message: "Ctrl+Shift+P opened the palette" });
    send("{ESC}");
    await waitFor(() => d.executeScript("return !document.querySelector('dialog[open]')"), { message: "palette closed" });
  });

  step("keyboard: new branch and its first push", async (context) => {
    await gitKeys(d, context);
    await closeAllTabs();
  });
});

describe("SSH + SFTP (real OpenSSH server)", { skip: skipSsh }, () => {
  const [sshHost, sshPort = "22"] = (sshEnv ?? "").split(/:(?=\d+$)/);
  const dir = `xaxa-win-${process.pid}`;

  step("SSH connect, trust, command, SFTP pane and folder", async () => {
    await click(d, label("New session"));
    await visible(d, By.css('dialog[aria-label="New SSH session"]'));
    await type(d, field("Name"), "win-e2e-ssh");
    await type(d, field("Host"), sshHost);
    await type(d, field("Port"), sshPort);
    await type(d, field("Username"), sshUser);
    if (!sshPassword) {
      await click(d, button("Private key"));
      await type(d, field("Private key file"), sshKey);
    }
    await click(d, button("Save"));
    await profileMenu("win-e2e-ssh", "SSH terminal");
    if (sshPassword) {
      await type(d, field("Password"), sshPassword);
      await click(d, button("Connect"));
    }
    await visible(d, By.css('dialog[aria-label="Unknown host key"]'), { timeout: 30_000 });
    await d.sleep(500); // the app ignores an answer given within 400 ms of the previous prompt's
    await click(d, button("Trust and connect"));
    await waitFor(
      async () => {
        await h.typeInTerminal(d, "printf 'win-ssh-%s\\n' 42\n");
        return h.searchTerminal(d, "win-ssh-42", 3000).catch(() => null);
      },
      { timeout: 45_000, interval: 0, message: 'terminal shows "win-ssh-42"' },
    );
    const pane = await visible(d, By.css('section[aria-label="Remote files"]'), { timeout: 30_000 });
    const pathInput = await pane.findElement(By.css('[aria-label="Remote path"]'));
    await waitFor(async () => /^\//.test((await pathInput.getAttribute("value")) ?? ""), { message: "remote home dir" });
    await pane.findElement(By.css('[aria-label="New folder"]')).click();
    const dialog = await visible(d, By.css('dialog[aria-label="New folder"]'));
    await dialog.findElement(By.css("input")).sendKeys(dir);
    await dialog.findElement(By.xpath('.//button[normalize-space()="Create"]')).click();
    await visible(d, By.xpath(`//table[@aria-label="Remote file list"]//span[normalize-space()="${dir}"]`));
    // Clean up while the SSH terminal is still open (the tab closes right after).
    await waitFor(
      async () => {
        await h.typeInTerminal(d, `rmdir ${dir} 2>/dev/null; printf 'win-rm-%s\\n' 42\n`);
        return h.searchTerminal(d, "win-rm-42", 3000).catch(() => null);
      },
      { timeout: 30_000, interval: 0, message: "cleanup output" },
    );
    await closeAllTabs();
  });
});
