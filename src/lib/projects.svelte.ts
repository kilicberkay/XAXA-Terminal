// Projects view: panes grouped by the git repository (or plain folder) their local shell is in
import { api, type GitHead } from "./api";
import { isLocalPane, paneShell, paneTarget, type Pane, type Tab } from "./app.svelte";

/** A repository is read at most once per window; a later request runs when the window ends */
export const HEAD_DEBOUNCE_MS = 1500;

// Results live in plain Maps; only a change of what is shown bumps the reactive counter
const roots = new Map<string, string | null>(); // folder → repository root (null: not in a repository)
const heads = new Map<string, GitHead>(); // repository root → HEAD
const lastAt = new Map<string, number>(); // root (or a folder not resolved yet) → last lookup
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const version = $state({ n: 0 });

const key = (path: string, distro: string | null): string => `${distro ?? ""}\n${path}`;

/** The WSL distro of a `wsl:<distro>` shell id; null for other shells */
export const shellDistro = (shell: string | null): string | null => (shell?.startsWith("wsl:") ? shell.slice(4) : null);

function store(k: string, distro: string | null, head: GitHead | null): void {
  let changed = roots.get(k) !== (head?.root ?? null) || !roots.has(k);
  roots.set(k, head?.root ?? null);
  if (head) {
    const rk = key(head.root, distro);
    lastAt.set(rk, Date.now());
    const old = heads.get(rk);
    if (!old || old.branch !== head.branch || old.sha !== head.sha) {
      heads.set(rk, head);
      changed = true;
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
  lastAt.set(d, Date.now());
  api.gitHead(cwd, distro).then(
    (head) => store(k, distro, head),
    // A background lookup: a folder that cannot be read groups as a plain folder
    () => store(k, distro, null),
  );
}

/**
 * The cached HEAD of the folder's repository: undefined while unknown (the first call starts the lookup),
 * null outside a repository. Reactive: a finished lookup that changes the result re-runs the reader.
 */
export function folderHead(cwd: string, distro: string | null): GitHead | null | undefined {
  void version.n;
  const k = key(cwd, distro);
  if (!roots.has(k)) {
    if (!lastAt.has(k)) lookup(cwd, distro);
    return undefined;
  }
  const root = roots.get(k);
  return root ? (heads.get(key(root, distro)) ?? null) : null;
}

/** A new prompt or folder report: HEAD is read again (branch switch) if the folder was looked up already */
export function refreshHead(cwd: string, distro: string | null): void {
  if (roots.has(key(cwd, distro))) lookup(cwd, distro);
}

/** Tests: forget every lookup */
export function resetHeads(): void {
  for (const t of timers.values()) clearTimeout(t);
  for (const m of [roots, heads, lastAt, timers]) m.clear();
}

export interface ProjectRow {
  tab: Tab;
  pane: Pane;
}

export interface Project {
  /** Stable key: the repository root or folder (collapse state is stored by it); the host or tab in Other */
  key: string;
  name: string;
  /** Parent folder, shown when another project has the same name */
  parent?: string;
  /** Checked-out branch, or the short id of a detached HEAD */
  branch?: string;
  detached?: boolean;
  /** Folder and local shell for "New tab in this folder"; Other groups have none */
  cwd?: string;
  shell?: string | null;
  rows: ProjectRow[];
}

const parts = (path: string): string[] => path.split(/[\\/]/).filter(Boolean);

/**
 * Panes grouped by their local shell's repository root (else its folder), in order of first appearance.
 * Other: remote panes by host, local panes whose folder is unknown by tab. `unknownCwd`: some local pane has not
 * reported a folder yet.
 */
export function groupProjects(tabs: Tab[]): { projects: Project[]; other: Project[]; unknownCwd: boolean } {
  const projects = new Map<string, Project>();
  const other = new Map<string, Project>();
  let unknownCwd = false;
  for (const tab of tabs)
    for (const pane of tab.panes) {
      const local = isLocalPane(tab, pane);
      if (local && pane.localCwd && !pane.remoteHost) {
        const shell = paneShell(tab, pane);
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
  const list = [...projects.values()];
  const names = new Map<string, number>();
  for (const p of list) names.set(p.name, (names.get(p.name) ?? 0) + 1);
  for (const p of list) if (names.get(p.name)! > 1) p.parent = parts(p.cwd!).at(-2);
  return { projects: list, other: [...other.values()], unknownCwd };
}
