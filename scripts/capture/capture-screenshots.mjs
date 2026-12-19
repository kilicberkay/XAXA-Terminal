#!/usr/bin/env node
/**
 * Reproducible authentic screenshot capture for XAXA Terminal (v0.9.34, Linux x86_64).
 * Drives the real compiled release binary via tauri-driver + WebKitWebDriver under Xvfb
 * against the local Docker protocol lab (src-tauri/tests/docker/lab.sh).
 *
 * Captures 6 crisp HiDPI (2560x1600) PNGs into docs/screenshots/:
 *   - home-screen-dark.png
 *   - local-terminal-dark.png
 *   - connection-manager-dark.png
 *   - ftp-s3-files-dark.png
 *   - themes-settings-dark.png
 *   - keyboard-shortcuts-dark.png
 *
 * Usage:
 *   eval "$(src-tauri/tests/docker/lab.sh env)"
 *   env -u WAYLAND_DISPLAY dbus-run-session -- node scripts/capture/capture-screenshots.mjs
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Builder, By, Capabilities, Key } from "selenium-webdriver";
import * as h from "../../e2e-ui/helpers.mjs";

const { button, click, field, label, text, type, visible, waitFor, sleep } = h;

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const APP = path.resolve(process.env.XAXA_CAPTURE_APP ?? path.join(REPO, "src-tauri/target/release/xaxa-terminal"));
const OUT_DIR = path.resolve(process.env.XAXA_SHOTS_OUT ?? path.join(REPO, "docs/screenshots"));
const DISPLAY = process.env.XAXA_CAPTURE_DISPLAY ?? ":94";
const PORT = Number(process.env.XAXA_CAPTURE_PORT ?? 4594);
const PASSWORD = "Demo-Vault-Password-2026!";

if (!existsSync(APP)) {
  console.error(`Release binary not found: ${APP}`);
  process.exit(1);
}
mkdirSync(OUT_DIR, { recursive: true });

// Create a clean synthetic workspace & git repo so no personal home paths appear
const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "xaxa-shots-"));
const home = path.join(tmpRoot, "home");
const demoRepo = path.join(tmpRoot, "workspace", "edge-proxy");
mkdirSync(home, { recursive: true });
mkdirSync(demoRepo, { recursive: true });
writeFileSync(path.join(demoRepo, "README.md"), "# edge-proxy\n\nReverse proxy & TLS terminator.\n");
writeFileSync(path.join(demoRepo, "nginx.conf"), "worker_processes auto;\nevents { worker_connections 2048; }\n");
writeFileSync(path.join(demoRepo, "docker-compose.yml"), "services:\n  proxy:\n    image: nginx:1.27-alpine\n    ports: [\"443:443\"]\n");
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: demoRepo });
execFileSync("git", ["config", "user.name", "Alex Rivera"], { cwd: demoRepo });
execFileSync("git", ["config", "user.email", "alex@example.com"], { cwd: demoRepo });
execFileSync("git", ["add", "."], { cwd: demoRepo });
execFileSync("git", ["commit", "-q", "-m", "feat: initial edge proxy configuration"], { cwd: demoRepo });
writeFileSync(path.join(demoRepo, "tls.conf"), "ssl_protocols TLSv1.3;\nssl_prefer_server_ciphers on;\n");
execFileSync("git", ["add", "tls.conf"], { cwd: demoRepo });
execFileSync("git", ["commit", "-q", "-m", "chore: enforce TLS 1.3 policy"], { cwd: demoRepo });
writeFileSync(path.join(demoRepo, "healthcheck.sh"), "#!/bin/sh\ncurl -sf http://127.0.0.1:8080/healthz\n");

// Seed local files for dual-pane S3 view
const localFilesDir = path.join(tmpRoot, "releases");
mkdirSync(localFilesDir, { recursive: true });
writeFileSync(path.join(localFilesDir, "edge-proxy-2.4.1-linux-amd64.tar.gz"), "synthetic release archive payload\n".repeat(400));
writeFileSync(path.join(localFilesDir, "SHA256SUMS.txt"), "e3b0c44298fc1c149afbf4c8996fb924  edge-proxy-2.4.1-linux-amd64.tar.gz\n");
writeFileSync(path.join(localFilesDir, "deploy-manifest.yaml"), "version: 2.4.1\nregion: eu-central-1\nreplicas: 3\n");
writeFileSync(path.join(localFilesDir, "rollback-plan.md"), "# Rollback\n1. Pin previous digest\n2. Drain canary\n");

const procs = [];
function startEnv() {
  const e = {
    ...process.env,
    DISPLAY,
    GDK_BACKEND: "x11",
    GDK_SCALE: "2",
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

async function saveShot(driver, filename) {
  await sleep(450);
  const b64 = await driver.takeScreenshot();
  const out = path.join(OUT_DIR, filename);
  writeFileSync(out, Buffer.from(b64, "base64"));
  console.log(`Captured ${out}`);
}

async function visibleNow(driver, locator) {
  for (const el of await driver.findElements(locator)) {
    if (await el.isDisplayed().catch(() => false)) return el;
  }
  return null;
}

async function closeDialog(driver, title) {
  await click(driver, By.css(`dialog[aria-label="${title}"] [aria-label="Close"]`));
  await waitFor(
    async () => !(await visibleNow(driver, By.css(`dialog[aria-label="${title}"]`))),
    { message: `${title} closed` },
  );
}

async function profileMenu(driver, name, item) {
  await click(driver, By.xpath(`//nav[@aria-label="Session list"]//button[.//span[normalize-space()="${name}"]]`));
  await click(driver, label(`More actions: ${name}`));
  await click(driver, By.xpath(`//*[@role="menuitem"][normalize-space()="${item}"]`));
}

async function createProfile(driver, name, protocol, { host, port, username, group, configure } = {}) {
  await click(driver, label("New session"));
  await visible(driver, By.css('dialog[aria-label="New SSH session"]'));
  await type(driver, field("Name"), name);
  if (protocol && protocol !== "ssh") {
    await click(driver, By.css(`#pf-protocol option[value="${protocol}"]`));
  }
  if (protocol === "s3") {
    await visible(driver, By.id("pf-s3-endpoint"));
  } else if (host) {
    await visible(driver, By.id("pf-host"));
    await type(driver, field("Host"), host);
    if (port) await type(driver, field("Port"), String(port));
  }
  if (username !== undefined) {
    await type(driver, field(protocol === "s3" ? "Access Key ID" : "Username"), username);
  }
  if (group) {
    const grp = await visibleNow(driver, By.id("pf-group"));
    if (grp) await type(driver, By.id("pf-group"), group);
  }
  if (configure) await configure();
  await click(driver, button("Save"));
  await visible(driver, By.xpath(`//nav[@aria-label="Session list"]//span[normalize-space()="${name}"]`));
}

async function main() {
  const xvfb = spawn("Xvfb", [DISPLAY, "-screen", "0", "2560x1600x24", "-nolisten", "tcp", "-noreset"], {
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
    // Size window to full 1280x800 logical (= 2560x1600 physical with GDK_SCALE=2)
    await d.manage().window().setRect({ x: 0, y: 0, width: 1280, height: 800 });
    await sleep(300);

    // Pin English & dark theme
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

    // Populate clean RFC 5737 & lab sessions for a realistic sidebar
    await createProfile(d, "prod-api-01", "ssh", { host: "192.0.2.11", port: 22, username: "deploy" });
    await createProfile(d, "prod-db-01", "ssh", { host: "192.0.2.20", port: 22, username: "postgres" });
    await createProfile(d, "bastion-eu", "ssh", { host: "198.51.100.10", port: 2222, username: "ops" });
    await createProfile(d, "cdn-assets", "ftpes", { host: "203.0.113.40", port: 21, username: "cdn-deploy" });
    await createProfile(d, "win-jump-01", "rdp", { host: "192.0.2.50", port: 3389, username: "admin" });

    // Real S3 profile pointing to local Docker MinIO lab
    const s3Endpoint = process.env.XAXA_E2E_S3 ?? "http://127.0.0.1:9000";
    const s3Access = process.env.XAXA_E2E_S3_ACCESS ?? "xaxa-e2e";
    const s3Secret = process.env.XAXA_E2E_S3_SECRET ?? "xaxa-e2e-secret";
    const s3Bucket = process.env.XAXA_E2E_S3_BUCKET ?? "xaxa-e2e";
    await createProfile(d, "releases-s3", "s3", {
      username: s3Access,
      configure: async () => {
        await type(d, field("Endpoint URL"), s3Endpoint);
        await type(d, field("Bucket (optional)"), s3Bucket);
        const pathStyle = await visible(d, By.id("pf-s3-path-style"));
        if (!(await pathStyle.isSelected())) await pathStyle.click();
      },
    });

    // 1. Home Screen (dark) — clear focus and wait for "Session saved" toast to vanish
    await d.executeScript("document.activeElement?.blur()");
    await sleep(3800);
    await saveShot(d, "home-screen-dark.png");

    // 2. Connection Manager (Profile Dialog)
    await click(d, label("New session"));
    await visible(d, By.css('dialog[aria-label="New SSH session"]'));
    await type(d, field("Name"), "edge-web-02");
    await type(d, field("Host"), "192.0.2.14");
    await type(d, field("Port"), "22");
    await type(d, field("Username"), "deploy");
    await saveShot(d, "connection-manager-dark.png");
    await click(d, button("Save"));
    await visible(d, By.xpath('//nav[@aria-label="Session list"]//span[normalize-space()="edge-web-02"]'));

    // 3. Local Terminal + v0.9.34 Local Resource Monitor popover
    await click(d, label("New local terminal"));
    await visible(d, By.css(".xterm-screen"), { timeout: 20_000 });
    await sleep(600);
    await h.typeInTerminal(
      d,
      `cd ${demoRepo} && export PS1='dev@workstation:~/edge-proxy$ ' && clear\n`,
    );
    await sleep(500);
    await h.typeInTerminal(d, "git status -sb\n");
    await sleep(300);
    await h.typeInTerminal(d, "git log --oneline -n 3\n");
    await sleep(300);
    await h.typeInTerminal(d, "uname -srm && ls -1F\n");
    await sleep(700);
    // Open the local resource monitor breakdown popover in the status bar
    const usage = await visible(d, By.css("[data-local-usage]"), { timeout: 15_000 });
    await usage.click();
    await visible(d, By.css("[data-menu-heading]"), { timeout: 10_000 });
    await saveShot(d, "local-terminal-dark.png");
    await d.actions().sendKeys(Key.ESCAPE).perform();
    await sleep(250);

    // 4. Settings -> Terminal (Themes & Appearance)
    await click(d, By.css('button[aria-label="Settings"]'));
    await visible(d, By.css('dialog[aria-label="Settings"]'));
    await click(d, By.css("#st-tab-terminal"));
    await sleep(400);
    await saveShot(d, "themes-settings-dark.png");
    await closeDialog(d, "Settings");

    // 5. Keyboard Shortcuts cheat sheet (Ctrl+Shift+H)
    await h.ctrlShift(d, "h");
    await visible(d, By.css('dialog[aria-label="Keyboard shortcuts"], [aria-label="Keyboard shortcuts"]'), { timeout: 10_000 }).catch(() => {});
    await sleep(450);
    await saveShot(d, "keyboard-shortcuts-dark.png");
    await d.actions().sendKeys(Key.ESCAPE).perform();
    await sleep(250);

    // 6. Live S3 (MinIO) Dual-Pane File Manager
    await profileMenu(d, "releases-s3", "S3");
    await visible(d, field("Password"), { timeout: 20_000 });
    await type(d, field("Password"), s3Secret);
    await click(d, button("Connect"));
    const pane = await visible(d, By.css('section[aria-label="Remote files"]'), { timeout: 30_000 });
    const pathInput = await pane.findElement(By.css('[aria-label="Remote path"]'));
    await waitFor(async () => /^\//.test((await pathInput.getAttribute("value")) ?? ""), { message: "s3 path loaded" });
    // Navigate local pane to our clean synthetic releases dir
    const localPane = await visible(d, label("Local files"));
    await localPane.findElement(label("Edit path")).click();
    const lpInput = await type(d, label("Local path"), localFilesDir);
    await lpInput.sendKeys(Key.ENTER);
    await sleep(600);
    // Create clean demo folders in S3 bucket only if not already present
    const demoS3Folders = ["releases-v2.4", "backups-daily", "configs"];
    for (const folder of demoS3Folders) {
      const exists = (await d.findElements(By.css(`table[aria-label="Remote file list"] td[title="${folder}"]`))).length > 0;
      if (exists) continue;
      const nfBtn = await pane.findElement(label("New folder"));
      if (await nfBtn.isEnabled().catch(() => false)) {
        await nfBtn.click();
        const dlg = await visible(d, By.css('dialog[aria-label="New folder"]'));
        await dlg.findElement(By.css("input")).sendKeys(folder);
        await dlg.findElement(By.xpath('.//button[normalize-space()="Create"]')).click();
        await sleep(350);
      }
    }
    // Click neutral header so no focus ring sits on the toolbar button
    await d.executeScript("document.activeElement?.blur()");
    await sleep(600);
    await saveShot(d, "ftp-s3-files-dark.png");
  } finally {
    await d.quit().catch(() => {});
    for (const p of procs.reverse()) {
      try { process.kill(-p.pid, "SIGTERM"); } catch {}
    }
    await sleep(1200);
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
