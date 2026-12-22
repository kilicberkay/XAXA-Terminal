// Local activity history: events are queued, then appended to the encrypted history.xaxa (vault key) in batches.
// Never recorded: terminal input, values typed into snippet {{variables}}, passwords or other secrets.
import { api, profileInput, type FileVersionMeta, type Profile, type ProfileInput, type Snippet } from "./api";
import { app, loadProfiles, reopenTab, saveSnippets, type ClosedTab } from "./app.svelte";
import { creds, identityOf, resolveProfile } from "./credentials.svelte";
import { t } from "./i18n.svelte";
import { applySettings, settings, settingsSource, type Settings } from "./settings.svelte";
import { toastHooks } from "./toast.svelte";
import { dropKeptVersions, serial } from "./versions.svelte";

export type HistoryType =
  | "conn.open"
  | "conn.close"
  | "conn.lost"
  | "profile.create"
  | "profile.edit"
  | "profile.delete"
  | "group.rename"
  | "group.move"
  | "group.remove"
  | "snippet.create"
  | "snippet.edit"
  | "snippet.delete"
  | "snippet.run"
  | "transfer.done"
  | "transfer.fail"
  | "file.edit"
  | "settings.change"
  | "settings.import"
  | "vault.import"
  | "vault.export"
  | "hosts.import"
  | "tab.close"
  | "vault.lock"
  | "history.restore"
  | "alert";

export type Restore =
  | { kind: "profile"; id: string }
  | { kind: "profileEdit"; before: ProfileInput }
  | { kind: "snippet"; snippet: Snippet }
  | { kind: "snippetEdit"; before: Snippet }
  | { kind: "settings"; before: Partial<Settings> }
  | { kind: "tab"; snapshot: ClosedTab }
  /**
   * before: the fields leaving the group copied into the profile, with their old values.
   * defaults: a rename that took the group's defaults along (from, to: the old and the new path)
   */
  | { kind: "groups"; moves: { id: string; group: string | null; before?: Partial<ProfileInput> }[]; defaults?: { from: string; to: string } }
  | { kind: "fileVersion"; versionId: string };

export interface HistoryEvent {
  id: string;
  /** Unix time in milliseconds */
  at: number;
  type: HistoryType;
  label: string;
  target?: string;
  /** For counted events (hosts imported, sessions moved) */
  count?: number;
  /** history.restore: the restored event's id */
  ref?: string;
  restore?: Restore;
  /** file.edit: the file was over the version size limit, so no version was kept */
  tooLarge?: boolean;
}

type Extra = Pick<HistoryEvent, "target" | "count" | "ref" | "restore" | "tooLarge">;

export const FLUSH_MS = 2000;
const BATCH = 100;
const MAX_LABEL = 300;
/** Keeps an event under the backend's 16 KiB (UTF-8 bytes) limit: a bigger restore payload is dropped */
const MAX_EVENT_BYTES = 15000;
/** Settings that change too often to be worth a history entry */
export const QUIET_SETTINGS = ["sidePanelWidth", "fontSize", "checklist"] as const;

/**
 * events: oldest first; loaded once the panel has read the file. trash: ids of deleted profiles still restorable.
 * versions: the kept file versions by id (line stats, and whether a fileVersion restore is still possible).
 */
