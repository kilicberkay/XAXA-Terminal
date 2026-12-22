// Projects view: panes grouped by the git repository (or plain folder) their local shell is in
import { isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { createSubscriber, SvelteSet } from "svelte/reactivity";
import { api, PROFILE_COLORS, type GitChangeSummary, type GitHead, type ProfileColor } from "./api";
import { app, effectivePaneShell, focusedPane, isLocalPane, movePaneToTab, paneShell, paneTarget, queuePaneCommand, readStore, writeStore, type Pane, type Tab } from "./app.svelte";
import { registerRootLookup } from "./projectContext";
import { isMac, settings } from "./settings.svelte";
import { isPlainWsl, windowsCwd } from "./shell";
import { errorText, toast } from "./toast.svelte";

/** A repository is read at most once per window; a later request runs when the window ends */
export const HEAD_DEBOUNCE_MS = 1500;
/** Folders and repositories remembered; the one written longest ago is dropped first */
export const CACHE_MAX = 200;

// Results live in plain Maps; only a change of what is shown bumps the reactive counter
const roots = new Map<string, string | null>(); // folder → repository root (null: not in a repository)
const heads = new Map<string, { head: GitHead; n: number }>(); // repository root → HEAD and the lookup that read it
const lastAt = new Map<string, number>(); // root (or a folder not resolved yet) → last lookup
const latest = new Map<string, number>(); // folder → its newest lookup in flight (older answers are dropped)
const again = new Set<string>(); // folders to look up once more when the lookup in flight ends
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const changes = new Map<string, GitChangeSummary | null>(); // repository root → uncommitted changes (null: unknown)
const changesBusy = new Map<string, { root: string; distro: string | null }>(); // roots whose changes are being read (a slow repository is not asked twice)
const changesPending = new Map<string, { root: string; distro: string | null }>(); // re-run queued while busy
const changesAt = new Map<string, number>(); // root → when its changes were last asked for (dropped: read at the next lookup)
const changesEvery = new Map<string, number>(); // root → wait between two polled reads
const version = $state({ n: 0 });
let seq = 0;
/** Whether the Projects view is shown; when it is shown again every folder it reads is looked up once more */
let watched = false;
let shownAt = -Infinity;
let lastWatchedReposKey = "";
/** While the view is shown and the window focused, its folders are looked up again this often: a branch switched by another program (an agent, an editor) sends no prompt */
export const HEAD_POLL_MS = 5000;
/**
 * Uncommitted changes and ahead/behind cost git processes (wsl.exe spawns on WSL), so the poll reads them this often; a
 * prompt, an agent that stops working or the window gaining focus reads them at the next lookup
 */
export const CHANGES_POLL_MS = 20_000;
/** A repository whose changes take long to read is polled less often: reading takes at most 1/10 of the time */
const CHANGES_REST = 10;
const watch = createSubscriber((update) => {
  watched = true;
  shownAt = Date.now();
  const lookAgain = (): void => {
    if (app.vault === "locked") return;
    shownAt = Date.now();
    update();
  };
  const poll = setInterval(() => {
    if (app.vault === "locked") return;
    if (typeof document === "undefined" || document.hasFocus()) lookAgain();
  }, HEAD_POLL_MS);
  const onFocus = (): void => {
    if (app.vault === "locked") return;
    changesAt.clear();
    for (const [rk, info] of changesBusy) changesPending.set(rk, info);
    lookAgain();
  };
  addEventListener("focus", onFocus);
  // Real-time backend metadata watcher (.git/HEAD, .git/index, refs) — updates even when unfocused
  let unlisten: UnlistenFn | null = null;
  let disposed = false;
  if (isTauri()) {
    try {
      void listen<{ root: string; distro: string | null }>("git-changed", ({ payload }) => {
        if (disposed || app.vault === "locked" || !payload?.root) return;
        // Every window gets the event: only one showing the repository reads it again
        if (!heads.has(key(payload.root, payload.distro ?? null))) return;
        forceRefreshRepo(payload.root, payload.distro ?? null);
      }).then((u) => (disposed ? void Promise.resolve(u()).catch(() => {}) : (unlisten = u)), () => {});
    } catch {
      // Non-Tauri test environment
    }
  }
  return () => {
    disposed = true;
    watched = false;
    clearInterval(poll);
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    removeEventListener("focus", onFocus);
    try {
      void Promise.resolve(unlisten?.()).catch(() => {});
    } catch {
      // Ignore unlisten errors in mocked environments
    }
    if (lastWatchedReposKey) {
      lastWatchedReposKey = "";
      if (isTauri()) api.gitWatchRepos?.([]).catch(() => {});
    }
  };
});

/** Map.set that keeps at most CACHE_MAX entries; shortcut: recency is by write, not read; key by read if views grow past it */
function put<V>(m: Map<string, V>, k: string, v: V): void {
  m.delete(k);
  m.set(k, v);
  if (m.size > CACHE_MAX) m.delete(m.keys().next().value!);
}

const onWindows = (): boolean => typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

/**
 * One spelling per folder: no trailing separator; a Windows path (not WSL) also without case, `/` vs `\` or the
 * Git Bash `/c/x` form; a macOS path without case (its default file system ignores it).
 */
function norm(path: string, distro: string | null): string {
  if (distro !== null || !onWindows()) {
    const p = path.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
    // shortcut: assumes the default case-insensitive APFS; a case-sensitive volume would merge two folders, rare enough
    return distro === null && isMac() ? p.toLowerCase() : p;
  }
  const p = windowsCwd(path).replaceAll("/", "\\").replace(/\\{2,}/g, "\\").replace(/\\+$/, "").toLowerCase();
  return /^[a-z]:$/.test(p) ? `${p}\\` : p;
}

export const projectKey = (path: string, distro: string | null): string => `${distro ?? ""}\n${norm(path, distro)}`;
const key = projectKey;

/** The WSL distro of a `wsl:<distro>` shell id; null for other shells */
export const shellDistro = (shell: string | null): string | null => (shell?.startsWith("wsl:") ? shell.slice(4) : null);

/** Folders (project keys) a shell could not open this session: the Projects view offers to unpin them or drop them from recent */
export const missingFolders = new SvelteSet<string>();
/** The pane's folder could not be opened in `shell` (gone, or not valid for that shell) */
export const forgetLocalCwd = (pane: Pane, shell: string | null): void => {
  if (pane.localCwd) missingFolders.add(key(pane.localCwd, shellDistro(shell)));
  pane.localCwd = null;
};

/** Whether the poll reads the changes (and ahead/behind) of this repository now */
const changesDue = (rk: string): boolean =>
  Date.now() - (changesAt.get(rk) ?? -Infinity) >= (changesEvery.get(rk) ?? CHANGES_POLL_MS);

function store(k: string, distro: string | null, head: GitHead | null, n: number): void {
  const prevRoot = roots.get(k);
  let changed = prevRoot !== (head?.root ?? null) || !roots.has(k);
  put(roots, k, head?.root ?? null);
  if (!head && prevRoot) {
    // `.git` was removed or worktree deleted: clear stale head/changes so sibling panes don't keep showing old branch
    const prk = key(prevRoot, distro);
    if (heads.delete(prk)) changed = true;
    if (changes.delete(prk)) changed = true;
    changesAt.delete(prk);
  }
  if (head) {
    const rk = key(head.root, distro);
    const kAt = lastAt.get(k);
    if (kAt !== undefined && kAt > (lastAt.get(rk) ?? -Infinity)) put(lastAt, rk, kAt);
    const old = heads.get(rk);
    if (!old || old.n < n) {
      const o = old?.head;
      put(heads, rk, { head, n });
      changed ||=
        !o ||
        o.branch !== head.branch ||
        o.sha !== head.sha ||
        o.ahead !== head.ahead ||
        o.behind !== head.behind ||
        (o.worktreeOf ?? null) !== (head.worktreeOf ?? null) ||
        (o.state ?? null) !== (head.state ?? null);
    }
  }
  if (changed) version.n++;
}

/** Optimistically finds a known ancestor repo root in cache (prevents subdir flicker & Recent Projects pollution) */
function findAncestorHead(cwd: string, distro: string | null): GitHead | undefined {
  let best: GitHead | undefined;
  let bestLen = -1;
  const dNorm = (distro ?? "").toLowerCase();
  for (const [rk, entry] of heads) {
    const nl = rk.indexOf("\n");
    if (rk.slice(0, nl).toLowerCase() !== dNorm) continue;
    if (isPathInside(cwd, entry.head.root, distro) && entry.head.root.length > bestLen) {
      best = entry.head;
      bestLen = entry.head.root.length;
    }
  }
  return best;
}

/** queue: something may have changed since the lookup in flight began, so one more follows it (a poll does not need that) */
function lookup(cwd: string, distro: string | null, force = false, queue = force): void {
  if (app.vault === "locked") return;
  const k = key(cwd, distro);
  const root = roots.get(k);
  const d = root ? key(root, distro) : k;
  const wait = force ? 0 : (lastAt.get(d) ?? -Infinity) + HEAD_DEBOUNCE_MS - Date.now();
  if (wait > 0) {
    if (!timers.has(d))
      timers.set(
        d,
        setTimeout(() => {
          timers.delete(d);
          lookup(cwd, distro, false, true);
        }, wait),
      );
    return;
  }
  const pendingTimer = timers.get(d);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    timers.delete(d);
  }
  // One at a time: on a network folder that stopped answering each would hold a backend thread for good
  if (latest.has(k)) {
    if (queue) again.add(k);
    return;
  }
  put(lastAt, d, Date.now());
  const n = ++seq;
  latest.set(k, n);
  const old = root ? heads.get(d)?.head : undefined;
  const counted = force || !old || changesDue(d);
  const ended = (): void => {
    latest.delete(k);
    if (again.delete(k)) lookup(cwd, distro, true);
  };
  const done = (head: GitHead | null): void => {
    if (latest.get(k) !== n) return;
    if (head && !counted) {
      // Ahead/behind of the same branch stay until they are counted again; another branch needs its own
      if (head.root === old.root && head.branch === old.branch) Object.assign(head, { ahead: old.ahead, behind: old.behind });
      else {
        changesAt.delete(key(head.root, distro));
        again.add(k);
      }
    }
    store(k, distro, head, n);
    if (head) readChanges(head.root, distro);
    ended();
  };
  // Only treat as "not a repo" when the vault isn't locked; vault-locked rejections preserve cached git roots
  api.gitHead(cwd, distro, counted).then(done, (e: unknown) => {
    if (app.vault === "locked" || String(e).includes("err.vault.locked")) {
      if (latest.get(k) === n) ended();
      return;
    }
    done(null);
  });
}

