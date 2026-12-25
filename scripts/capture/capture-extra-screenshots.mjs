#!/usr/bin/env node
/**
 * Captures the remaining authentic HiDPI (2560x1600) screenshots for XAXA Terminal:
 * SSH terminal with SFTP side panel (dark/light), dual-pane SFTP file manager with live transfers
 * (dark/light), external edit conflict review, clipboard history, file history, file restore,
 * port forwarding, file versions settings, Arabic (RTL) settings, Multi-exec, Projects & agents,
 * Command Palette, git changes, key menu, AI Bridge (settings and approval) and the locked vault screen.
 *
 * Drives the real compiled release binary via tauri-driver + WebKitWebDriver under Xvfb against
 * the local Docker protocol lab (src-tauri/tests/docker/lab.sh).
 *
 * Usage:
 *   eval "$(src-tauri/tests/docker/lab.sh env)"
 *   env -u WAYLAND_DISPLAY dbus-run-session -- node scripts/capture/capture-extra-screenshots.mjs
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Builder, By, Capabilities, Key } from "selenium-webdriver";
import * as h from "../../e2e-ui/helpers.mjs";

const { button, click, field, label, text, type, visible, waitFor, sleep } = h;

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const APP = path.resolve(process.env.XAXA_CAPTURE_APP ?? path.join(REPO, "src-tauri/target/release/xaxa-terminal"));
const VERSION = `v${JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8")).version}`;
const OUT_DIR = path.resolve(process.env.XAXA_SHOTS_OUT ?? path.join(REPO, "docs/screenshots"));
const DISPLAY = process.env.XAXA_EXTRA_DISPLAY ?? ":96";
const PORT = Number(process.env.XAXA_EXTRA_PORT ?? 4596);
const PASSWORD = "Demo-Vault-Password-2026!";

const [sshHost, sshPort = "2222"] = (process.env.XAXA_E2E_SSH ?? "127.0.0.1:2222").split(/:(?=\d+$)/);
const SSH_HOST = sshHost || "127.0.0.1";
const SSH_PORT = sshPort || "2222";
// XAXA_DEMO_SSH_DOMAIN: every profile connects to its own host, "<profile>.<domain>".
const sshHostOf = (name) => (process.env.XAXA_DEMO_SSH_DOMAIN ? `${name}.${process.env.XAXA_DEMO_SSH_DOMAIN}` : SSH_HOST);
const LAB_USER = process.env.XAXA_E2E_USER ?? "xaxa";
const LAB_PASSWORD = process.env.XAXA_E2E_PASSWORD ?? "test-password";

if (!existsSync(APP)) {
  console.error(`Release binary not found: ${APP}`);
  process.exit(1);
}
mkdirSync(OUT_DIR, { recursive: true });

// XAXA_DEMO_ROOT: an empty folder with a presentable path (it shows in the file manager), never deleted here.
const tmpRoot = process.env.XAXA_DEMO_ROOT ?? mkdtempSync(path.join(os.tmpdir(), "xaxa-extra-"));
const home = tmpRoot;
const workRoot = path.join(tmpRoot, "work");
const binDir = path.join(tmpRoot, "bin");
const localProjects = path.join(home, "projects");
const localIncoming = path.join(tmpRoot, "incoming");
for (const dir of [home, workRoot, binDir, localProjects, localIncoming]) mkdirSync(dir, { recursive: true });

// ---------------------------------------------------------------------------
// Synthetic workspace, git repositories (Projects & agents + git changes)
// ---------------------------------------------------------------------------
function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}
function initRepo(name, branch, edits) {
  const repo = path.join(workRoot, name);
  mkdirSync(repo, { recursive: true });
  mkdirSync(path.join(repo, "src"), { recursive: true });
  for (const [file, content] of Object.entries(edits.initial)) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), content);
  }
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Alex Rivera");
  git(repo, "config", "user.email", "alex@example.com");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "feat: initial service setup");
  if (branch !== "main") git(repo, "checkout", "-q", "-b", branch);
  for (const [file, content] of Object.entries(edits.changed)) writeFileSync(path.join(repo, file), content);
  return repo;
}

const apiRepo = initRepo("api-gateway", "main", {
  initial: {
    "src/routes/auth.ts": "export function login(req: Request) {\n  return issueToken(req.user);\n}\n",
    "src/routes/users.ts": "export function listUsers() {\n  return db.users.findMany();\n}\n",
    "src/config.ts": "export const config = {\n  port: 4000,\n  region: \"eu-central-1\",\n};\n",
  },
  changed: {
    "src/routes/auth.ts": "export async function login(req: Request) {\n  const user = await verifyCredentials(req);\n  return issueToken(user);\n}\n",
    "src/routes/users.ts": "export function listUsers(limit = 50) {\n  return db.users.findMany({ take: limit });\n}\n",
    "src/config.ts": "export const config = {\n  port: 4000,\n  region: \"eu-central-1\",\n  rateLimit: 120,\n};\n",
  },
});
const webRepo = initRepo("web-app", "feature/login", {
  initial: {
    "src/pages/Login.tsx": "export function Login() {\n  return <form><input name=\"email\" /></form>;\n}\n",
    "src/api/session.ts": "export async function session() {\n  return fetch('/api/session').then((r) => r.json());\n}\n",
    "src/components/Form.tsx": "export function Form() {\n  return <div />;\n}\n",
  },
  changed: {
    "src/pages/Login.tsx": "export function Login() {\n  return (\n    <form onSubmit={submit}>\n      <input name=\"email\" autoComplete=\"username\" />\n    </form>\n  );\n}\n",
    "src/api/session.ts": "export async function session() {\n  const res = await fetch('/api/session', { credentials: 'include' });\n  return res.ok ? res.json() : null;\n}\n",
    "src/components/Form.tsx": "export function Form({ disabled }: { disabled?: boolean }) {\n  return <div aria-busy={disabled} />;\n}\n",
  },
});
const authRepo = initRepo("auth-fix", "fix/auth", {
  initial: {
    "src/auth/token.ts": "export function issueToken(user) {\n  return sign(user, SECRET);\n}\n",
    "src/auth/refresh.ts": "export function refresh(token) {\n  return decode(token);\n}\n",
    "src/auth/guard.ts": "export function guard(req) {\n  return true;\n}\n",
  },
  changed: {
    "src/auth/token.ts": "export function issueToken(user) {\n  return sign({ sub: user.id, exp: Date.now() + TTL }, SECRET);\n}\n",
    "src/auth/refresh.ts": "export function refresh(token) {\n  const payload = decode(token);\n  return payload.exp > Date.now() ? payload : null;\n}\n",
    "src/auth/guard.ts": "export function guard(req) {\n  return Boolean(req.user?.id);\n}\n",
  },
});

// Agent status scripts: emit one real OSC 7501 Program Status report and stay running.
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
function agentScript(file, title, report, banner) {
  const script = `#!/bin/sh
printf '\\033[H\\033[2J\\033]0;${title}\\007'
cat <<'EOF'
${banner}
EOF
printf '\\033]7501;%s\\007' '${report.replaceAll("'", "'\\''")}'
exec sleep 3600
`;
  writeFileSync(path.join(binDir, file), script, { mode: 0o700 });
}
agentScript(
  "claude-blocked.sh",
  "api-gateway",
  `state=blocked:app=claude-code:kind=permission:msg=${b64("Approve edit to src/routes/auth.ts")}`,
  "Claude Code\nReviewing src/routes/auth.ts\n\nPermission required\n  Edit src/routes/auth.ts\n  +18 -3",
);
agentScript(
  "codex-working.sh",
  "api-gateway",
  `state=working:app=codex:title=${b64("Refactoring session middleware")}`,
  "Codex\nWorking on src/routes/users.ts\n  updating pagination and typed guards",
);
agentScript(
  "codex-web-working.sh",
  "web-app",
  `state=working:app=codex:title=${b64("Wiring login form validation")}`,
  "Codex\nWorking on src/pages/Login.tsx\n  adding validation and session refresh",
);
agentScript(
  "codex-done.sh",
  "auth-fix",
  `state=done:app=codex:msg=${b64("Added auth token refresh tests")}`,
  "Codex\nAdded auth token refresh tests\n  12 tests passing in src/auth",
);

// Local file manager tree (mirrors the remote app folder)
function writeBlob(file, size, fill = "x") {
  writeFileSync(file, Buffer.alloc(size, fill));
}
for (const d of ["backups", "configs", "releases"]) mkdirSync(path.join(localProjects, d), { recursive: true });
writeFileSync(path.join(localProjects, "README.md"), "# edge-proxy\n\nReverse proxy & TLS terminator.\n");
writeFileSync(path.join(localProjects, "deploy-notes.md"), "# Deploy notes\n\n- Canary first\n- Drain old workers\n");
writeFileSync(path.join(localProjects, "release-notes.txt"), "v2.4.1: TLS 1.3 policy and config reload\n");
writeFileSync(path.join(localProjects, "docker-compose.yml"), "services:\n  proxy:\n    image: nginx:1.27-alpine\n    ports: [\"443:443\"]\n");
writeBlob(path.join(localProjects, "config-backup.tar.gz"), 14 * 1024, "c");
writeBlob(path.join(localIncoming, "release-notes.txt"), 24 * 1024, "n");
writeBlob(path.join(localIncoming, "db-snapshot-2026-12-18.sql.gz"), 620 * 1024, "d");
writeBlob(path.join(localIncoming, "storefront-1.8.2.tar.gz"), 520 * 1024, "s");
writeBlob(path.join(localIncoming, "storefront-1.9.0-rc1.tar.gz"), 340 * 1024, "r");

// Shell rc for clean local project prompts and reliable OSC 7 folder reporting.
writeFileSync(
  path.join(home, ".bashrc"),
  `export PS1='dev@workstation:\\w\\$ '
__xaxa_osc7(){ printf '\\033]7;file://%s%s\\007' "\${HOSTNAME:-localhost}" "$PWD"; }
PROMPT_COMMAND="__xaxa_osc7\${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
`,
);

// External editor script for edit-review/conflict flow.
const externalEditor = path.join(binDir, "editor");
const nginxInitial = `worker_processes auto;

events {
    worker_connections 1024;
}

http {
    include       /etc/nginx/mime.types;
    sendfile      on;
    keepalive_timeout 70;

    upstream app {
        server app:8000;
        server worker:8000;
    }
}
`;
const nginxDraft1 = `worker_processes auto;

events {
    worker_connections 4096;
}

http {
    include       /etc/nginx/mime.types;
    sendfile      on;
    keepalive_timeout 30;

    upstream app {
        server api:8000;
        server worker:8000;
    }
}
`;
const nginxDraft2 = nginxDraft1.replace("keepalive_timeout 30;", "keepalive_timeout 25;");
const nginxServer2 = nginxDraft1.replace("worker_connections 4096;", "worker_connections 2048;").replace("keepalive_timeout 30;", "keepalive_timeout 60;");
const nginxBuiltin = nginxServer2.replace("keepalive_timeout 60;", "keepalive_timeout 65;");
const nginxServer4 = nginxBuiltin.replace("server api:8000;", "server api-v2:8000;");

writeFileSync(
  externalEditor,
  `#!/bin/sh
printf '%s' "$1" > "$0.path"
cat > "$1" <<'EOF'
${nginxDraft1}EOF
`,
  { mode: 0o700 },
);

// Remote files setup script, uploaded as base64 to avoid shell quoting problems.
function remoteSetupCommands() {
  const files = {
    "app/config/app.env": "PORT=8080\nLOG_LEVEL=info\nCACHE_TTL=120\n",
    "app/config/deploy.sh": "#!/bin/sh\nset -eu\nrsync -az --delete ./dist/ edge-proxy:/srv/app/releases/current/\n",
    "app/config/docker-compose.yml": "services:\n  proxy:\n    image: nginx:1.27-alpine\n    restart: unless-stopped\n    ports: [\"443:443\"]\n",
    "app/config/logging.yaml": "access_log: /var/log/nginx/access.log\nformat: combined\nrotate: daily\n",
    "app/config/nginx.conf": nginxInitial,
    "app/config/tls.conf": "ssl_protocols TLSv1.3;\nssl_prefer_server_ciphers on;\n",
    "app/README.md": "# edge-proxy\n\nProduction reverse proxy and TLS terminator.\n",
    "app/deploy.sh": "#!/bin/sh\nset -eu\nrsync -az --delete ./dist/ edge-proxy:/srv/app/releases/current/\n",
    "app/docker-compose.yml": "services:\n  proxy:\n    image: nginx:1.27-alpine\n    ports: [\"443:443\"]\n",
    "app/release-notes.txt": "v2.4.1: TLS 1.3 policy and config reload\n",
  };
  const groups = [
    ["app/config/app.env", "app/config/deploy.sh", "app/config/docker-compose.yml", "app/config/logging.yaml"],
    ["app/config/nginx.conf", "app/config/tls.conf"],
    ["app/README.md", "app/deploy.sh", "app/docker-compose.yml", "app/release-notes.txt"],
  ];
  const cmds = ["rm -rf ~/incoming && mkdir -p ~/app/backups ~/app/config ~/app/logs ~/app/releases ~/incoming"];
  for (const group of groups) {
    const parts = [];
    for (const p of group) {
      const dir = path.posix.dirname(p);
      parts.push(`mkdir -p "$HOME/${dir}" && printf '%s' '${b64(files[p])}' | base64 -d > "$HOME/${p}"`);
    }
    cmds.push(parts.join(" && "));
  }
  cmds.push("chmod +x ~/app/config/deploy.sh ~/app/deploy.sh");
  return cmds;
}

// ---------------------------------------------------------------------------
// Browser/app helpers
// ---------------------------------------------------------------------------
const procs = [];
function startEnv() {
  const e = {
    ...process.env,
    DISPLAY,
    GDK_BACKEND: "x11",
    GDK_SCALE: "2",
    GDK_DPI_SCALE: "1",
    HOME: home,
    SHELL: "/bin/bash",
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

let d;
async function visibleNow(locator, root) {
  for (const el of await (root ?? d).findElements(locator)) {
    if (await el.isDisplayed().catch(() => false)) return el;
  }
  return null;
}
const visibleScreens = async () => {
  const out = [];
  for (const el of await d.findElements(By.css(".xterm-screen"))) if (await el.isDisplayed().catch(() => false)) out.push(el);
  return out;
};
async function typeInPane(index, value) {
  const screens = await visibleScreens();
  const screen = screens[index];
  if (!screen) throw new Error(`terminal pane ${index} not visible (found ${screens.length})`);
  await screen.click();
  const input = await screen.findElement(By.xpath("ancestor::div[contains(@class,'xterm')][1]//textarea"));
  await input.sendKeys(value);
}
const bodyText = () => d.executeScript("return document.body.innerText");

async function closeDialog(title) {
  await click(d, By.css(`dialog[aria-label="${title}"] [aria-label="Close"]`));
  await waitFor(async () => !(await visibleNow(By.css(`dialog[aria-label="${title}"]`))), { message: `${title} closed` });
}
async function closeDrawerIfOpen() {
  const closeBtn = await visibleNow(By.css('#app-drawer [aria-label="Close panel"]'));
  if (closeBtn) {
    await closeBtn.click();
    await waitFor(async () => !(await visibleNow(By.css("#app-drawer"))), { message: "drawer closed" });
  }
}

async function saveShot(filename, { require = [], name = filename } = {}) {
  await sleep(500);
  for (const sel of require) {
    const el = await visibleNow(typeof sel === "string" ? By.css(sel) : sel);
    if (!el) throw new Error(`Refusing to capture ${filename}: required ${String(sel)} is not visible`);
  }
  const version = await d.executeScript(
    `return [...document.querySelectorAll('button')].some(b => b.textContent.trim() === '${VERSION}')`,
  );
  if (!version) throw new Error(`Refusing to capture ${filename}: ${VERSION} label is not present in the UI`);
  const b64shot = await d.takeScreenshot();
  const buf = Buffer.from(b64shot, "base64");
  if (buf.length < 2048 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error(`Refusing to save ${filename}: screenshot is not a PNG`);
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width !== 2560 || height !== 1600) throw new Error(`Refusing to save ${filename}: wrong size ${width}x${height}`);
  const out = path.join(OUT_DIR, filename);
  const tmp = `${out}.tmp`;
  writeFileSync(tmp, buf);
  renameSync(tmp, out);
  console.log(`Captured ${name} (${buf.length} B, ${width}x${height})`);
}

async function profileMenu(name, item) {
  await click(d, By.xpath(`//nav[@aria-label="Session list"]//button[.//span[normalize-space()="${name}"]]`));
  await click(d, label(`More actions: ${name}`));
  await click(d, h.menuItem(item));
}
const profileRow = (name) => By.xpath(`//nav[@aria-label="Session list"]//span[normalize-space()="${name}"]`);

async function pressCombo(...keys) {
  const mods = [];
  let last = null;
  for (const k of keys) {
    if (k === Key.CONTROL || k === Key.SHIFT || k === Key.ALT || k === Key.META) mods.push(k);
    else last = k;
  }
  let actions = d.actions();
  for (const m of mods) actions = actions.keyDown(m);
  if (last !== null) actions = actions.sendKeys(last);
  for (const m of mods.reverse()) actions = actions.keyUp(m);
  await actions.perform();
}

async function openPalette() {
  const dialog = By.css('dialog[aria-label="Command Palette"]');
  for (const keys of [[Key.CONTROL, "k"], [Key.CONTROL, Key.SHIFT, "p"]]) {
    await pressCombo(...keys);
    try {
      await visible(d, dialog, { timeout: 2500 });
      return;
    } catch {}
  }
  throw new Error("Command palette did not open");
}

async function setSidebarView(view) {
  const group = await visible(d, By.css('aside[aria-label="Sessions"] [role="radiogroup"]'));
  const buttons = await group.findElements(By.css("button"));
  const idx = view === "Connections" ? 0 : 1;
  await buttons[idx].click();
  await sleep(150);
}

async function createProfile(_driver, name, protocol, { host, port, username, group, savePassword, configure } = {}) {
  await click(d, label("New session"));
  await visible(d, By.css('dialog[aria-label="New SSH session"]'));
  await type(d, field("Name"), name);
  if (protocol && protocol !== "ssh") {
    await click(d, By.css(`#pf-protocol option[value="${protocol}"]`));
    if (protocol === "s3") await visible(d, By.id("pf-s3-endpoint"));
  }
  if (host !== undefined) await type(d, field("Host"), host);
  if (port !== undefined) await type(d, field("Port"), String(port));
  if (username !== undefined) await type(d, field(protocol === "s3" ? "Access Key ID" : "Username"), username);
  if (group) {
    const grp = await visible(d, By.id("pf-group"));
    await type(d, By.id("pf-group"), group);
    await grp.sendKeys(Key.ESCAPE).catch(() => {});
  }
  if (savePassword) {
    await click(d, By.xpath('//label[normalize-space(.)="Save password to vault"]'));
    await type(d, By.id("pf-secret"), savePassword);
  }
  if (configure) await configure();
  await click(d, button("Save"));
  await visible(d, profileRow(name));
}

async function handleConnectDialogs() {
  const changed = await visibleNow(By.css('dialog[aria-label="WARNING: TLS certificate changed"]'));
  if (changed) {
    const box = await changed.findElement(By.css('input[type="checkbox"]'));
    if (!(await box.isSelected())) await box.click();
    await click(d, button("Trust this certificate"));
    return true;
  }
  if (await visibleNow(By.css('dialog[aria-label="Unknown host key"]'))) {
    await click(d, button("Trust and connect"));
    await sleep(400);
    return true;
  }
  if (await visibleNow(By.css('dialog[aria-label="Untrusted TLS certificate"]'))) {
    await click(d, button("Trust this certificate"));
    return true;
  }
  if (await visibleNow(field("Password"))) {
    await type(d, field("Password"), LAB_PASSWORD);
    await click(d, button("Connect"));
    await sleep(400);
    return true;
  }
  return false;
}

async function waitForTerminalMarker(marker, timeout = 45_000) {
  const started = Date.now();
  let lastErr;
  while (Date.now() - started < timeout) {
    if (await handleConnectDialogs()) continue;
    const dialogOpen = await visibleNow(By.css("dialog[open]"));
    if (!dialogOpen && (await visibleScreens()).length) {
      try {
        await h.typeInTerminal(d, `printf '${marker}-%s\\n' 42\n`);
        await h.searchTerminal(d, `${marker}-42`, 1500);
        return;
      } catch (e) {
        lastErr = e;
      }
    }
    await sleep(350);
  }
  throw new Error(`Terminal did not show ${marker}-42: ${lastErr?.message ?? "timeout"}`);
}

async function waitSshReady() {
  await waitFor(
    async () => {
      if (await handleConnectDialogs()) return false;
      return (await visibleScreens()).length > 0 && !(await visibleNow(By.css("dialog[open]")));
    },
    { timeout: 30_000, message: "SSH tab ready" },
  );
  await waitForTerminalMarker("ssh-ready");
}

async function closeAllTabs() {
  let guard = 0;
  while (guard++ < 30) {
    const tabs = await d.findElements(By.css("header [data-tab]"));
    if (!tabs.length) return;
    const n = tabs.length;
    const close = await visibleNow(By.css('header [aria-label^="Close tab"]'));
    if (!close) return;
    await close.click().catch(() => {});
    await waitFor(async () => (await d.findElements(By.css("header [data-tab]"))).length < n, {
      timeout: 5000,
      message: "tab closed",
    });
  }
}

async function navPane(side, target) {
  const pane = await visible(d, label(side === "local" ? "Local files" : "Remote files"));
  const edit = await pane.findElement(label("Edit path"));
  await edit.click();
  const inputLocator = label(side === "local" ? "Local path" : "Remote path");
  const input = await visible(d, inputLocator);
  await input.clear();
  await input.sendKeys(target);
  await input.sendKeys(Key.ENTER);
  await waitFor(async () => {
    const val = await input.getAttribute("value");
    return val === target;
  }, { message: `${side} path ${target}` });
  await sleep(300);
}

async function openSettings() {
  await click(d, By.css('button[aria-label="Settings"]'));
  await visible(d, By.css('dialog[aria-label="Settings"]'));
}

async function setTheme(dark) {
  const isDark = await h.isDark(d);
  if (isDark === dark) return;
  await click(d, label(dark ? "Switch to dark theme" : "Switch to light theme"));
  await waitFor(async () => (await h.isDark(d)) === dark, { message: `theme dark=${dark}` });
  await sleep(500);
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------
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
  d = await new Builder().withCapabilities(caps).usingServer(`http://127.0.0.1:${PORT}/`).build();
  await d.manage().setTimeouts({ implicit: 0, script: 120_000 });

  try {
    await d.manage().window().setRect({ x: 0, y: 0, width: 1280, height: 800 });
    await sleep(300);

    // English, dark theme first launch: create vault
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

    // -----------------------------------------------------------------------
    // Profiles: realistic Connections sidebar + real lab profiles
    // -----------------------------------------------------------------------
    await createProfile(d, "web-01", "ssh", {
      host: sshHostOf("web-01"), port: SSH_PORT, username: LAB_USER, group: "Production", savePassword: LAB_PASSWORD,
    });
    await createProfile(d, "db-primary", "ssh", { host: "192.0.2.20", port: 22, username: "postgres", group: "Production" });
    await createProfile(d, "bastion-eu", "ssh", { host: "198.51.100.10", port: 22, username: "admin", group: "Infrastructure" });
    await createProfile(d, "assets-cdn", "ftpes", { host: "203.0.113.40", port: 2990, username: "cdn-deploy", group: "Staging" });
    for (const host of ["staging-api", "staging-db", "staging-web", "staging-worker"]) {
      await createProfile(d, host, "ssh", {
        host: sshHostOf(host), port: SSH_PORT, username: LAB_USER, group: "Staging", savePassword: LAB_PASSWORD,
      });
    }

    // -----------------------------------------------------------------------
    // Phase 1: SSH terminal + SFTP side panel (dark & light)
    // -----------------------------------------------------------------------
    await profileMenu("web-01", "SSH terminal");
    await waitSshReady();

    // Prepare remote demo files through the real SSH shell (small commands keep the pty line limit safe)
    const setupCmds = remoteSetupCommands();
    for (let i = 0; i < setupCmds.length; i++) {
      const marker = `rsetup${i + 1}`;
      await waitFor(
        async () => {
          await h.typeInTerminal(d, `${setupCmds[i]} && printf '${marker}-%s\\n' 42\n`);
          return h.searchTerminal(d, `${marker}-42`, 2500).catch(() => null);
        },
        { timeout: 30_000, interval: 0, message: `remote setup step ${i + 1}` },
      );
    }

    // Real shell workflow used in the screenshot
    await h.typeInTerminal(d, "cd ~/app/config && export PS1='xaxa@web-01:\\w\\$ '\n");
    await sleep(300);
    await waitFor(
      async () => {
        await h.typeInTerminal(d, "cat /etc/os-release | head -n 2\n");
        return h.searchTerminal(d, "Alpine", 3000).catch(() => null);
      },
      { timeout: 20_000, interval: 0, message: "Alpine output" },
    );
    await h.typeInTerminal(d, "clear\n");
    await sleep(200);
    await h.typeInTerminal(d, "cd ~/app/config\n");
    await sleep(200);
    await h.typeInTerminal(d, "cat /etc/os-release | head -n 2\n");
    await sleep(250);
    await h.typeInTerminal(d, "ls -l\n");
    await sleep(500);

    // Side panel is open by default for SSH tabs; make sure it shows the config folder
    const remoteSection = await visible(d, label("Remote files"), { timeout: 30_000 });
    await navPane("remote", `/home/${LAB_USER}/app/config`);
    await visible(d, By.css('table[aria-label="Remote file list"] td[title="nginx.conf"]'), { timeout: 20_000 });

    await d.executeScript("document.activeElement?.blur()");
    await sleep(400);
    await saveShot("terminal-sftp-dark.png", { require: ['section[aria-label="Remote files"]'] });

    await setTheme(false);
    await sleep(500);
    await saveShot("terminal-sftp-light.png", { require: ['section[aria-label="Remote files"]'] });
    await setTheme(true);

    // -----------------------------------------------------------------------
    // Phase 2: Dual-pane SFTP File Manager with real transfers (dark & light)
    // -----------------------------------------------------------------------
    await closeAllTabs();
    await profileMenu("web-01", "SFTP");
    await waitFor(async () => {
      if (await handleConnectDialogs()) return false;
      return !!(await visibleNow(By.css('section[aria-label="Remote files"]')));
    }, { timeout: 30_000, interval: 300, message: "SFTP file manager open" });

    // Limit upload speed so real transfers are visible in the screenshot
    await openSettings();
    await click(d, button("Files & Transfers"));
    await type(d, field("Upload limit (KiB/s)"), "50");
    const confirmTransfer = await visibleNow(field("Confirm before transferring"));
    if (confirmTransfer && (await confirmTransfer.isSelected())) await confirmTransfer.click();
    await closeDialog("Settings");
    await sleep(300);

    await navPane("local", localIncoming);
    await navPane("remote", `/home/${LAB_USER}/incoming`);

    // Select all four incoming files and upload them
    const firstCell = await visible(d, By.css('table[aria-label="Local file list"] td[title]'));
    await firstCell.click();
    await d.actions().keyDown(Key.CONTROL).sendKeys("a").keyUp(Key.CONTROL).perform();
    await sleep(200);
    await click(d, label("Upload"));
    const uploadConfirm = await visible(d, By.css('dialog[aria-label="Confirm upload"]'), { timeout: 3000 }).catch(() => null);
    if (uploadConfirm) {
      await click(d, uploadConfirm.findElement(By.xpath('.//button[starts-with(normalize-space(),"Upload ")]')));
      await waitFor(async () => !(await visibleNow(By.css('dialog[aria-label="Confirm upload"]'))), { message: "upload confirm closed" });
    }

    // Navigate the panes to the showcase folders while transfers are running
    await navPane("local", localProjects);
    await navPane("remote", `/home/${LAB_USER}/app`);
    await visible(d, By.css('section[aria-label="Transfers"]'), { timeout: 20_000 });
    await sleep(800);

    // Pause one active transfer to show the paused state
    const pauseBtn = await visibleNow(By.css('[aria-label^="Pause transfer of "]'));
    if (pauseBtn) await pauseBtn.click().catch(() => {});
    await sleep(500);

    await saveShot("file-manager-dark.png", {
      require: ['section[aria-label="Remote files"]', 'section[aria-label="Local files"]', 'section[aria-label="Transfers"]'],
    });
    await setTheme(false);
    await sleep(500);
    await saveShot("file-manager-light.png", {
      require: ['section[aria-label="Remote files"]', 'section[aria-label="Local files"]', 'section[aria-label="Transfers"]'],
    });
    await setTheme(true);

    // Resume the paused transfer, lift the limit so the queue finishes, then close the SFTP tab cleanly
    const resumeBtn = await visibleNow(By.css('[aria-label^="Resume transfer of "]'));
    if (resumeBtn) await resumeBtn.click().catch(() => {});
    await openSettings();
    await click(d, button("Files & Transfers"));
    await type(d, field("Upload limit (KiB/s)"), "0");
    await closeDialog("Settings");
    await waitFor(async () => !(await bodyText()).includes("in progress"), {
      timeout: 20_000,
      interval: 400,
      message: "transfers finished",
    });
    await sleep(400);
    await closeAllTabs();
    await waitFor(async () => (await d.findElements(By.css("header [data-tab]"))).length === 0, { message: "all tabs closed" });

    // -----------------------------------------------------------------------
    // Phase 3: SSH edits, external edit conflict, history, restore, clipboard,
    // settings, Arabic, port forwards
    // -----------------------------------------------------------------------
    await profileMenu("web-01", "SSH terminal");
    await waitSshReady();
    await navPane("remote", `/home/${LAB_USER}/app/config`);

    // Keep the terminal looking like a real session in the background
    await h.typeInTerminal(d, "export PS1='xaxa@web-01:\\w\\$ '; clear; cd ~/app/config; ls -l\n");
    await sleep(500);

    // Configure the external editor (used for the conflict review dialog)
    await openSettings();
    await click(d, button("Files & Transfers"));
    await type(d, field("External editor"), externalEditor);
    await closeDialog("Settings");
    await sleep(400);

    // Remote-file changes: edit with review, save draft, change draft + server copy, open conflict
    const remoteCell = (name) => By.css(`table[aria-label="Remote file list"] td[title="${name}"]`);
    const nginxCell = await visible(d, remoteCell("nginx.conf"));
    await nginxCell.click();
    await d.actions().keyDown(Key.SHIFT).sendKeys(Key.F10).keyUp(Key.SHIFT).perform();
    await click(d, h.menuItem("Edit with review"));
    await visible(d, text("Draft pending"), { timeout: 20_000 });
    await click(d, button("Review changes"));
    const reviewTitle = "Remote file changes";
    await visible(d, By.css(`dialog[aria-label="${reviewTitle}"]`));
    await click(d, button("Save to server"));
    await waitFor(async () => !(await visibleNow(By.css(`dialog[aria-label="${reviewTitle}"]`))), { message: "review saved" });
    await sleep(600);

    // Simulate the external editor saving a newer local draft and someone changing the server copy
    const draftFile = `${externalEditor}.path`;
    const draftPath = execFileSync("sh", ["-c", `cat '${draftFile}'`], { encoding: "utf8" });
    if (!existsSync(draftPath)) throw new Error(`external draft path missing: ${draftPath}`);
    writeFileSync(draftPath, nginxDraft2);
    await sleep(700);
    await waitFor(
      async () => {
        const encoded = Buffer.from(nginxServer2, "utf8").toString("base64");
        await h.typeInTerminal(d, `printf '%s' '${encoded}' | base64 -d > ~/app/config/nginx.conf\nprintf 'server-changed-%s\\n' 42\n`);
        return h.searchTerminal(d, "server-changed-42", 3000).catch(() => null);
      },
      { timeout: 30_000, interval: 0, message: "server nginx.conf changed" },
    );
    await sleep(800);
    await click(d, button("Review changes"));
    await visible(d, By.css(`dialog[aria-label="${reviewTitle}"]`), { timeout: 20_000 });
    await visible(d, text("The server file changed. Your local draft is still available."));
    await visible(d, By.css('section[aria-label="Server version → Local draft"]'), { timeout: 15_000 });
    await saveShot("external-edit-conflict-dark.png", {
      require: [`dialog[aria-label="${reviewTitle}"]`, 'section[aria-label="Server version → Local draft"]'],
    });
    await closeDialog(reviewTitle);
    await click(d, label("Discard draft nginx.conf"));
    const discardDialog = await visible(d, By.css('dialog[aria-label="Discard draft"]'));
    await discardDialog.findElement(By.xpath('.//button[normalize-space()="Discard draft"]')).click();
    await waitFor(async () => !(await visibleNow(By.css('dialog[aria-label="Discard draft"]'))), { message: "draft discarded" });
    await sleep(400);

    // Built-in editor edits: create file versions and history entries for several config files
    async function editRemoteFile(name, newContent) {
      const cell = await visible(d, remoteCell(name));
      await cell.click();
      await d.actions().sendKeys(Key.ENTER).perform();
      const editorTitle = `Edit: /home/${LAB_USER}/app/config/${name}`;
      const dialog = await visible(d, By.css(`dialog[aria-label="${editorTitle}"]`), { timeout: 20_000 });
      const area = await dialog.findElement(By.css('textarea[aria-label="File contents"]'));
      await waitFor(async () => !(await area.getAttribute("disabled")), { timeout: 15_000, message: `${name} editor loaded` });
      await area.click();
      await d.actions().keyDown(Key.CONTROL).sendKeys("a").keyUp(Key.CONTROL).perform();
      await area.sendKeys(newContent);
      await sleep(250);
      await dialog.findElement(By.xpath('.//button[normalize-space()="Save"]')).click();
      await waitFor(async () => {
        const spans = await dialog.findElements(By.css("span"));
        for (const s of spans) if ((await s.getText().catch(() => "")) === "Saved") return true;
        return false;
      }, { timeout: 15_000, message: `${name} saved` });
      await dialog.findElement(By.css('button[aria-label="Close"]')).click();
      await waitFor(async () => !(await visibleNow(By.css(`dialog[aria-label="${editorTitle}"]`))), { message: `${name} editor closed` });
      await sleep(250);
    }
    await editRemoteFile("nginx.conf", nginxBuiltin);
    await editRemoteFile("deploy.sh", "#!/bin/sh\nset -eu\nrsync -az --delete --exclude .env ./dist/ edge-proxy:/srv/app/releases/current/\n");
    await editRemoteFile("docker-compose.yml", "services:\n  proxy:\n    image: nginx:1.27-alpine\n    restart: unless-stopped\n    ports: [\"443:443\", \"80:80\"]\n");
    await editRemoteFile("logging.yaml", "access_log: /var/log/nginx/access.log\nformat: main\nrotate: weekly\n");
    await editRemoteFile("app.env", "PORT=8080\nLOG_LEVEL=info\nCACHE_TTL=300\n");

    // Change the server copy after the nginx edit so the restore dialog warns about outside changes
    await waitFor(
      async () => {
        const encoded = Buffer.from(nginxServer4, "utf8").toString("base64");
        await h.typeInTerminal(d, `printf '%s' '${encoded}' | base64 -d > ~/app/config/nginx.conf\nprintf 'server-after-%s\\n' 42\n`);
        return h.searchTerminal(d, "server-after-42", 3000).catch(() => null);
      },
      { timeout: 30_000, interval: 0, message: "server nginx.conf changed after edit" },
    );
    // Restore a clean terminal view for the background of the following screenshots
    await h.typeInTerminal(d, "clear; cd ~/app/config; ls -l\n");
    await sleep(500);
    await sleep(2500); // let history/version writes flush

    // History drawer with file edits
    await click(d, label("History"));
    await visible(d, By.css("#app-drawer"));
    await visible(d, By.css('button[aria-label^="Restore: File edited:"]'), { timeout: 20_000 });
    await saveShot("file-history-dark.png", { require: ["#app-drawer"] });

    // Open Restore on a file edit (nginx.conf), verify the changed-server warning and diff
    const restoreBtn = await visible(d, By.css('button[aria-label^="Restore: File edited: nginx.conf"]'));
    await restoreBtn.click();
    const restoreDialog = await visible(d, By.css('dialog[aria-label="Restore this change?"]'), { timeout: 20_000 });
    await visible(d, text("Changed by someone else after your edit; those changes will be undone too."), { timeout: 20_000 });
    await visible(d, By.css('section[aria-label="Current → After restore"]'), { timeout: 20_000 });
    await saveShot("file-restore-dark.png", {
      require: ['dialog[aria-label="Restore this change?"]', 'section[aria-label="Current → After restore"]'],
    });
    await restoreDialog.findElement(By.xpath('.//button[normalize-space()="Cancel"]')).click();
    await waitFor(async () => !(await visibleNow(By.css('dialog[aria-label="Restore this change?"]'))), { message: "restore dialog closed" });
    await closeDrawerIfOpen();

    // Clipboard history: populate via real copy actions (profile menu Copy ssh command / Copy host)
    for (const name of ["web-01", "staging-api", "db-primary", "bastion-eu"]) {
      await profileMenu(name, "Copy ssh command");
      await sleep(200);
      await profileMenu(name, "Copy host");
      await sleep(200);
    }
    // Also copy the remote path through the file pane context menu
    const cfgCell = await visible(d, remoteCell("nginx.conf"));
    await cfgCell.click();
    await d.actions().sendKeys(Key.SHIFT).sendKeys(Key.F10).keyUp(Key.SHIFT).perform();
    const copyPathItem = await visibleNow(h.menuItem("Copy path"));
    if (copyPathItem) await copyPathItem.click();
    await sleep(2600); // flush clipboard writes
    const webRowBtn = await visible(
      d,
      By.xpath('//nav[@aria-label="Session list"]//button[@data-row][.//span[normalize-space()="web-01"]]'),
    );
    await webRowBtn.click();
    await sleep(250);
    await click(d, label("Clipboard history"));
    await visible(d, By.css("#app-drawer"));
    await visible(d, By.css("[data-clip-row]"), { timeout: 20_000 });
    await d.executeScript("document.activeElement?.blur()");
    await sleep(300);
    await saveShot("clipboard-history-dark.png", { require: ["#app-drawer", "[data-clip-row]"] });
    await closeDrawerIfOpen();

    // Settings -> Files & Transfers (file versions section)
    await openSettings();
    await click(d, button("Files & Transfers"));
    // Clear the external editor demo path so the settings page shows the default empty field
    const extField = await visible(d, field("External editor"));
    await extField.clear();
    await d.executeScript("const el = document.getElementById('st-h-versions'); el?.scrollIntoView({ block: 'center' });");
    await sleep(500);
    await d.executeScript("document.activeElement?.blur()");
    await saveShot("settings-file-versions-dark.png", {
      require: ['dialog[aria-label="Settings"]', "#st-h-versions"],
    });
    await closeDialog("Settings");

    // Settings -> Arabic (RTL)
    await openSettings();
    await click(d, By.css('#st-tab-general'));
    await click(d, By.css('#st-language option[value="ar"]'));
    await waitFor(async () => (await d.executeScript("return document.documentElement.dir")) === "rtl", { message: "rtl layout" });
    await visible(d, By.css('dialog[aria-label]'));
    await sleep(500);
    await saveShot("settings-arabic-dark.png", { require: ['dialog[aria-label="الإعدادات"]'] });
    await click(d, By.css('#st-language option[value="en"]'));
    await waitFor(async () => (await d.executeScript("return document.documentElement.dir")) === "ltr", { message: "ltr layout" });
    await closeDialog("Settings");

    // Port forwarding tab: real tunnels on the live web-01 SSH connection
    await click(d, label("Port forwarding"));
    await visible(d, By.css('section[aria-labelledby="fw-new"]'), { timeout: 15_000 });
    async function startTunnel(kind, bindPort, destHost, destPort) {
      await click(d, By.xpath(`//input[@name="fw-kind" and @value="${kind}"]/..`));
      await type(d, By.id("fw-bhost"), "127.0.0.1");
      await type(d, By.id("fw-bport"), String(bindPort));
      if (kind !== "dynamic") {
        await type(d, By.id("fw-dhost"), destHost);
        await type(d, By.id("fw-dport"), String(destPort));
      }
      await click(d, button("Start tunnel"));
      await waitFor(async () => {
        const body = await bodyText();
        return body.includes(`:${bindPort}`) && !/Starting|Starting tunnel/i.test(body);
      }, { timeout: 15_000, message: `tunnel ${bindPort} started` });
      await waitFor(async () => {
        const btn = await visibleNow(button("Start tunnel"));
        return btn && btn.isEnabled();
      }, { timeout: 15_000, message: "tunnel button enabled" });
      await sleep(400);
    }
    await startTunnel("local", 15432, "127.0.0.1", 18124);
    await startTunnel("dynamic", 1080);
    await startTunnel("remote", 13000, "127.0.0.1", 18123);
    // Leave a clean new-tunnel form state for the screenshot
    await click(d, By.xpath('//input[@name="fw-kind" and @value="local"]/..'));
    await type(d, By.id("fw-bhost"), "127.0.0.1");
    await type(d, By.id("fw-bport"), "8080");
    await type(d, By.id("fw-dhost"), "127.0.0.1");
    await type(d, By.id("fw-dport"), "4173");
    await d.executeScript("document.activeElement?.blur()");
    await sleep(3500);
    await saveShot("port-forwards-dark.png", {
      require: ['section[aria-labelledby="fw-active"]', 'table'],
    });

    // -----------------------------------------------------------------------
    // Phase 4: Multi-exec (4 real SSH panes broadcast)
    // -----------------------------------------------------------------------
    await closeAllTabs();
    await setSidebarView("Connections");
    const names = ["staging-api", "staging-db", "staging-web", "staging-worker"];
    for (let i = 0; i < names.length; i++) {
      const row = await visible(
        d,
        By.xpath(`//nav[@aria-label="Session list"]//button[@data-row][.//span[normalize-space()="${names[i]}"]]`),
      );
      if (i === 0) await row.click();
      else {
        await d.actions().keyDown(Key.CONTROL).move({ origin: row }).click().keyUp(Key.CONTROL).perform();
      }
      await sleep(150);
    }
    await visible(d, text("4 selected"), { timeout: 10_000 });
    await click(d, button("Actions…"));
    await click(d, h.menuItem("Open all"));
    await click(d, h.menuItem("Tiled in one tab (multi-exec)"));
    await waitFor(async () => {
      if (await handleConnectDialogs()) return false;
      return (await visibleScreens()).length === 4;
    }, { timeout: 45_000, interval: 300, message: "4 SSH panes tiled" });
    await waitFor(async () => (await bodyText()).includes("4 connections"), { timeout: 45_000, message: "4 SSH connections live" });
    if (await visibleNow(By.css("aside[data-file-panel]"))) {
      await click(d, label("Toggle file panel"));
      await waitFor(async () => !(await visibleNow(By.css("aside[data-file-panel]"))), { message: "file panel hidden" });
    }
    await sleep(700);
    await h.typeInTerminal(d, "clear; hostname\n");
    await sleep(500);
    await h.typeInTerminal(d, "whoami\n");
    await sleep(350);
    await h.typeInTerminal(d, "pwd\n");
    await sleep(350);
    await h.typeInTerminal(d, "uptime\n");
    await sleep(900);
    await visible(d, text("Multi-exec on: 4 terminals"), { timeout: 10_000 });
    await d.executeScript("document.activeElement?.blur()");
    await sleep(300);
    await saveShot("multi-exec-dark.png", {
      require: [By.css('[data-pane]')],
    });
    await click(d, label("Turn off multi-exec")).catch(() => {});
    await waitFor(async () => !(await bodyText()).includes("Multi-exec on:"), { timeout: 5000, message: "multi-exec off" });
    const clearSel = await visibleNow(label("Clear selection"));
    if (clearSel) await clearSel.click().catch(() => {});
    await closeAllTabs();

    // -----------------------------------------------------------------------
    // Phase 5: Local projects with real OSC 7501 agents, palette and git changes
    // -----------------------------------------------------------------------
    async function openProjectTab(dir, scripts, splitAfterCd = false) {
      await setSidebarView("Connections");
      await click(d, label("New local terminal"));
      await visible(d, By.css(".xterm-screen"), { timeout: 20_000 });
      await sleep(400);
      const base = path.basename(dir);
      const ps1 = `export PS1='dev@workstation:~/work/${base}$ '`;
      await waitFor(
        async () => {
          await typeInPane(0, `clear; cd '${dir}' && ${ps1} && printf 'cdok-%s\\n' 42\n`);
          return h.searchTerminal(d, "cdok-42", 2000).catch(() => null);
        },
        { timeout: 30_000, interval: 0, message: "local terminal cd" },
      );
      await sleep(700);
      if (splitAfterCd) {
        await click(d, label("Split side by side"));
        await waitFor(async () => (await visibleScreens()).length === 2, { timeout: 15_000, message: "2 local panes" });
        await sleep(700);
        // Both panes explicitly work in the same project folder
        await typeInPane(1, `cd '${dir}' && ${ps1} && /bin/sh '${scripts[1]}'\n`);
        await sleep(400);
        await typeInPane(0, `/bin/sh '${scripts[0]}'\n`);
      } else {
        await typeInPane(0, `/bin/sh '${scripts[0]}'\n`);
      }
      await sleep(600);
      await setSidebarView("Projects");
      await waitFor(async () => (await bodyText()).includes(path.basename(dir)), { timeout: 15_000, message: `project ${path.basename(dir)} listed` });
      const header = await visible(d, By.xpath(`//button[@data-header][.//span[contains(normalize-space(.), "${path.basename(dir)}")]]`));
      await d.executeScript("arguments[0].click()", header);
      await waitFor(async () => {
        const txt = await d.executeScript(
          "return [...document.querySelectorAll('[data-pane-project]')].filter(e => e.getBoundingClientRect().width > 0).map(e => e.textContent || '').join(' ')",
        );
        return txt.includes(path.basename(dir));
      }, { timeout: 10_000, message: `project ${path.basename(dir)} focused` });
      await sleep(500);
    }

    await openProjectTab(apiRepo, [path.join(binDir, "claude-blocked.sh"), path.join(binDir, "codex-working.sh")], true);
    await openProjectTab(webRepo, [path.join(binDir, "codex-web-working.sh")]);
    await openProjectTab(authRepo, [path.join(binDir, "codex-done.sh")]);

    // Wait for the real OSC 7501 agent statuses to appear in the Projects sidebar
    await setSidebarView("Projects");
    await waitFor(async () => {
      const body = await bodyText();
      return body.includes("Claude Code") && body.includes("Codex") && body.includes("Waiting") && body.includes("Working") && body.includes("Done");
    }, { timeout: 25_000, message: "agent statuses visible" });
    await sleep(1200);

    // Ensure the api-gateway project is in view (both panes side by side)
    const apiHeader = await visible(d, By.xpath('//button[@data-header][.//span[contains(normalize-space(.), "api-gateway")]]'));
    await d.executeScript("arguments[0].click()", apiHeader);
    await waitFor(async () => {
      const txt = await d.executeScript(
        "return [...document.querySelectorAll('[data-pane-project]')].filter(e => e.getBoundingClientRect().width > 0).map(e => e.textContent || '').join(' ')",
      );
      return txt.includes("api-gateway");
    }, { timeout: 10_000, message: "api-gateway project focused" });
    await sleep(500);
    await d.executeScript("document.activeElement?.blur()");
    await sleep(300);
    await saveShot("projects-agents-dark.png", {
      require: ['nav[aria-label="Projects and agents"]'],
    });

    // Command Palette with projects / agents behind
    await d.executeScript("document.activeElement?.blur()");
    await sleep(150);
    await openPalette();
    const paletteInput = await visible(d, By.css('dialog[aria-label="Command Palette"] input[role="combobox"]'));
    await paletteInput.sendKeys("api-gateway");
    await sleep(500);
    await saveShot("command-palette-dark.png", {
      require: ['dialog[aria-label="Command Palette"]'],
    });
    await d.actions().sendKeys(Key.ESCAPE).perform();
    await waitFor(async () => !(await visibleNow(By.css('dialog[aria-label="Command Palette"]'))), { message: "palette closed" });

    // Git changes dialog for api-gateway (from the live sidebar)
    await d.executeScript("document.activeElement?.blur()");
    await openPalette();
    const palInput2 = await visible(d, By.css('dialog[aria-label="Command Palette"] input[role="combobox"]'));
    await palInput2.sendKeys("api-gateway");
    await sleep(300);
    await click(d, By.xpath('//*[@role="option"][.//div[normalize-space()="api-gateway: View git changes"]]'));
    await visible(d, By.css('dialog[aria-label="Changes in api-gateway"]'), { timeout: 15_000 });
    await visible(d, By.css('ul[aria-label="Changed files"] li button'), { timeout: 15_000 }).catch(() => {});
    await sleep(600);
    // Select the first changed file to show its diff
    const firstFile = await visibleNow(By.css('ul[aria-label="Changed files"] li button'));
    if (firstFile) await firstFile.click();
    await sleep(600);
    await saveShot("git-changes-dark.png", {
      require: ['dialog[aria-label="Changes in api-gateway"]'],
    });
    await closeDialog("Changes in api-gateway");

    // -----------------------------------------------------------------------
    // Phase 6: Key menu, AI Bridge
    // -----------------------------------------------------------------------
    await h.ctrlShift(d, "k");
    await sleep(500);
    await saveShot("key-menu-dark.png", { require: ['[aria-describedby="key-menu-entries"]'] });
    await d.actions().sendKeys(Key.ESCAPE).perform();

    await openSettings();
    await click(d, By.css("#st-tab-connections"));
    const bridge = await visible(d, By.id("st-broker-enabled"));
    await bridge.sendKeys(Key.SPACE);
    await waitFor(() => bridge.isSelected(), { message: "AI Bridge on" });
    await click(d, By.css('#st-broker-default-policy option[value="ask"]'));
    // Scroll the settings page only: scrollIntoView would also move the dialog's own frame
    await d.executeScript(
      `const section = arguments[0].closest("section");
       let page = section.parentElement;
       while (page && !/auto|scroll/.test(getComputedStyle(page).overflowY)) page = page.parentElement;
       if (page) page.scrollTop += section.getBoundingClientRect().top - page.getBoundingClientRect().top;
       document.activeElement?.blur();`,
      bridge,
    );
    await sleep(6000); // the "started" message goes away
    await saveShot("ai-bridge-settings-dark.png", { require: ['dialog[aria-label="Settings"]', "#st-broker-enabled"] });
    await closeDialog("Settings");

    // A real MCP client asks through the bundled helper; the app shows its own approval dialog
    const agent = spawn(path.join(path.dirname(APP), "xaxa-mcp"), [], { env: startEnv(), stdio: ["pipe", "ignore", "inherit"], detached: true });
    procs.push(agent);
    const send = (message) => agent.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    send({
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "Claude Code", version: "2.0" } },
    });
    send({ id: 2, method: "tools/call", params: { name: "exec", arguments: { target: "web-01", command: "systemctl reload nginx" } } });
    await visible(d, By.css('dialog[role="alertdialog"][open]'), { timeout: 20_000 });
    await sleep(900);
    await saveShot("ai-bridge-approval-dark.png", { require: ['dialog[role="alertdialog"][open]'] });
    await d.actions().sendKeys(Key.ESCAPE).perform();
    await waitFor(async () => !(await visibleNow(By.css('dialog[role="alertdialog"]'))), { message: "approval closed" });

    // -----------------------------------------------------------------------
    // Phase 7: Locked vault screen (final state)
    // -----------------------------------------------------------------------
    await h.ctrlShift(d, "l");
    await visible(d, text("Vault locked"), { timeout: 20_000 });
    await sleep(700);
    await saveShot("vault-locked-dark.png", {
      require: ['dialog[aria-labelledby="lock-title"]'],
    });
  } catch (err) {
    if (d) {
      try {
        const b64fail = await d.takeScreenshot();
        writeFileSync("/tmp/xaxa-extra-fail.png", Buffer.from(b64fail, "base64"));
        console.error("Debug screenshot: /tmp/xaxa-extra-fail.png");
      } catch {}
    }
    throw err;
  } finally {
    await Promise.race([d?.quit().catch(() => {}), sleep(3000)]);
    for (const p of procs.reverse()) {
      try { process.kill(-p.pid, "SIGTERM"); } catch {}
    }
    await sleep(1000);
    if (process.env.XAXA_EXTRA_KEEP !== "1" && !process.env.XAXA_DEMO_ROOT) rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
