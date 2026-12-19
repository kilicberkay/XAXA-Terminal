#!/usr/bin/env node
/**
 * Captures authentic HiDPI (2560x1600) remote desktop screenshots (RDP via FreeRDP 3
 * and VNC via RFB 3.8) plus refreshed local-terminal and S3 captures directly from
 * the compiled v0.9.33 release binary against real live desktop & protocol servers.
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
const DISPLAY = process.env.XAXA_CAPTURE_DISPLAY ?? ":93";
const PORT = Number(process.env.XAXA_CAPTURE_PORT ?? 4593);
const PASSWORD = "Demo-Vault-Password-2026!";

const RDP_ADDR = process.env.XAXA_DEMO_RDP ?? "127.0.0.1:13390";
const RDP_USER = process.env.XAXA_DEMO_RDP_USER ?? "ops";
const RDP_PASS = process.env.XAXA_DEMO_RDP_PASS ?? "test-password";
const VNC_ADDR = process.env.XAXA_DEMO_VNC ?? "127.0.0.1:15900";
const VNC_PASS = process.env.XAXA_DEMO_VNC_PASS ?? "test-password";

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "xaxa-desk-shots-"));
const home = path.join(tmpRoot, "home");
const demoRepo = "/tmp/edge-proxy";
const localFilesDir = "/tmp/releases";
rmSync(demoRepo, { recursive: true, force: true });
rmSync(localFilesDir, { recursive: true, force: true });
mkdirSync(home, { recursive: true });
mkdirSync(demoRepo, { recursive: true });
mkdirSync(localFilesDir, { recursive: true });

writeFileSync(path.join(demoRepo, "README.md"), "# edge-proxy\n\nReverse proxy & TLS terminator.\n");
writeFileSync(path.join(demoRepo, "nginx.conf"), "worker_processes auto;\nevents { worker_connections 2048; }\n");
writeFileSync(path.join(demoRepo, "docker-compose.yml"), "services:\n  proxy:\n    image: nginx:1.27-alpine\n");
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: demoRepo });
execFileSync("git", ["config", "user.name", "Alex Rivera"], { cwd: demoRepo });
execFileSync("git", ["config", "user.email", "alex@example.com"], { cwd: demoRepo });
execFileSync("git", ["add", "."], { cwd: demoRepo });
execFileSync("git", ["commit", "-q", "-m", "feat: initial edge proxy configuration"], { cwd: demoRepo });
writeFileSync(path.join(demoRepo, "tls.conf"), "ssl_protocols TLSv1.3;\n");
execFileSync("git", ["add", "tls.conf"], { cwd: demoRepo });
execFileSync("git", ["commit", "-q", "-m", "chore: enforce TLS 1.3 policy"], { cwd: demoRepo });
writeFileSync(path.join(demoRepo, "healthcheck.sh"), "#!/bin/sh\ncurl -sf http://127.0.0.1:8080/healthz\n");

writeFileSync(path.join(localFilesDir, "edge-proxy-2.4.1-linux-amd64.tar.gz"), "release payload\n".repeat(400));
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
  await sleep(500);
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
  if (configure) await configure();
  await click(driver, button("Save"));
  await visible(driver, By.xpath(`//nav[@aria-label="Session list"]//span[normalize-space()="${name}"]`));
}

async function connectDesktop(driver, password) {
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
    { timeout: 45_000, interval: 150, message: "desktop connected" },
  );
  await visible(driver, label("Disconnect"), { timeout: 15_000 });
}

async function main() {
  const xvfb = spawn("Xvfb", [DISPLAY, "-screen", "0", "2560x1600x24", "-nolisten", "tcp", "-noreset"], {
    stdio: "ignore",
    detached: true,
  });
  procs.push(xvfb);
  await sleep(800);

  const td = spawn(path.join(os.homedir(), ".cargo", "bin", "tauri-driver"), ["--port", String(PORT), "--native-port", String(PORT + 1)], {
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
    await d.manage().window().setRect({ x: 0, y: 0, width: 1280, height: 800 });
    await sleep(300);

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

    const [rdpHost, rdpPort] = RDP_ADDR.split(":");
    const [vncHost, vncPort] = VNC_ADDR.split(":");

    await createProfile(d, "prod-api-01", "ssh", { host: "192.0.2.11", port: 22, username: "deploy" });
    await createProfile(d, "prod-db-01", "ssh", { host: "192.0.2.20", port: 22, username: "postgres" });
    await createProfile(d, "bastion-eu", "ssh", { host: "198.51.100.10", port: 2222, username: "ops" });
    await createProfile(d, "ubuntu-ws-01", "vnc", { host: vncHost, port: vncPort });
    await createProfile(d, "prod-eu-01", "rdp", { host: rdpHost, port: rdpPort, username: RDP_USER });

    const s3Endpoint = process.env.XAXA_E2E_S3 ?? "http://127.0.0.1:9000";
    const s3Access = process.env.XAXA_E2E_S3_ACCESS ?? "xaxa-e2e";
    const s3Secret = process.env.XAXA_E2E_S3_SECRET ?? "xaxa-e2e-secret";
    const s3Bucket = process.env.XAXA_E2E_S3_BUCKET ?? "xaxa-e2e";
    await createProfile(d, "releases-s3", "s3", {
      username: s3Access,
      configure: async () => {
        await type(d, field("Endpoint URL"), s3Endpoint);
        await type(d, field("Bucket (optional)"), s3Bucket);
        const ps = await visible(d, By.id("pf-s3-path-style"));
        if (!(await ps.isSelected())) await ps.click();
      },
    });

    // 1. REAL VNC Desktop (ubuntu-ws-01) + Session info & stats
    await profileMenu(d, "ubuntu-ws-01", "VNC");
    await connectDesktop(d, VNC_PASS);
    await sleep(3000);
    const vncInfo = await visibleNow(d, By.css('[aria-label*="Session info"], [title*="Session info"], button[aria-label*="stats" i]'));
    if (vncInfo) await vncInfo.click();
    await sleep(1200);
    await saveShot(d, "remote-desktop-dark.png");

    // 2. REAL RDP Desktop (prod-eu-01 via FreeRDP 3) + Session info & stats
    await profileMenu(d, "prod-eu-01", "RDP");
    await connectDesktop(d, RDP_PASS);
    await sleep(3500);
    const rdpInfo = await visibleNow(d, By.css('[aria-label*="Session info"], [title*="Session info"], button[aria-label*="stats" i]'));
    if (rdpInfo) await rdpInfo.click();
    await sleep(1200);
    await saveShot(d, "rdp-session-dark.png");

    // 3. Refreshed Local Terminal with real live numeric CPU% in Resource Monitor popover
    await click(d, label("New local terminal"));
    await visible(d, By.css(".xterm-screen"), { timeout: 15_000 });
    await sleep(500);
    await h.typeInTerminal(d, `cd ${demoRepo} && export PS1='dev@workstation:~/edge-proxy$ ' && clear\n`);
    await sleep(400);
    await h.typeInTerminal(d, "git status -sb\n");
    await sleep(300);
    await h.typeInTerminal(d, "git log --oneline -n 3\n");
    await sleep(300);
    await h.typeInTerminal(d, "ls -1F\n");
    // Wait ~3.5s so two local_stats ticks complete and populate a real numeric CPU%
    await sleep(3800);
    const usage = await visible(d, By.css("[data-local-usage]"), { timeout: 15_000 });
    await usage.click();
    await visible(d, By.css("[data-menu-heading]"), { timeout: 10_000 });
    await saveShot(d, "local-terminal-dark.png");
    await d.actions().sendKeys(Key.ESCAPE).perform();
    await sleep(300);

    // 4. Refreshed S3 Dual-Pane with clean /tmp/releases path (no mktemp hash)
    await profileMenu(d, "releases-s3", "S3");
    await visible(d, field("Password"), { timeout: 20_000 });
    await type(d, field("Password"), s3Secret);
    await click(d, button("Connect"));
    const pane = await visible(d, By.css('section[aria-label="Remote files"]'), { timeout: 30_000 });
    const pathInput = await pane.findElement(By.css('[aria-label="Remote path"]'));
    await waitFor(async () => /^\//.test((await pathInput.getAttribute("value")) ?? ""), { message: "s3 ready" });
    const localPane = await visible(d, label("Local files"));
    await localPane.findElement(label("Edit path")).click();
    const lpInput = await type(d, label("Local path"), localFilesDir);
    await lpInput.sendKeys(Key.ENTER);
    await d.executeScript("document.activeElement?.blur()");
    await sleep(800);
    await saveShot(d, "ftp-s3-files-dark.png");
  } finally {
    await d.quit().catch(() => {});
    for (const p of procs.reverse()) {
      try { process.kill(-p.pid, "SIGTERM"); } catch {}
    }
    await sleep(1200);
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    rmSync(demoRepo, { recursive: true, force: true });
    rmSync(localFilesDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
