import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { SvelteMap } from "svelte/reactivity";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { agentName, type AgentState } from "./agentStatus";
import { app, effectivePaneShell, focusedPane, isLocalPane, setTabBell, type Pane, type Tab } from "./app.svelte";
import { t as tr } from "./i18n.svelte";
import { resolveProjectName } from "./projectContext";
import { settings } from "./settings.svelte";

const lastBellAt = new Map<string, number>();
const BELL_COOLDOWN_MS = 5_000;
const lastCmdAt = new Map<string, number>();
const CMD_COOLDOWN_MS = 5_000;
const lastKeywordAt = new Map<string, number>();
let lastKeywordAny = 0;
const KEYWORD_TAB_COOLDOWN_MS = 30_000;
const KEYWORD_COOLDOWN_MS = 5_000;

let bellCtx: AudioContext | null = null;
let lastPlayedAt = 0;

/** The audible bell, for a terminal bell and for notifications */
export function playBell(): void {
  const now = Date.now();
  if (typeof AudioContext === "undefined" || now - lastPlayedAt < 120) return;
  lastPlayedAt = now;
  try {
    if (!bellCtx || bellCtx.state === "closed") bellCtx = new AudioContext();
    // Not only "suspended": WebKit also has "interrupted"
    if (bellCtx.state !== "running") void bellCtx.resume().catch(() => {});
    const osc = bellCtx.createOscillator();
    const gain = bellCtx.createGain();
    const at = bellCtx.currentTime;
    osc.frequency.value = 880;
    // Loud and long enough to be heard at half volume, fading out without a click
    gain.gain.setValueAtTime(0.3, at);
    gain.gain.exponentialRampToValueAtTime(0.001, at + 0.35);
    osc.connect(gain);
    gain.connect(bellCtx.destination);
    osc.start(at);
    osc.stop(at + 0.35);
  } catch {
    // no audio device
  }
}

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
 * With the audible bell on it also sounds; `silent`: the bell it is about has already rung.
 */
async function sendIfBackground(title: string, body: string, silent = false): Promise<void> {
  if (app.vault !== "unlocked") return;
  if (inForeground()) return;
  if (!(await ensurePermission())) return;
  try {
    sendNotification({ title, body });
    if (!silent && settings.bellStyle === "sound") playBell();
  } catch {
    // skip silently in tests or unsupported environments
  }
}

interface Note {
  title: string;
  body: string;
  /** Whether the note still applies when the burst goes out; dropped if not */
  live?: () => boolean;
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
    const notes = burst.notes.filter((n) => n.live?.() ?? true);
    if (!notes.length) return;
    const out = notes.length === 1 ? notes[0] : { title: many(notes.length), body: notes.map((n) => n.title).join(", ") };
    void sendIfBackground(out.title, out.body, kind === "bell");
  }, Math.min(BURST_MS, burst.start + BURST_MAX_MS - now));
}

/** Notifications of the pane (or whole tab) are off (Projects view menu) */
const paneMuted = (tabId: string, paneId?: string): boolean => {
  const tab = app.tabs.find((t) => t.id === tabId);
  if (!tab) return false;
  if (tab.muted) return true;
  if (paneId) return !!tab.panes.find((p) => p.id === paneId)?.muted;
  return tab.panes.length > 0 && tab.panes.every((p) => p.muted);
};

export function notifyBell(tabId: string, title: string, body: string, paneId?: string): void {
  if (!settings.notifyBell || paneMuted(tabId, paneId)) return;
  const now = Date.now();
  const dedupeKey = paneId ?? tabId;
  if (agentNotified(dedupeKey, now)) return;
  const prev = lastBellAt.get(dedupeKey) ?? 0;
  if (now - prev < BELL_COOLDOWN_MS) return;
  // Don't let records of closed tabs/panes pile up: expired ones are dropped
  for (const [id, at] of lastBellAt) if (now - at >= BELL_COOLDOWN_MS) lastBellAt.delete(id);
  lastBellAt.set(dedupeKey, now);
  sendBurst("bell", { title, body }, (count) => tr("terminal.bellMany", { count }));
}

