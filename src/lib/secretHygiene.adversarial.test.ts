// Adversarial secret hygiene, error redaction, clipboard lock/cap, and credential isolation tests.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { ClipEntry, Credentials, Profile } from "./api";
import { newPasswordErrors, passwordScore } from "./password";
import { deferred, disposeApp, loadApp, settle, type AppCtx } from "./test-utils";

const SENTINEL_PASSWORD = "SUPER_SECRET_PASSWORD_9f8a7b";
const SENTINEL_PEM =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\n-----END OPENSSH PRIVATE KEY-----";
const SENTINEL_TOTP_B32 = "JBSWY3DPEHPK3PXP7777AAAA";
const SENTINEL_TOTP_URI = `otpauth://totp/ProdCorp:root?secret=${SENTINEL_TOTP_B32}&issuer=ProdCorp`;
const SENTINEL_TOKEN = "ghp_SentinelSecretToken9f8a7b6c5d4e3f2a1b";

let a: AppCtx;
let clipMod: typeof import("./clipboard.svelte");
let credsMod: typeof import("./credentials.svelte");
let toastMod: typeof import("./toast.svelte");
let i18nMod: typeof import("./i18n.svelte");
let osClipboard: { text: string };
const writeText = vi.fn(async (text: string) => {
  osClipboard.text = text;
});

const addedClips = (): ClipEntry[] =>
  a.io.of("clipboard_add").flatMap((call) => call.entries as ClipEntry[]);

function makeProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Prod-1",
    group: "prod/eu",
    host: "192.0.2.10",
    port: 22,
    username: "deploy",
    auth: "password",
    keyPath: null,
    jumpProfileId: null,
    protocol: "ssh",
    hasSecret: true,
    hasTotp: true,
    hasProxySecret: false,
    hasEmbeddedKey: false,
    ...overrides,
  } as Profile;
}

function allLocalStorageText(): string {
  const parts: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k !== null) parts.push(k, localStorage.getItem(k) ?? "");
  }
  return parts.join("\n");
}

async function flushTimers(): Promise<void> {
  a.flushSync();
  await vi.advanceTimersByTimeAsync(clipMod.FLUSH_MS);
  await settle();
}

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers();
  osClipboard = { text: "" };
  writeText.mockReset();
  writeText.mockImplementation(async (text: string) => {
    osClipboard.text = text;
  });
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  a = await loadApp();
  clipMod = await import("./clipboard.svelte");
  credsMod = await import("./credentials.svelte");
  toastMod = await import("./toast.svelte");
  i18nMod = await import("./i18n.svelte");
  a.io.handlers.clipboard_add = ({ entries }) => [...(entries as ClipEntry[])].reverse();
  a.io.handlers.clipboard_get = () => [];
  a.io.handlers.clipboard_concealed = () => false;
  a.io.handlers.credentials_list = () => ({ identities: [], groupDefaults: {} });
  a.io.handlers.desktop_clipboard_read = () => osClipboard.text;
  a.io.handlers.desktop_clipboard_write = ({ text }) => {
    osClipboard.text = String(text ?? "");
  };
  a.app.vault = "unlocked";
});

