// Clipboard history: text copied or pasted in the app, sealed with the vault key in clipboard.xaxa (next to the app
// config). Recorded only where a call site passes a source; there is no global copy listener and no OS clipboard polling.
// Text that looks like a secret is never recorded. The file is never synced, exported or backed up.
import { api, type ClipEdit, type ClipEntry, type ClipSource } from "./api";
import { app } from "./app.svelte";
import { settings } from "./settings.svelte";
import { toastHooks } from "./toast.svelte";

export const CLIP_SOURCES: readonly ClipSource[] = ["app", "terminal", "osc52", "paste", "editor", "desktop"];
export const FLUSH_MS = 2000;
const BATCH = 100;
/** Larger text is skipped silently (same limit as the backend) */
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_TARGET = 300;
/** Unsaved entries kept while writes fail (the backend keeps only this many unpinned ones anyway) */
const MAX_QUEUE = 200;
/** How long a copied TOTP code may stay on the clipboard */
export const TOTP_CLEAR_MS = 30_000;

/** entries: newest first, read when the panel opens */
export const clips = $state({ entries: [] as ClipEntry[], loaded: false });
let queue: ClipEntry[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
/** Writes run one after another: two overlapping ones would send the same batch twice */
let flushing: Promise<void> = Promise.resolve();
let sessionGen = 0;
const encoder = new TextEncoder();

const PRIVATE_KEY = /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|^[ \t]*PuTTY-User-Key-File-\d+:)/m;
const TOKEN =
  /(?:^|[^A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[a-z]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{36}|sk-[A-Za-z0-9_-]{20,})/;
const JWT = /(?:^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/;
const OTP = /^\s*\d{6,8}\s*$/;
/**
 * A credential inside a command or config: PASSWORD=…, "api_key": "…", scheme://user:pass@host, Authorization: Bearer ….
 * The scheme is capped at 32 characters and the name at 8 more parts: unbounded, a long single word (a base64 line,
 * token_token_…) backtracked quadratically.
 */
const CREDENTIAL =
  /(?:pass(?:word|wd|phrase)?|secret|token|api_?key|access_?key)(?:_[A-Za-z0-9]+){0,8}["']?\s*[=:]\s*["']?[^\s"'$<{]{6,}|\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@]+:[^\s/@]+@/i;
const AUTH_HEADER = /\b(?:Bearer|Basic) (?=\S*\d)[A-Za-z0-9._~+/=-]{12,}/;
/** URLs, paths and SSH host key fingerprints are left alone however random their parts look */
const URL_OR_PATH = /^(?:[a-z][a-z0-9+.-]*:\/\/|[~.]?\/|[A-Za-z]:\\|\\\\|SHA256:|MD5:)/i;

const kind = (c: string): number => (/[a-z]/.test(c) ? 0 : /[A-Z]/.test(c) ? 1 : /\d/.test(c) ? 2 : 3);

/**
 * A generated password or key: one word of 12–128 characters with lower and upper case letters and a digit that is not
 * only a trailing number ("getUserById42"), a high character entropy, and character kinds changing often
 * ("Report2024Final" changes rarely). URLs and paths never count.
 */
function looksRandom(s: string): boolean {
  if (s.length < 12 || s.length > 128 || /\s/.test(s) || URL_OR_PATH.test(s)) return false;
  if (!/[a-z]/.test(s) || !/[A-Z]/.test(s) || !/\d\D/.test(s)) return false;
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / s.length) * Math.log2(n / s.length);
  let switches = 0;
  for (let i = 1; i < s.length; i++) if (kind(s[i]) !== kind(s[i - 1])) switches++;
  return bits >= 3.3 && switches / (s.length - 1) >= 0.35;
}

/** Text that is not recorded: private keys, known token formats, JWTs, one-time codes, credentials and password-like words */
export function looksSecret(text: string): boolean {
  return (
    PRIVATE_KEY.test(text) || TOKEN.test(text) || JWT.test(text) || OTP.test(text) || CREDENTIAL.test(text) || AUTH_HEADER.test(text) ||
    looksRandom(text.trim())
  );
}

/** The terminal's cursor line asks for a password, passphrase, PIN or token: a paste there is not recorded */
export const PASSWORD_PROMPT = /(password|passphrase|parola|şifre|PIN|token)[^\n]*:\s*$/i;

/** A text already in the list moves to the top with its id and pin */
function addTo(list: ClipEntry[], e: ClipEntry): ClipEntry[] {
  const old = list.find((x) => x.text === e.text);
  return [{ ...e, id: old?.id ?? e.id, pinned: old?.pinned ?? false }, ...list.filter((x) => x.text !== e.text)];
}
const withQueued = (list: ClipEntry[]): ClipEntry[] => queue.reduce(addTo, list);

function capUnpinned(list: ClipEntry[]): ClipEntry[] {
  let unpinned = 0;
  return list.filter((x) => x.pinned || ++unpinned <= MAX_QUEUE);
}

/** Records copied or pasted text; does nothing while locked, when turned off, or for empty, large or secret-looking text */
export function recordClip(text: string, source: ClipSource, target?: string): void {
  // The size first: the secret checks scan the whole text
  if (app.vault !== "unlocked" || !settings.clipboardHistory || !text.trim() || encoder.encode(text).length > MAX_TEXT_BYTES) return;
  if (looksSecret(text)) return;
  const e: ClipEntry = { id: crypto.randomUUID(), text, at: Date.now(), source, pinned: false };
  if (target) e.target = target.slice(0, MAX_TARGET);
  queue.push(e);
  // A new array, not a splice: a write in flight must not drop entries it did not send
  if (queue.length > MAX_QUEUE) queue = queue.slice(-MAX_QUEUE);
  if (clips.loaded) clips.entries = capUnpinned(addTo(clips.entries, e));
  if (timer) clearTimeout(timer);
  // A full batch is written at once, so a steady stream (OSC 52 from a remote program) cannot keep postponing it
  if (queue.length >= BATCH) void flushClipboard();
  else timer = setTimeout(() => void flushClipboard(), FLUSH_MS);
}

/**
 * A paste from the OS clipboard: recorded unless a password manager marked it concealed. Fails closed: when the
 * marker cannot be checked, nothing is recorded.
 */
export function recordPaste(text: string, target?: string): void {
  if (app.vault !== "unlocked" || !settings.clipboardHistory || !text.trim() || encoder.encode(text).length > MAX_TEXT_BYTES) return;
  if (looksSecret(text)) return;
  api.clipboardConcealed().then(
    (concealed) => {
      if (!concealed) recordClip(text, "paste", target);
    },
    () => {},
  );
}

/** Writes the queued entries now (before a lock or quit); never throws. A failed batch stays queued. */
export function flushClipboard(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  flushing = flushing.then(writeQueue);
  return flushing;
}

async function writeQueue(): Promise<void> {
  while (queue.length && app.vault === "unlocked") {
    const gen = sessionGen;
    const q = queue;
    const batch = q.slice(0, BATCH);
    let all: ClipEntry[];
    try {
      all = await api.clipboardAdd(batch);
    } catch (e) {
      console.warn("clipboard history not saved", e);
      return;
    }
    // A lock, a reset or the size cap meanwhile replaced the queue
    if (q !== queue || gen !== sessionGen || app.vault !== "unlocked") return;
    q.splice(0, batch.length);
    if (clips.loaded) clips.entries = withQueued(all);
  }
}

/** Reads the saved entries (when the panel opens); entries not written yet are shown on top */
export async function loadClipboard(): Promise<void> {
  const gen = sessionGen;
  const all = await api.clipboardGet();
  if (gen !== sessionGen || app.vault !== "unlocked") return;
  clips.entries = withQueued(all);
  clips.loaded = true;
}

/** The panel closed: the list is read again when it opens, nothing of it stays in memory */
export function unloadClipboard(): void {
  clips.loaded = false;
  clips.entries = [];
}

/** Delete, pin or clear; errors are thrown to the caller. Queued entries are written first so a clear includes them. */
export async function editClipboard(edit: ClipEdit): Promise<void> {
  const gen = sessionGen;
  await flushClipboard();
  if (gen !== sessionGen) return;
  const all = await api.clipboardEdit(edit);
  if (gen !== sessionGen || app.vault !== "unlocked") return;
  clips.entries = withQueued(all);
}

/** Undo of a delete: the entry comes back at the top, pinned as it was */
export async function restoreClip(entry: ClipEntry): Promise<void> {
  if (app.vault !== "unlocked") return;
  const gen = sessionGen;
  await flushClipboard();
  if (gen !== sessionGen) return;
  let all = await api.clipboardAdd([entry]);
  if (entry.pinned) all = await api.clipboardEdit({ pin: { id: entry.id, pinned: true } });
  if (gen === sessionGen && clips.loaded) clips.entries = withQueued(all);
}

/** Pending TOTP auto-clear timers: cleared early if the vault locks before TOTP_CLEAR_MS elapses */
const pendingSecrets = new Map<ReturnType<typeof setTimeout>, string>();

async function clearClipboardIfMatches(targets: readonly string[]): Promise<void> {
  if (!targets.length) return;
  const now = await readClipboard();
  if (now === null) return;
  const trimmed = now.replace(/\r?\n$/, "");
  if (!targets.includes(trimmed)) return;
  try {
    await navigator.clipboard.writeText("");
  } catch {
    await api.desktopClipboardWrite("").catch(() => {});
  }
}

/** Flushes pending one-time secret clears before the vault locks (while desktop clipboard IPC is still permitted) */
export async function clearPendingSecrets(): Promise<void> {
  if (!pendingSecrets.size) return;
  const targets = [...pendingSecrets.values()];
  for (const t of pendingSecrets.keys()) clearTimeout(t);
  pendingSecrets.clear();
  await clearClipboardIfMatches(targets);
}

/** Lock or vault reset: nothing stays in memory, entries not written yet are dropped */
export function clipboardLocked(): void {
  sessionGen++;
  if (timer) clearTimeout(timer);
  timer = null;
  queue = [];
  clips.entries = [];
  clips.loaded = false;
  if (pendingSecrets.size) {
    const targets = [...pendingSecrets.values()];
    for (const t of pendingSecrets.keys()) clearTimeout(t);
    pendingSecrets.clear();
    // Backend clipboard IPC is blocked once locked: fall back to the WebView clipboard API if available
    void navigator.clipboard
      ?.readText?.()
      .then((now) => {
        if (targets.includes(now.replace(/\r?\n$/, ""))) return navigator.clipboard.writeText("");
      })
      .catch(() => {});
  }
}

/** Reads the OS clipboard without a permission prompt; null when it cannot be read */
async function readClipboard(): Promise<string | null> {
  try {
    return await api.desktopClipboardRead();
  } catch {
    return null;
  }
}

/**
 * Empties the clipboard after TOTP_CLEAR_MS if it still holds exactly this text (a one-time code); something copied
 * since stays. If the clipboard cannot be read, it is left alone.
 */
export function clearClipboardLater(text: string): void {
  const handle = setTimeout(() => {
    pendingSecrets.delete(handle);
    void clearClipboardIfMatches([text]);
  }, TOTP_CLEAR_MS);
  pendingSecrets.set(handle, text);
}

toastHooks.onCopy = recordClip;
