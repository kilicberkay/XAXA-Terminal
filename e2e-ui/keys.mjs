// Keyboard scenarios of the real app, shared by the Linux and the Windows suite.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { By, Key, click, ctrlShift, label, searchTerminal, typeInTerminal, visible, waitFor } from "./helpers.mjs";

const menu = By.css('dialog[aria-label="Key menu"]');
const tabs = By.css("header [data-tab]");

const press = (d, ...keys) => d.actions().sendKeys(...keys).perform();
const isOpen = (d) => d.executeScript('return !!document.querySelector(\'dialog[aria-label="Key menu"]\')?.open');
const activeIndex = (d) =>
  d.executeScript(
    'return [...document.querySelectorAll("header [data-tab]")].findIndex((t) => t.querySelector(\'button[aria-current="page"]\'))',
  );
const inTerminal = (d) => d.executeScript('return !!document.activeElement?.closest(".xterm")');
const count = async (d) => (await d.findElements(tabs)).length;

/** Opens the key menu, then presses the keys one by one like a user: each group is open before its key */
async function leader(d, ...keys) {
  await ctrlShift(d, "k");
  await visible(d, menu);
  for (const key of keys) await press(d, key);
}

const closed = (d) => waitFor(async () => !(await isOpen(d)), { message: "key menu closed" });
const active = (d, index) => waitFor(async () => (await activeIndex(d)) === index, { message: `tab ${index + 1} active` });

/** Records where the focus goes, for the message of a failure */
const watchFocus = (d) =>
  d.executeScript(`if (window.__focus) return; const log = (window.__focus = []);
    const name = (el) => el === window ? "window" : [el?.tagName, el?.dataset?.tabPanel && "panel", el?.className?.toString().slice(0, 30), el?.closest?.("[inert]") && "inert"].filter(Boolean).join(" ");
    for (const type of ["focus", "blur", "keydown"]) addEventListener(type, (e) => { log.push(Math.round(e.timeStamp) + " " + type + " " + (e.key ?? "") + " " + name(e.target)); if (log.length > 40) log.shift(); }, true);`);
const focusLog = (d) =>
  d.executeScript("const a = document.activeElement; return JSON.stringify({ at: a?.tagName + ' ' + a?.className, page: document.hasFocus(), log: window.__focus })");

/** Needs no open tab; leaves three. */
export async function tabKeys(d) {
  await watchFocus(d);
  for (let i = 1; i <= 2; i++) {
    await click(d, label("New local terminal"));
    await waitFor(async () => (await count(d)) === i, { message: `${i} tabs` });
  }
  await (await visible(d, By.css(".xterm-screen"))).click();

  await leader(d, "t", "n");
  await waitFor(async () => (await count(d)) === 3, { message: "T N opened a tab" });
  await closed(d);
  await active(d, 2);

  // The menu stays open while the arrows walk, across terminals that would take the focus
  await leader(d, "t", Key.ARROW_LEFT);
  await active(d, 1);
  await press(d, Key.ARROW_LEFT);
  await active(d, 0);
  await press(d, Key.ARROW_RIGHT);
  await active(d, 1);
  assert.equal(await isOpen(d), true, "the menu stays open while walking");
  await press(d, Key.ENTER);
  await closed(d);
  await waitFor(() => inTerminal(d), { message: "the terminal has the focus after Enter" }).catch(async (e) => {
    throw new Error(`${e.message}: ${await focusLog(d)}`);
  });

  await ctrlShift(d, Key.ARROW_RIGHT);
  await active(d, 2);
  await ctrlShift(d, Key.ARROW_LEFT);
  await active(d, 1);

  await leader(d, "3");
  await active(d, 2);
  await closed(d);
  await leader(d, Key.ESCAPE);
  await closed(d);

  // A letter that had reached the shell would break this command
  await typeInTerminal(d, "echo keys-$((6*7))\n");
  assert.ok(await searchTerminal(d, "keys-42"));
}

/** A new branch and its first push, by keyboard only, in a throwaway repository with a local remote. Needs an open local terminal. */
export async function gitKeys(d, context) {
  const dir = mkdtempSync(join(tmpdir(), "xaxa-keys-"));
  context.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }));
  const work = join(dir, "work");
  const remote = join(dir, "remote.git");
  const git = (cwd, ...args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
  git(dir, "init", "-q", "--bare", remote);
  git(dir, "init", "-q", "-b", "main", work);
  git(work, "commit", "-q", "--allow-empty", "-m", "init");
  git(work, "remote", "add", "origin", remote);

  // PowerShell does not report its folder; cmd does
  if (process.platform === "win32") {
    const before = await count(d);
    await click(d, By.xpath('//button[.//span[normalize-space()="cmd"]]'));
    await waitFor(async () => (await count(d)) === before + 1, { message: "cmd opened" });
  }
  // The key itself: "\n" reaches the shell as Ctrl+J
  await typeInTerminal(d, `cd "${work}"${Key.ENTER}`);
  // The project is known once the shell's folder is
  await waitFor(
    async () => {
      await leader(d, "g");
      if ((await d.findElements(By.css("[data-key-menu-project]"))).length) return true;
      await press(d, Key.ESCAPE);
      await closed(d);
      return false;
    },
    { timeout: 30_000, interval: 1000, message: "the key menu knows the project" },
  );
  await press(d, "n");
  const dialog = await visible(d, By.css('dialog[aria-label="New branch"]'));
  const input = await dialog.findElement(By.css("input"));
  await waitFor(async () => (await d.switchTo().activeElement().getId()) === (await input.getId()), { message: "the name field has the focus" });
  await press(d, "feature/keys", Key.ENTER);
  await waitFor(() => git(work, "branch", "--show-current") === "feature/keys", { message: "the new branch is checked out" });
  await waitFor(async () => !(await dialog.isDisplayed().catch(() => false)), { message: "branch dialog closed" });

  await leader(d, "g");
  await d.actions().keyDown(Key.SHIFT).sendKeys("p").keyUp(Key.SHIFT).perform();
  await waitFor(() => git(remote, "branch", "--list", "feature/keys") !== "", { message: "the new branch is on the remote" });
  assert.equal(git(work, "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/feature/keys");

  await ctrlShift(d, "g");
  await visible(d, By.css('dialog[aria-label="Changes in work"]'));
  await press(d, "n");
  await visible(d, By.css('dialog[aria-label="New branch"]'));
  await press(d, Key.ESCAPE);
  await waitFor(async () => !(await d.executeScript('return !!document.querySelector(\'dialog[aria-label="New branch"]\')?.open')), { message: "branch dialog closed" });
  await visible(d, By.css('dialog[aria-label="Changes in work"]'));
  await press(d, Key.ESCAPE);
  await waitFor(async () => !(await d.executeScript("return !!document.querySelector('dialog[open]')")), { message: "all dialogs closed" });
  // Windows cannot delete a folder a shell is in
  await typeInTerminal(d, `cd ..${Key.ENTER}cd ..${Key.ENTER}`);
}

/** Uploads the three files of `local` that already exist on the server: one question for each, and all of them arrive. */
export async function overwriteEach(d, names, answer) {
  for (const [i, name] of names.entries()) {
    const dialog = await visible(d, By.css('dialog[aria-label="File already exists"]'));
    await waitFor(async () => (await dialog.getText()).includes(name), { message: `question ${i + 1} is about ${name}` });
    await answer(dialog);
  }
  await waitFor(async () => !(await d.executeScript('return !!document.querySelector(\'dialog[aria-label="File already exists"]\')?.open')), {
    message: "no question left",
  });
}
