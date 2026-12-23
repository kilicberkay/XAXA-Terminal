// Pinned and recent local projects (persisted in localStorage) + Alt+1..9 jump & folder picker
import { untrack } from "svelte";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, type FolderTarget, type ShellInfo } from "./api";
import { app, defaultShellId, effectivePaneShell, isLocalPane, jumpToPane, onLocalOpen, openLocalIn, openTerminalIn, otherWindows, readStore, writeStore, type Tab } from "./app.svelte";
import { t } from "./i18n.svelte";
import { folderHead, groupProjects, missingFolders, paneHead, projectKey, projectTab, shellDistro } from "./projects.svelte";
import { settings } from "./settings.svelte";
import { isPlainWsl } from "./shell";
import { errorText, toast } from "./toast.svelte";

export const PINNED_PROJECTS_KEY = "xaxa.pinnedProjects";
export const RECENT_PROJECTS_KEY = "xaxa.recentProjects";
export const RECENT_PROJECTS_MAX = 12;

export interface PinnedProject {
  path: string;
  name: string;
  distro?: string | null;
  shell?: string | null;
}

export interface RecentProject extends PinnedProject {
  lastOpened: number;
}

export function projectDisplayName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

function normalizeEntry(raw: unknown): PinnedProject | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.path !== "string" || !r.path.trim()) return null;
  const path = r.path.trim();
  const name = typeof r.name === "string" && r.name.trim() ? r.name.trim() : projectDisplayName(path);
  const distro = typeof r.distro === "string" && r.distro.trim() ? r.distro.trim() : null;
  const shell = typeof r.shell === "string" && r.shell.trim() ? r.shell.trim() : distro ? `wsl:${distro}` : null;
  return { path, name, ...(distro ? { distro } : {}), ...(shell ? { shell } : {}) };
}

