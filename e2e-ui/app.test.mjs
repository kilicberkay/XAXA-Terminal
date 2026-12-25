// Real app end-to-end tests: the built binary is launched via tauri-driver and the real UI is driven.
// Steps run in order and share the same isolated vault.
// Run: npm run tauri build -- --debug --no-bundle && node --test e2e-ui/
// (tauri-driver in ~/.cargo/bin, WebKitWebDriver on PATH or via XAXA_E2E_NATIVE_DRIVER)
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import * as h from "./helpers.mjs";
import { gitKeys, overwriteEach, tabKeys } from "./keys.mjs";

const { By, Key, button, click, field, label, text, type, visible, waitFor } = h;

const PASSWORD = "E2e-Test-Password-2026!";
const tabs = By.css("header [data-tab]");
const REQUIRE_LAB = process.env.XAXA_E2E_REQUIRE === "1";
let d = null;

/** `lab.sh env` sets XAXA_E2E_REQUIRE=1 so a missing protocol server fails instead of skipping. */
function skipUnless(ok, message) {
  if (ok) return false;
  if (REQUIRE_LAB) throw new Error(`Required protocol lab env missing: ${message}`);
  return message;
}

/** Test step that takes a screenshot on failure */
const step = (name, fn, opts = {}) => test(name, opts, (context) => h.shotOnFail(() => d, name, () => fn(context)));

async function restart() {
  await h.quit(d);
  d = null;
  d = await h.launch();
  await visible(d, text("Vault locked"), { timeout: 30_000 });
  await h.unlock(d, PASSWORD);
}

async function closeAllTabs() {
  while ((await d.findElements(tabs)).length) {
    const n = (await d.findElements(tabs)).length;
    await click(d, By.css('[aria-label^="Close tab"]'));
    await waitFor(async () => (await d.findElements(tabs)).length < n, { message: "tab closed" });
  }
}

/**
 * Picks an action from a sidebar session's "More actions" menu. Clicking the row focuses it and
 * shows the action buttons. No right click (Actions contextClick): in WebKitWebDriver it drops Shift and
 * Enter from the keyboard input that follows.
 */
async function profileMenu(name, item) {
  await click(d, By.xpath(`//nav[@aria-label="Session list"]//button[.//span[normalize-space()="${name}"]]`));
  await click(d, label(`More actions: ${name}`));
  await click(d, h.menuItem(item));
}

const profileRow = (name) => By.xpath(`//nav[@aria-label="Session list"]//span[normalize-space()="${name}"]`);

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

/** The previous suite can leave Settings open (known_hosts); close it before using the sidebar */
async function closeStrayDialog() {
  if (await visibleNow(By.css('dialog[aria-label="Settings"]'))) await closeDialog("Settings");
}

/** Creates a saved profile through the New session dialog; `configure` fills protocol-specific fields */
async function createProfile(name, protocol, { host, port, username, configure } = {}) {
  await closeStrayDialog();
  await click(d, label("New session"));
  await visible(d, By.css('dialog[aria-label="New SSH session"]'));
  await type(d, field("Name"), name);
  await click(d, By.css(`#pf-protocol option[value="${protocol}"]`));
  if (protocol === "s3") {
    await visible(d, By.id("pf-s3-endpoint"));
  } else {
    await visible(d, By.id("pf-host"));
    await type(d, field("Host"), host);
    await type(d, field("Port"), String(port));
  }
  if (username !== undefined) await type(d, field(protocol === "s3" ? "Access Key ID" : "Username"), username);
  if (configure) await configure();
  await click(d, button("Save"));
  await visible(d, profileRow(name));
}

/** Answers the connect password prompt (the session has no password saved in the vault) */
async function submitPassword(password) {
  await visible(d, field("Password"), { timeout: 30_000 });
  await type(d, field("Password"), password);
  await click(d, button("Connect"));
  await waitFor(
    async () => {
      for (const el of await d.findElements(field("Password"))) if (await el.isDisplayed().catch(() => false)) return false;
      return true;
    },
    { message: "password prompt closed" },
  );
}

async function visibleNow(locator) {
  for (const el of await d.findElements(locator)) if (await el.isDisplayed().catch(() => false)) return el;
  return null;
}