/** Uncommitted changes, read with a HEAD lookup when they are due (see changesDue); queues a re-run if invalidated while busy */
function readChanges(root: string, distro: string | null, force = false): void {
  if (app.vault === "locked") return;
  const rk = key(root, distro);
  if (changesBusy.has(rk)) {
    if (force || !changesAt.has(rk)) changesPending.set(rk, { root, distro });
    return;
  }
  if (!force && !changesDue(rk)) return;
  changesBusy.set(rk, { root, distro });
  const started = Date.now();
  put(changesAt, rk, started);
  const finish = (c: GitChangeSummary | null | undefined, isError: boolean): void => {
    changesBusy.delete(rk);
    put(changesEvery, rk, Math.max(CHANGES_POLL_MS, (Date.now() - started) * CHANGES_REST));
    const pending = changesPending.get(rk);
    if (pending) {
      changesPending.delete(rk);
      // Re-run immediately before accepting stale data if invalidated mid-flight
      changesAt.delete(rk);
      readChanges(pending.root, pending.distro, true);
      if (isError) return;
    }
    if (isError) return; // Keep last known good badge/summary on transient timeout/error
    storeChanges(rk, c ?? null);
  };
  api.gitChangeSummary(root, distro, true).then(
    (c) => finish(c, false),
    () => finish(undefined, true),
  );
}

