/**
 * Agent status shared by the tab bar, status bar and sidebar.
 * Primary source is OSC 7501 (Program Status Protocol, sent by Claude Code and Codex);
 * bell / OSC 9 / OSC 777 and long OSC 133 commands are lower-confidence fallbacks.
 */
export type AgentState = "blocked" | "working" | "done" | "error" | "idle";

/** Where the state came from: shown in the tooltip so low-confidence states can be told apart */
export type AgentSource = "osc7501" | "bell" | "osc9" | "osc777" | "command";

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
