// Local activity history: events are queued, then appended to the encrypted history.xaxa (vault key) in batches.
// Never recorded: terminal input, values typed into snippet {{variables}}, passwords or other secrets.
import { untrack } from "svelte";
import { api, type Profile, type ProfileInput, type Snippet } from "./api";
import { app, loadProfiles, reopenTab, saveSnippets, type ClosedTab } from "./app.svelte";
import { applySettings, settings, settingsSource, type Settings } from "./settings.svelte";
import { toastHooks } from "./toast.svelte";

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
  | { kind: "settings"; before: Settings }
  | { kind: "tab"; snapshot: ClosedTab }
  | { kind: "groups"; moves: { id: string; group: string | null }[] };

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
}

type Extra = Pick<HistoryEvent, "target" | "count" | "ref" | "restore">;

export const FLUSH_MS = 2000;
const BATCH = 100;
const MAX_LABEL = 300;
/** Keeps an event under the backend's 16 KiB limit: a bigger restore payload is dropped */
const MAX_EVENT_CHARS = 15000;
/** Settings that change too often to be worth a history entry */
const QUIET_SETTINGS = ["sidePanelWidth", "fontSize", "checklist"] as const;

/** events: oldest first; loaded once the panel has read the file */
export const history = $state({ events: [] as HistoryEvent[], loaded: false });
let queue: HistoryEvent[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

export function record(type: HistoryType, label: string, extra: Extra = {}): void {
  if (app.vault !== "unlocked") return;
  const e: HistoryEvent = { id: crypto.randomUUID(), at: Date.now(), type, label: label.slice(0, MAX_LABEL), ...extra };
  if (e.target) e.target = e.target.slice(0, MAX_LABEL);
  if (JSON.stringify(e).length > MAX_EVENT_CHARS) delete e.restore;
  queue.push(e);
  if (history.loaded) history.events.push(e);
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void flushHistory(), FLUSH_MS);
}

/** Writes the queued events now (before a lock); never throws */
export async function flushHistory(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  while (queue.length) {
    const batch = queue.splice(0, BATCH);
    try {
      await api.historyAppend(batch);
    } catch (e) {
      console.warn("history not saved", e);
    }
  }
}

const isEvent = (v: unknown): v is HistoryEvent => {
  const e = v as HistoryEvent | null;
  return !!e && typeof e === "object" && typeof e.id === "string" && typeof e.type === "string" && typeof e.at === "number";
};

/** Reads the history file (when the panel opens); events not written yet are kept */
export async function loadHistory(): Promise<void> {
  const saved = (await api.historyGet()).filter(isEvent);
  const ids = new Set(saved.map((e) => e.id));
  history.events = [...saved, ...queue.filter((e) => !ids.has(e.id))];
  history.loaded = true;
}

/** Deletes the history file and the deleted-profiles trash */
export async function clearHistory(): Promise<void> {
  queue = [];
  if (timer) clearTimeout(timer);
  timer = null;
  await api.historyClear();
  await api.trashEmpty();
  history.events = [];
}

/** Lock or vault reset: nothing stays in memory */
export function resetHistory(): void {
  queue = [];
  if (timer) clearTimeout(timer);
  timer = null;
  history.events = [];
  history.loaded = false;
}

export const isRestored = (e: HistoryEvent, all: HistoryEvent[]): boolean =>
  all.some((x) => x.type === "history.restore" && x.ref === e.id);

const hasProfile = (id: string): boolean => app.profiles.some((p) => p.id === id);

/** Whether the Restore button is enabled: not done yet, and what it brings back still makes sense */
export function canRestore(e: HistoryEvent, all: HistoryEvent[]): boolean {
  const r = e.restore;
  if (!r || isRestored(e, all)) return false;
  if (r.kind === "profile") return !hasProfile(r.id);
  if (r.kind === "profileEdit") return hasProfile(r.before.id);
  if (r.kind === "groups") return r.moves.some((m) => hasProfile(m.id));
  return true;
}

/** Vault fields are not part of a profile save: saved passwords, TOTP and proxy passwords stay as they are */
export const profileInput = ({ hasSecret: _, hasTotp: __, hasProxySecret: ___, ...rest }: Profile): ProfileInput => rest;

/** Undoes the event; errors are thrown to the caller. The restore is logged as its own event. */
export async function restore(e: HistoryEvent): Promise<void> {
  const r = e.restore;
  if (!r || !canRestore(e, history.events)) return;
  if (r.kind === "profile") {
    await api.profileRestore(r.id);
    await loadProfiles();
  } else if (r.kind === "profileEdit") {
    await api.profileSave(r.before);
    await loadProfiles();
  } else if (r.kind === "groups") {
    for (const m of r.moves) {
      const p = app.profiles.find((x) => x.id === m.id);
      if (p) await api.profileSave({ ...profileInput(p), group: m.group });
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
    applySettings({ ...r.before, ...keep });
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
let settingsTimer: ReturnType<typeof setTimeout> | null = null;

function commitSettings(): void {
  settingsTimer = null;
  const now = $state.snapshot(settings);
  const before = savedSettings;
  savedSettings = now;
  const type = settingsSource.imported ? "settings.import" : "settings.change";
  settingsSource.imported = false;
  const quiet: readonly string[] = QUIET_SETTINGS;
  const changed = (Object.keys(now) as (keyof Settings)[]).filter(
    (k) => !quiet.includes(k) && JSON.stringify(now[k]) !== JSON.stringify(before[k]),
  );
  if (changed.length)
    record(type, "", { target: changed.join(", "), count: changed.length, restore: { kind: "settings", before } });
}

$effect.root(() => {
  $effect(() => {
    JSON.stringify(settings);
    untrack(() => {
      if (settingsTimer) clearTimeout(settingsTimer);
      settingsTimer = setTimeout(commitSettings, FLUSH_MS);
    });
  });
});

toastHooks.onError = (message) => record("alert", message);