function storeChanges(rk: string, c: GitChangeSummary | null): void {
  const o = changes.get(rk);
  put(changes, rk, c);
  if (JSON.stringify(o ?? null) !== JSON.stringify(c)) version.n++;
}

/** Changes another reader (an agent review's snapshot) has just read: the badge does not read them again */
export function noteChanges(distro: string | null, c: GitChangeSummary): void {
  const rk = key(c.root, distro);
  // A read in flight began earlier: it is repeated instead of overwriting this with older numbers
  if (changesBusy.has(rk)) changesPending.set(rk, { root: c.root, distro });
  put(changesAt, rk, Date.now());
  storeChanges(rk, c);
}

/** Forces an immediate HEAD + change-summary refresh for a repository (after user Git actions or backend watcher event) */
export function forceRefreshRepo(root: string, distro: string | null): void {
  if (app.vault === "locked") return;
  const rk = key(root, distro);
  changesAt.delete(rk);
  lookup(root, distro, true);
  readChanges(root, distro, true);
}

/** Removes all cached git metadata for a deleted repository / worktree */
export function forgetRepoCache(root: string, distro: string | null): void {
  const rk = key(root, distro);
  heads.delete(rk);
  changes.delete(rk);
  changesAt.delete(rk);
  changesEvery.delete(rk);
  changesPending.delete(rk);
  lastAt.delete(rk);
  for (const [k, r] of [...roots]) {
    if (r && key(r, distro) === rk) roots.delete(k);
  }
  version.n++;
}