const BELL_BURST = 5;
const BELL_WINDOW_MS = 2_000;
const BELL_QUIET_MS = 10_000;
const bellRings = new Map<string, { at: number[]; mutedUntil: number }>();

/**
 * Whether a bell may sound / flash. Like Xshell: more than 5 bells within 2 s (`cat` of a binary) mute the tab until it
 * has been quiet for 10 s; every bell while muted restarts that wait.
 */
export function bellAudible(tabId: string): boolean {
  const now = Date.now();
  for (const [id, r] of bellRings) if (now >= r.mutedUntil && now - (r.at.at(-1) ?? 0) >= BELL_WINDOW_MS) bellRings.delete(id);
  let r = bellRings.get(tabId);
  if (!r) bellRings.set(tabId, (r = { at: [], mutedUntil: 0 }));
  if (now < r.mutedUntil) {
    r.mutedUntil = now + BELL_QUIET_MS;
    return false;
  }
  r.at = r.at.filter((at) => now - at < BELL_WINDOW_MS);
  r.at.push(now);
  if (r.at.length <= BELL_BURST) return true;
  r.at = [];
  r.mutedUntil = now + BELL_QUIET_MS;
  return false;
}

/** Flashes the taskbar button when a bell rings while the window is in the background */
export function flashOnBell(tabId: string, paneId?: string): void {
  if (!settings.bellFlash || app.vault !== "unlocked" || inForeground() || paneMuted(tabId, paneId)) return;
  try {
    void getCurrentWindow().requestUserAttention(UserAttentionType.Informational).catch(() => {});
  } catch {
    // no Tauri window (tests, browser preview)
  }
}

// ---- Per-tab watches (tab menu): session only, never saved ----

export type WatchKind = "activity" | "silence" | "command";
interface Watch {
  activity: boolean;
  silence: boolean;
  command: boolean;
  /** Time of the last output while a silence timer is needed */
  lastOut: number;
  /** One timer per armed tab: output only moves lastOut, the timer re-checks it when it fires */
  timer?: ReturnType<typeof setTimeout>;
}
export const SILENCE_MS = 30_000;
const watches = new Map<string, Watch>();
/** Tabs whose shell sent OSC 133 marks: "command finished" waits for the D mark there instead of silence */
const integrated = new Set<string>();

export const watching = (tabId: string, kind: WatchKind): boolean => !!watches.get(tabId)?.[kind];

/** A tab closed or moved to another window: its watches, timer, OSC 133 mark and bell mute go with it */
export function forgetTab(tabId: string): void {
  clearTimeout(watches.get(tabId)?.timer);
  watches.delete(tabId);
  integrated.delete(tabId);
  bellRings.delete(tabId);
}

function dropIfIdle(tabId: string, w: Watch): void {
  if (w.activity || w.silence || w.command) return;
  clearTimeout(w.timer);
  watches.delete(tabId);
}

export function toggleWatch(tabId: string, kind: WatchKind): void {
  let w = watches.get(tabId);
  if (!w) watches.set(tabId, (w = { activity: false, silence: false, command: false, lastOut: 0 }));
  w[kind] = !w[kind];
  dropIfIdle(tabId, w);
}

function alertTab(tab: Tab, body: string): void {
  if (app.activeId !== tab.id) setTabBell(tab, true);
  const p = tab.panes ? (focusedPane(tab) ?? tab.panes[0]) : undefined;
  const title =
    (p ? resolveProjectName(isLocalPane(tab, p), p.localCwd, p.remoteHost, effectivePaneShell(tab, p)) : null) ?? tab.title;
  sendBurst("watch", { title, body }, (count) => tr("terminal.watchMany", { count }));
}

/** Called for every output chunk: O(1) and no timer work unless the tab is armed */
export function watchOutput(tab: Tab): void {
  const w = watches.get(tab.id);
  if (!w) return;
  // Activity is one-shot and only counts while the user isn't looking at the tab
  if (w.activity && !(document.hasFocus() && app.activeId === tab.id)) {
    w.activity = false;
    alertTab(tab, tr("tabs.activity"));
  }
  if (w.silence || (w.command && !integrated.has(tab.id))) {
    w.lastOut = Date.now();
    w.timer ??= setTimeout(() => silenceCheck(tab.id), SILENCE_MS);
  }
  dropIfIdle(tab.id, w);
}