afterEach(async () => {
  await disposeApp(a);
  clearMocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("error, toast, and password helper secret redaction", () => {
  it("translates backend vault/secret/totp/ssh error keys cleanly without echoing secrets or raw keys", () => {
    const backendErrors = [
      "err.vault.locked",
      "err.vault.wrongPassword",
      "err.vault.wrongFilePassword",
      "err.vault.unknownFormat",
      'err.vault.passwordMin|{"min":"10"}',
      "err.totp.invalidSecret",
      "err.totp.unsupported",
      "err.totp.notFound",
      "err.ssh.invalidKey",
      "err.ssh.keyTooBig",
      "err.profile.proxyPassword",
      "err.profile.keyPath",
      "err.fs.notImage",
    ];
    for (const raw of backendErrors) {
      const shown = toastMod.errorText(raw);
      expect(shown.length).toBeGreaterThan(0);
      expect(shown).not.toMatch(/^err\./);
      for (const secret of [SENTINEL_PASSWORD, SENTINEL_PEM, SENTINEL_TOTP_B32, SENTINEL_TOKEN]) {
        expect(shown).not.toContain(secret);
      }
    }
  });

  it("translateError resists prototype-pollution keys and malformed JSON params", () => {
    expect(i18nMod.translateError('err.vault.passwordMin|{"__proto__":{"min":"999"},"min":"10"}')).toContain("10");
    expect(i18nMod.translateError('err.vault.passwordMin|{"constructor":"leak"}')).not.toContain("leak");
    expect(i18nMod.translateError("err.vault.passwordMin|{not-json")).toBe("err.vault.passwordMin|{not-json");
    expect(toastMod.errorText(new Error("err.vault.wrongPassword"))).not.toMatch(/^err\./);
  });

  it("copyText without a source never records secrets and never puts the copied secret into toast text", async () => {
    const ok = await toastMod.copyText(SENTINEL_PASSWORD, "Copied to clipboard");
    expect(ok).toBe(true);
    await flushTimers();

    expect(a.io.of("clipboard_add")).toEqual([]);
    expect(clipMod.clips.entries).toEqual([]);
    expect(toastMod.toasts.map((x) => x.message)).toEqual(["Copied to clipboard"]);
    for (const toast of toastMod.toasts) {
      expect(toast.message).not.toContain(SENTINEL_PASSWORD);
    }
  });

  it("copyText even WITH a source still blocks sentinel secrets from clipboard history", async () => {
    for (const secret of [SENTINEL_PASSWORD, SENTINEL_PEM, SENTINEL_TOTP_URI, SENTINEL_TOKEN, "482913"]) {
      await toastMod.copyText(secret, "Copied", "terminal", "prod-ssh");
    }
    await flushTimers();

    expect(a.io.of("clipboard_add")).toEqual([]);
    expect(clipMod.clips.entries).toEqual([]);
    for (const toast of toastMod.toasts) {
      expect(toast.message).toBe("Copied");
    }
  });

  it("password helpers enforce rules on Unicode codepoints/whitespace and never echo inputs", () => {
    // 9 astral emoji = 18 UTF-16 code units, but only 9 Unicode chars -> must be rejected.
    const nineEmoji = "🔐".repeat(9);
    expect(passwordScore(nineEmoji)).toBe(0);
    expect(newPasswordErrors(nineEmoji, nineEmoji)).toEqual({
      password: "password.tooShort",
      confirm: "",
    });

    // 12 spaces -> whitespace-only password must be rejected.
    const spaces = "            ";
    expect(newPasswordErrors(spaces, spaces)).toEqual({
      password: "password.tooShort",
      confirm: "",
    });

    // Sentinel password with mismatch returns only static i18n keys, never echoing password bytes.
    const errs = newPasswordErrors(SENTINEL_PASSWORD, "WRONG_CONFIRM_123456");
    expect(errs).toEqual({ password: "", confirm: "password.mismatch" });
    expect(JSON.stringify(errs)).not.toContain(SENTINEL_PASSWORD);
    expect(JSON.stringify(errs)).not.toContain("WRONG_CONFIRM");
    expect(passwordScore(SENTINEL_PASSWORD)).toBeGreaterThanOrEqual(3);
  });
});

describe("clipboard adversarial secret detection & ReDoS resistance", () => {
  it.each([
    ["sentinel password", SENTINEL_PASSWORD],
    ["OpenSSH private key", SENTINEL_PEM],
    ["EC private key", "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEE...\n-----END EC PRIVATE KEY-----"],
    ["PKCS8 encrypted private key", "-----BEGIN ENCRYPTED PRIVATE KEY-----\nMII...\n-----END ENCRYPTED PRIVATE KEY-----"],
    ["otpauth TOTP URI", SENTINEL_TOTP_URI],
    ["6-digit TOTP", "004819"],
    ["8-digit TOTP with CRLF", "  98765432\r\n"],
    ["GitHub token", SENTINEL_TOKEN],
    ["Anthropic/OpenAI sk- token", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345"],
    ["npm token", "npm_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"],
    ["AWS access key id", "AKIAIOSFODNN7EXAMPLE"],
    ["JWT", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"],
    ["env password assignment", `export DB_PASSWORD=${SENTINEL_PASSWORD}`],
    ["JSON passphrase field", `"ssh_passphrase": "${SENTINEL_PASSWORD}"`],
    ["TOTP secret assignment", `TOTP_SECRET=${SENTINEL_TOTP_B32}`],
    ["SSH URL with embedded password", `ssh://root:${SENTINEL_PASSWORD}@192.0.2.10:22`],
    ["Basic auth header", "Authorization: Basic YWRtaW46U1VQRVJfU0VDUkVUXzE="],
    ["Bearer auth header", "Authorization: Bearer token9f8a7b6c5d4e3f2a1b"],
  ])("blocks %s from ever reaching clipboard_add", async (_, secret) => {
    clipMod.recordClip(secret, "terminal", "prod");
    clipMod.recordPaste(secret, "prod");
    await flushTimers();
    expect(clipMod.looksSecret(secret)).toBe(true);
    expect(a.io.of("clipboard_add")).toEqual([]);
    // Secret-looking pastes must short-circuit BEFORE asking the OS concealed check.
    expect(a.io.of("clipboard_concealed")).toEqual([]);
  });

  it("handles 64 KiB adversarial ReDoS inputs in linear time", () => {
    vi.useRealTimers();
    const cases = [
      "a".repeat(64 * 1024),
      "password".repeat(8 * 1024),
      "http".repeat(16 * 1024) + "://u:p@",
      "Bearer " + "a1".repeat(32 * 1024 - 4),
      "eyJ" + "a".repeat(32 * 1024) + "." + "b".repeat(32 * 1024 - 10),
    ];
    for (const input of cases) {
      const start = performance.now();
      clipMod.looksSecret(input);
      expect(performance.now() - start).toBeLessThan(250);
    }
  });
});

describe("clipboard lock invariants, concealed-paste fail-closed, and adversarial caps", () => {
  it("drops an in-flight recordPaste when vault locks before clipboardConcealed resolves", async () => {
    const concealed = deferred<boolean>();
    a.io.handlers.clipboard_concealed = () => concealed.promise;

    clipMod.recordPaste("echo after-lock-race", "prod");
    await settle(10);
    a.vaultLocked();
    concealed.resolve(false);
    await settle();
    await flushTimers();

    expect(a.io.of("clipboard_add")).toEqual([]);
    expect(clipMod.clips.entries).toEqual([]);
  });

  it("does not repopulate clips.entries when an in-flight clipboard_add resolves after vaultLocked", async () => {
    await clipMod.loadClipboard();
    const pendingAdd = deferred<ClipEntry[]>();
    a.io.handlers.clipboard_add = () => pendingAdd.promise;

    clipMod.recordClip("ls -la /srv", "terminal", "prod");
    const flushing = clipMod.flushClipboard();
    await settle(10);

    a.vaultLocked();
    expect(clipMod.clips).toEqual({ entries: [], loaded: false });

    pendingAdd.resolve([
      { id: "late-1", text: "ls -la /srv", at: Date.now(), source: "terminal", pinned: false },
    ]);
    await flushing;
    await settle();

    expect(clipMod.clips).toEqual({ entries: [], loaded: false });
  });

  it("fails closed when clipboard_concealed throws or returns true", async () => {
    a.io.handlers.clipboard_concealed = () => true;
    clipMod.recordPaste("concealed from 1password");
    await settle();

    a.io.handlers.clipboard_concealed = () => Promise.reject("permission denied");
    clipMod.recordPaste("failed concealed check");
    await settle();

    await flushTimers();
    expect(a.io.of("clipboard_add")).toEqual([]);
  });

  it("enforces UTF-8 byte cap (64 KiB) on multi-byte text and truncates giant targets", async () => {
    // 21,846 euro signs = 21,846 UTF-16 chars, but 65,538 UTF-8 bytes (> 65,536 limit) -> MUST be skipped.
    const overUtf8 = "€".repeat(21_846);
    expect(overUtf8.length).toBeLessThan(65_536);
    expect(new TextEncoder().encode(overUtf8).length).toBe(65_538);
    clipMod.recordClip(overUtf8, "terminal");
    clipMod.recordPaste(overUtf8);

    // 65,537 ASCII bytes -> MUST be skipped.
    clipMod.recordClip("a ".repeat(32_768) + "x", "terminal");

    // Exact 65,536 ASCII bytes with a 10,000-char target -> accepted, target capped at 300 chars.
    const exact64k = "a ".repeat(32_768);
    expect(new TextEncoder().encode(exact64k).length).toBe(65_536);
    clipMod.recordClip(exact64k, "editor", "T".repeat(10_000));

    await flushTimers();
    const saved = addedClips();
    expect(saved).toHaveLength(1);
    expect(saved[0].text.length).toBe(65_536);
    expect(saved[0].target?.length).toBe(300);
  });

  it("enforces 200-item queue cap and 100-item batching under adversarial burst pastes", async () => {
    // Fail writes during a 500-item burst: queue must keep only the newest 200 items.
    a.io.handlers.clipboard_add = () => {
      throw "disk full";
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 500; i++) {
      clipMod.recordClip(`echo burst-${i}`, "osc52");
    }
    await flushTimers();
    expect(warn).toHaveBeenCalled();

    // Recover writes and flush: strictly 200 newest entries sent in batches of <= 100.
    a.io.calls.length = 0;
    a.io.handlers.clipboard_add = ({ entries }) => [...(entries as ClipEntry[])].reverse();
    await clipMod.flushClipboard();

    const batches = a.io.of("clipboard_add").map((c) => (c.entries as ClipEntry[]).length);
    expect(batches).toEqual([100, 100]);
    const texts = addedClips().map((e) => e.text);
    expect(texts).toHaveLength(200);
    expect(texts[0]).toBe("echo burst-300");
    expect(texts[199]).toBe("echo burst-499");
  });

  it("TOTP clearClipboardLater clears trailing-CRLF clipboard and falls back to desktopClipboardWrite", async () => {
    // Simulate PowerShell Get-Clipboard trailing CRLF + navigator.clipboard failure -> desktop fallback clears it.
    osClipboard.text = "482913\r\n";
    writeText.mockRejectedValueOnce(new Error("document unfocused"));
    clipMod.clearClipboardLater("482913");

    await vi.advanceTimersByTimeAsync(clipMod.TOTP_CLEAR_MS);
    await settle();

    expect(a.io.of("desktop_clipboard_write")).toEqual([{ text: "" }]);
    expect(osClipboard.text).toBe("");
  });
});

describe("credentials hygiene, vault lock/reset memory wipe, and localStorage isolation", () => {
  it("wipes credentials, profiles, snippets, and clipboard on vaultLocked and resetVault", async () => {
    const sampleCreds: Credentials = {
      identities: [
        {
          id: "id-ops",
          name: "ProdOps",
          username: "ops-admin",
          auth: "password",
          hasSecret: true,
        },
      ],
      groupDefaults: {
        prod: { username: "root", identityId: "id-ops", keepaliveSecs: 30 },
      },
    };
    const sampleProfile = makeProfile({ id: "p-1", identityId: "id-ops" });
    a.io.handlers.profiles_list = () => [sampleProfile];
    a.io.handlers.credentials_list = () => sampleCreds;
    a.io.handlers.snippets_get = () => [{ id: "s-1", name: "Deploy", command: "uptime", execute: false }];
    a.io.handlers.clipboard_get = () => [
      { id: "c-1", text: "ls -la", at: Date.now(), source: "terminal", pinned: false },
    ];
    a.io.handlers.vault_reset = () => undefined;

    await a.loadProfiles();
    await a.loadSnippets();
    await clipMod.loadClipboard();
    expect(credsMod.creds.identities).toHaveLength(1);
    expect(a.app.profiles).toHaveLength(1);
    expect(a.app.snippets).toHaveLength(1);
    expect(clipMod.clips.entries).toHaveLength(1);

    // Lock must wipe every in-memory vault slice immediately.
    a.vaultLocked();
    expect(credsMod.creds.identities).toEqual([]);
    expect(credsMod.creds.groupDefaults).toEqual({});
    expect(a.app.profiles).toEqual([]);
    expect(a.app.snippets).toEqual([]);
    expect(clipMod.clips).toEqual({ entries: [], loaded: false });

    // Re-unlock, reload, then resetVault must wipe everything again and leave nothing in localStorage.
    a.app.vault = "unlocked";
    await a.loadProfiles();
    await clipMod.loadClipboard();
    await a.resetVault();
    expect(credsMod.creds.identities).toEqual([]);
    expect(credsMod.creds.groupDefaults).toEqual({});
    expect(a.app.profiles).toEqual([]);
    expect(clipMod.clips).toEqual({ entries: [], loaded: false });

    const ls = allLocalStorageText();
    for (const leaked of [SENTINEL_PASSWORD, SENTINEL_TOTP_B32, SENTINEL_TOKEN, "ops-admin", "ProdOps", "ls -la"]) {
      expect(ls).not.toContain(leaked);
    }
  });

  it("discards stale in-flight loadProfiles/loadCredentials if vault locks before IPC resolves", async () => {
    const profGate = deferred<Profile[]>();
    const credGate = deferred<Credentials>();
    a.io.handlers.profiles_list = () => profGate.promise;
    a.io.handlers.credentials_list = () => credGate.promise;

    const loadPromise = a.loadProfiles();
    await settle(10);

    a.vaultLocked();
    profGate.resolve([makeProfile({ id: "stale-p" })]);
    credGate.resolve({
      identities: [{ id: "stale-id", name: "Stale", username: "stale-user", auth: "password", hasSecret: true }],
      groupDefaults: { prod: { identityId: "stale-id" } },
    });
    expect(await loadPromise).toBe(false);

    expect(a.app.profiles).toEqual([]);
    expect(credsMod.creds.identities).toEqual([]);
    expect(credsMod.creds.groupDefaults).toEqual({});
  });

  it("resolveProfile isolates identity inheritance by protocol and rejects invalid jump hosts", () => {
    credsMod.setCredentials({
      identities: [
        { id: "id-1", name: "Ops", username: "ops", auth: "key", keyPath: "/home/u/.ssh/id_ed25519", hasSecret: true },
      ],
      groupDefaults: {
        prod: { username: "fallback-user", identityId: "id-1", jumpProfileId: "jump-ssh", keepaliveSecs: 45 },
        "prod/eu": { username: "eu-user" },
      },
    });
    const jumpSsh = makeProfile({ id: "jump-ssh", protocol: "ssh", name: "Bastion" });
    const nonSshJump = makeProfile({ id: "jump-ftp", protocol: "ftp", name: "FtpNotJump" });
    a.app.profiles = [jumpSsh, nonSshJump];

    // SSH with empty username inherits group identity from ancestor ("prod").
    const sshResolved = credsMod.resolveProfile(
      makeProfile({ id: "web-1", group: "prod/eu", username: "", protocol: "ssh" }),
    );
    expect(sshResolved.username).toBe("ops");
    expect(sshResolved.auth).toBe("key");
    expect(sshResolved.jumpProfileId).toBe("jump-ssh");
    expect(sshResolved.keepaliveSecs).toBe(45);

    // FTP with empty username stays anonymous (does NOT inherit group login!).
    const ftpResolved = credsMod.resolveProfile(
      makeProfile({ id: "ftp-1", group: "prod", username: "", protocol: "ftp" }),
    );
    expect(ftpResolved.username).toBe("");

    // Serial ignores linked identity completely.
    const serialResolved = credsMod.resolveProfile(
      makeProfile({ id: "ser-1", group: "prod", username: "", protocol: "serial", identityId: "id-1" }),
    );
    expect(serialResolved.username).toBe("");

    // Self-jump and non-SSH jump hosts are never resolved.
    credsMod.setCredentials({
      identities: [],
      groupDefaults: { bad: { jumpProfileId: "jump-ftp" }, self: { jumpProfileId: "jump-ssh" } },
    });
    expect(credsMod.resolveProfile(makeProfile({ id: "w-2", group: "bad" })).jumpProfileId).toBeNull();
    expect(credsMod.resolveProfile(makeProfile({ id: "jump-ssh", group: "self" })).jumpProfileId).toBeNull();
  });

  it("blocks PuTTY PPK and PGP private keys, flushes pending TOTP clipboard clear before lock, and caps clips.entries on write failure", async () => {
    expect(
      clipMod.looksSecret(
        "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nComment: prod\nPublic-Lines: 2\nAAAAC3Nza\nPrivate-Lines: 1\nAAAA\nPrivate-MAC: deadbeef",
      ),
    ).toBe(true);
    expect(clipMod.looksSecret("-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n-----END PGP PRIVATE KEY BLOCK-----")).toBe(true);

    // Pending TOTP code must be cleared before vault locks (while desktop clipboard IPC is still permitted)
    osClipboard.text = "482913";
    clipMod.clearClipboardLater("482913");
    await clipMod.clearPendingSecrets();
    expect(osClipboard.text).toBe("");

    // Sustained clipboard_add failure while clips.loaded === true must keep clips.entries bounded to MAX_QUEUE (200)
    a.app.vault = "unlocked";
    a.io.handlers.clipboard_get = () => [];
    a.io.handlers.clipboard_add = () => Promise.reject(new Error("disk full"));
    await clipMod.loadClipboard();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let i = 0; i < 250; i++) {
        clipMod.recordClip(`non-secret-line-${i}`, "app");
      }
      await settle();
      expect(clipMod.clips.entries.length).toBeLessThanOrEqual(200);
    } finally {
      warnSpy.mockRestore();
      clipMod.clipboardLocked();
    }
  });
});
