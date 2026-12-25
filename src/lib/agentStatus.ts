/**
 * Agent status shared by the tab bar, status bar and sidebar.
 * Primary source is OSC 7501 (Program Status Protocol, sent by Claude Code and Codex); the result of a long OSC 133
 * command is a lower-confidence fallback.
 */
export type AgentState = "blocked" | "working" | "done" | "error" | "idle";

/** Where the state came from: shown in the tooltip so low-confidence states can be told apart */
export type AgentSource = "osc7501" | "signal" | "process" | "command";

/** Why a blocked agent waits (OSC 7501 kind) */
export type BlockedKind = "permission" | "question" | "auth";

export interface PaneAgent {
  /** Program name from OSC 7501 app= (e.g. "claude", "codex"); null if not reported */
  app: string | null;
  state: AgentState;
  kind?: BlockedKind;
  /** Untrusted text from the program, already truncated; plain text only */
  msg?: string;
  /** When the state started (ms) */
  since: number;
  source: AgentSource;
  /** The program has exited (a shell prompt came back): only its unseen done/error is still shown */
  ended?: true;
}

const AGENT_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  agy: "Antigravity",
  "gemini-cli": "Gemini CLI",
  aider: "Aider",
  opencode: "OpenCode",
  "oh-my-pi": "Oh My Pi",
  omp: "Oh My Pi",
  pi: "Pi",
  "pi-coding-agent": "Pi",
  "command-code": "Command Code",
  commandcode: "Command Code",
  "cursor-agent": "Cursor Agent",
  amp: "Amp",
  goose: "Goose",
};

/** Display name for an OSC 7501 app id (known agents get their product name); null if not reported */
export const agentName = (app: string | null): string | null => {
  if (!app) return null;
  if (Object.hasOwn(AGENT_NAMES, app)) return AGENT_NAMES[app];
  const low = app.toLowerCase();
  return Object.hasOwn(AGENT_NAMES, low) ? AGENT_NAMES[low] : app;
};

/** Roll-up priority, most urgent first */
export const STATE_PRIORITY: readonly AgentState[] = ["blocked", "error", "working", "done", "idle"];

/** The most urgent state among the given ones; null if none */
export function rollUp(states: Iterable<AgentState | null | undefined>): AgentState | null {
  let best = STATE_PRIORITY.length;
  for (const s of states) {
    const i = s ? STATE_PRIORITY.indexOf(s) : -1;
    if (i >= 0 && i < best) best = i;
  }
  return best < STATE_PRIORITY.length ? STATE_PRIORITY[best] : null;
}

type PaneLike = { agent?: PaneAgent | null };

/** A tab's rolled-up agent state; null when no pane has an agent */
export function tabAgentState(tab: { panes: readonly PaneLike[] }): AgentState | null {
  return rollUp(tab.panes.map((p) => p.agent?.state));
}

/** Number of panes per agent state across the given tabs */
export function countAgents(tabs: Iterable<{ panes: readonly PaneLike[] }>): Record<AgentState, number> {
  const n: Record<AgentState, number> = { blocked: 0, error: 0, working: 0, done: 0, idle: 0 };
  for (const t of tabs) for (const p of t.panes) if (p.agent) n[p.agent.state]++;
  return n;
}

// ---- OSC 7501 (Program Status Protocol, https://superlogical.com/rex/docs/build/program-status) ----

/** One report; id "" is the root record */
export interface StatusReport {
  id: string;
  state: AgentState | "clear";
  app: string | null;
  kind?: BlockedKind;
  msg?: string;
  title?: string;
}

/** Reply to the feature detection query (`OSC 7501 ; ?`); the default state and kind lists need no listing */
export const STATUS_QUERY_REPLY = "\x1b]7501;?\x1b\\";
/** Longest message kept for display */
export const MSG_MAX = 120;
/** Records kept per terminal (the protocol requires at least 64); the least recently updated child goes first, never the root */
const MAX_RECORDS = 64;

const STATES = new Set<string>(["idle", "working", "blocked", "done", "error", "clear"]);
const KINDS = new Set<string>(["permission", "question", "auth"]);
const VALUE = /^[A-Za-z0-9_.,+/=-]*$/;
const SEGMENT = "[A-Za-z0-9_.+-]{1,32}";
const ID = new RegExp(`^${SEGMENT}(?:/${SEGMENT}){0,7}$`);
const APP = /^[A-Za-z0-9_.+-]{1,32}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** base64 (standard or URL-safe) UTF-8 text; null when it breaks a limit, does not decode or holds a control character */
function decodeText(v: string, maxEncoded: number, maxDecoded: number): string | null {
  if (v.length > maxEncoded) return null;
  try {
    // Support RFC 4648 URL-safe base64 (`-`/`_`) and unpadded inputs alongside standard base64
    let std = v.replaceAll("-", "+").replaceAll("_", "/");
    if (std.length % 4 === 2) std += "==";
    else if (std.length % 4 === 3) std += "=";
    const bin = atob(std);
    if (bin.length > maxDecoded) return null;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    return CONTROL.test(text) ? null : text;
  } catch {
    return null;
  }
}

/** Plain single line for display: invisible formatting (bidi overrides, zero-width) removed, line/paragraph separators made spaces, clipped */
function displayText(text: string): string | undefined {
  const chars = Array.from(text.replace(/\p{Cf}/gu, "").replace(/[\p{Zl}\p{Zp}]/gu, " ").trim());
  if (!chars.length) return undefined;
  return chars.length > MSG_MAX ? `${chars.slice(0, MSG_MAX - 1).join("")}…` : chars.join("");
}