/** Uncommitted changes of a repository root as last read; null while unknown or unreadable. Reactive like folderHead. */
export function repoChanges(root: string, distro: string | null): GitChangeSummary | null {
  void version.n;
  return changes.get(key(root, distro)) ?? null;
}

/**
 * The cached HEAD of the folder's repository: undefined while unknown (the first call starts the lookup),
 * null outside a repository. Reactive: a finished lookup that changes the result re-runs the reader.
 * cachedOnly: never starts a lookup.
 */
export function folderHead(cwd: string, distro: string | null, cachedOnly = false): GitHead | null | undefined {
  void version.n;
  const k = key(cwd, distro);
  const root = roots.get(k);
  const rk = root ? key(root, distro) : k;
  const evicted = !!root && !heads.has(rk);
  // Not looked up since the view was shown (or ever), or evicted by CACHE_MAX: look it up
  const at = lastAt.get(rk);
  if (!cachedOnly && (evicted || at === undefined || at < shownAt)) lookup(cwd, distro);
  if (!roots.has(k) || evicted) return findAncestorHead(cwd, distro);
  return root ? (heads.get(rk)?.head ?? null) : null;
}

/** An exited WSL terminal: reading its folder would start a distro the user shut down */
export const wslAsleep = (pane: Pane, distro: string | null): boolean => distro !== null && !!pane.exited;
/** folderHead of a pane's folder */
export const paneHead = (pane: Pane, distro: string | null): GitHead | null | undefined =>
  folderHead(pane.localCwd!, distro, wslAsleep(pane, distro));

/**
 * A new prompt or folder report: HEAD is read again (branch switch) and the changes of its repository with it.
 * Only while the Projects view is shown; hidden, the next showing looks every folder up again.
 */
export function refreshHead(cwd: string, distro: string | null): void {
  if (app.vault === "locked") return;
  const k = key(cwd, distro);
  const root = roots.get(k) ?? findAncestorHead(cwd, distro)?.root ?? null;
  if (root) changesAt.delete(key(root, distro));
  if (watched && (roots.has(k) || root)) lookup(cwd, distro, false, true);
}

/** Tests: forget every lookup */
export function resetHeads(): void {
  for (const t of timers.values()) clearTimeout(t);
  for (const m of [roots, heads, lastAt, latest, again, timers, changes, changesBusy, changesPending, changesAt, changesEvery]) m.clear();
  shownAt = -Infinity;
  lastWatchedReposKey = "";
}

registerRootLookup((cwd, distro) => folderHead(cwd, distro)?.root ?? null);

// ---- Project identity & persisted project colors ----

const PROJECT_COLORS_KEY = "xaxa.projectColors";
const VALID_COLORS = new Set<string>(PROFILE_COLORS);

function loadProjectColors(): Record<string, ProfileColor> {
  try {
    const raw: unknown = JSON.parse(readStore(PROJECT_COLORS_KEY) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, ProfileColor> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "string" && VALID_COLORS.has(v)) out[k] = v as ProfileColor;
    }
    return out;
  } catch {
    return {};
  }
}

let projectColors = $state<Record<string, ProfileColor>>(loadProjectColors());

/** Persisted accent color assigned to a project key; undefined if default */
export function projectColor(projectKey: string | null | undefined): ProfileColor | undefined {
  return projectKey ? projectColors[projectKey] : undefined;
}

