import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { app } from "./app.svelte";
import { t as tr } from "./i18n.svelte";
import { settings } from "./settings.svelte";

const lastBellAt = new Map<string, number>();
const BELL_COOLDOWN_MS = 5_000;
const lastCmdAt = new Map<string, number>();
const CMD_COOLDOWN_MS = 5_000;
const lastKeywordAt = new Map<string, number>();
let lastKeywordAny = 0;
const KEYWORD_TAB_COOLDOWN_MS = 30_000;
const KEYWORD_COOLDOWN_MS = 5_000;

/** Permission is requested once; a denial is not cached: if granted later in OS settings, isPermissionGranted sees it */
let requested = false;
/** Concurrent notifications share one permission check (so permission prompts don't stack) */
let checking: Promise<boolean> | null = null;

function ensurePermission(): Promise<boolean> {
  if (checking) return checking;
  const p = (async () => {
    try {
      if (await isPermissionGranted()) return true;
      if (requested) return false;
      requested = true;
      return (await requestPermission()) === "granted";
    } catch {
      return false;
    }
  })();
  checking = p;
  void p.finally(() => {
    if (checking === p) checking = null;
  });
  return p;
}

const inForeground = () =>
  typeof document !== "undefined" && document.hasFocus() && document.visibilityState === "visible";

/**
 * Sends a local OS notification while the window is unfocused or hidden. Bodies are metadata, except keyword
 * matches: the matched text of a rule the user chose to be notified about (clipped).
 */
async function sendIfBackground(title: string, body: string): Promise<void> {
  if (app.vault !== "unlocked") return;
  if (inForeground()) return;
  if (!(await ensurePermission())) return;
  try {
    sendNotification({ title, body });
  } catch {
    // skip silently in tests or unsupported environments
  }
}

interface Note {
  title: string;
  body: string;
}
const BURST_MS = 3_000;
const BURST_MAX_MS = 15_000;
const bursts = new Map<string, { notes: Note[]; start: number; timer?: ReturnType<typeof setTimeout> }>();

/**
 * Notifications of one kind less than 3 s apart (a network drop, a command broadcast to every tab) go out as one when
 * the burst ends, 15 s after its start at the latest; a lone one keeps its own title and body.
 */
function sendBurst(kind: string, note: Note, many: (count: number) => string): void {
  const now = Date.now();
  let b = bursts.get(kind);
  if (!b) bursts.set(kind, (b = { notes: [], start: now }));
  const burst = b;
  burst.notes.push(note);
  clearTimeout(burst.timer);
  burst.timer = setTimeout(() => {
    bursts.delete(kind);
    const { notes } = burst;
    const out = notes.length === 1 ? notes[0] : { title: many(notes.length), body: notes.map((n) => n.title).join(", ") };
    void sendIfBackground(out.title, out.body);
  }, Math.min(BURST_MS, burst.start + BURST_MAX_MS - now));
}

export function notifyBell(tabId: string, title: string, body: string): void {
  if (!settings.notifyBell) return;
  const now = Date.now();
  const prev = lastBellAt.get(tabId) ?? 0;
  if (now - prev < BELL_COOLDOWN_MS) return;
  // Don't let records of closed tabs pile up: expired ones are dropped
  for (const [id, at] of lastBellAt) if (now - at >= BELL_COOLDOWN_MS) lastBellAt.delete(id);
  lastBellAt.set(tabId, now);
  sendBurst("bell", { title, body }, (count) => tr("terminal.bellMany", { count }));
}

export function notifyTransfer(title: string, body: string): void {
  if (!settings.notifyTransfer) return;
  void sendIfBackground(title, body);
}

export function notifyDisconnect(title: string, body: string): void {
  if (!settings.notifyDisconnect) return;
  sendBurst("disconnect", { title, body }, (count) => tr("session.connectionsLost", { count }));
}

export function notifyCommandDone(tabId: string, title: string, exitCode: number | null, body: string): void {
  const enabled = (settings as { notifyCommandDone?: boolean }).notifyCommandDone ?? settings.notifyBell;
  if (!enabled) return;
  const now = Date.now();
  const prev = lastCmdAt.get(tabId) ?? 0;
  if (now - prev < CMD_COOLDOWN_MS) return;
  for (const [id, at] of lastCmdAt) if (now - at >= CMD_COOLDOWN_MS) lastCmdAt.delete(id);
  lastCmdAt.set(tabId, now);
  const msg = exitCode !== null && exitCode !== 0 && !body.includes(String(exitCode)) ? `${body} (${exitCode})` : body;
  sendBurst("command", { title, body: msg }, (count) => tr("terminal.commandDoneMany", { count }));
}

const lastOscAt = new Map<string, number>();
const OSC_COOLDOWN_MS = 5_000;

/**
 * A program asked for a notification (OSC 9 / OSC 777). The text comes from the remote side, so the title always
 * names the tab it came from and a tab can send at most one every 5 s.
 */
export function notifyOsc(tabId: string, tabTitle: string, title: string, body: string): void {
  if (!settings.notifyOsc || inForeground()) return;
  const now = Date.now();
  if (now - (lastOscAt.get(tabId) ?? 0) < OSC_COOLDOWN_MS) return;
  for (const [id, at] of lastOscAt) if (now - at >= OSC_COOLDOWN_MS) lastOscAt.delete(id);
  lastOscAt.set(tabId, now);
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  void sendIfBackground(clip(title ? `${tabTitle}: ${title}` : tabTitle, 120), clip(body, 300));
}

/** Keyword rule matched new output: at most once per 30 s per tab and once per 5 s overall, so a flood of matches can't spam */
export function notifyKeyword(tabId: string, title: string, body: string): void {
  // Nothing is sent in the foreground: don't start a cooldown that would swallow the next background match
  if (inForeground()) return;
  const now = Date.now();
  if (now - lastKeywordAny < KEYWORD_COOLDOWN_MS || now - (lastKeywordAt.get(tabId) ?? 0) < KEYWORD_TAB_COOLDOWN_MS) return;
  for (const [id, at] of lastKeywordAt) if (now - at >= KEYWORD_TAB_COOLDOWN_MS) lastKeywordAt.delete(id);
  lastKeywordAt.set(tabId, now);
  lastKeywordAny = now;
  void sendIfBackground(title, body);
}
