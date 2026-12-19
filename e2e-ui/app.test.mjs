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

const { By, Key, button, click, field, label, text, type, visible, waitFor } = h;

const PASSWORD = "E2e-Test-Password-2026!";
const tabs = By.css("header [data-tab]");
let d = null;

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
  await click(d, By.xpath(`//*[@role="menuitem"][normalize-space()="${item}"]`));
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
    await click(d, By.xpath('//*[@role="menuitem"][normalize-space()="Pin tab"]'));
    await waitFor(async () => (await tabIds())[0] === lastId, { message: "pinned tab moved to index 0" });
    assert.match(await tabText(lastId), /\(Pinned\)/);

    await focusActiveTab();
    await d.actions().keyDown(Key.SHIFT).sendKeys(Key.F10).keyUp(Key.SHIFT).perform();
    await click(d, By.xpath('//*[@role="menuitem"][normalize-space()="Unpin tab"]'));
    await waitFor(async () => !/\(Pinned\)/.test(await tabText(lastId)), { message: "tab unpinned" });

    // Close the active tab and reopen it via Ctrl+Shift+Y (default reopenTab shortcut)
    await click(d, By.css(`header [data-tab="${lastId}"] [data-tab-close]`));
    await waitFor(async () => (await d.findElements(tabs)).length === 2, { message: "tab closed" });
    const remainingIds = new Set(await tabIds());
    await h.ctrlShift(d, "y");
    await waitFor(async () => (await d.findElements(tabs)).length === 3, { message: "closed tab reopened" });
    assert.ok((await tabIds()).some((id) => !remainingIds.has(id)));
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
const skipSsh = !(sshEnv && sshUser && (sshPassword || sshKey)) && "XAXA_E2E_SSH, XAXA_E2E_USER and XAXA_E2E_PASSWORD (or XAXA_E2E_KEY) are not set";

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
    const fileCell = (side) => By.css(`table[aria-label="${side} file list"] td[title="${name}"]`);
    const drag = async (from, to) => {
      const source = await visible(d, fileCell(from));
      const target = await visible(d, label(`${to} files`));
      const center = (element) => d.executeScript(`
        const { left, top, width, height } = arguments[0].getBoundingClientRect();
        return { x: Math.round(left + width / 2), y: Math.round(top + height / 2) };
      `, element);
      await d.actions().move(await center(source)).press().move(await center(target)).release().perform();
    };
    const localPath = async (path) => {
      const pane = await visible(d, label("Local files"));
      await pane.findElement(label("Edit path")).click();
      const input = await type(d, label("Local path"), path);
      await input.sendKeys(Key.ENTER);
    };

    await click(d, label("Show local panel"));
    await localPath(local);
    await drag("Local", "Remote");
    const upload = await visible(d, By.css(uploadDialog));
    await upload.findElement(By.xpath('.//button[normalize-space()="Upload 1 item"]')).click();
    await visible(d, fileCell("Remote"));
    await localPath(downloadDir);
    await drag("Remote", "Local");
    const download = await visible(d, By.css(downloadDialog));
    await download.findElement(By.xpath('.//button[normalize-space()="Download 1 item"]')).click();
    await visible(d, fileCell("Local"));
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
    await click(d, By.xpath('//*[@role="menuitem"][normalize-space()="Edit with review"]'));
    await visible(d, text("Draft pending"));
    await click(d, button("Review changes"));
    const review = await visible(d, modal);
    assert.match(await review.findElement(label("Server version")).getText(), /port=80/);
    assert.match(await review.findElement(label("Local draft")).getText(), /port=81/);
    await click(d, button("Save to server"));
    await waitFor(async () => !(await review.isDisplayed()));
    await h.typeInTerminal(d, `grep -qx 'port=81' ${name} && printf 'server-%s\\n' written\n`);
    await h.searchTerminal(d, "server-written");

    writeFileSync(readFileSync(`${editor}.path`, "utf8"), "port=82\n");
    await h.typeInTerminal(d, `printf 'port=83\\n' > ${name} && printf 'outside-%s\\n' changed\n`);
    await h.searchTerminal(d, "outside-changed");
    await click(d, button("Review changes"));
    await visible(d, text("The server file changed. Your local draft is still available."));
    assert.match(await review.findElement(label("Local draft")).getText(), /port=82/);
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
