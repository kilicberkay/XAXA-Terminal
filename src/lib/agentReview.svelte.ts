// Read-only agent change review: captures an in-memory git baseline when an agent starts working
// and computes the delta (+insertions -deletions, files changed) when it finishes (done / blocked).
import type { AgentState } from "./agentStatus";
import { api, type GitFileStat, type GitSnapshot } from "./api";
import { app, effectivePaneShell, isLocalPane, onAgentForget, onAgentTransition, onPaneMoved, type Pane } from "./app.svelte";
import { noteChanges, refreshHead, shellDistro } from "./projects.svelte";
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
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const pendingBaselines = new Map<string, Promise<void>>();
const migratedTo = new Map<string, string>();
const deltas = new Map<string, AgentReviewDelta>();
const seq = new Map<string, number>();
const version = $state({ n: 0 });

const bump = (): void => {
  version.n++;
};

const resolvePaneId = (id: string): string => {
  let cur = id;
  let hops = 0;
  while (migratedTo.has(cur) && hops++ < 16) cur = migratedTo.get(cur)!;
  return cur;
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
  const beforeFp = before.fingerprints ?? {};
  const afterFp = after.fingerprints ?? {};
  const pathSet = new Set<string>();
  const paths: string[] = [];
  const addPath = (p: string) => {
    if (!pathSet.has(p)) {
      pathSet.add(p);
      paths.push(p);
    }
  };
  // New untracked files, or existing untracked files whose content changed
  for (const u of after.untracked) {
    if (!beforeUntracked.has(u) || (beforeFp[u] && afterFp[u] && beforeFp[u] !== afterFp[u])) {
      addPath(u);
    }
  }
  // HEAD moved (including the first commit on an unborn branch): compare against baseline HEAD or empty tree
  const moved = !!after.head && before.head !== after.head;
  const current = moved && committedDiff ? committedDiff : after.files;
  const beforeMap = new Map(before.files.map((f) => [f.path, f]));
  const currentMap = new Map(current.map((f) => [f.path, f]));
  let insertions = 0;
  let deletions = 0;
  for (const cur of current) {
    const prev = beforeMap.get(cur.path);
    if (!prev) {
      addPath(cur.path);
      insertions += cur.insertions;
      deletions += cur.deletions;
    } else {
      const countsChanged = cur.insertions !== prev.insertions || cur.deletions !== prev.deletions;
      const fpChanged = !!beforeFp[cur.path] && !!afterFp[cur.path] && beforeFp[cur.path] !== afterFp[cur.path];
      if (countsChanged || fpChanged) {
        addPath(cur.path);
        // Report net increases; if a previously dirty diff shrunk (agent removed lines it/user had added), count that as deletions
        if (cur.insertions >= prev.insertions) insertions += cur.insertions - prev.insertions;
        else deletions += prev.insertions - cur.insertions;
        if (cur.deletions >= prev.deletions) deletions += cur.deletions - prev.deletions;
        else insertions += prev.deletions - cur.deletions;
      }
    }
  }
  // Detect files the agent reverted back to HEAD (present in before.files, gone from after)
  if (!moved) {
    for (const prev of before.files) {
      if (!currentMap.has(prev.path)) {
        addPath(prev.path);
        deletions += prev.insertions;
        insertions += prev.deletions;
      }
    }
  }
  return { insertions, deletions, files: paths.length, paths };
}

/**
 * Formats a line-level review note to send to an agent's terminal pane (single line, safe against control chars).
 * The diff's code is quoted so that, should it reach a shell after all, it is no command substitution or operator.
 */