/** Waits for the remote file pane and its initial server listing, returning the pane element */
async function remotePaneReady() {
  const pane = await visible(d, By.css('section[aria-label="Remote files"]'), { timeout: 30_000 });
  const pathInput = await pane.findElement(By.css('[aria-label="Remote path"]'));
  await waitFor(async () => /^\//.test((await pathInput.getAttribute("value")) ?? ""), { message: "remote path loaded" });
  return pane;
}

const fileCell = (side, name) => By.css(`table[aria-label="${side} file list"] td[title="${name}"]`);

async function dragFile(from, to, name) {
  const source = await visible(d, fileCell(from, name));
  const target = await visible(d, label(`${to} files`));
  const point = (element, fromBottom) => d.executeScript(`
    const { left, top, width, height } = arguments[0].getBoundingClientRect();
    return { x: Math.round(left + width / 2), y: Math.round(top + (arguments[1] ? height - arguments[1] : height / 2)) };
  `, element, fromBottom);
  // Below the rows: a drop on a folder's row goes into that folder
  await d.actions().move(await point(source, 0)).press().move(await point(target, 60)).release().perform();
}

async function localPath(path) {
  const pane = await visible(d, label("Local files"));
  await pane.findElement(label("Edit path")).click();
  const input = await type(d, label("Local path"), path);
  await input.sendKeys(Key.ENTER);
}

/** Creates a folder on the server, checks it appears in the remote listing, then deletes it through the UI */
async function remoteFolderRoundTrip(name) {
  const pane = await remotePaneReady();
  const newFolder = await pane.findElement(label("New folder"));
  await waitFor(() => newFolder.isEnabled(), { message: "New folder enabled" });
  await newFolder.click();
  const dialog = await visible(d, By.css('dialog[aria-label="New folder"]'));
  await dialog.findElement(By.css("input")).sendKeys(name);
  await dialog.findElement(By.xpath('.//button[normalize-space()="Create"]')).click();
  const cell = `table[aria-label="Remote file list"] td[title="${name}"]`;
  await visible(d, By.css(cell), { timeout: 30_000 });
  // Click another column of the selected row: focuses the list without arming the rename-on-second-click timer
  const rowCell = await visible(
    d,
    By.xpath(`//table[@aria-label="Remote file list"]//tr[td[@title="${name}"]]/td[2]`),
  );
  await rowCell.click();
  await d.actions().sendKeys(Key.DELETE).perform();
  await visible(d, By.css('dialog[aria-label="Confirm deletion"]'));
  await click(d, button("Delete 1 item"));
  await waitFor(async () => !(await d.findElements(By.css(cell))).length, {
    timeout: 30_000,
    message: "remote folder deleted",
  });
}

/** Answers password and TLS certificate prompts until the remote desktop canvas is connected with server dimensions */
async function connectDesktop(password) {
  const canvasLocator = By.css('canvas[aria-label^="Remote desktop:"]');
  const untrusted = 'dialog[aria-label="Untrusted TLS certificate"]';
  const changed = 'dialog[aria-label="WARNING: TLS certificate changed"]';
  await waitFor(
    async () => {
      if (await visibleNow(canvasLocator)) return true;
      await d.sleep(500); // the app ignores an answer given within 400 ms of the previous prompt's
      if (await visibleNow(By.css(changed))) {
        const checkbox = await d.findElement(By.css(`${changed} input[type="checkbox"]`));
        if (!(await checkbox.isSelected())) await checkbox.click();
        await click(d, button("Trust this certificate"));
        await waitFor(async () => !(await visibleNow(By.css(changed))), { message: "certificate dialog closed" });
        return false;
      }
      if (await visibleNow(By.css(untrusted))) {
        await click(d, button("Trust this certificate"));
        await waitFor(async () => !(await visibleNow(By.css(untrusted))), { message: "certificate dialog closed" });
        return false;
      }
      if (await visibleNow(field("Password"))) {
        await type(d, field("Password"), password);
        await click(d, button("Connect"));
        await waitFor(
          async () => {
            for (const el of await d.findElements(field("Password"))) if (await el.isDisplayed().catch(() => false)) return false;
            return true;
          },
          { message: "password prompt closed" },
        );
        return false;
      }
      return false;
    },
    { timeout: 45_000, interval: 150, message: "remote desktop connected" },
  );
  const canvas = await visible(d, canvasLocator);
  await visible(d, label("Disconnect"), { timeout: 10_000 });
  await waitFor(
    async () => {
      const [width, height] = await d.executeScript("const c = arguments[0]; return [c.width, c.height];", canvas);
      // Both lab desktops are 800x600; canvas dimensions must match the server's real geometry.
      return width === 800 && height === 600;
    },
    { timeout: 20_000, message: "desktop canvas has 800x600 server dimensions" },
  );
  return canvas;
}

/** Best-effort cleanup after a failed step so the following protocol flows start from a clean window */
function cleanupAfter(context) {
  context.after(async () => {
    if (!d) return;
    for (let i = 0; i < 2; i++) {
      await d.actions().sendKeys(Key.ESCAPE).perform().catch(() => {});
      await h.sleep(80);
    }
    await closeAllTabs().catch(() => {});
  });
}

before(async () => {
  await h.startDriver();
});

after(async () => {
  if (d) await h.quit(d);
  h.stopDriver();
  // shortcut: the WebKit network process flushes storage a few seconds after exit; not tracked, fixed wait
  await h.sleep(3000);
  rmSync(h.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
});

describe("XAXA Terminal (real app)", () => {
  step("first launch: the vault is created, the main window opens", async () => {
    d = await h.launch();
    // Tests look for English text; the UI language is pinned instead of the system language (C.UTF-8 in CI) and survives restarts
    await d.executeScript(
      "localStorage.setItem('xaxa.settings', JSON.stringify({ ...JSON.parse(localStorage.getItem('xaxa.settings') || '{}'), language: 'en' })); location.reload();",
    );
    await visible(d, text("Create a master password"), { timeout: 30_000 });
    await type(d, field("Master password"), PASSWORD);
    await type(d, field("Repeat password"), PASSWORD);
    // Update check off: the test stays offline
    const updates = await visible(d, By.css('dialog[aria-labelledby="lock-title"] input[type="checkbox"]'));
    if (await updates.isSelected()) await updates.click();
    assert.equal(await updates.isSelected(), false);
    await click(d, button("Create vault"));
    await h.waitMain(d);
    await visible(d, text("Your server. Direct."));
  });

  step("lock: Ctrl+Shift+L, a wrong password shows an error, the right one unlocks", async () => {
    await h.ctrlShift(d, "l");
    await visible(d, text("Vault locked"));
    await type(d, By.id("lock-pw"), "wrong-password");
    await click(d, button("Unlock"));
    const err = await visible(d, By.id("lock-pw-err"));
    assert.match(await err.getText(), /wrong/i);
    await h.unlock(d, PASSWORD);
  });

  step("local terminal: command output and Ctrl+Shift+F search", async () => {
    await click(d, label("New local terminal"));
    await h.typeInTerminal(d, "echo xaxa-$((6*7))\n");
    // The typed command does not contain "xaxa-42": a match can only come from real shell output
    const found = await h.searchTerminal(d, "xaxa-42");
    assert.ok(found);
    // With the DOM renderer (no WebGL) the text also shows up in the rows
    const rows = await h.terminalRowsText(d);
    if (rows) assert.match(rows, /xaxa-42/);

    // Real local resource sampling: the status bar opens a per-terminal breakdown
    const usage = await visible(d, By.css("[data-local-usage]"), { timeout: 15_000 });
    await waitFor(
      async () => {
        await usage.click();
        return true;
      },
      { message: "resource indicator clicked" },
    );
    const summary = await visible(d, By.css("[data-menu-heading]"));
    const summaryText = await d.executeScript("return arguments[0].textContent.replace(/\\s+/g, ' ').trim()", summary);
    assert.match(summaryText, /1 terminal · \d+ process/);
    await d.actions().sendKeys(Key.ESCAPE).perform();
    await waitFor(async () => !(await d.findElements(By.css("[data-menu-heading]"))).length, { message: "resource menu closed" });
  });

  step("session profile: create, edit, delete", async () => {
    await click(d, label("New session"));
    await visible(d, By.css('dialog[aria-label="New SSH session"]'));
    await type(d, field("Name"), "web-1");
    await type(d, field("Host"), "web.example");
    await type(d, field("Username"), "alice");
    await click(d, button("Save"));
    await visible(d, profileRow("web-1"));

    await profileMenu("web-1", "Edit");
    await visible(d, By.css('dialog[aria-label="Edit session"]'));
    await type(d, field("Name"), "web-2");
    await type(d, field("Port"), "2200");
    await click(d, button("Save"));
    await visible(d, profileRow("web-2"));
    await visible(d, text("alice@web.example:2200"));

    // Delete has no confirm dialog: the row hides at once and an Undo toast brings it back
    await profileMenu("web-2", "Delete");
    await visible(d, text("No saved sessions yet"));
    await click(d, button("Undo"));
    await visible(d, profileRow("web-2"));

    await profileMenu("web-2", "Delete");
    await visible(d, text("No saved sessions yet"));
    // The real delete runs when the Undo toast expires
    await waitFor(async () => (await d.findElements(button("Undo"))).length === 0, {
      timeout: 20_000,
      message: "Undo toast expired",
    });
    await visible(d, text("No saved sessions yet"));
  });

  step("settings: theme, system tray and Sessions toggles survive a restart", async () => {
    const dark = await h.isDark(d);
    await click(d, label(dark ? "Switch to light theme" : "Switch to dark theme"));
    // The theme is committed in the View Transition callback, after the click returns
    await waitFor(async () => (await h.isDark(d)) === !dark, { message: "theme switched" });

    await openSettings();
    const tray = await visible(d, field("Close to system tray"));
    const trayEnabled = await tray.isEnabled();
    if (trayEnabled) {
      assert.equal(await tray.isSelected(), true);
      await tray.click();
    } else {
      // Headless Linux (Xvfb) has no StatusNotifierWatcher, so close-to-tray is disabled and shown off
      assert.equal(await tray.isSelected(), false);
    }
    assert.equal(await (await visible(d, field("Restore tabs"))).isSelected(), true);
    await click(d, By.css("#st-tab-connections"));
    const reconnect = await visible(d, field("Reconnect when dropped"));
    assert.equal(await reconnect.isSelected(), true);
    await reconnect.click();
    assert.equal(await reconnect.isSelected(), false);
    await closeDialog("Settings");

    await restart();
    assert.equal(await h.isDark(d), !dark);
    await openSettings();
    const trayAfter = await visible(d, field("Close to system tray"));
    assert.equal(await trayAfter.isEnabled(), trayEnabled);
    assert.equal(await trayAfter.isSelected(), false);
    assert.equal(await (await visible(d, field("Restore tabs"))).isSelected(), true);
    await click(d, By.css("#st-tab-connections"));
    assert.equal(await (await visible(d, field("Reconnect when dropped"))).isSelected(), false);
    await click(d, By.css("#st-tab-general"));
    await closeDialog("Settings");
  });

  // Deliberately checks the Turkish UI strings: switching to the `tr` locale applies at once.
  step("language: Turkish and Arabic (right to left) apply at once, then back to English", async () => {
    const pick = (code) => click(d, By.css(`#st-language option[value="${code}"]`));
    const html = (attr) => d.executeScript(`return document.documentElement.${attr}`);
    await openSettings();
    await pick("tr");
    await waitFor(async () => (await html("lang")) === "tr", { message: "html lang=tr" });
    await visible(d, By.css('dialog[aria-label="Ayarlar"]'));
    await visible(d, label("Yeni yerel terminal"));
    await pick("ar");
    await waitFor(async () => (await html("dir")) === "rtl", { message: "html dir=rtl" });
    await pick("en");
    await waitFor(async () => (await html("dir")) === "ltr" && (await html("lang")) === "en", { message: "English, ltr" });
    await closeDialog("Settings");
  });

  step("tabs: Home/End navigation, pinning, and reopen closed tab", async () => {
    const tabIds = () =>
      d.executeScript("return [...document.querySelectorAll('header [data-tab]')].map((el) => el.dataset.tab)");
    const activeTabId = () =>
      d.executeScript(
        'return document.querySelector(\'header [data-tab] button[aria-current="page"]\')?.closest("[data-tab]")?.dataset.tab ?? null',
      );
    const focusActiveTab = () =>
      d.executeScript('document.querySelector(\'header [data-tab] button[aria-current="page"]\')?.focus()');
    const tabText = (id) =>
      d.executeScript(
        'return document.querySelector(`header [data-tab="${CSS.escape(arguments[0])}"] button`)?.textContent ?? ""',
        id,
      );

    await closeAllTabs();
    await click(d, label("New local terminal"));
    await click(d, label("New local terminal"));
    await click(d, label("New local terminal"));
    await waitFor(async () => (await d.findElements(tabs)).length === 3, { message: "3 tabs" });
    await visible(d, By.css(".xterm-screen"));

    const [firstId, , lastId] = await tabIds();
    assert.equal(await activeTabId(), lastId);

    // Focus the tab button directly (clicking a tab increments focusSeq and moves focus into xterm)
    await focusActiveTab();
    await d.actions().sendKeys(Key.HOME).perform();
    await waitFor(async () => (await activeTabId()) === firstId, { message: "Home activates first tab" });
    await d.actions().sendKeys(Key.END).perform();
    await waitFor(async () => (await activeTabId()) === lastId, { message: "End activates last tab" });

    // Shift+F10 opens the tab context menu without WebKitWebDriver's contextClick modifier bug
    await focusActiveTab();
    await d.actions().keyDown(Key.SHIFT).sendKeys(Key.F10).keyUp(Key.SHIFT).perform();
    await click(d, h.menuItem("Pin tab"));
    await waitFor(async () => (await tabIds())[0] === lastId, { message: "pinned tab moved to index 0" });
    assert.match(await tabText(lastId), /\(Pinned\)/);

    await focusActiveTab();
    await d.actions().keyDown(Key.SHIFT).sendKeys(Key.F10).keyUp(Key.SHIFT).perform();
    await click(d, h.menuItem("Unpin tab"));
    await waitFor(async () => !/\(Pinned\)/.test(await tabText(lastId)), { message: "tab unpinned" });

    // Close the active tab and reopen it via Ctrl+Shift+Y (default reopenTab shortcut)
    await click(d, By.css(`header [data-tab="${lastId}"] [data-tab-close]`));
    await waitFor(async () => (await d.findElements(tabs)).length === 2, { message: "tab closed" });
    const remainingIds = new Set(await tabIds());
    await h.ctrlShift(d, "y");
    await waitFor(async () => (await d.findElements(tabs)).length === 3, { message: "closed tab reopened" });
    assert.ok((await tabIds()).some((id) => !remainingIds.has(id)));
  });

  step("keyboard: the key menu and Ctrl+Shift+arrows walk the tabs", async () => {
    await closeAllTabs();
    await tabKeys(d);
  });

  step("keyboard: new branch and its first push", async (context) => {
    await gitKeys(d, context);
    await closeAllTabs();
  });

  step("restore tabs: 2 local tabs come back after a restart", async () => {
    await closeAllTabs();
    await click(d, label("New local terminal"));
    await click(d, label("New local terminal"));
    await waitFor(async () => (await d.findElements(tabs)).length === 2, { message: "2 tabs" });
    await restart();
    await waitFor(async () => (await d.findElements(tabs)).length === 2, { message: "2 tabs restored" });
    await visible(d, By.css(".xterm-screen"));
  });
});

// Real OpenSSH server (CI): XAXA_E2E_SSH=host:port, XAXA_E2E_USER and XAXA_E2E_PASSWORD (or XAXA_E2E_KEY)
const sshEnv = process.env.XAXA_E2E_SSH;
const sshUser = process.env.XAXA_E2E_USER;
const sshPassword = process.env.XAXA_E2E_PASSWORD;
const sshKey = process.env.XAXA_E2E_KEY;
const skipSsh = skipUnless(
  !!(sshEnv && sshUser && (sshPassword || sshKey)),
  "XAXA_E2E_SSH, XAXA_E2E_USER and XAXA_E2E_PASSWORD (or XAXA_E2E_KEY) are not set",
);

describe("SSH (real OpenSSH server)", { skip: skipSsh }, () => {
  const [sshHost, sshPort = "22"] = (sshEnv ?? "").split(/:(?=\d+$)/);
  const dir = `xaxa-e2e-${process.pid}`;

  step("connect: trust the host key, a command runs in the shell", async () => {
    await click(d, label("New session"));
    await type(d, field("Name"), "e2e-ssh");
    await type(d, field("Host"), sshHost);
    await type(d, field("Port"), sshPort);
    await type(d, field("Username"), sshUser);
    if (!sshPassword) {
      await click(d, button("Private key"));
      await type(d, field("Private key file"), sshKey);
    }
    await click(d, button("Save"));
    await profileMenu("e2e-ssh", "SSH terminal");

    // The password is asked before connecting (ssh.rs Hop::creds), the host key prompt comes after
    if (sshPassword) {
      await type(d, field("Password"), sshPassword);
      await click(d, button("Connect"));
    }
    await visible(d, By.css('dialog[aria-label="Unknown host key"]'), { timeout: 30_000 });
    await d.sleep(500); // the app ignores an answer given within 400 ms of the previous prompt's
    await click(d, button("Trust and connect"));
    // printf: same output whatever the remote user's shell (sh, bash, fish); the input does not contain "ssh-42".
    // Input typed before the shell opens is lost (a remote server is slower than local docker): retype until output arrives
    await waitFor(
      async () => {
        await h.typeInTerminal(d, "printf 'ssh-%s\\n' 42\n");
        return h.searchTerminal(d, "ssh-42", 3000).catch(() => null);
      },
      { timeout: 45_000, interval: 0, message: 'terminal shows "ssh-42"' },
    );
  });

  step("the SFTP pane lists the home dir and creates a folder", async () => {
    const pane = await visible(d, By.css('section[aria-label="Remote files"]'), { timeout: 30_000 });
    const pathInput = await pane.findElement(By.css('[aria-label="Remote path"]'));
    await waitFor(async () => /^\/.+/.test(await pathInput.getAttribute("value")), { message: "remote home dir" });
    await pane.findElement(By.css('[aria-label="New folder"]')).click();
    const dialog = await visible(d, By.css('dialog[aria-label="New folder"]'));
    await dialog.findElement(By.css("input")).sendKeys(dir);
    await dialog.findElement(By.xpath('.//button[normalize-space()="Create"]')).click();
    await visible(d, By.xpath(`//table[@aria-label="Remote file list"]//span[normalize-space()="${dir}"]`));
    // Cleanup: the folder is removed from the shell; retry until focus settles after the dialog closes
    await waitFor(
      async () => {
        await h.typeInTerminal(d, `rmdir ${dir} 2>/dev/null; printf 'removed-%s\\n' 42\n`);
        return h.searchTerminal(d, "removed-42", 3000).catch(() => null);
      },
      { timeout: 30_000, interval: 0, message: 'terminal shows "removed-42"' },
    );
  });

  step("mouse upload and download in the SFTP dual pane", async (context) => {
    const local = mkdtempSync(join(tmpdir(), "xaxa-sftp-"));
    const downloadDir = join(local, "downloaded");
    const name = `${dir}-transfer.txt`;
    const payload = "Dual-pane transfer\n";
    const uploadDialog = 'dialog[aria-label="Confirm upload"]';
    const downloadDialog = 'dialog[aria-label="Confirm download"]';
    context.after(async () => {
      rmSync(local, { recursive: true, force: true });
      const openConfirm = `${uploadDialog}[open], ${downloadDialog}[open]`;
      if ((await d.findElements(By.css(openConfirm))).length) {
        await d.actions().sendKeys(Key.ESCAPE).perform();
        await waitFor(async () => !(await d.findElements(By.css(openConfirm))).length);
      }
      await h.typeInTerminal(d, `rm -f -- ${name}\n`);
    });
    mkdirSync(downloadDir);
    writeFileSync(join(local, name), payload);
    await click(d, label("Show local panel"));
    await localPath(local);
    await dragFile("Local", "Remote", name);
    const upload = await visible(d, By.css(uploadDialog));
    await upload.findElement(By.xpath('.//button[normalize-space()="Upload 1 item"]')).click();
    await visible(d, fileCell("Remote", name));
    await localPath(downloadDir);
    await dragFile("Remote", "Local", name);
    const download = await visible(d, By.css(downloadDialog));
    await download.findElement(By.xpath('.//button[normalize-space()="Download 1 item"]')).click();
    await visible(d, fileCell("Local", name));
    assert.equal(readFileSync(join(downloadDir, name), "utf8"), payload);
    await click(d, label("Show local panel"));
  });

  step("remote edit: review the diff, confirm, and keep the draft on conflict", async (context) => {
    const dirLocal = mkdtempSync(join(tmpdir(), "xaxa-editor-e2e-"));
    const editor = join(dirLocal, "editor");
    const name = `${dir}-review.conf`;
    const title = "Remote file changes";
    const modal = By.css(`dialog[aria-label="${title}"]`);
    context.after(async () => {
      rmSync(dirLocal, { recursive: true, force: true });
      if ((await d.findElements(By.css(`dialog[aria-label="${title}"][open]`))).length) await closeDialog(title);
      await h.typeInTerminal(d, `rm -f -- ${name}\n`);
    });
    writeFileSync(editor, '#!/bin/sh\nprintf "%s" "$1" > "$0.path"\nprintf "port=81\\n" > "$1"\n', { mode: 0o700 });
    await openSettings();
    await click(d, button("Files & Transfers"));
    await type(d, field("External editor"), editor);
    await closeDialog("Settings");

    await h.typeInTerminal(d, `printf 'port=80\\n' > ${name} && printf 'draft-%s\\n' ready\n`);
    await h.searchTerminal(d, "draft-ready");
    const remote = await visible(d, label("Remote files"));
    await remote.findElement(label("Refresh")).click();
    const cell = await visible(d, By.css(`table[aria-label="Remote file list"] td[title="${name}"]`));
    await cell.click();
    await d.actions().keyDown(Key.SHIFT).sendKeys(Key.F10).keyUp(Key.SHIFT).perform();
    await click(d, h.menuItem("Edit with review"));
    await visible(d, text("Draft pending"));
    await click(d, button("Review changes"));
    const review = await visible(d, modal);
    const unified = By.css('section[aria-label="Server version → Local draft"]');
    const diffText = async () => (await review.findElement(unified)).getText();
    const firstDiff = await diffText();
    assert.match(firstDiff, /port=80/);
    assert.match(firstDiff, /port=81/);
    await click(d, button("Save to server"));
    await waitFor(async () => !(await review.isDisplayed()));
    await h.typeInTerminal(d, `grep -qx 'port=81' ${name} && printf 'server-%s\\n' written\n`);
    await h.searchTerminal(d, "server-written");

    writeFileSync(readFileSync(`${editor}.path`, "utf8"), "port=82\n");
    await h.typeInTerminal(d, `printf 'port=83\\n' > ${name} && printf 'outside-%s\\n' changed\n`);
    await h.searchTerminal(d, "outside-changed");
    await click(d, button("Review changes"));
    await visible(d, text("The server file changed. Your local draft is still available."));
    assert.match(await diffText(), /port=82/);
    assert.equal(await review.findElement(By.xpath('.//button[normalize-space()="Save to server"]')).isEnabled(), false);
    await closeDialog(title);
    await click(d, label(`Discard draft ${name}`));
    await click(d, By.xpath('//dialog[@aria-label="Discard draft"]//button[normalize-space()="Discard draft"]'));
  });

  step("known_hosts: an entry is listed and removed", async () => {
    await openSettings();
    await click(d, button("Security & Vault"));
    await click(d, button("Manage…"));
    const dlg = await visible(d, By.css('dialog[aria-label="Trusted host keys"]'));
    const remove = await waitFor(async () => (await dlg.findElements(By.css('[aria-label^="Remove key for "]')))[0], {
      message: "known_hosts entry",
    });
    assert.match(await remove.getAttribute("aria-label"), new RegExp(sshHost.replace(/\./g, "\\.")));
    await remove.click();
    await click(d, By.xpath('//dialog[@aria-label="Remove key"]//button[normalize-space()="Remove"]'));
    await visible(d, text("No trusted host keys yet"));
    await d.actions().sendKeys(Key.ESCAPE).perform();
  });
});

const labUser = process.env.XAXA_E2E_USER;
const labPassword = process.env.XAXA_E2E_PASSWORD;

function splitHostPort(address, defaultPort) {
  const [host, port = String(defaultPort)] = (address ?? "").split(/:(?=\d+$)/);
  return { host, port };
}

// Real ProFTPD server: XAXA_E2E_FTP=host:port, XAXA_E2E_USER and XAXA_E2E_PASSWORD
const ftpEnv = process.env.XAXA_E2E_FTP;
const skipFtp = skipUnless(
  !!(ftpEnv && labUser && labPassword),
  "XAXA_E2E_FTP, XAXA_E2E_USER and XAXA_E2E_PASSWORD are not set",
);

describe("FTP (real ProFTPD server)", { skip: skipFtp }, () => {
  const { host: ftpHost, port: ftpPort } = splitHostPort(ftpEnv, 21);

  step("connect: profile, password prompt, create and delete a folder", async (context) => {
    cleanupAfter(context);
    const dir = `xaxa-ui-ftp-${process.pid}`;
    await createProfile("e2e-ftp", "ftp", { host: ftpHost, port: ftpPort, username: labUser });
    await profileMenu("e2e-ftp", "FTP");
    await submitPassword(labPassword);
    await remoteFolderRoundTrip(dir);
    await closeAllTabs();
  });

  step("3 dragged files that exist on the server: each one is asked about and replaced", async (context) => {
    const local = mkdtempSync(join(tmpdir(), "xaxa-ftp-"));
    context.after(() => rmSync(local, { recursive: true, force: true }));
    cleanupAfter(context);
    const back = join(local, "back");
    const upload = join(local, "upload");
    for (const folder of [back, upload]) mkdirSync(folder);
    const names = ["a", "b", "c"].map((n) => `xaxa-ui-${process.pid}-${n}.txt`);
    const write = (version) => names.forEach((name) => writeFileSync(join(upload, name), `${version} ${name}\n`));
    const selectAll = async (side) => {
      await click(d, By.xpath(`//table[@aria-label="${side} file list"]//tr[td[@title="${names[0]}"]]/td[2]`));
      for (const name of names.slice(1)) {
        const cell = await visible(d, By.xpath(`//table[@aria-label="${side} file list"]//tr[td[@title="${name}"]]/td[2]`));
        await d.actions().keyDown(Key.CONTROL).click(cell).keyUp(Key.CONTROL).perform();
      }
    };
    const send = async (from, to, title, confirm) => {
      await selectAll(from);
      await dragFile(from, to, names[0]);
      const dialog = await visible(d, By.css(`dialog[aria-label="${title}"]`));
      await dialog.findElement(By.xpath(`.//button[normalize-space()="${confirm}"]`)).click();
    };

    write("old");
    await profileMenu("e2e-ftp", "FTP");
    await submitPassword(labPassword);
    await remotePaneReady();
    await localPath(upload);
    await send("Local", "Remote", "Confirm upload", "Upload 3 items");
    for (const name of names) await visible(d, fileCell("Remote", name), { timeout: 30_000 });

    write("new");
    await send("Local", "Remote", "Confirm upload", "Upload 3 items");
    await overwriteEach(d, names, (dialog) => dialog.findElement(By.xpath('.//button[normalize-space()="Overwrite"]')).click());

    // The files on the server, read back
    await localPath(back);
    await waitFor(
      async () => {
        rmSync(back, { recursive: true, force: true });
        mkdirSync(back);
        await (await visible(d, label("Local files"))).findElement(label("Refresh")).click();
        await waitFor(async () => !(await d.findElements(fileCell("Local", names[0]))).length, { message: "local folder empty" });
        await send("Remote", "Local", "Confirm download", "Download 3 items");
        for (const name of names) await visible(d, fileCell("Local", name), { timeout: 30_000 });
        return names.every((name) => readFileSync(join(back, name), "utf8") === `new ${name}\n`);
      },
      { timeout: 60_000, interval: 1000, message: "all 3 files on the server are the new ones" },
    );
    await selectAll("Remote");
    await d.actions().sendKeys(Key.DELETE).perform();
    await click(d, button("Delete 3 items"));
    await waitFor(async () => !(await d.findElements(fileCell("Remote", names[2]))).length, { timeout: 30_000, message: "remote files deleted" });
    await closeAllTabs();
  });
});

// Real busybox telnetd: XAXA_E2E_TELNET=host:port, XAXA_E2E_USER and XAXA_E2E_PASSWORD
const telnetEnv = process.env.XAXA_E2E_TELNET;
const skipTelnet = skipUnless(
  !!(telnetEnv && labUser && labPassword),
  "XAXA_E2E_TELNET, XAXA_E2E_USER and XAXA_E2E_PASSWORD are not set",
);

describe("Telnet (real telnetd)", { skip: skipTelnet }, () => {
  const { host: telnetHost, port: telnetPort } = splitHostPort(telnetEnv, 23);

  step("connect: profile, login and a command output, then close", async (context) => {
    cleanupAfter(context);
    await createProfile("e2e-telnet", "telnet", { host: telnetHost, port: telnetPort });
    await profileMenu("e2e-telnet", "Telnet");
    await waitFor(
      async () => h.searchTerminal(d, "login:", 3000).catch(() => null),
      { timeout: 45_000, interval: 0, message: 'terminal shows "login:"' },
    );
    await h.typeInTerminal(d, `${labUser}\n`);
    await waitFor(
      async () => h.searchTerminal(d, "Password:", 3000).catch(() => null),
      { timeout: 30_000, interval: 0, message: 'terminal shows "Password:"' },
    );
    await h.typeInTerminal(d, `${labPassword}\n`);
    await waitFor(
      async () => {
        await h.typeInTerminal(d, "echo telnet-$((6*7))-$(id -un)\n");
        return h.searchTerminal(d, `telnet-42-${labUser}`, 3000).catch(() => null);
      },
      { timeout: 45_000, interval: 0, message: `terminal shows "telnet-42-${labUser}"` },
    );
    await closeAllTabs();
  });
});

// Real MinIO server: XAXA_E2E_S3=http://host:port, XAXA_E2E_S3_ACCESS and XAXA_E2E_S3_SECRET (bucket optional)
const s3Raw = process.env.XAXA_E2E_S3;
const s3Access = process.env.XAXA_E2E_S3_ACCESS;
const s3Secret = process.env.XAXA_E2E_S3_SECRET;
const s3Bucket = (process.env.XAXA_E2E_S3_BUCKET ?? "").trim();
const s3Endpoint = s3Raw ? (/^https?:\/\//i.test(s3Raw) ? s3Raw : `http://${s3Raw}`) : "";
const skipS3 = skipUnless(
  !!(s3Raw && s3Access && s3Secret),
  "XAXA_E2E_S3, XAXA_E2E_S3_ACCESS and XAXA_E2E_S3_SECRET are not set",
);

describe("S3 (real MinIO server)", { skip: skipS3 }, () => {
  step("connect: profile, secret prompt, create and delete a folder", async (context) => {
    cleanupAfter(context);
    const dir = `xaxa-ui-s3-${process.pid}`;
    await createProfile("e2e-s3", "s3", {
      username: s3Access,
      configure: async () => {
        await type(d, field("Endpoint URL"), s3Endpoint);
        if (s3Bucket) await type(d, field("Bucket (optional)"), s3Bucket);
        const pathStyle = await visible(d, By.id("pf-s3-path-style"));
        if (!(await pathStyle.isSelected())) await pathStyle.click();
      },
    });
    await profileMenu("e2e-s3", "S3");
    await submitPassword(s3Secret);
    const pane = await remotePaneReady();
    const pathInput = await pane.findElement(By.css('[aria-label="Remote path"]'));
    // Without a bucket in the profile, S3 starts at the bucket list: enter the first bucket first
    if (((await pathInput.getAttribute("value")) ?? "") === "/") {
      const first = await visible(d, By.css('table[aria-label="Remote file list"] tbody td[title]'), { timeout: 30_000 });
      await first.click();
      await d.actions().sendKeys(Key.ENTER).perform();
      await waitFor(async () => ((await pathInput.getAttribute("value")) ?? "").length > 1, {
        timeout: 30_000,
        message: "entered an S3 bucket",
      });
    }
    await remoteFolderRoundTrip(dir);
    await closeAllTabs();
  });
});

// Real rclone WebDAV server: XAXA_E2E_WEBDAV=http://host:port, XAXA_E2E_WEBDAV_USER and XAXA_E2E_WEBDAV_PASSWORD
const webdavRaw = process.env.XAXA_E2E_WEBDAV;
const webdavUser = process.env.XAXA_E2E_WEBDAV_USER;
const webdavPassword = process.env.XAXA_E2E_WEBDAV_PASSWORD;
const webdavUrl = (() => {
  if (!webdavRaw) return null;
  try {
    return new URL(/^https?:\/\//i.test(webdavRaw) ? webdavRaw : `http://${webdavRaw}`);
  } catch {
    return null;
  }
})();
const skipWebdav = skipUnless(
  !!(webdavUrl && webdavUser && webdavPassword),
  "XAXA_E2E_WEBDAV, XAXA_E2E_WEBDAV_USER and XAXA_E2E_WEBDAV_PASSWORD are not set",
);

describe("WebDAV (real rclone server)", { skip: skipWebdav }, () => {
  const tls = webdavUrl?.protocol === "https:";
  const protocol = tls ? "webdavs" : "webdav";
  const host = (webdavUrl?.hostname ?? "").replace(/^\[|\]$/g, "");
  const port = webdavUrl?.port || (tls ? "443" : "80");

  step("connect: profile, password prompt, create and delete a folder", async (context) => {
    cleanupAfter(context);
    const dir = `xaxa-ui-webdav-${process.pid}`;
    await createProfile("e2e-webdav", protocol, { host, port, username: webdavUser });
    await profileMenu("e2e-webdav", tls ? "WebDAVS" : "WebDAV");
    await submitPassword(webdavPassword);
    await remoteFolderRoundTrip(dir);
    await closeAllTabs();
  });
});

// Real x11vnc server: XAXA_E2E_VNC=host:port and XAXA_E2E_VNC_PASSWORD
const vncEnv = process.env.XAXA_E2E_VNC;
const vncPassword = process.env.XAXA_E2E_VNC_PASSWORD;
const skipVnc = skipUnless(!!(vncEnv && vncPassword), "XAXA_E2E_VNC and XAXA_E2E_VNC_PASSWORD are not set");

describe("VNC (real x11vnc server)", { skip: skipVnc }, () => {
  const { host: vncHost, port: vncPort } = splitHostPort(vncEnv, 5900);

  step("connect: profile, password prompt, desktop canvas, then close", async (context) => {
    cleanupAfter(context);
    await createProfile("e2e-vnc", "vnc", { host: vncHost, port: vncPort });
    await profileMenu("e2e-vnc", "VNC");
    await connectDesktop(vncPassword);
    await closeAllTabs();
  });
});

// Real FreeRDP shadow server: XAXA_E2E_RDP=host:port, XAXA_E2E_RDP_USER and XAXA_E2E_RDP_PASSWORD
const rdpEnv = process.env.XAXA_E2E_RDP;
const rdpUser = process.env.XAXA_E2E_RDP_USER;
const rdpPassword = process.env.XAXA_E2E_RDP_PASSWORD;
const skipRdp = skipUnless(
  !!(rdpEnv && rdpUser && rdpPassword),
  "XAXA_E2E_RDP, XAXA_E2E_RDP_USER and XAXA_E2E_RDP_PASSWORD are not set",
);

describe("RDP (real FreeRDP shadow server)", { skip: skipRdp }, () => {
  const { host: rdpHost, port: rdpPort } = splitHostPort(rdpEnv, 3389);

  step("connect: profile, password and certificate prompts, desktop canvas, then close", async (context) => {
    cleanupAfter(context);
    if (process.env.XAXA_REQUIRE_FREERDP3 === "1") {
      const engine = await d.executeAsyncScript(
        "const cb = arguments[arguments.length - 1]; try { window.__TAURI_INTERNALS__.invoke('rdp_embedded_engine').then((v) => cb(String(v)), (e) => cb('ERR:' + e)); } catch (e) { cb('ERR:' + e); }",
      );
      assert.equal(engine, "FreeRDP 3", "RDP UI e2e requires the FreeRDP 3 engine");
    }
    await createProfile("e2e-rdp", "rdp", { host: rdpHost, port: rdpPort, username: rdpUser });
    await profileMenu("e2e-rdp", "RDP");
    await connectDesktop(rdpPassword);
    await closeAllTabs();
  });
});
