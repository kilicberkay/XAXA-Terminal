// Projects view: panes grouped by the git repository (or plain folder) their local shell is in
import { createSubscriber, SvelteSet } from "svelte/reactivity";
import { api, PROFILE_COLORS, type GitChangeSummary, type GitHead, type ProfileColor } from "./api";
import { app, focusedPane, isLocalPane, onAgentTransition, movePaneToTab, paneShell, paneTarget, queuePaneCommand, readStore, writeStore, type Pane, type Tab } from "./app.svelte";
import { registerRootLookup } from "./projectContext";
import { settings } from "./settings.svelte";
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
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const changes = new Map<string, GitChangeSummary | null>(); // repository root → uncommitted changes (null: unknown)
const changesBusy = new Set<string>(); // roots whose changes are being read (a slow repository is not asked twice)
const changesAt = new Map<string, number>(); // root → when its changes were last asked for (dropped: read at the next lookup)
const version = $state({ n: 0 });
let seq = 0;
/** Whether the Projects view is shown; when it is shown again every folder it reads is looked up once more */
let watched = false;
let shownAt = -Infinity;
/** While the view is shown and the window focused, its folders are looked up again this often: a branch switched by another program (an agent, an editor) sends no prompt */
export const HEAD_POLL_MS = 5000;
/**
 * Uncommitted changes cost a status and a diff (wsl.exe spawns on WSL), so the poll reads them this often; a prompt,
 * an agent that stops working or the window gaining focus reads them at the next lookup
 */