function loadPinned(): PinnedProject[] {
  try {
    const parsed: unknown = JSON.parse(readStore(PINNED_PROJECTS_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: PinnedProject[] = [];
    for (const item of parsed) {
      const entry = normalizeEntry(item);
      if (!entry) continue;
      const k = projectKey(entry.path, entry.distro ?? null);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(entry);
    }
    return out;
  } catch {
    return [];
  }
}

function loadRecent(): RecentProject[] {
  try {
    const parsed: unknown = JSON.parse(readStore(RECENT_PROJECTS_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: RecentProject[] = [];
    for (const item of parsed) {
      const entry = normalizeEntry(item);
      if (!entry) continue;
      const k = projectKey(entry.path, entry.distro ?? null);
      if (seen.has(k)) continue;
      seen.add(k);
      const lastOpened = typeof (item as Record<string, unknown>).lastOpened === "number" ? ((item as Record<string, unknown>).lastOpened as number) : 0;
      out.push({ ...entry, lastOpened });
    }
    // Open and pinned entries may go past the cap (capRecent); bounded against a corrupt store
    return out.slice(0, RECENT_PROJECTS_MAX * 4);
  } catch {
    return [];
  }
}

const store = $state<{ pinned: PinnedProject[]; recent: RecentProject[] }>({
  pinned: loadPinned(),
  recent: loadRecent(),
});

/**
 * Older versions recorded a folder opened in the default WSL shell twice, once without its distro: that one goes
 * (and the list is saved). The default shell is the one a tab without a shell runs: the chosen one, else the
 * backend's first; before the shell list loads, the chosen one. Runs again once the shells are loaded.
 */
export function dropDuplicateRecents(): void {
  const def = defaultShellId() ?? app.shells[0]?.id ?? (settings.defaultShell || null);
  if (!shellDistro(def)) return;
  const dup = (p: RecentProject): boolean =>
    !p.distro && store.recent.some((q) => q.distro && q.shell === def && projectKey(q.path, null) === projectKey(p.path, null));
  const kept = store.recent.filter((p) => !dup(p));
  if (kept.length === store.recent.length) return;
  store.recent = kept;
  saveRecent();
}
dropDuplicateRecents();

function savePinned(): void {
  writeStore(PINNED_PROJECTS_KEY, JSON.stringify(store.pinned));
}

function saveRecent(): void {
  writeStore(RECENT_PROJECTS_KEY, JSON.stringify(store.recent));
}

const keyOf = (path: string, distro?: string | null): string => projectKey(path, distro ?? null);

/** Ordered list of pinned projects (indices 0..8 map to Alt+1..9) */
export const pinnedProjects = (): readonly PinnedProject[] => store.pinned;

/** Most recently opened local projects (newest first, capped at RECENT_PROJECTS_MAX) */
export const recentProjects = (): readonly RecentProject[] => store.recent;

export function pinnedIndex(path: string, distro?: string | null): number {
  const k = keyOf(path, distro);
  return store.pinned.findIndex((p) => keyOf(p.path, p.distro) === k);
}

export function isPinned(path: string, distro?: string | null): boolean {
  return pinnedIndex(path, distro) >= 0;
}

export function pinProject(item: { path: string; name?: string; distro?: string | null; shell?: string | null }): void {
  const path = item.path.trim();
  if (!path) return;
  const distro = item.distro ?? shellDistro(item.shell ?? null);
  const shell = item.shell ?? (distro ? `wsl:${distro}` : null);
  const k = keyOf(path, distro);
  const idx = store.pinned.findIndex((p) => keyOf(p.path, p.distro) === k);
  const entry: PinnedProject = {
    path,
    name: item.name?.trim() || projectDisplayName(path),
    ...(distro ? { distro } : {}),
    ...(shell ? { shell } : {}),
  };
  if (idx >= 0) {
    store.pinned[idx] = entry;
  } else {
    store.pinned.push(entry);
  }
  savePinned();
}

export function unpinProject(path: string, distro?: string | null): void {
  const idx = pinnedIndex(path, distro);
  if (idx < 0) return;
  store.pinned.splice(idx, 1);
  savePinned();
}

export function togglePinProject(item: { path: string; name?: string; distro?: string | null; shell?: string | null }): boolean {
  const distro = item.distro ?? shellDistro(item.shell ?? null);
  if (isPinned(item.path, distro)) {
    unpinProject(item.path, distro);
    return false;
  }
  pinProject({ ...item, distro });
  return true;
}

/** Moves a pinned project up (-1) or down (+1) in the ordered Alt+1..9 list */
export function movePinnedProject(path: string, distro: string | null | undefined, delta: -1 | 1): boolean {
  const idx = pinnedIndex(path, distro);
  const next = idx + delta;
  if (idx < 0 || next < 0 || next >= store.pinned.length) return false;
  const [item] = store.pinned.splice(idx, 1);
  store.pinned.splice(next, 0, item);
  savePinned();
  return true;
}

/**
 * Records the open local projects as recent, each once while it stays open, until the returned function is called.
 * Waits for the git root (no subfolders), skips plain WSL (unknown distro).
 */
export function trackRecentProjects(): () => void {
  const recorded = new Set<string>();
  const record = (): void => {
    if (app.vault !== "unlocked") return;
    const open = new Set<string>();
    for (const tab of app.tabs)
      for (const pane of tab.panes) {
        if (!isLocalPane(tab, pane) || !pane.localCwd || pane.remoteHost) continue;
        const shell = effectivePaneShell(tab, pane);
        if (isPlainWsl(shell)) continue;
        const distro = shellDistro(shell);
        const head = paneHead(pane, distro);
        if (head === undefined) continue;
        const path = head?.root ?? pane.localCwd;
        const k = projectKey(path, distro);
        open.add(k);
        // Only once its shell started there: a deleted folder of a restored session is not a recent project
        if (!pane.termId || recorded.has(k)) continue;
        recorded.add(k);
        untrack(() => recordRecentProject({ path, shell, distro }));
      }
    for (const k of recorded) if (!open.has(k)) recorded.delete(k);
  };
  return $effect.root(() => {
    $effect(record);
  });
}

export function recordRecentProject(item: { path: string; name?: string; distro?: string | null; shell?: string | null }): void {
  const path = item.path.trim();
  if (!path) return;
  const distro = item.distro ?? shellDistro(item.shell ?? null);
  const shell = item.shell ?? (distro ? `wsl:${distro}` : null);
  const k = keyOf(path, distro);
  const existing = store.recent.findIndex((p) => keyOf(p.path, p.distro) === k);
  const entry: RecentProject = {
    path,
    name: item.name?.trim() || projectDisplayName(path),
    ...(distro ? { distro } : {}),
    ...(shell ? { shell } : {}),
    lastOpened: Date.now(),
  };
  if (
    existing === 0 &&
    store.recent[0].path === entry.path &&
    store.recent[0].name === entry.name &&
    (store.recent[0].shell ?? null) === (entry.shell ?? null)
  ) {
    store.recent[0].lastOpened = entry.lastOpened;
    saveRecent();
    return;
  }
  if (existing >= 0) store.recent.splice(existing, 1);
  store.recent.unshift(entry);
  capRecent();
  saveRecent();
}

/** Keys of projects open here or in a tab window: Recent does not show those */
function openProjectKeys(): Set<string> {
  return new Set([
    ...groupProjects(app.tabs).projects.map((p) => p.key),
    ...[...otherWindows.values()].flatMap((w) => (w.projects ?? []).map((p) => p.key)),
  ]);
}

/** The cap counts only entries Recent shows: open and pinned projects must not push closed ones out */
function capRecent(): void {
  if (store.recent.length <= RECENT_PROJECTS_MAX) return;
  const open = openProjectKeys();
  let shown = 0;
  store.recent = store.recent.filter((p) => open.has(keyOf(p.path, p.distro)) || isPinned(p.path, p.distro) || ++shown <= RECENT_PROJECTS_MAX);
}

export function removeRecentProject(path: string, distro?: string | null): void {
  const k = keyOf(path, distro);
  const idx = store.recent.findIndex((p) => keyOf(p.path, p.distro) === k);
  if (idx < 0) return;
  store.recent.splice(idx, 1);
  saveRecent();
}

/** Reloads in-memory state from localStorage (used by tests) */
export function resetProjectPins(): void {
  store.pinned = loadPinned();
  store.recent = loadRecent();
  dropDuplicateRecents();
}

// Another window (moved tabs) changed the lists: reload, so a write from here does not drop its entries
addEventListener("storage", (e) => {
  if (e.key === null || e.key === PINNED_PROJECTS_KEY || e.key === RECENT_PROJECTS_KEY) resetProjectPins();
});

onLocalOpen((shell, cwd) => {
  const distro = shellDistro(shell);
  // Opening it again (from the sidebar, the palette or Alt+N) tells anew whether the folder is there
  missingFolders.delete(projectKey(cwd, distro));
  if (!cwd) return;
  const head = folderHead(cwd, distro);
  if (head !== undefined) recordRecentProject({ path: head?.root ?? cwd, shell, distro });
  // Root not known yet: a subfolder of a repository must be recorded as its project, not as a folder of its own
  else
    api.gitHead(cwd, distro).then(
      (h) => recordRecentProject({ path: h?.root ?? cwd, shell, distro }),
      () => recordRecentProject({ path: cwd, shell, distro }),
    );
});

/** Picks a shell compatible with a saved project's path namespace if defaultShell switched between Windows and WSL */
export function resolveProjectShell(item: { path: string; distro?: string | null; shell?: string | null }): string | null {
  if (item.shell) return item.shell;
  if (item.distro) return `wsl:${item.distro}`;
  const def = defaultShellId();
  const isWinDrive = /^[A-Za-z]:[\\/]/.test(item.path);
  const isUnixAbs = item.path.startsWith("/");
  if (isWinDrive && shellDistro(def)) {
    const winShell = app.shells.find((s) => !shellDistro(s.id) && !isPlainWsl(s.id));
    if (winShell) return winShell.id;
  }
  if (isUnixAbs && !shellDistro(def) && typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent)) {
    const wsl = app.shells.find((s) => !!shellDistro(s.id));
    if (wsl) return wsl.id;
  }
  return null;
}

/**
 * The shell and path a folder target opens with: a WSL folder in its distro's shell (null: the distro is not
 * detected), a fixed drive's folder under /mnt when the default shell is WSL (a network or removable drive, which WSL
 * does not mount, in the first Windows shell), anything else in the default shell.
 * shortcut: assumes WSL's default automount root /mnt; read the distro's wsl.conf if a custom root gets reported.
 */
export function folderShell(target: FolderTarget, shells: readonly ShellInfo[], defaultShell: string | null): { shell: string | null; path: string } | null {
  if (target.distro) {
    const id = `wsl:${target.distro}`.toLowerCase();
    const shell = shells.find((s) => s.id.toLowerCase() === id);
    return shell ? { shell: shell.id, path: target.path } : null;
  }
  const drive = /^([A-Za-z]):(?:[\\/](.*))?$/s.exec(target.path);
  if (drive && shellDistro(defaultShell) && !target.fixedDrive) {
    const windows = shells.find((s) => !shellDistro(s.id) && !isPlainWsl(s.id));
    return { shell: windows?.id ?? null, path: target.path };
  }
  if (drive && shellDistro(defaultShell)) {
    const rest = (drive[2] ?? "").split(/[\\/]/).filter(Boolean);
    return { shell: defaultShell, path: ["/mnt", drive[1].toLowerCase(), ...rest].join("/") };
  }
  return { shell: null, path: target.path };
}

function openTerminal(shell: string | null, path: string, command?: string): void {
  if (command) openTerminalIn(undefined, shell, path, { command });
  else openLocalIn(shell, path);
}

interface OpenSaved {
  command?: string;
  /** Brings the project forward when it is open already */
  show?: boolean;
}

/**
 * Opens a local terminal in a folder picked or dropped in the OS (a WSL folder in its distro); false with a toast if it
 * can't. saved: a project's folder, which opens as it was saved unless it is in a detected distro.
 */
export async function openProjectFolder(folder: string, saved?: OpenSaved & { asSaved: () => void }): Promise<boolean> {
  let target: FolderTarget;
  try {
    target = await api.localFolderTarget(folder);
  } catch (e) {
    if (saved) saved.asSaved();
    else toast(errorText(e), "error");
    return !!saved;
  }
  const open = folderShell(target, app.shells, defaultShellId());
  if (saved && (!open || !target.distro)) {
    saved.asSaved();
    return true;
  }
  if (!open) {
    toast(t("sidebar.unknownDistro", { name: target.distro ?? "" }), "error");
    return false;
  }
  if (!saved?.show || !showOpenProject(keyOf(open.path, target.distro)))
    openTerminal(open.shell, open.path, saved?.command);
  return true;
}

/**
 * Opens a terminal in a pinned or recent project's folder. Saved with the letter of a drive that is a WSL share (before
 * picked folders were mapped, or by a Windows shell there), it opens in its distro; the saved entry stays as it is.
 */
export function openSavedProject(path: string, shell: string | null, { command, show }: OpenSaved = {}): void {
  const asSaved = () => openTerminal(shell, path, command);
  if (/^[A-Za-z]:[\\/]/.test(path) && !shellDistro(shell)) void openProjectFolder(path, { asSaved, command, show });
  else asSaved();
}

/** Opens the system folder picker dialog (with safe fallback in non-Tauri/test environments) and opens a local terminal there */
export async function pickAndOpenProjectFolder(title?: string): Promise<string | null> {
  let folder: string;
  try {
    const selected = await openDialog({ directory: true, multiple: false, title });
    folder = typeof selected === "string" ? selected.trim() : "";
  } catch {
    return null;
  }
  return folder && (await openProjectFolder(folder)) ? folder : null;
}

/** Switches to an open project's workspace, or to the tab window it is open in; false when it is not open */
function showOpenProject(key: string): boolean {
  const orderedTabs = app.order.map((id) => app.tabs.find((t) => t.id === id)).filter((t): t is Tab => !!t);
  const openProj = groupProjects(orderedTabs).projects.find((p) => p.key === key);
  if (openProj && openProj.rows.length > 0) {
    const tab = projectTab(openProj) ?? openProj.rows[0].tab;
    const rows = openProj.rows.filter((r) => r.tab === tab);
    jumpToPane(tab, (rows.find((r) => r.pane.id === tab.focusedPane) ?? rows[0]).pane, false);
    return true;
  }
  // Open only in a tab window: that window comes forward, like its row in the sidebar
  const label = openProj ? undefined : [...otherWindows].find(([, w]) => w.projects?.some((p) => p.key === key))?.[0];
  if (label) api.tabWindowFocus(label).catch((e: unknown) => toast(errorText(e), "error"));
  return !!label;
}

/**
 * Jumps to pinned project #slot (1..9). If it has open panes, switches to its project workspace;
 * otherwise opens a new local terminal in its folder. Returns true if a pinned project existed at that slot.
 */
export function jumpToPinnedProject(slot: number): boolean {
  if (slot < 1 || slot > 9) return false;
  const pin = store.pinned[slot - 1];
  if (!pin) return false;
  if (!showOpenProject(keyOf(pin.path, pin.distro))) {
    recordRecentProject(pin);
    openSavedProject(pin.path, resolveProjectShell(pin), { show: true });
  }
  return true;
}