/** Assign or clear (null) a subtle accent color for a project, persisted in localStorage */
export function setProjectColor(projectKey: string, color: ProfileColor | null): void {
  if (!projectKey || projectKey.startsWith("tab:")) return;
  if (color) projectColors[projectKey] = color;
  else delete projectColors[projectKey];
  const entries = Object.entries(projectColors).slice(-CACHE_MAX);
  writeStore(PROJECT_COLORS_KEY, entries.length ? JSON.stringify(Object.fromEntries(entries)) : null);
}

/** Tests: reload project colors from storage */
export function resetProjectColors(): void {
  projectColors = loadProjectColors();
}

// Another window (moved tabs) changed the colors: reload, so a write from here does not drop its entries
addEventListener("storage", (e) => {
  if (e.key === null || e.key === PROJECT_COLORS_KEY) resetProjectColors();
});

/**
 * Project identity (stable key, display name, root folder) for a local pane, using its cached git root
 * or localCwd. Reactive to git root resolution. Returns null for remote panes or panes without a folder.
 */
export function paneProject(tab: Tab, pane: Pane | undefined): { key: string; name: string; cwd: string } | null {
  if (!pane || !isLocalPane(tab, pane) || !pane.localCwd || pane.remoteHost) return null;
  const shell = effectivePaneShell(tab, pane);
  if (isPlainWsl(shell)) return null;
  const distro = shellDistro(shell);
  const head = paneHead(pane, distro);
  const dir = head?.root ?? pane.localCwd;
  return { key: key(dir, distro), name: parts(dir).at(-1) ?? dir, cwd: dir };
}

/** Display context name for a pane: its project name when it belongs to a project, otherwise the tab title */
export function paneContextName(tab: Tab, pane: Pane | undefined): string {
  return paneProject(tab, pane)?.name ?? tab.title;
}

/** Display title for a tab: respects manual rename and programTabTitle, otherwise uses its project name when in a project */
export function tabDisplayTitle(tab: Tab): string {
  if (tab.renamed) return tab.title;
  const pane = focusedPane(tab) ?? tab.panes[0];
  if (settings.programTabTitle && pane?.termTitle) return tab.title;
  return paneProject(tab, pane)?.name ?? tab.title;
}

/** Accent color of the tab's active project (if any) */
export function tabProjectColor(tab: Tab): ProfileColor | undefined {
  return projectColor(paneProject(tab, focusedPane(tab) ?? tab.panes[0])?.key);
}

let hostName = "";
let hostLoad: Promise<void> | null = null;
/** Loads this machine's name once (again while unknown: empty or failed); see `localHost` */
export const loadLocalHost = (): Promise<void> =>
  (hostLoad ??= api.localHostname().then(
    (n) => {
      hostName = n || "";
      if (!hostName) hostLoad = null;
    },
    () => void (hostLoad = null),
  ));
/** This machine's name once `loadLocalHost` finished, else "" */
export const localHost = (): string => hostName;
/** Seeds the local hostname synchronously (e.g. from MovedTab payload before loadLocalHost() resolves) */
export const setLocalHost = (name: string): void => {
  if (name && !hostName) hostName = name;
};
/** The OSC 7 host a WSL pane's shell is known by (Pane.cwdHost); null when a new shell opens */
export const setCwdHost = (pane: Pane, host: string | null): void => {
  if ((pane.cwdHost ?? null) !== host) pane.cwdHost = host;
};

/** "Resume Claude Code": continues the last conversation in the pane's folder once the shell is ready */
export function resumeClaude(pane: Pane): void {
  if (!pane.termId && !pane.resumeAgent) return;
  pane.resumeAgent = null;
  queuePaneCommand(pane, "claude --continue", (e) => toast(errorText(e), "error"));
}

/** True when `cwd` is equal to or nested inside `root` within the same path namespace */
function isPathInside(cwd: string, root: string, distro: string | null): boolean {
  const nRoot = norm(root, distro);
  const nCwd = norm(cwd, distro);
  if (nCwd === nRoot) return true;
  const sep = distro === null && onWindows() ? "\\" : "/";
  const prefix = nRoot.endsWith(sep) ? nRoot : `${nRoot}${sep}`;
  return nCwd.startsWith(prefix);
}

