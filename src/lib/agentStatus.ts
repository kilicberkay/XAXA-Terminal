/**
 * Agent status shared by the tab bar, status bar and sidebar.
 * Primary source is OSC 7501 (Program Status Protocol, sent by Claude Code and Codex); the result of a long OSC 133
 * command is a lower-confidence fallback.
 */
export type AgentState = "blocked" | "working" | "done" | "error" | "idle";

/** Where the state came from: shown in the tooltip so low-confidence states can be told apart */
export type AgentSource = "osc7501" | "command";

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
}

const AGENT_NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };

/** Display name for an OSC 7501 app id (known agents get their product name); null if not reported */
export const agentName = (app: string | null): string | null => (app ? (Object.hasOwn(AGENT_NAMES, app) ? AGENT_NAMES[app] : app) : null);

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

/** base64 UTF-8 text; null when it breaks a limit, does not decode or holds a control character (the report is dropped) */
function decodeText(v: string, maxEncoded: number, maxDecoded: number): string | null {
  if (v.length > maxEncoded) return null;
  try {
    const bin = atob(v);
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
    // A malformed pair is skipped; the rest of the report still counts
    if (eq < 0 || !/^[a-z]+$/.test(key) || !VALUE.test(value)) continue;
    if (key.length > 16) return null;
    pairs.set(key, value);
  }
  const state = pairs.get("state");
  if (!state || !STATES.has(state)) return null;
  const id = pairs.get("id") ?? "";
  if (id && (id.length > 128 || !ID.test(id))) return null;
  const app = pairs.get("app");
  if (app && app.length > 32) return null;
  const title = pairs.get("title");
  if (title && decodeText(title, 256, 192) === null) return null;
  const rawMsg = pairs.get("msg");
  const msg = rawMsg ? decodeText(rawMsg, 2732, 2048) : "";
  if (msg === null) return null;
  const kind = pairs.get("kind");
  const report: StatusReport = { id, state: state as StatusReport["state"], app: app && APP.test(app) ? app : null };
  if (state === "blocked" && kind && KINDS.has(kind)) report.kind = kind as BlockedKind;
  const shown = displayText(msg);
  if (shown) report.msg = shown;
  return report;
}

/** A terminal's records by id; `seen`: the done/error report the user answered by typing (see applyReport) */
export type StatusRecords = Map<string, StatusReport & { seen?: StatusReport }>;

/** Each report replaces its record; clear removes the record and its children (every record without an id) */
export function applyReport(records: StatusRecords, r: StatusReport): void {
  if (r.state === "clear") {
    if (!r.id) records.clear();
    for (const id of [...records.keys()]) if (id === r.id || id.startsWith(`${r.id}/`)) records.delete(id);
    return;
  }
  // Programs repeat their last report: the result the user already answered must not come back with a new time
  const seen = records.get(r.id)?.seen;
  if (seen && seen.state === r.state && seen.kind === r.kind && seen.msg === r.msg) return;
  records.delete(r.id);
  records.set(r.id, r);
  if (records.size > MAX_RECORDS) for (const id of records.keys()) if (id) return void records.delete(id);
}

/**
 * Records in one of the given states become idle (a new prompt ends work; an answered result is no longer news).
 * `seen`: the user answered them; the same report again is ignored until a different one replaces the record.
 */
export function idleRecords(records: StatusRecords, states: readonly AgentState[], seen = false): void {
  for (const [id, r] of records)
    if ((states as string[]).includes(r.state)) records.set(id, { id, state: "idle", app: r.app, ...(seen ? { seen: r } : {}) });
}

/** The pane-level agent: the most urgent record (the newest on a tie), its app taken from the nearest ancestor if missing */
export function recordsAgent(records: StatusRecords | undefined, now = Date.now()): PaneAgent | null {
  let best: StatusReport | undefined;
  for (const r of records?.values() ?? [])
    if (!best || STATE_PRIORITY.indexOf(r.state as AgentState) <= STATE_PRIORITY.indexOf(best.state as AgentState)) best = r;
  if (!best || best.state === "clear") return null;
  let { id, app } = best;
  while (!app && id) {
    const i = id.lastIndexOf("/");
    id = i < 0 ? "" : id.slice(0, i);
    app = records?.get(id)?.app ?? null;
  }
  const agent: PaneAgent = { app, state: best.state, since: now, source: "osc7501" };
  if (best.kind) agent.kind = best.kind;
  if (best.msg) agent.msg = best.msg;
  return agent;
}