export function formatAgentFeedback(file: string, line: number, code: string, note: string): string {
  const clean = (s: string) => s.replace(/[\r\n\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  const safeFile = clean(file);
  const snippet = clean(code.replaceAll("`", "'").replaceAll('"', "'").replaceAll("$(", "$ ("))
    .slice(0, 120)
    .replace(/[\s\\]+$/, "");
  const body = clean(note);
  const ref = snippet ? `${safeFile}:${line} ("${snippet}")` : `${safeFile}:${line}`;
  return body ? `Regarding ${ref}: ${body}` : `Please check ${ref}`;
}

function paneRepoContext(pane: Pane): { cwd: string; distro: string | null } | null {
  if (!pane.localCwd || pane.remoteHost) return null;
  const tab = app.tabs.find((t) => t.panes.some((p) => p.id === pane.id));
  if (!tab || !isLocalPane(tab, pane)) return null;
  const shell = effectivePaneShell(tab, pane);
  if (isPlainWsl(shell)) return null;
  return { cwd: pane.localCwd, distro: shellDistro(shell) };
}

function captureBaseline(pane: Pane): void {
  const ctx = paneRepoContext(pane);
  if (!ctx) return;
  const startId = pane.id;
  const gen = nextGen(startId);
  if (deltas.delete(startId)) bump();
  let run!: Promise<void>;
  run = (async () => {
    try {
      const snapshot = await api.gitSnapshot(ctx.cwd, ctx.distro);
      const targetId = resolvePaneId(startId);
      if (seq.get(targetId) !== gen || !snapshot) return;
      baselines.set(targetId, { cwd: snapshot.root, distro: ctx.distro, snapshot });
    } catch {
      // Non-repo or unreadable folder: skip silently
    } finally {
      const targetId = resolvePaneId(startId);
      if (pendingBaselines.get(targetId) === run) pendingBaselines.delete(targetId);
      if (pendingBaselines.get(startId) === run) pendingBaselines.delete(startId);
    }
  })();
  pendingBaselines.set(startId, run);
}

/** true: the repository's changes were read on the way and the Projects badge has them */
async function finalizeReview(pane: Pane, keepBaseline: boolean): Promise<boolean> {
  let noted = false;
  const initialGen = seq.get(pane.id);
  // Wait for any in-flight captureBaseline so a fast agent never races ahead of its baseline snapshot
  const pending = pendingBaselines.get(pane.id);
  if (pending) await pending;
  const id = resolvePaneId(pane.id);
  // If cleared or superseded by a newer captureBaseline while waiting, abort without mutating seq
  if (initialGen !== undefined && seq.get(id) !== initialGen) return noted;
  const base = baselines.get(id);
  if (!base) return noted;
  const gen = nextGen(id);
  try {
    const after = await api.gitSnapshot(base.cwd, base.distro);
    if (after?.summary) {
      noteChanges(base.distro, after.summary);
      noted = true;
    }
    const liveId = resolvePaneId(id);
    if (seq.get(liveId) !== gen || !after) return noted;
    let committedDiff: GitFileStat[] | null = null;
    if (after.head && base.snapshot.head !== after.head) {
      const diffBase = base.snapshot.head ?? EMPTY_TREE_SHA;
      committedDiff = await api.gitDiffStat(base.cwd, base.distro, diffBase).catch(() => null);
      if (seq.get(resolvePaneId(liveId)) !== gen) return noted;
    }
    const finalId = resolvePaneId(liveId);
    const diff = computeReviewDelta(base.snapshot, after, committedDiff);
    // Keep baseline across `working -> blocked -> working` approval loops so earlier edits aren't wiped!
    if (!keepBaseline) baselines.delete(finalId);
    if (diff.files > 0 || diff.insertions > 0 || diff.deletions > 0) {
      deltas.set(finalId, {
        paneId: finalId,
        root: after.root,
        distro: base.distro,
        insertions: diff.insertions,
        deletions: diff.deletions,
        files: diff.files,
        base: committedDiff ? (base.snapshot.head ?? EMPTY_TREE_SHA) : null,
        paths: diff.paths,
        capturedAt: Date.now(),
      });
      bump();
    } else if (deltas.delete(finalId)) {
      bump();
    }
  } catch {
    if (!keepBaseline) baselines.delete(resolvePaneId(id));
  }
  return noted;
}

/** Handles agent state transitions; exported for direct unit testing */
export function handleAgentStateChange(pane: Pane, prev: AgentState | null, next: AgentState | null): void {
  let review: Promise<boolean> | undefined;
  // An agent known only by its process may never report "working": its first task starts when it does
  const started = next === "idle" && !prev && pane.agent?.source === "process";
  if (started || (next === "working" && prev !== "working")) {
    // Task-scoped: resuming from an approval pause (`blocked -> working`) keeps the original task baseline
    if (prev === "blocked" && (baselines.has(pane.id) || pendingBaselines.has(pane.id))) return;
    captureBaseline(pane);
  } else if (
    (next === "done" || next === "blocked" || next === "error") &&
    (prev === "working" || baselines.has(pane.id) || pendingBaselines.has(pane.id))
  ) {
    review = finalizeReview(pane, next === "blocked");
  }
  // An agent that stops working has likely changed files: its folder is refreshed like at a prompt, unless the review
  // just read them
  if (prev !== "working") return;
  const ctx = paneRepoContext(pane);
  if (!ctx) return;
  const refresh = (): void => refreshHead(ctx.cwd, ctx.distro);
  if (review) void review.then((noted) => noted || refresh());
  else refresh();
}

/** Reactive getter for the last computed review delta of an agent pane; null if none */
export function agentReview(paneId: string): AgentReviewDelta | null {
  void version.n;
  return deltas.get(paneId) ?? null;
}

/** Clears any stored baseline and review delta for a pane (and frees its seq counter to prevent Map leaks) */
export function clearAgentReview(paneId: string): void {
  nextGen(paneId);
  baselines.delete(paneId);
  pendingBaselines.delete(paneId);
  seq.delete(paneId);
  // Drop redirects whose final destination is the closed pane. Keep an outgoing redirect from a moved
  // source pane while its destination still has an active/in-flight task so source unmount doesn't drop it.
  for (const [k, v] of [...migratedTo]) {
    const dest = resolvePaneId(v);
    if (dest === paneId || (k === paneId && !pendingBaselines.has(dest) && !seq.has(dest))) {
      migratedTo.delete(k);
    }
  }
  if (deltas.delete(paneId)) bump();
}

/** Migrates baseline, pending capture, and review delta when a pane moves to another tab within the same window */
export function migrateAgentReview(oldPaneId: string, newPaneId: string): void {
  migratedTo.set(oldPaneId, newPaneId);
  const p = pendingBaselines.get(oldPaneId);
  if (p) {
    pendingBaselines.delete(oldPaneId);
    pendingBaselines.set(newPaneId, p);
  }
  const b = baselines.get(oldPaneId);
  if (b) {
    baselines.delete(oldPaneId);
    baselines.set(newPaneId, b);
  }
  const d = deltas.get(oldPaneId);
  if (d) {
    deltas.delete(oldPaneId);
    deltas.set(newPaneId, { ...d, paneId: newPaneId });
    bump();
  }
  const s = seq.get(oldPaneId);
  if (s !== undefined) {
    seq.delete(oldPaneId);
    seq.set(newPaneId, s);
  }
}

/** Tests: reset all review state */
export function resetAgentReviews(): void {
  baselines.clear();
  pendingBaselines.clear();
  migratedTo.clear();
  deltas.clear();
  seq.clear();
  bump();
}

onAgentTransition(handleAgentStateChange);
onAgentForget(clearAgentReview);
onPaneMoved(migrateAgentReview);