export const history = $state({
  events: [] as HistoryEvent[],
  loaded: false,
  trash: [] as string[],
  versions: {} as Record<string, FileVersionMeta>,
});
let queue: HistoryEvent[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
/** Flushes run one after another: two overlapping ones would send the same batch twice */
let flushing: Promise<void> = Promise.resolve();
/** Id of the open vault (VaultStatus.id); null while locked or unknown */
let vaultId: string | null = null;
let sessionGen = 0;
/** Events not written when another window or the backend locked the vault; written after unlocking the same vault */
let kept: { vault: string; events: HistoryEvent[] } | null = null;

const encoder = new TextEncoder();

export function record(type: HistoryType, label: string, extra: Extra = {}): void {
  if (app.vault !== "unlocked") return;
  const e: HistoryEvent = { id: crypto.randomUUID(), at: Date.now(), type, label: label.slice(0, MAX_LABEL), ...extra };
  if (e.target) e.target = e.target.slice(0, MAX_LABEL);
  if (encoder.encode(JSON.stringify(e)).length > MAX_EVENT_BYTES) delete e.restore;
  queue.push(e);
  if (history.loaded) history.events.push(e);
  // Just moved to the trash (the panel's list was read before)
  if (e.restore?.kind === "profile" && !history.trash.includes(e.restore.id)) history.trash.push(e.restore.id);
  // A running timer is kept: a steady stream of events cannot keep postponing the write
  timer ??= setTimeout(() => void flushHistory(), FLUSH_MS);
}

/** Writes the queued events now (before a lock or quit); never throws. A failed batch stays queued for the next flush. */
export function flushHistory(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  flushing = flushing.then(writeQueue);
  return flushing;
}

async function writeQueue(): Promise<void> {
  while (queue.length && app.vault === "unlocked") {
    const q = queue;
    const batch = q.slice(0, BATCH);
    try {
      await api.historyAppend(batch);
    } catch (e) {
      console.warn("history not saved", e);
      return;
    }
    // Events recorded meanwhile are behind the batch
    if (q === queue) q.splice(0, batch.length);
    else {
      // A lock meanwhile set the batch aside for the next unlock (kept, or back in the queue): it is written already
      const sent = new Set(batch);
      queue = queue.filter((e) => !sent.has(e));
      if (kept) kept.events = kept.events.filter((e) => !sent.has(e));
    }
  }
}

/** The vault locked (this window, another one, or the backend): unwritten events wait in memory for the same vault */
export function historyLocked(): void {
  sessionGen++;
  if (timer) clearTimeout(timer);
  timer = null;
  if (queue.length && vaultId) kept = { vault: vaultId, events: [...(kept?.vault === vaultId ? kept.events : []), ...queue] };
  queue = [];
  vaultId = null;
  history.events = [];
  history.loaded = false;
  history.trash = [];
  history.versions = {};
}

/** A vault was opened: events kept from a lock are written if it is the vault they belong to, else dropped */
export function historyVaultOpened(id: string | null): void {
  vaultId = id;
  const back = kept && kept.vault === id ? kept.events : [];
  kept = null;
  if (!back.length) return;
  queue.unshift(...back);
  if (history.loaded) history.events = [...back, ...history.events];
  void flushHistory();
}

const isEvent = (v: unknown): v is HistoryEvent => {
  const e = v as HistoryEvent | null;
  return !!e && typeof e === "object" && typeof e.id === "string" && typeof e.type === "string" && typeof e.at === "number";
};

/** Reads the history file (when the panel opens); events not written yet are kept */
export async function loadHistory(): Promise<void> {
  const gen = sessionGen;
  // Written first: an event written while the calls below run would be in neither the file read nor the queue
  await flushHistory();
  if (gen !== sessionGen) return;
  // The trash keeps fewer and shorter than the history: a profile event is restorable only while its entry is there
  const [got, trash, versions] = await Promise.all([
    api.historyGet(),
    api.profileTrashIds(),
    // Without the list file edits only lose their Restore and line stats
    api.versionsList().catch((e: unknown): FileVersionMeta[] => {
      console.warn("file versions not listed", e);
      return [];
    }),
  ]);
  if (gen !== sessionGen || app.vault !== "unlocked") return;
  const saved = got.filter(isEvent);
  history.trash = trash;
  history.versions = Object.fromEntries(versions.map((v) => [v.id, v]));
  const ids = new Set(saved.map((e) => e.id));
  history.events = [...saved, ...queue.filter((e) => !ids.has(e.id))];
  history.loaded = true;
}

/** The panel closed: the list is read again when it opens, nothing of it stays in memory */
export function unloadHistory(): void {
  history.loaded = false;
  history.events = [];
  history.trash = [];
  history.versions = {};
}

/** Deletes the history file, the file versions and the deleted-profiles trash */
export async function clearHistory(): Promise<void> {
  const gen = ++sessionGen;
  queue = [];
  kept = null;
  dropKeptVersions();
  if (timer) clearTimeout(timer);
  timer = null;
  await flushing;
  if (gen !== sessionGen) return;
  // The file versions go with it: after the saves already queued, or they would come back
  await serial(() => api.historyClear());
  if (gen !== sessionGen) return;
  await api.trashEmpty();
  if (gen !== sessionGen) return;
  history.events = [];
  history.trash = [];
  history.versions = {};
}

/** Vault reset: nothing stays in memory */
export function resetHistory(): void {
  sessionGen++;
  queue = [];
  kept = null;
  vaultId = null;
  if (timer) clearTimeout(timer);
  timer = null;
  history.events = [];
  history.loaded = false;
  history.trash = [];
  history.versions = {};
}

export const isRestored = (e: HistoryEvent, all: HistoryEvent[]): boolean =>
  all.some((x) => x.type === "history.restore" && x.ref === e.id);

const hasProfile = (id: string): boolean => app.profiles.some((p) => p.id === id);

/** Whether the Restore button is enabled: not done yet, and what it brings back still makes sense */
export function canRestore(e: HistoryEvent, all: HistoryEvent[]): boolean {
  const r = e.restore;
  if (!r || isRestored(e, all)) return false;
  if (r.kind === "profile") return !hasProfile(r.id) && history.trash.includes(r.id);
  if (r.kind === "profileEdit") return hasProfile(r.before.id);
  if (r.kind === "groups") return r.moves.some((m) => hasProfile(m.id));
  if (r.kind === "fileVersion") return !!history.versions[r.versionId];
  return true;
}

/** The login, jump host and keepalive a connection with the profile uses */
function connectsAs(p: Profile): string {
  const r = resolveProfile(p);
  return JSON.stringify([identityOf(p)?.id, r.username, r.auth, r.keyPath, r.certPath, r.jumpProfileId, r.keepaliveSecs]);
}

/** Brings the defaults a group rename took along back; sessions added to the renamed group since keep theirs */
async function restoreGroupDefaults({ from, to }: { from: string; to: string }, moved: Set<string>): Promise<void> {
  const under = (path: string): boolean => path === to || path.startsWith(`${to}/`);
  const groupOf = (p: Profile): string => (p.group ?? "").split("/").map((s) => s.trim()).filter(Boolean).join("/");
  if (!app.profiles.some((p) => !moved.has(p.id) && under(groupOf(p)))) return api.groupDefaultsMove(to, from);
  for (const [path, defaults] of Object.entries($state.snapshot(creds.groupDefaults))) {
    const back = from + path.slice(to.length);
    if (under(path) && !creds.groupDefaults[back]) await api.groupDefaultsSet(back, defaults);
  }
}

/** Undoes the event; errors are thrown to the caller. The restore is logged as its own event. */
export async function restore(e: HistoryEvent): Promise<void> {
  const r = e.restore;
  // A file version is restored by FileRestoreDialog: it writes against the server text the user reviewed
  if (!r || r.kind === "fileVersion" || !canRestore(e, history.events)) return;
  if (r.kind === "profile") {
    const gen = sessionGen;
    await api.profileRestore(r.id);
    // A jump host in the trash comes back with it
    const trash = await api.profileTrashIds().catch(() => history.trash.filter((id) => id !== r.id));
    if (gen !== sessionGen || app.vault !== "unlocked") return;
    history.trash = trash;
    await loadProfiles();
  } else if (r.kind === "profileEdit") {
    await api.profileSave(r.before);
    await loadProfiles();
  } else if (r.kind === "groups") {
    if (r.defaults) await restoreGroupDefaults(r.defaults, new Set(r.moves.map((m) => m.id)));
    for (const m of r.moves) {
      const p = app.profiles.find((x) => x.id === m.id);
      if (!p) continue;
      const back = { ...p, group: m.group };
      const inherit = { ...back, ...m.before };
      // The copies go only if the group still gives the same values (a removed group's defaults are gone)
      await api.profileSave(profileInput(connectsAs(inherit) === connectsAs(back) ? inherit : back));
    }
    await loadProfiles();
  } else if (r.kind === "snippet" || r.kind === "snippetEdit") {
    const s = r.kind === "snippet" ? r.snippet : r.before;
    const next = app.snippets.some((x) => x.id === s.id)
      ? app.snippets.map((x) => (x.id === s.id ? s : x))
      : [...app.snippets, s];
    // saveSnippets reports its own error
    if (!(await saveSnippets(next))) return;
  } else if (r.kind === "settings") {
    const keep = Object.fromEntries(QUIET_SETTINGS.map((k) => [k, $state.snapshot(settings[k])]));
    if (!await applySettings({ ...r.before, ...keep })) throw new Error(t("settings.save.error"));
  } else if (r.kind === "tab") {
    reopenTab(r.snapshot);
  }
  record("history.restore", e.label, { ref: e.id, ...(e.target ? { target: e.target } : {}) });
}

/** Label of a live connection (for transfer events) */
export const connLabel = (connId: string): string | undefined => app.connections[connId]?.label;

/** Snippet list change → create / edit / delete events (the delete and the edit can be undone) */
export function recordSnippetChanges(before: Snippet[], after: Snippet[]): void {
  const old = new Map(before.map((s) => [s.id, s]));
  for (const s of after) {
    const prev = old.get(s.id);
    old.delete(s.id);
    if (!prev) record("snippet.create", s.name);
    else if (prev.name !== s.name || prev.command !== s.command || prev.execute !== s.execute)
      record("snippet.edit", s.name, { restore: { kind: "snippetEdit", before: { ...prev } } });
  }
  for (const s of old.values()) record("snippet.delete", s.name, { restore: { kind: "snippet", snippet: { ...s } } });
}

// ---- Settings: changes within FLUSH_MS become one event; `before` is the last recorded state ----

let savedSettings = $state.snapshot(settings);
let persistedSettings = savedSettings;
let settingsTimer: ReturnType<typeof setTimeout> | null = null;

function commitSettings(imported = false): void {
  settingsTimer = null;
  const now = persistedSettings;
  const before = savedSettings;
  savedSettings = now;
  settingsSource.remote = false;
  const type = imported ? "settings.import" : "settings.change";
  const quiet: readonly string[] = QUIET_SETTINGS;
  const changed = (Object.keys(now) as (keyof Settings)[]).filter(
    (k) => !quiet.includes(k) && JSON.stringify(now[k]) !== JSON.stringify(before[k]),
  );
  if (changed.length) {
    // An undo keeps unrelated fields that changed after the event.
    const previous = Object.fromEntries(changed.map((k) => [k, before[k]]));
    record(type, "", { target: changed.join(", "), count: changed.length, restore: { kind: "settings", before: previous } });
  }
}

// The other window's fields are not added to the history. Local changes are recorded before them.
settingsSource.beforeRemote = (changes) => {
  commitSettingsChange();
  savedSettings = { ...savedSettings, ...structuredClone(changes) };
  persistedSettings = { ...persistedSettings, ...structuredClone(changes) };
};

/** Records a settings change still waiting for its debounce (before quitting) */
export function commitSettingsChange(): void {
  if (!settingsTimer) return;
  clearTimeout(settingsTimer);
  commitSettings();
}

// Only settings that were written enter the history; a failed write waits for its retry.
settingsSource.afterSave = (next) => {
  const imported = settingsSource.imported;
  settingsSource.imported = false;
  if (JSON.stringify(next) === JSON.stringify(persistedSettings)) return;
  if (imported) {
    commitSettingsChange();
    persistedSettings = structuredClone(next);
    commitSettings(true);
    return;
  }
  persistedSettings = structuredClone(next);
  if (settingsTimer) clearTimeout(settingsTimer);
  settingsTimer = setTimeout(commitSettings, FLUSH_MS);
};

toastHooks.onError = (message) => record("alert", message);
