// clipboard.svelte.ts: what is never recorded, batching, lock/reset, copyText sources and the TOTP auto-clear
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

let a: AppCtx;
let c: typeof import("./clipboard.svelte");
let clip: { text: string };
const writeText = vi.fn(async (text: string) => void (clip.text = text));

const added = (): { text: string; source: string; target?: string }[] =>
  a.io.of("clipboard_add").flatMap((x) => x.entries as { text: string; source: string }[]);

async function flush(): Promise<void> {
  a.flushSync();
  await vi.advanceTimersByTimeAsync(c.FLUSH_MS);
  await settle();
}

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers();
  clip = { text: "" };
  writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  a = await loadApp();
  c = await import("./clipboard.svelte");
  a.io.handlers.clipboard_add = ({ entries }) => [...(entries as object[])].reverse();
  a.io.handlers.clipboard_get = () => [];
  a.io.handlers.clipboard_concealed = () => false;
  a.app.vault = "unlocked";
});
afterEach(async () => {
  await disposeApp(a);
  clearMocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("looksSecret", () => {
  it("a long word before a key-like name takes no time (no backtracking)", () => {
    const start = performance.now();
    c.looksSecret("a_".repeat(50_000));
    expect(performance.now() - start).toBeLessThan(500);
  });

  it.each([
    ["private key", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----"],
    ["RSA private key", "-----BEGIN RSA PRIVATE KEY-----"],
    ["GitHub token", "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123"],
    ["GitHub fine-grained token", "github_pat_11ABCDEFG0123456789_abcdefghijklmnop"],
    ["GitLab token", "glpat-abcdefghij0123456789"],
    ["Slack token", "xoxb-1234567890-abcdefghij"],
    ["AWS key id", "AKIAIOSFODNN7EXAMPLE"],
    ["API key in a command", "export OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz012345"],
    ["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl"],
    ["6-digit code", "123456"],
    ["8-digit code with spaces", " 12345678\n"],
    ["generated password", "kX9#mQ2$vL8@pR4!"],
    ["base64 secret", "dGhpc0lzQVRlc3RTZWNyZXQx9Zq"],
    ["Google API key", "AIzaSyD-EXAMPLE1234567890abcdefGHIJKLMN"],
    ["secret in an export", "export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"],
    ["password in a config", '"db_password": "hunter2hunter"'],
    ["URL with a password", "postgres://app:S3cretPass@db.example.com/prod"],
    ["bearer token", "curl -H 'Authorization: Bearer abcDEF123ghiJKL456'"],
  ])("%s is skipped", (_, text) => expect(c.looksSecret(text)).toBe(true));

  it.each([
    ["path", "/home/alice/projects/xaxa-terminal/src/lib/clipboard.svelte.ts"],
    ["Windows path", "C:\\Users\\Alice\\Documents\\Report2024Final.docx"],
    ["URL", "https://example.com/api/v2/Users?id=42&sort=Name"],
    ["command", "ssh -p 2222 deploy@192.0.2.10 'sudo systemctl restart nginx'"],
    ["git command", "git commit -m 'Fix login redirect for SSO users'"],
    ["one word", "ProductionDB2024"],
    ["identifier", "getElementById2"],
    ["identifier with a number", "getUserById42"],
    ["file name", "Report2024Final"],
    ["UUID", "3f2b6c1e-8d4a-4b7e-9c2f-1a5d6e7f8a9b"],
    ["host", "user@192.0.2.10"],
    ["IPv6", "2001:db8::1"],
    ["branch", "feature/clipboard-history"],
    ["short number", "8080"],
    ["long number", "1234567890"],
    ["sentence", "Deployment finished in 42 seconds"],
    ["risk word", "task-runner-sk-learn-tutorial"],
    ["Docker image", "ghcr.io/example/app:v1.2.3"],
    ["multi-line script", "cd /var/www\nnpm ci\nnpm run build"],
    ["SSH fingerprint", "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s"],
    ["secret reference", "token: ${{ secrets.GITHUB_TOKEN }}"],
    ["option with an equals sign", "git log --author=Alice"],
    ["sentence starting with Basic", "Basic configuration options"],
  ])("%s is recorded", (_, text) => expect(c.looksSecret(text)).toBe(false));

  it.each([
    ["[sudo] password for alice: ", true],
    ["Enter passphrase for key '/home/alice/.ssh/id_ed25519': ", true],
    ["Parola: ", true],
    ["Şifre:", true],
    ["Enter PIN for 'token': ", true],
    ["Password for 'https://alice@git.example.com': ", true],
    ["Enter passphrase for key 'C:\\Users\\alice/.ssh/id_ed25519': ", true],
    ["alice@host:~$ ", false],
    ["password_reset.sh --help", false],
  ])("password prompt %j → %s", (line, prompt) => expect(c.PASSWORD_PROMPT.test(line)).toBe(prompt));

  it("checks a long single-word text in linear time", () => {
    // The unbounded scheme pattern took over half a second here (several on CI)
    vi.useRealTimers();
    const start = performance.now();
    expect(c.looksSecret("aB3+".repeat(16 * 1024))).toBe(false);
    expect(performance.now() - start).toBeLessThan(250);
  });
});

describe("recording", () => {
  it("batches entries and writes them 2 s after the last one", async () => {
    c.recordClip("ls -la", "terminal", "alice@192.0.2.10:22");
    await vi.advanceTimersByTimeAsync(c.FLUSH_MS - 1);
    c.recordClip("df -h", "app");
    await vi.advanceTimersByTimeAsync(c.FLUSH_MS - 1);
    expect(a.io.of("clipboard_add")).toEqual([]);
    await flush();
    expect(added()).toMatchObject([
      { text: "ls -la", source: "terminal", target: "alice@192.0.2.10:22", pinned: false },
      { text: "df -h", source: "app" },
    ]);
  });

  it("a steady stream is written once a batch is full; while writes fail at most 200 entries wait", async () => {
    for (let i = 0; i < 100; i++) {
      c.recordClip(`echo ${i}`, "osc52");
      await vi.advanceTimersByTimeAsync(c.FLUSH_MS / 2);
    }
    await settle();
    expect(added()).toHaveLength(100);

    a.io.calls.length = 0;
    a.io.handlers.clipboard_add = () => {
      throw "disk full";
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 300; i++) c.recordClip(`echo again ${i}`, "osc52");
    await flush();
    a.io.calls.length = 0;
    a.io.handlers.clipboard_add = ({ entries }) => [...(entries as object[])].reverse();
    await c.flushClipboard();
    expect(added().map((e) => e.text)).toEqual(Array.from({ length: 200 }, (_, i) => `echo again ${i + 100}`));
  });

  it("nothing is recorded while locked, when turned off, or for empty, secret or large text", async () => {
    a.settings.clipboardHistory = false;
    c.recordClip("ls -la", "terminal");
    a.settings.clipboardHistory = true;
    a.app.vault = "locked";
    c.recordClip("ls -la", "terminal");
    a.app.vault = "unlocked";
    c.recordClip("  \n", "terminal");
    c.recordClip("123456", "terminal");
    c.recordClip("x".repeat(64 * 1024 + 1), "terminal");
    await flush();
    expect(a.io.of("clipboard_add")).toEqual([]);
  });

  it("the panel's list moves a re-copied text to the top without a duplicate, keeping its pin", async () => {
    a.io.handlers.clipboard_get = () => [
      { id: "1", text: "uptime", at: 1, source: "terminal", pinned: true },
      { id: "2", text: "whoami", at: 1, source: "terminal", pinned: false },
    ];
    await c.loadClipboard();
    a.io.handlers.clipboard_add = () => [];
    c.recordClip("whoami", "app");
    expect(c.clips.entries.map((e) => e.text)).toEqual(["whoami", "uptime"]);
    c.recordClip("uptime", "app");
    expect(c.clips.entries.map((e) => [e.id, e.text, e.pinned])).toEqual([
      ["1", "uptime", true],
      ["2", "whoami", false],
    ]);
  });

  it("lockVault writes the queue before locking; a lock or reset clears memory and drops what is left", async () => {
    c.recordClip("ls -la", "terminal");
    a.lockVault();
    await settle();
    const order = a.io.calls.map((x) => x.cmd).filter((x) => x === "clipboard_add" || x === "vault_lock");
    expect(order).toEqual(["clipboard_add", "vault_lock"]);

    a.app.vault = "unlocked";
    await c.loadClipboard();
    c.recordClip("pwd", "terminal");
    a.vaultLocked();
    expect(c.clips).toEqual({ entries: [], loaded: false });
    a.app.vault = "unlocked";
    await flush();
    expect(added().map((e) => e.text)).toEqual(["ls -la"]);
  });

  it("a paste is recorded only when the clipboard is not concealed, and not when that cannot be checked", async () => {
    c.recordPaste("make test");
    await settle();
    a.io.handlers.clipboard_concealed = () => true;
    c.recordPaste("concealed one");
    await settle();
    a.io.handlers.clipboard_concealed = () => {
      throw "unavailable";
    };
    c.recordPaste("unchecked one");
    await settle();
    c.recordPaste("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123");
    // Turned off or locked: the backend is not asked, so no helper process is spawned
    a.settings.clipboardHistory = false;
    c.recordPaste("make off");
    a.settings.clipboardHistory = true;
    a.app.vault = "locked";
    c.recordPaste("make locked");
    a.app.vault = "unlocked";
    await flush();
    expect(added()).toMatchObject([{ text: "make test", source: "paste" }]);
    // A secret-looking paste does not even ask the backend
    expect(a.io.of("clipboard_concealed")).toHaveLength(3);
  });

  it("copyText records only with a source", async () => {
    const { copyText } = await import("./toast.svelte");
    await copyText("plain", "Copied");
    await copyText("kept", "Copied", "app", "web-1");
    await flush();
    expect(added()).toMatchObject([{ text: "kept", source: "app", target: "web-1" }]);
  });

  it("edits write the queue first and take the backend's list", async () => {
    await c.loadClipboard();
    c.recordClip("ls", "terminal");
    a.io.handlers.clipboard_edit = () => [];
    await c.editClipboard({ clear: true });
    const order = a.io.calls.map((x) => x.cmd).filter((x) => x.startsWith("clipboard_"));
    expect(order).toEqual(["clipboard_get", "clipboard_add", "clipboard_edit"]);
    expect(a.io.of("clipboard_edit")).toEqual([{ edit: { clear: true } }]);
    expect(c.clips.entries).toEqual([]);
  });

  it("in-flight loadClipboard and editClipboard do not repopulate state after the vault locks", async () => {
    let resolveGet!: (v: unknown[]) => void;
    a.io.handlers.clipboard_get = () => new Promise((r) => (resolveGet = r));
    const loadP = c.loadClipboard();
    a.lockVault();
    await settle();
    resolveGet([{ id: "c1", text: "ls -la", at: Date.now(), source: "terminal", pinned: false }]);
    await loadP;
    expect(c.clips.entries).toEqual([]);
    expect(c.clips.loaded).toBe(false);

    a.app.vault = "unlocked";
    let resolveEdit!: (v: unknown[]) => void;
    a.io.handlers.clipboard_edit = () => new Promise((r) => (resolveEdit = r));
    const editP = c.editClipboard({ clear: true });
    await settle();
    a.lockVault();
    await settle();
    resolveEdit([{ id: "c2", text: "pinned-cmd", at: Date.now(), source: "terminal", pinned: true }]);
    await editP;
    expect(c.clips.entries).toEqual([]);
  });
});

describe("TOTP codes", () => {
  it("are not recorded and are cleared after 30 s only if still on the clipboard", async () => {
    a.io.handlers.desktop_clipboard_read = () => clip.text;
    const { copyText } = await import("./toast.svelte");
    await copyText("482913", "Copied");
    c.clearClipboardLater("482913");
    await vi.advanceTimersByTimeAsync(c.TOTP_CLEAR_MS - 1);
    expect(clip.text).toBe("482913");
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(clip.text).toBe("");
    await flush();
    expect(a.io.of("clipboard_add")).toEqual([]);

    // Something copied since stays
    clip.text = "905177";
    c.clearClipboardLater("905177");
    clip.text = "ssh alice@192.0.2.10";
    await vi.advanceTimersByTimeAsync(c.TOTP_CLEAR_MS);
    await settle();
    expect(clip.text).toBe("ssh alice@192.0.2.10");

    // Unreadable clipboard: left alone
    a.io.handlers.desktop_clipboard_read = () => {
      throw "no helper";
    };
    clip.text = "731024";
    c.clearClipboardLater("731024");
    await vi.advanceTimersByTimeAsync(c.TOTP_CLEAR_MS);
    await settle();
    expect(clip.text).toBe("731024");
  });
});
