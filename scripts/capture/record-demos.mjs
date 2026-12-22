#!/usr/bin/env node
/**
 * Reproducible authentic product demo recorder for XAXA Terminal (Linux x86_64).
 * Launches the real compiled release binary via tauri-driver under Xvfb (1280x800),
 * records live X11 frames with ffmpeg (x11grab), and encodes crisp, palette-optimized GIFs
 * into docs/demos/:
 *   - overview.gif                (~28-35s end-to-end product tour)
 *   - ssh-sftp-transfer.gif       (~10-14s live SSH + SFTP browsing & folder ops)
 *   - split-multi-exec.gif        (~10-14s split panes + Multi-exec broadcast)
 *   - command-palette-themes.gif  (~10-14s Command Palette + Dark/Light & themes)
 *   - remote-desktop.gif          (~10-14s live RDP FreeRDP 3 + Session info & stats)
 *
 * Usage:
 *   eval "$(src-tauri/tests/docker/lab.sh env)"
 *   env -u WAYLAND_DISPLAY dbus-run-session -- node scripts/capture/record-demos.mjs
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Builder, By, Capabilities, Key } from "selenium-webdriver";
import * as h from "../../e2e-ui/helpers.mjs";

const { button, click, field, label, text, type, visible, waitFor, sleep } = h;

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const APP = path.resolve(process.env.XAXA_CAPTURE_APP ?? path.join(REPO, "src-tauri/target/release/xaxa-terminal"));
const OUT_DIR = path.resolve(process.env.XAXA_DEMOS_OUT ?? path.join(REPO, "docs/demos"));
const DISPLAY = process.env.XAXA_DEMO_DISPLAY ?? ":95";
const PORT = Number(process.env.XAXA_DEMO_PORT ?? 4595);
const PASSWORD = "Demo-Vault-Password-2026!";

const WIDTH = 1280;
const HEIGHT = 800;

if (!existsSync(APP)) {
  console.error(`Release binary not found: ${APP}`);
  process.exit(1);
}
mkdirSync(OUT_DIR, { recursive: true });

// XAXA_DEMO_ROOT: an empty folder with a presentable path (it shows in the command palette), never deleted here.
const tmpRoot = process.env.XAXA_DEMO_ROOT ?? mkdtempSync(path.join(os.tmpdir(), "xaxa-demos-"));
const home = tmpRoot;
const demoRepo = path.join(tmpRoot, "edge-proxy");
mkdirSync(home, { recursive: true });
mkdirSync(demoRepo, { recursive: true });
writeFileSync(path.join(demoRepo, "README.md"), "# edge-proxy\n");
writeFileSync(path.join(demoRepo, "nginx.conf"), "worker_processes auto;\n");
writeFileSync(path.join(demoRepo, "docker-compose.yml"), "services:\n  proxy:\n    image: nginx:1.27-alpine\n");
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: demoRepo });
execFileSync("git", ["config", "user.name", "Alex Rivera"], { cwd: demoRepo });
execFileSync("git", ["config", "user.email", "alex@example.com"], { cwd: demoRepo });
execFileSync("git", ["add", "."], { cwd: demoRepo });
execFileSync("git", ["commit", "-q", "-m", "feat: initial proxy config"], { cwd: demoRepo });

const procs = [];
function startEnv() {
  const e = {
    ...process.env,
    DISPLAY,
    GDK_BACKEND: "x11",
    GDK_SCALE: "1",
    GDK_DPI_SCALE: "1",
    HOME: home,
    SHELL: "/bin/sh",
    LC_ALL: "C.UTF-8",
    LANG: "C.UTF-8",
  };
  delete e.WAYLAND_DISPLAY;
  for (const [k, v] of Object.entries({
    XDG_CONFIG_HOME: ".config",
    XDG_DATA_HOME: ".local/share",
    XDG_CACHE_HOME: ".cache",
    XDG_STATE_HOME: ".local/state",
  })) {
    e[k] = path.join(home, v);
    mkdirSync(e[k], { recursive: true });
  }
  return e;
}

function startRecording(mp4Path) {
  const ff = spawn(
    "ffmpeg",
    [
      "-y",
      "-f", "x11grab",
      "-framerate", "15",
      "-video_size", `${WIDTH}x${HEIGHT}`,
      "-i", `${DISPLAY}.0+0,0`,
      "-c:v", "libx264",
      "-preset", "ultrafast",
      "-crf", "16",
      "-pix_fmt", "yuv420p",
      mp4Path,
    ],
    { stdio: ["pipe", "ignore", "ignore"] },
  );
  return ff;
}

async function stopRecording(ff) {
  if (!ff || ff.exitCode !== null) return;
  try {
    ff.stdin.write("q");
    ff.stdin.end();
  } catch {
    ff.kill("SIGINT");
  }
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try { ff.kill("SIGKILL"); } catch {}
      resolve();
    }, 5000);
    ff.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

function transcodeGif(mp4Path, gifPath, { width = 960, fps = 10, maxColors = 192 } = {}) {
  const palette = `${mp4Path}.palette.png`;
  const vfScale = `fps=${fps},scale=${width}:-1:flags=lanczos`;
  execFileSync("ffmpeg", [
    "-y", "-i", mp4Path,
    "-vf", `${vfScale},palettegen=max_colors=${maxColors}:stats_mode=diff`,
    palette,
  ], { stdio: "ignore" });
  execFileSync("ffmpeg", [
    "-y", "-i", mp4Path, "-i", palette,
    "-lavfi", `${vfScale}[x];[x][1:v]paletteuse=dither=sierra2_4a:diff_mode=rectangle`,
    "-loop", "0",
    gifPath,
  ], { stdio: "ignore" });
  const bytes = statSync(gifPath).size;
  console.log(`Encoded ${path.basename(gifPath)} (${(bytes / (1024 * 1024)).toFixed(2)} MiB)`);
}

async function visibleNow(driver, locator) {
  for (const el of await driver.findElements(locator)) {
    if (await el.isDisplayed().catch(() => false)) return el;
  }
  return null;
}

async function closeAllTabs(driver) {
  const tabs = By.css("header [data-tab]");
  while ((await driver.findElements(tabs)).length) {
    const n = (await driver.findElements(tabs)).length;
    await click(driver, By.css('[aria-label^="Close tab"]'));
    await waitFor(async () => (await driver.findElements(tabs)).length < n, { message: "tab closed" });
    await sleep(150);
  }
}

async function profileMenu(driver, name, item) {
  await click(driver, By.xpath(`//nav[@aria-label="Session list"]//button[.//span[normalize-space()="${name}"]]`));
  await click(driver, label(`More actions: ${name}`));
  await click(driver, By.xpath(`//*[@role="menuitem"][normalize-space()="${item}"]`));
}

async function createProfile(driver, name, protocol, { host, port, username, configure } = {}) {
  await click(driver, label("New session"));
  await visible(driver, By.css('dialog[aria-label="New SSH session"]'));
  await type(driver, field("Name"), name);
  if (protocol && protocol !== "ssh") {
    await click(driver, By.css(`#pf-protocol option[value="${protocol}"]`));
  }
  if (host) {
    await visible(driver, By.id("pf-host"));
    await type(driver, field("Host"), host);
    if (port) await type(driver, field("Port"), String(port));
  }
  if (username !== undefined) await type(driver, field("Username"), username);
  if (configure) await configure();
  await click(driver, button("Save"));
  await visible(driver, By.xpath(`//nav[@aria-label="Session list"]//span[normalize-space()="${name}"]`));
}

async function typeSlow(driver, str, delayMs = 35) {
  for (const ch of str) {
    await h.typeInTerminal(driver, ch);
    await sleep(delayMs);
  }
}

async function connectRdp(driver, password) {
  const canvasLocator = By.css('canvas[aria-label^="Remote desktop:"]');
  const untrusted = 'dialog[aria-label="Untrusted TLS certificate"]';
  const changed = 'dialog[aria-label="WARNING: TLS certificate changed"]';
  await waitFor(
    async () => {
      if (await visibleNow(driver, canvasLocator)) return true;
      if (await visibleNow(driver, By.css(changed))) {
        const cb = await driver.findElement(By.css(`${changed} input[type="checkbox"]`));
        if (!(await cb.isSelected())) await cb.click();
        await click(driver, button("Trust this certificate"));
        return false;
      }
      if (await visibleNow(driver, By.css(untrusted))) {
        await click(driver, button("Trust this certificate"));
        return false;
      }
      if (await visibleNow(driver, field("Password"))) {
        await type(driver, field("Password"), password);
        await click(driver, button("Connect"));
        return false;
      }
      return false;
    },
    { timeout: 45_000, interval: 150, message: "RDP connected" },
  );
  await visible(driver, label("Disconnect"), { timeout: 10_000 });
}

async function setMultiExec(driver, on) {
  const toggle = await visible(driver, By.xpath('//button[@aria-pressed][contains(normalize-space(), "Multi-exec")]'));
  if ((await toggle.getAttribute("aria-pressed")) !== String(on)) await toggle.click();
  await waitFor(async () => (await toggle.getAttribute("aria-pressed")) === String(on), { message: `multi-exec ${on}` });
}

async function main() {
  const xvfb = spawn("Xvfb", [DISPLAY, "-screen", "0", `${WIDTH}x${HEIGHT}x24`, "-nolisten", "tcp", "-noreset"], {
    stdio: "ignore",
    detached: true,
  });
  procs.push(xvfb);
  await sleep(800);

  const tauriDriverBin = path.join(os.homedir(), ".cargo", "bin", "tauri-driver");
  const td = spawn(tauriDriverBin, ["--port", String(PORT), "--native-port", String(PORT + 1)], {
    env: startEnv(),
    stdio: ["ignore", "ignore", "inherit"],
    detached: true,
  });
  procs.push(td);
  await sleep(1500);

  const caps = new Capabilities();
  caps.setBrowserName("wry");
  caps.set("tauri:options", { application: APP });
  const d = await new Builder().withCapabilities(caps).usingServer(`http://127.0.0.1:${PORT}/`).build();
  await d.manage().setTimeouts({ implicit: 0, script: 120_000 });

  try {
    await d.manage().window().setRect({ x: 0, y: 0, width: WIDTH, height: HEIGHT });
    await sleep(300);

    // Pin English & dark theme, create vault
    await d.executeScript(
      "localStorage.setItem('xaxa.settings', JSON.stringify({ ...JSON.parse(localStorage.getItem('xaxa.settings') || '{}'), language: 'en', theme: 'dark' })); location.reload();",
    );
    await visible(d, text("Create a master password"), { timeout: 30_000 });
    await type(d, field("Master password"), PASSWORD);
    await type(d, field("Repeat password"), PASSWORD);
    const updates = await visible(d, By.css('dialog[aria-labelledby="lock-title"] input[type="checkbox"]'));
    if (await updates.isSelected()) await updates.click();
    await click(d, button("Create vault"));
    await h.waitMain(d);
    await visible(d, text("Your server. Direct."));

    // Prepare real lab profiles (using SSH ed25519 key so no password is ever typed during recordings!)
    const [sshHost, sshPort = "2222"] = (process.env.XAXA_E2E_SSH ?? "127.0.0.1:2222").split(":");
    const sshUser = process.env.XAXA_E2E_USER ?? "xaxa";
    const sshKey = process.env.XAXA_E2E_KEY ?? path.join(REPO, "src-tauri/tests/docker/.lab/id_ed25519");
    const [rdpHost, rdpPort = "3390"] = (process.env.XAXA_DEMO_RDP ?? process.env.XAXA_E2E_RDP ?? "127.0.0.1:3390").split(":");
    const rdpUser = process.env.XAXA_DEMO_RDP_USER ?? process.env.XAXA_E2E_RDP_USER ?? "xaxa";
    const rdpPass = process.env.XAXA_DEMO_RDP_PASS ?? process.env.XAXA_E2E_RDP_PASSWORD ?? "test-password";
    const onlyFilter = (process.env.XAXA_DEMO_ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const shouldRun = (name) => onlyFilter.length === 0 || onlyFilter.includes(name);

    await createProfile(d, "web-01", "ssh", {
      host: sshHost,
      port: sshPort,
      username: sshUser,
      configure: async () => {
        const pkBtn = await visible(d, button("Private key"));
        await d.executeScript("arguments[0].scrollIntoView({block:'center'})", pkBtn);
        await pkBtn.click();
        const pkField = await visible(d, field("Private key file"));
        await d.executeScript("arguments[0].scrollIntoView({block:'center'})", pkField);
        await type(d, field("Private key file"), sshKey);
      },
    });
    await createProfile(d, "staging-api", "ssh", { host: "192.0.2.21", port: 22, username: "deploy" });
    await createProfile(d, "db-primary", "ssh", { host: "192.0.2.20", port: 22, username: "postgres" });
    await createProfile(d, "prod-eu-01", "rdp", { host: rdpHost, port: rdpPort, username: rdpUser });

    // Pre-trust SSH host key & RDP TLS cert once off-camera so demos are silky smooth
    await profileMenu(d, "web-01", "SSH terminal");
    await visible(d, By.css('dialog[aria-label="Unknown host key"]'), { timeout: 25_000 });
    await click(d, button("Trust and connect"));
    await visible(d, By.css('section[aria-label="Remote files"]'), { timeout: 25_000 });
    await closeAllTabs(d);
    await sleep(600);

    // =========================================================================
    // DEMO 1: ssh-sftp-transfer.gif (~12s)
    // =========================================================================
    if (shouldRun("ssh-sftp")) {
      const mp4 = path.join(tmpRoot, "ssh-sftp.mp4");
      const demoDir = `release-v24-${process.pid % 1000}`;
      await d.executeScript("document.activeElement?.blur()");
      await sleep(400);
      const ff = startRecording(mp4);
      await sleep(700);

      await profileMenu(d, "web-01", "SSH terminal");
      const pane = await visible(d, By.css('section[aria-label="Remote files"]'), { timeout: 25_000 });
      await sleep(1200);
      await typeSlow(d, "df -h /\n", 30);
      await sleep(1000);
      // Create a real remote folder via the SFTP side panel
      await pane.findElement(label("New folder")).click();
      const dlg = await visible(d, By.css('dialog[aria-label="New folder"]'));
      await sleep(300);
      await dlg.findElement(By.css("input")).sendKeys(demoDir);
      await sleep(300);
      await dlg.findElement(By.xpath('.//button[normalize-space()="Create"]')).click();
      await visible(d, By.xpath(`//table[@aria-label="Remote file list"]//span[normalize-space()="${demoDir}"]`), { timeout: 15_000 });
      await sleep(1000);
      await typeSlow(d, `ls -1d ${demoDir} && rmdir ${demoDir}\n`, 28);
      await sleep(1200);

      await stopRecording(ff);
      transcodeGif(mp4, path.join(OUT_DIR, "ssh-sftp-transfer.gif"), { width: 960, fps: 10, maxColors: 160 });
      await closeAllTabs(d);
      await sleep(400);
    }

    // =========================================================================
    // DEMO 2: split-multi-exec.gif (~12s)
    // =========================================================================
    if (shouldRun("split-multi-exec")) {
      const mp4 = path.join(tmpRoot, "split-multi-exec.mp4");
      await click(d, label("New local terminal"));
      await visible(d, By.css(".xterm-screen"), { timeout: 15_000 });
      await sleep(400);
      await h.typeInTerminal(d, `cd ${demoRepo} && export PS1='node-1:~/edge-proxy$ ' && clear\n`);
      await sleep(500);

      const ff = startRecording(mp4);
      await sleep(600);

      // Split pane right via Ctrl+Shift+D
      await h.ctrlShift(d, "d");
      await waitFor(async () => (await d.findElements(By.css(".xterm-screen"))).length >= 2, { timeout: 15_000, message: "2 panes" });
      await sleep(700);
      const second = (await d.findElements(By.css(".xterm-screen"))).at(-1);
      await second.click();
      await second
        .findElement(By.xpath("ancestor::div[contains(@class,'xterm')][1]//textarea"))
        .sendKeys(`cd ${demoRepo} && export PS1='node-2:~/edge-proxy$ ' && clear\n`);
      await sleep(700);

      // Enable Multi-exec broadcast in the top bar
      await setMultiExec(d, true);
      await sleep(600);
      await typeSlow(d, "git status -sb\n", 40);
      await sleep(900);
      await typeSlow(d, "ls -1\n", 38);
      await sleep(1500);

      // Turn off Multi-exec
      await setMultiExec(d, false);
      await sleep(600);

      await stopRecording(ff);
      transcodeGif(mp4, path.join(OUT_DIR, "split-multi-exec.gif"), { width: 960, fps: 10, maxColors: 160 });
      await closeAllTabs(d);
      await sleep(400);
    }

    // =========================================================================
    // DEMO 3: command-palette-themes.gif (~12s)
    // =========================================================================
    if (shouldRun("palette-themes")) {
      const mp4 = path.join(tmpRoot, "palette-themes.mp4");
      await profileMenu(d, "web-01", "SSH terminal");
      await visible(d, By.css('section[aria-label="Remote files"]'), { timeout: 25_000 });
      await sleep(700);
      await h.typeInTerminal(d, "uptime\n");
      await sleep(600);

      const ff = startRecording(mp4);
      await sleep(600);

      // Open Command Palette via Ctrl+Shift+P (auto-focuses palette input)
      await h.ctrlShift(d, "p");
      await sleep(700);
      await d.actions().sendKeys("staging").perform();
      await sleep(1000);
      await d.actions().sendKeys(Key.ESCAPE).perform();
      await sleep(600);

      // Toggle Light theme live
      await click(d, label("Switch to light theme"));
      await sleep(1600);

      // Open Settings -> Terminal color schemes
      await click(d, By.css('button[aria-label="Settings"]'));
      await visible(d, By.css('dialog[aria-label="Settings"]'));
      await click(d, By.css("#st-tab-terminal"));
      await sleep(1200);
      await click(d, By.css('dialog[aria-label="Settings"] [aria-label="Close"]'));
      await sleep(600);

      // Toggle back to Dark theme
      await click(d, label("Switch to dark theme"));
      await sleep(1200);

      await stopRecording(ff);
      transcodeGif(mp4, path.join(OUT_DIR, "command-palette-themes.gif"), { width: 960, fps: 10, maxColors: 160 });
      await closeAllTabs(d);
      await sleep(400);
    }

    // =========================================================================
    // DEMO 4: remote-desktop.gif (~11s) — Live RDP FreeRDP 3 + live stats
    // =========================================================================
    if (shouldRun("remote-desktop")) {
      const mp4 = path.join(tmpRoot, "remote-desktop.mp4");
      await profileMenu(d, "prod-eu-01", "RDP");
      await connectRdp(d, rdpPass);
      await sleep(2200);

      const ff = startRecording(mp4);
      await sleep(2500);
      // Open Session info & stats popover
      const infoBtn = await visibleNow(d, By.css('[aria-label*="Session info"], [title*="Session info"], button[aria-label*="stats" i]'));
      if (infoBtn) {
        await infoBtn.click();
        await sleep(4000);
        await infoBtn.click().catch(() => {});
      } else {
        await sleep(3500);
      }
      await sleep(1500);

      await stopRecording(ff);
      transcodeGif(mp4, path.join(OUT_DIR, "remote-desktop.gif"), { width: 960, fps: 10, maxColors: 160 });
      await closeAllTabs(d);
      await sleep(500);
    }

    // =========================================================================
    // DEMO 5: overview.gif (~26s) — Complete Product Overview Tour
    // =========================================================================
    if (shouldRun("overview")) {
      const mp4 = path.join(tmpRoot, "overview.mp4");
      await d.executeScript("document.activeElement?.blur()");
      await sleep(500);

      const ff = startRecording(mp4);
      await sleep(1200);

      // 1) Open live SSH + SFTP session
      await profileMenu(d, "web-01", "SSH terminal");
      await visible(d, By.css('section[aria-label="Remote files"]'), { timeout: 25_000 });
      await sleep(1200);
      await typeSlow(d, "df -h /\n", 26);
      await sleep(1400);

      // 2) Split pane + Multi-exec
      await h.ctrlShift(d, "d");
      await waitFor(async () => (await d.findElements(By.css(".xterm-screen"))).length >= 2, { timeout: 15_000, message: "2 panes" });
      await sleep(800);
      await setMultiExec(d, true);
      await sleep(500);
      await typeSlow(d, "uptime\n", 45);
      await sleep(1200);
      await setMultiExec(d, false);
      await sleep(500);

      // 3) Command Palette
      await h.ctrlShift(d, "p");
      await sleep(1200);
      await d.actions().sendKeys(Key.ESCAPE).perform();
      await sleep(500);

      // 4) Switch Light -> Dark
      await click(d, label("Switch to light theme"));
      await sleep(1400);
      await click(d, label("Switch to dark theme"));
      await sleep(1000);

      // 5) Open live RDP FreeRDP 3 tab alongside SSH
      await profileMenu(d, "prod-eu-01", "RDP");
      await connectRdp(d, rdpPass);
      await sleep(3500);

      await stopRecording(ff);
      transcodeGif(mp4, path.join(OUT_DIR, "overview.gif"), { width: 960, fps: 10, maxColors: 160 });
      await closeAllTabs(d);
    }
  } finally {
    await d.quit().catch(() => {});
    for (const p of procs.reverse()) {
      try { process.kill(-p.pid, "SIGTERM"); } catch {}
    }
    await sleep(1200);
    if (!process.env.XAXA_DEMO_ROOT) rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