function silenceCheck(tabId: string): void {
  const w = watches.get(tabId);
  if (!w) return;
  w.timer = undefined;
  const tab = app.tabs.find((x) => x.id === tabId);
  if (!tab) return void watches.delete(tabId);
  const left = w.lastOut + SILENCE_MS - Date.now();
  if (left > 0) {
    w.timer = setTimeout(() => silenceCheck(tabId), left);
    return;
  }
  // Shells without OSC 133: a command counts as finished once its output stops
  const command = w.command && !integrated.has(tabId);
  if (!w.silence && !command) return;
  if (command) w.command = false;
  alertTab(tab, tr("terminal.silenceBody", { seconds: SILENCE_MS / 1000 }));
  dropIfIdle(tabId, w);
}

/** OSC 133 mark; true if it ended a watched command (that notification replaces the long-command one) */
export function watchCommandMark(tab: Tab, marker: string, exitCode: number | null): boolean {
  integrated.add(tab.id);
  const w = watches.get(tab.id);
  if (marker !== "D" || !w?.command) return false;
  w.command = false;
  alertTab(tab, exitCode ? tr("terminal.commandFailed", { code: exitCode }) : tr("terminal.commandDone"));
  dropIfIdle(tab.id, w);
  return true;
}

export function notifyTransfer(title: string, body: string): void {
  if (!settings.notifyTransfer) return;
  void sendIfBackground(title, body);
}

export function notifyDisconnect(title: string, body: string): void {
  if (!settings.notifyDisconnect) return;
  sendBurst("disconnect", { title, body }, (count) => tr("session.connectionsLost", { count }));
}