/**
 * Parses an OSC 7501 body (the part after "7501;"). "query" for feature detection; null for anything to ignore:
 * a missing or unknown state, a bad id, a broken limit or undecodable / control-character text.
 */
export function parseProgramStatus(data: string): StatusReport | "query" | null {
  if (data === "?") return "query";
  if (data.length > 4096) return null;
  const pairs = new Map<string, string>();
  for (const pair of data.split(":")) {
    const eq = pair.indexOf("=");
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (eq < 0 || !/^[a-z]+$/.test(key)) continue;
    if (!VALUE.test(value)) {
      // Never silently drop a malformed id/state: skipping id= would retarget the report to the root record ""
      if (key === "id" || key === "state") return null;
      continue;
    }
    if (key.length > 16) return null;
    pairs.set(key, value);
  }
  const state = pairs.get("state");
  if (!state || !STATES.has(state)) return null;
  const id = pairs.get("id") ?? "";
  if (id && (id.length > 128 || !ID.test(id))) return null;
  const app = pairs.get("app");
  if (app && app.length > 32) return null;
  const rawTitle = pairs.get("title");
  const decodedTitle = rawTitle ? decodeText(rawTitle, 256, 192) : "";
  if (decodedTitle === null) return null;
  const rawMsg = pairs.get("msg");
  const msg = rawMsg ? decodeText(rawMsg, 2732, 2048) : "";
  if (msg === null) return null;
  const kind = pairs.get("kind");
  const report: StatusReport = { id, state: state as StatusReport["state"], app: app && APP.test(app) ? app : null };
  if (state === "blocked" && kind && KINDS.has(kind)) report.kind = kind as BlockedKind;
  const shownTitle = displayText(decodedTitle);
  if (shownTitle) report.title = shownTitle;
  const shown = displayText(msg);
  if (shown) report.msg = shown;
  return report;
}

/**
 * A terminal's records by id; `seen`: the done/error report the user answered by typing; `since`: when that record's
 * state began; `ended`: the program exited after reporting it
 */
export type StatusRecords = Map<string, StatusReport & { seen?: StatusReport; since?: number; ended?: true }>;

/** Each report replaces its record; clear removes the record and its children (every record without an id) */
export function applyReport(records: StatusRecords, r: StatusReport, now = Date.now()): void {
  if (r.state === "clear") {
    if (!r.id) records.clear();
    for (const id of [...records.keys()]) if (id === r.id || id.startsWith(`${r.id}/`)) records.delete(id);
    return;
  }
  const prev = records.get(r.id);
  // Programs repeat their last report: the result the user already answered must not come back with a new time
  const seen = prev?.seen;
  if (seen && seen.state === r.state && seen.kind === r.kind && seen.msg === r.msg) return;
  const since = prev && prev.state === r.state && prev.since !== undefined ? prev.since : now;
  records.delete(r.id);
  records.set(r.id, { ...r, since });
  if (records.size > MAX_RECORDS) for (const id of records.keys()) if (id) return void records.delete(id);
}

/**
 * Records in one of the given states become idle (a new prompt ends work; an answered result is no longer news).
 * `seen`: the user answered them; the same report again is ignored until a different one replaces the record.
 */
export function idleRecords(records: StatusRecords, states: readonly AgentState[], seen = false, now = Date.now()): void {
  for (const [id, r] of records)
    if ((states as string[]).includes(r.state))
      records.set(id, { id, state: "idle", app: r.app, since: now, ...(seen ? { seen: r } : {}) });
}

/**
 * Ranking for picking the winning OSC 7501 record on a pane (lower wins):
 * blocked (0) > error (1) > root working (2) > root done (3) > child working (4) > child done (5) > idle (6).
 * This ensures a finished main turn (root `done`) is not hidden by a long-running background child shell
 * (e.g. a dev server left open), while child `blocked`/`error` prompts still surface immediately.
 */
function recordRank(r: StatusReport): number {
  switch (r.state) {
    case "blocked":
      return 0;
    case "error":
      return 1;
    case "working":
      return r.id ? 4 : 2;
    case "done":
      return r.id ? 5 : 3;
    case "idle":
      return 6;
    default:
      return 7;
  }
}

/** The pane-level agent: the most urgent record (the newest on a tie), its app taken from the nearest ancestor if missing */
export function recordsAgent(records: StatusRecords | undefined, now?: number): PaneAgent | null {
  let best: (StatusReport & { since?: number; ended?: true }) | undefined;
  for (const r of records?.values() ?? [])
    if (!best || recordRank(r) <= recordRank(best)) best = r;
  if (!best || best.state === "clear") return null;
  let { id, app } = best;
  while (!app && id) {
    const i = id.lastIndexOf("/");
    id = i < 0 ? "" : id.slice(0, i);
    app = records?.get(id)?.app ?? null;
  }
  const agent: PaneAgent = { app, state: best.state, since: now ?? best.since ?? Date.now(), source: "osc7501" };
  if (best.kind) agent.kind = best.kind;
  if (best.ended) agent.ended = true;
  const msg = best.msg ?? best.title;
  if (msg) agent.msg = msg;
  return agent;
}