/** Open local panes whose `localCwd` is inside the given worktree root */
export function worktreePanes(root: string, distro: string | null, tabs: Tab[]): ProjectRow[] {
  const out: ProjectRow[] = [];
  const dNorm = (distro ?? "").toLowerCase();
  for (const tab of tabs) {
    for (const pane of tab.panes) {
      if (!isLocalPane(tab, pane) || pane.remoteHost || !pane.localCwd) continue;
      const shell = effectivePaneShell(tab, pane);
      if (isPlainWsl(shell) || (shellDistro(shell) ?? "").toLowerCase() !== dNorm) continue;
      if (isPathInside(pane.localCwd, root, distro)) out.push({ tab, pane });
    }
  }
  return out;
}

/** See Pane.cwdState */
export const setCwdState = (pane: Pane, state: "reported" | "unsure" | null): void => {
  if ((pane.cwdState ?? null) !== state) pane.cwdState = state;
};

export interface ProjectRow {
  tab: Tab;
  pane: Pane;
}

export interface Project {
  /** Stable key: the repository root or folder (collapse state is stored by it); the host or tab in Other */
  key: string;
  name: string;
  /** Parent folder(s), as many as it takes to tell it from another project with the same name */
  parent?: string;
  /** Checked-out branch, or the short id of a detached HEAD */
  branch?: string;
  detached?: boolean;
  /** In-progress git operation ("merging", "rebasing", "cherry-picking", "reverting") */
  gitState?: "merging" | "rebasing" | "cherry-picking" | "reverting";
  /** Folder and local shell for "New tab in this folder"; Other groups have none */
  cwd?: string;
  shell?: string | null;
  /** Parent main repository's Project.key when this project is a linked worktree of another open project */
  worktreeOf?: string;
  rows: ProjectRow[];
}

const parts = (path: string): string[] => path.split(/[\\/]/).filter(Boolean);

/**
 * Panes grouped by their local shell's repository root (else its folder), in order of first appearance.
 * Other: remote panes by host, local panes whose folder is unknown by tab. `unknownCwd`: some local pane has not
 * reported a folder yet. Read reactively, it marks the Projects view as shown (HEAD is refreshed only then).
 */
