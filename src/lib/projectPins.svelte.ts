// Pinned and recent local projects (persisted in localStorage) + Alt+1..9 jump & folder picker
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { app, jumpToPane, onLocalOpen, openLocalIn, readStore, writeStore, type Tab } from "./app.svelte";
import { groupProjects, projectKey, projectTab, shellDistro } from "./projects.svelte";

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
      if (out.length >= RECENT_PROJECTS_MAX) break;
    }
    return out;
  } catch {
    return [];
  }
}

const store = $state<{ pinned: PinnedProject[]; recent: RecentProject[] }>({
  pinned: loadPinned(),
  recent: loadRecent(),
});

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
  if (existing === 0 && store.recent[0].path === entry.path && store.recent[0].name === entry.name) {
    store.recent[0].lastOpened = entry.lastOpened;
    saveRecent();
    return;
  }
  if (existing >= 0) store.recent.splice(existing, 1);
  store.recent.unshift(entry);
  if (store.recent.length > RECENT_PROJECTS_MAX) store.recent.length = RECENT_PROJECTS_MAX;
  saveRecent();
}

export function removeRecentProject(path: string, distro?: string | null): void {
  const k = keyOf(path, distro);
  const idx = store.recent.findIndex((p) => keyOf(p.path, p.distro) === k);
  if (idx < 0) return;
  store.recent.splice(idx, 1);
  saveRecent();
}

export function clearRecentProjects(): void {
  if (!store.recent.length) return;
  store.recent = [];
  saveRecent();
}

/** Reloads in-memory state from localStorage (used by tests) */
export function resetProjectPins(): void {
  store.pinned = loadPinned();
  store.recent = loadRecent();
}

// Another window (moved tabs) changed the lists: reload, so a write from here does not drop its entries
addEventListener("storage", (e) => {
  if (e.key === null || e.key === PINNED_PROJECTS_KEY || e.key === RECENT_PROJECTS_KEY) resetProjectPins();
});

onLocalOpen((shell, cwd) => {
  if (cwd) recordRecentProject({ path: cwd, shell, distro: shellDistro(shell) });
});

/** Opens the system folder picker dialog (with safe fallback in non-Tauri/test environments) and opens a local terminal there */
export async function pickAndOpenProjectFolder(title?: string): Promise<string | null> {
  try {
    const selected = await openDialog({ directory: true, multiple: false, title });
    const folder = typeof selected === "string" ? selected.trim() : "";
    if (!folder) return null;
    recordRecentProject({ path: folder });
    openLocalIn(null, folder);
    return folder;
  } catch {
    return null;
  }
}

/**
 * Jumps to pinned project #slot (1..9). If it has open panes, switches to its project workspace;
 * otherwise opens a new local terminal in its folder. Returns true if a pinned project existed at that slot.
 */
export function jumpToPinnedProject(slot: number): boolean {
  if (slot < 1 || slot > 9) return false;
  const pin = store.pinned[slot - 1];
  if (!pin) return false;
  const orderedTabs = app.order.map((id) => app.tabs.find((t) => t.id === id)).filter((t): t is Tab => !!t);
  const { projects } = groupProjects(orderedTabs);
  const k = keyOf(pin.path, pin.distro);
  const openProj = projects.find((p) => p.key === k);
  if (openProj && openProj.rows.length > 0) {
    const tab = projectTab(openProj) ?? openProj.rows[0].tab;
    const rows = openProj.rows.filter((r) => r.tab === tab);
    jumpToPane(tab, (rows.find((r) => r.pane.id === tab.focusedPane) ?? rows[0]).pane, false);
  } else {
    recordRecentProject(pin);
    openLocalIn(pin.shell ?? (pin.distro ? `wsl:${pin.distro}` : null), pin.path);
  }
  return true;
}
