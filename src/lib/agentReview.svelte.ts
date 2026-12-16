// Read-only agent change review: captures an in-memory git baseline when an agent starts working
// and computes the delta (+insertions -deletions, files changed) when it finishes (done / blocked).
import type { AgentState } from "./agentStatus";
import { api, type GitFileStat, type GitSnapshot } from "./api";
import { app, isLocalPane, onAgentForget, onAgentTransition, paneShell, type Pane } from "./app.svelte";
import { shellDistro } from "./projects.svelte";
import { isPlainWsl } from "./shell";

export interface AgentReviewDelta {
  paneId: string;
  root: string;
  distro: string | null;
  insertions: number;
  deletions: number;
  files: number;
  /** Commit the review diffs against when the agent moved HEAD; null: HEAD */
  base: string | null;
  /** Files the agent changed, as computeReviewDelta lists them */
  paths: string[];
  capturedAt: number;
}

interface Baseline {
  cwd: string;
  distro: string | null;
  snapshot: GitSnapshot;
}

const baselines = new Map<string, Baseline>();
const deltas = new Map<string, AgentReviewDelta>();
const seq = new Map<string, number>();
const version = $state({ n: 0 });

const bump = (): void => {
  version.n++;
};

const nextGen = (paneId: string): number => {
  const n = (seq.get(paneId) ?? 0) + 1;
  seq.set(paneId, n);
  return n;
};

/** Computes the change delta between two in-memory snapshots (and optional commit diff stats when HEAD moved). */
export function computeReviewDelta(
  before: GitSnapshot,
  after: GitSnapshot,
  committedDiff?: readonly GitFileStat[] | null,
): { insertions: number; deletions: number; files: number; paths: string[] } {
  const beforeUntracked = new Set(before.untracked);
  const paths = after.untracked.filter((u) => !beforeUntracked.has(u));
  // HEAD moved (the agent committed): the numstat from baseline HEAD to working tree; else the working tree against HEAD
  const moved = !!before.head && !!after.head && before.head !== after.head;
  const current = moved && committedDiff ? committedDiff : after.files;
  const beforeMap = new Map(before.files.map((f) => [f.path, f]));
  let insertions = 0;
  let deletions = 0;
  for (const cur of current) {
    const prev = beforeMap.get(cur.path);
    if (!prev) {
      paths.push(cur.path);
      insertions += cur.insertions;
      deletions += cur.deletions;
    } else if (cur.insertions !== prev.insertions || cur.deletions !== prev.deletions) {
      paths.push(cur.path);
      insertions += Math.max(0, cur.insertions - prev.insertions);
      deletions += Math.max(0, cur.deletions - prev.deletions);
    }
  }
  return { insertions, deletions, files: paths.length, paths };
}

/** Formats a line-level review note to send to an agent's terminal pane (single line, safe against control chars). */
export function formatAgentFeedback(file: string, line: number, code: string, note: string): string {
  const clean = (s: string) => s.replace(/[\r\n\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  const safeFile = clean(file);
  const snippet = clean(code).slice(0, 120);
  const body = clean(note);
  const ref = snippet ? `${safeFile}:${line} (\`${snippet}\`)` : `${safeFile}:${line}`;
  return body ? `Regarding ${ref}: ${body}` : `Please check ${ref}`;
}

function paneRepoContext(pane: Pane): { cwd: string; distro: string | null } | null {
  if (!pane.localCwd || pane.remoteHost) return null;
  const tab = app.tabs.find((t) => t.panes.some((p) => p.id === pane.id));
  if (!tab || !isLocalPane(tab, pane)) return null;
  const shell = paneShell(tab, pane);
  if (isPlainWsl(shell)) return null;
  return { cwd: pane.localCwd, distro: shellDistro(shell) };
}

async function captureBaseline(pane: Pane): Promise<void> {
  const ctx = paneRepoContext(pane);
  if (!ctx) return;
  const gen = nextGen(pane.id);
  if (deltas.delete(pane.id)) bump();
  try {
    const snapshot = await api.gitSnapshot(ctx.cwd, ctx.distro);
    if (seq.get(pane.id) !== gen || !snapshot) return;
    baselines.set(pane.id, { cwd: snapshot.root, distro: ctx.distro, snapshot });
  } catch {
    // Non-repo or unreadable folder: skip silently
  }
}

async function finalizeReview(pane: Pane): Promise<void> {
  const base = baselines.get(pane.id);
  if (!base) return;
  const gen = nextGen(pane.id);
  try {
    const after = await api.gitSnapshot(base.cwd, base.distro);
    if (seq.get(pane.id) !== gen || !after) return;
    let committedDiff: GitFileStat[] | null = null;
    if (base.snapshot.head && after.head && base.snapshot.head !== after.head) {
      committedDiff = await api.gitDiffStat(base.cwd, base.distro, base.snapshot.head).catch(() => null);
      if (seq.get(pane.id) !== gen) return;
    }
    const diff = computeReviewDelta(base.snapshot, after, committedDiff);
    baselines.delete(pane.id);
    if (diff.files > 0 || diff.insertions > 0 || diff.deletions > 0) {
      deltas.set(pane.id, {
        paneId: pane.id,
        root: after.root,
        distro: base.distro,
        insertions: diff.insertions,
        deletions: diff.deletions,
        files: diff.files,
        base: committedDiff ? base.snapshot.head : null,
        paths: diff.paths,
        capturedAt: Date.now(),
      });
      bump();
    } else if (deltas.delete(pane.id)) {
      bump();
    }
  } catch {
    baselines.delete(pane.id);
  }
}

/** Handles agent state transitions; exported for direct unit testing */
export function handleAgentStateChange(pane: Pane, prev: AgentState | null, next: AgentState | null): void {
  if (next === "working" && prev !== "working") {
    void captureBaseline(pane);
  } else if ((next === "done" || next === "blocked") && (prev === "working" || baselines.has(pane.id))) {
    void finalizeReview(pane);
  }
}

/** Reactive getter for the last computed review delta of an agent pane; null if none */
export function agentReview(paneId: string): AgentReviewDelta | null {
  void version.n;
  return deltas.get(paneId) ?? null;
}

/** Clears any stored baseline and review delta for a pane */
export function clearAgentReview(paneId: string): void {
  nextGen(paneId);
  baselines.delete(paneId);
  if (deltas.delete(paneId)) bump();
}

/** Tests: reset all review state */
export function resetAgentReviews(): void {
  baselines.clear();
  deltas.clear();
  seq.clear();
  bump();
}

onAgentTransition(handleAgentStateChange);
onAgentForget(clearAgentReview);