export const CHANGES_POLL_MS = 20_000;
const watch = createSubscriber((update) => {
  watched = true;
  shownAt = Date.now();
  const lookAgain = (): void => {
    shownAt = Date.now();
    update();
  };
  const poll = setInterval(() => {
    if (typeof document === "undefined" || document.hasFocus()) lookAgain();
  }, HEAD_POLL_MS);
  const onFocus = (): void => {
    changesAt.clear();
    lookAgain();
  };
  addEventListener("focus", onFocus);
  return () => {
    watched = false;
    clearInterval(poll);
    removeEventListener("focus", onFocus);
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
 * Git Bash `/c/x` form.
 */
function norm(path: string, distro: string | null): string {
  if (distro !== null || !onWindows()) return path.replace(/\/+$/, "") || "/";
  const p = windowsCwd(path).replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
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

function store(k: string, distro: string | null, head: GitHead | null, n: number): void {
  let changed = roots.get(k) !== (head?.root ?? null) || !roots.has(k);
  put(roots, k, head?.root ?? null);
  if (head) {
    const rk = key(head.root, distro);
    put(lastAt, rk, Date.now());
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
        (o.worktreeOf ?? null) !== (head.worktreeOf ?? null);
    }
  }
  if (changed) version.n++;
}

function lookup(cwd: string, distro: string | null): void {
  const k = key(cwd, distro);
  const root = roots.get(k);
  const d = root ? key(root, distro) : k;
  const wait = (lastAt.get(d) ?? -Infinity) + HEAD_DEBOUNCE_MS - Date.now();
  if (wait > 0) {
    if (!timers.has(d))
      timers.set(
        d,
        setTimeout(() => {
          timers.delete(d);
          lookup(cwd, distro);
        }, wait),
      );
    return;
  }
  put(lastAt, d, Date.now());
  const n = ++seq;
  latest.set(k, n);
  const done = (head: GitHead | null): void => {
    if (latest.get(k) !== n) return;
    latest.delete(k);
    store(k, distro, head, n);
    if (head) readChanges(head.root, distro);
  };
  // A background lookup: a folder that cannot be read groups as a plain folder
  api.gitHead(cwd, distro).then(done, () => done(null));
}

/** Uncommitted changes, read with a HEAD lookup (so only while the view is shown) at most every CHANGES_POLL_MS */
function readChanges(root: string, distro: string | null): void {
  const rk = key(root, distro);
  if (changesBusy.has(rk) || Date.now() - (changesAt.get(rk) ?? -Infinity) < CHANGES_POLL_MS) return;
  changesBusy.add(rk);
  put(changesAt, rk, Date.now());
  const done = (c: GitChangeSummary | null | undefined): void => {
    changesBusy.delete(rk);
    const o = changes.get(rk);
    put(changes, rk, c ?? null);
    if (JSON.stringify(o ?? null) !== JSON.stringify(c ?? null)) version.n++;
  };
  api.gitChangeSummary(root, distro).then(done, () => done(null));
}

/** Uncommitted changes of a repository root as last read; null while unknown or unreadable. Reactive like folderHead. */
export function repoChanges(root: string, distro: string | null): GitChangeSummary | null {
  void version.n;
  return changes.get(key(root, distro)) ?? null;
}

/**
 * The cached HEAD of the folder's repository: undefined while unknown (the first call starts the lookup),
 * null outside a repository. Reactive: a finished lookup that changes the result re-runs the reader.
 */
export function folderHead(cwd: string, distro: string | null): GitHead | null | undefined {
  void version.n;
  const k = key(cwd, distro);
  const root = roots.get(k);
  // Not looked up since the view was shown (or ever): look it up; one in flight or debounced is not asked again
  const at = lastAt.get(root ? key(root, distro) : k);
  if (at === undefined || at < shownAt) lookup(cwd, distro);
  if (!roots.has(k)) return undefined;
  return root ? (heads.get(key(root, distro))?.head ?? null) : null;
}

/**
 * A new prompt or folder report: HEAD is read again (branch switch) while the view is shown and the folder known, and
 * the changes of its repository with it
 */
export function refreshHead(cwd: string, distro: string | null): void {
  const k = key(cwd, distro);
  const root = roots.get(k);
  if (root) changesAt.delete(key(root, distro));
  if (watched && roots.has(k)) lookup(cwd, distro);
}

// An agent that stops working has likely changed files: its folder is refreshed like at a prompt
onAgentTransition((pane, prev) => {
  if (prev !== "working" || !pane.localCwd) return;
  const tab = app.tabs.find((t) => t.panes.some((p) => p.id === pane.id));
  if (tab) refreshHead(pane.localCwd, shellDistro(paneShell(tab, pane)));
});

/** Tests: forget every lookup */
export function resetHeads(): void {
  for (const t of timers.values()) clearTimeout(t);
  for (const m of [roots, heads, lastAt, latest, timers, changes, changesBusy, changesAt]) m.clear();
  shownAt = -Infinity;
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
  const shell = paneShell(tab, pane);
  if (isPlainWsl(shell)) return null;
  const distro = shellDistro(shell);
  const head = folderHead(pane.localCwd, distro);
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
  for (const tab of tabs) {
    for (const pane of tab.panes) {
      if (!isLocalPane(tab, pane) || pane.remoteHost || !pane.localCwd) continue;
      const shell = paneShell(tab, pane);
      if (isPlainWsl(shell) || shellDistro(shell) !== distro) continue;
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
      const shell = local ? paneShell(tab, pane) : null;
      // A shell that never reported its folder (zsh, pwsh) stays in the folder it opened in: moving it to Other at the
      // first line would take every agent started there out of its project. It may have run cd since, so the shell
      // integration hint shows. shortcut: read the shell's own folder (/proc/<pid>/cwd, libproc) if this misleads
      if (pane.cwdState === "unsure" && local && !pane.remoteHost) unknownCwd = true;
      if (local && pane.localCwd && !pane.remoteHost && !isPlainWsl(shell)) {
        const distro = shellDistro(shell);
        const head = folderHead(pane.localCwd, distro);
        const dir = head?.root ?? pane.localCwd;
        const k = key(dir, distro);
        let p = projects.get(k);
        if (!p) {
          const branch = head?.branch ?? head?.sha;
          const named = { key: k, name: parts(dir).at(-1) ?? dir, cwd: dir, shell, rows: [] };
          projects.set(k, (p = branch ? { ...named, branch, detached: !head?.branch } : named));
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
  // Same name: as many parent folders as it takes to tell them apart
  const byName = new Map<string, Project[]>();
  for (const p of list) byName.set(p.name, [...(byName.get(p.name) ?? []), p]);
  const tail = (p: Project, n: number): string => parts(p.key).slice(-n).join("\n");
  for (const same of byName.values()) {
    if (same.length < 2) continue;
    for (const p of same) {
      const shown = parts(p.cwd!);
      let n = 2;
      while (n < shown.length && same.some((q) => q !== p && tail(q, n) === tail(p, n))) n++;
      p.parent = shown.slice(-n, -1).join(p.cwd!.includes("\\") ? "\\" : "/") || undefined;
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
  for (const g of new Set(tab.panes.map(owner))) {
    if (!g || g === keep) continue;
    let dest = projectTab(g) ?? null;
    for (const { pane } of g.rows.filter((r) => r.tab === tab)) {
      dest = (await movePaneToTab(pane, tab, dest)) ?? dest;
    }
  }
}