export function notifyCommandDone(tabId: string, title: string, exitCode: number | null, body: string, paneId?: string): void {
  if (!settings.notifyBell || paneMuted(tabId, paneId)) return;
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
export function notifyOsc(tabId: string, tabTitle: string, title: string, body: string, paneId?: string): void {
  if (!settings.notifyOsc || inForeground() || paneMuted(tabId, paneId)) return;
  const now = Date.now();
  const dedupeKey = paneId ?? tabId;
  if (now - (lastOscAt.get(dedupeKey) ?? 0) < OSC_COOLDOWN_MS || agentNotified(dedupeKey, now)) return;
  for (const [id, at] of lastOscAt) if (now - at >= OSC_COOLDOWN_MS) lastOscAt.delete(id);
  lastOscAt.set(dedupeKey, now);
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  void sendIfBackground(clip(title ? `${tabTitle}: ${title}` : tabTitle, 120), clip(body, 300));
}

/** Keyword rule matched new output: at most once per 30 s per tab and once per 5 s overall, so a flood of matches can't spam */
export function notifyKeyword(tabId: string, title: string, body: string, paneId?: string): void {
  // Nothing is sent in the foreground: don't start a cooldown that would swallow the next background match
  if (inForeground() || paneMuted(tabId, paneId)) return;
  const now = Date.now();
  if (now - lastKeywordAny < KEYWORD_COOLDOWN_MS || now - (lastKeywordAt.get(tabId) ?? 0) < KEYWORD_TAB_COOLDOWN_MS) return;
  for (const [id, at] of lastKeywordAt) if (now - at >= KEYWORD_TAB_COOLDOWN_MS) lastKeywordAt.delete(id);
  lastKeywordAt.set(tabId, now);
  lastKeywordAny = now;
  void sendIfBackground(title, body);
}

const lastAgentAt = new Map<string, number>();
const AGENT_COOLDOWN_MS = 5_000;
/** An agent that reports its status usually rings the bell or sends OSC 9/777 for the same wait: one notification is enough */
const AGENT_DEDUPE_MS = 5_000;
const agentTabAt = new Map<string, number>();
const agentNotified = (tabId: string, now: number): boolean => now - (agentTabAt.get(tabId) ?? -Infinity) < AGENT_DEDUPE_MS;

/** An agent notification as listed in the status bar: names only, like the notification itself */
export interface AgentNotice {
  tabId: string;
  paneId: string;
  app: string;
  tab: string;
  state: AgentState;
  at: number;
}
export const NOTICES_MAX = 50;
/** This window's recent agent notifications, oldest first; in memory only (gone with the window, never saved) */
export const agentNotices = new SvelteMap<number, AgentNotice>();
let noticeSeq = 0;

/** Updates paneId references in agentNotices when a pane moves to another tab */
export function migrateAgentNotices(oldId: string, newId: string): void {
  for (const [k, n] of agentNotices) {
    if (n.paneId === oldId) agentNotices.set(k, { ...n, paneId: newId });
  }
}

/** What each notified state says, alone and in a burst; working and idle never notify */
const AGENT_TEXT: Partial<Record<AgentState, [one: string, many: string]>> = {
  blocked: ["terminal.agentWaiting", "terminal.agentWaitingMany"],
  done: ["terminal.agentDone", "terminal.agentDoneMany"],
  error: ["terminal.agentError", "terminal.agentErrorMany"],
};

/**
 * An agent (OSC 7501) changed state: waiting for you, finished or stopped with an error notify, each behind its own
 * setting. Only the program and tab names are shown, never the agent's message: it could hold command text or code
 * and would show on a lock screen. Nothing in the foreground, where the pane or its tab is in view.
 */
export function notifyAgent(tab: Tab, pane: Pane, kind: AgentState): void {
  const text = AGENT_TEXT[kind];
  if (!text || app.vault !== "unlocked") return;
  const now = Date.now();
  const name = agentName(pane.agent?.app ?? null) ?? tr("terminal.agentUnknown");
  const context = resolveProjectName(isLocalPane(tab, pane), pane.localCwd, pane.remoteHost, effectivePaneShell(tab, pane)) ?? tab.title;
  // Always record into the in-memory notification history, even when OS notification is suppressed (focused, muted, or disabled)
  agentNotices.set(++noticeSeq, { tabId: tab.id, paneId: pane.id, app: name, tab: context, state: kind, at: now });
  if (agentNotices.size > NOTICES_MAX) agentNotices.delete(agentNotices.keys().next().value!);
  const enabled = kind === "blocked" ? settings.notifyAgent : settings.notifyAgentDone;
  if (!enabled || pane.muted || tab.muted || inForeground()) return;
  if (now - (lastAgentAt.get(pane.id) ?? -Infinity) < AGENT_COOLDOWN_MS) return;
  // Deduplicate by pane.id (and tab.id when a single-pane/tab-level bell/OSC fired) so split-tab Pane 1 bell never suppresses Pane 2's blocked notice
  const recent = (m: Map<string, number>) =>
    now - (m.get(pane.id) ?? -Infinity) < AGENT_DEDUPE_MS || now - (m.get(tab.id) ?? -Infinity) < AGENT_DEDUPE_MS;
  if (recent(lastBellAt) || recent(lastOscAt)) return;
  for (const m of [lastAgentAt, agentTabAt]) for (const [id, at] of m) if (now - at >= AGENT_COOLDOWN_MS) m.delete(id);
  lastAgentAt.set(pane.id, now);
  agentTabAt.set(pane.id, now);
  if (tab.panes.length <= 1) agentTabAt.set(tab.id, now);
  // A pane closed or answered within the burst wait is no longer news (search all tabs in case the pane moved)
  const live = () => app.tabs.flatMap((t) => t.panes).find((p) => p.id === pane.id)?.agent?.state === kind;
  sendBurst(`agent:${kind}`, { title: context, body: tr(text[0], { app: name, tab: context }), live }, (count) =>
    tr(text[1], { count }),
  );
  try {
    void getCurrentWindow().requestUserAttention(UserAttentionType.Informational).catch(() => {});
  } catch {
    // no Tauri window (tests, browser preview)
  }
}

/** A command waits for approval in the AI Bridge dialog: the profile name only, the command could show on a lock screen */
export function notifyBrokerApproval(profile: string): void {
  if (settings.notifyAgent) void sendIfBackground(tr("broker.approvalTitle"), profile);
}