export function groupProjects(tabs: Tab[]): { projects: Project[]; other: Project[]; unknownCwd: boolean } {
  watch();
  const projects = new Map<string, Project>();
  const other = new Map<string, Project>();
  let unknownCwd = false;
  for (const tab of tabs)
    for (const pane of tab.panes) {
      const local = isLocalPane(tab, pane);
      const shell = local ? effectivePaneShell(tab, pane) : null;
      // A shell that never reported its folder (zsh, pwsh) stays in the folder it opened in: moving it to Other at the
      // first line would take every agent started there out of its project. It may have run cd since, so the shell
      // integration hint shows.
      if (pane.cwdState === "unsure" && local && !pane.remoteHost) unknownCwd = true;
      if (local && pane.localCwd && !pane.remoteHost && !isPlainWsl(shell)) {
        const distro = shellDistro(shell);
        const head = paneHead(pane, distro);
        const dir = head?.root ?? pane.localCwd;
        const k = key(dir, distro);
        let p = projects.get(k);
        if (!p) {
          const branch = head?.branch ?? head?.sha;
          const named = { key: k, name: parts(dir).at(-1) ?? dir, cwd: dir, shell: paneShell(tab, pane) ?? shell, rows: [] };
          projects.set(
            k,
            (p = {
              ...named,
              ...(branch ? { branch, detached: !head?.branch } : {}),
              ...(head?.state ? { gitState: head.state } : {}),
            }),
          );
        }
        p.rows.push({ tab, pane });
      } else {
        if (local && !pane.remoteHost) unknownCwd = true;
        const host = pane.remoteHost ?? (local ? null : paneTarget(tab, pane));
        const k = host ? `host:${host}` : `tab:${tab.id}`;
        let p = other.get(k);
        if (!p) other.set(k, (p = { key: k, name: host ?? tab.title, rows: [] }));
        p.rows.push({ tab, pane });
      }
    }
  // Keep backend .git metadata watcher synced with open repositories (zero-subprocess instant updates)
  if (watched && app.vault !== "locked" && isTauri()) {
    const watchList: { root: string; distro: string | null }[] = [];
    for (const p of projects.values()) {
      if (!p.cwd) continue;
      const d = shellDistro(p.shell ?? null);
      if (p.rows.every((r) => wslAsleep(r.pane, d))) continue;
      if (heads.has(key(p.cwd, d))) watchList.push({ root: p.cwd, distro: d });
    }
    const wk = watchList.map((w) => `${w.distro ?? ""}\n${w.root}`).sort().join("\0");
    if (wk !== lastWatchedReposKey) {
      lastWatchedReposKey = wk;
      api.gitWatchRepos?.(watchList).catch(() => {});
    }
  }
  // Detect linked worktrees whose parent main repository is also open, and nest them directly under their parent
  const childrenByParent = new Map<string, Project[]>();
  for (const p of projects.values()) {
    if (!p.cwd) continue;
    const distro = shellDistro(p.shell ?? null);
    const parentRoot = heads.get(key(p.cwd, distro))?.head.worktreeOf;
    if (!parentRoot) continue;
    const parentKey = key(parentRoot, distro);
    if (parentKey !== p.key && projects.has(parentKey)) {
      p.worktreeOf = parentKey;
      const kids = childrenByParent.get(parentKey);
      if (kids) kids.push(p);
      else childrenByParent.set(parentKey, [p]);
    }
  }
  const list: Project[] = [];
  for (const p of projects.values()) {
    if (p.worktreeOf) continue;
    list.push(p);
    const kids = childrenByParent.get(p.key);
    if (kids) list.push(...kids);
  }
  // Same name: as many parent folders (and WSL distro if different) as it takes to tell them apart
  const byName = new Map<string, Project[]>();
  for (const p of list) byName.set(p.name, [...(byName.get(p.name) ?? []), p]);
  const keyPath = (k: string): string => k.slice(k.indexOf("\n") + 1);
  const tail = (p: Project, n: number): string => parts(keyPath(p.key)).slice(-n).join("\n");
  for (const same of byName.values()) {
    if (same.length < 2) continue;
    const distros = new Set(same.map((p) => shellDistro(p.shell ?? null) ?? ""));
    for (const p of same) {
      const shown = parts(p.cwd!);
      let n = 2;
      while (n < shown.length && same.some((q) => q !== p && tail(q, n) === tail(p, n))) n++;
      const parentPath = shown.slice(-n, -1).join(p.cwd!.includes("\\") ? "\\" : "/");
      const d = shellDistro(p.shell ?? null);
      if (distros.size > 1 && d) p.parent = parentPath ? `${d} · ${parentPath}` : d;
      else p.parent = parentPath || undefined;
    }
  }
  return { projects: list, other: [...other.values()], unknownCwd };
}

/** The project's own tab: a local tab whose panes all belong to it, the first row's tab first */
export function projectTab(g: Project): Tab | undefined {
  const mine = new Set(g.rows.map((r) => r.pane));
  return [...new Set(g.rows.map((r) => r.tab))].find((tab) => tab.kind === "local" && tab.panes.every((p) => mine.has(p)));
}

/** The project's tabs that also hold panes of other projects (panes in Other do not count) */
export function mixedTabs(g: Project, projects: Project[]): Tab[] {
  const others = new Set(projects.filter((q) => q.key !== g.key).flatMap((q) => q.rows.map((r) => r.pane)));
  return [...new Set(g.rows.map((r) => r.tab))].filter((tab) => tab.panes.some((p) => others.has(p)));
}

/**
 * Gives every project in the tab but the one of its first pane its own tab: its panes move (shells keep running) into
 * the project's own tab, else into a new one. Panes in Other stay.
 */
export async function separateTab(tab: Tab, projects: Project[]): Promise<void> {
  const owner = (p: Pane): Project | undefined => projects.find((g) => g.rows.some((r) => r.pane === p));
  const keep = tab.panes.map(owner).find((g) => g);
  const destByProject = new Map<string, Tab>();
  for (const g of new Set(tab.panes.map(owner))) {
    if (!g || g === keep) continue;
    let dest: Tab | null = destByProject.get(g.key) ?? projectTab(g) ?? null;
    for (const { pane } of g.rows.filter((r) => r.tab === tab)) {
      dest = (await movePaneToTab(pane, tab, dest)) ?? dest;
      if (dest) destByProject.set(g.key, dest);
    }
  }
}
