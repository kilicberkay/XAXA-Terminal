// File versions: a remote text file before and after an editor session, kept in the encrypted versions/ store.
// A save that hits a locked vault waits in memory and is written when the same vault unlocks (like history.svelte.ts).
import { api, type FileVersionInput, type FileVersionMeta } from "./api";
import { app } from "./app.svelte";
import { settings } from "./settings.svelte";

/** Per side (before / after), UTF-8 bytes: VERSIONS_MAX_SIDE_BYTES in vault/versions.rs */
export const VERSION_MAX_BYTES = 5 * 1024 * 1024;

/** Id of the open vault (VaultStatus.id); null while locked or unknown */
let vaultId: string | null = null;
/** The vault open before the current lock: a save that hits the lock belongs to it */
let lockedVault: string | null = null;
/** Saves not written because the vault locked, one per editor session (its first before) */
let kept: { vault: string; saves: FileVersionInput[] } | null = null;

/** stored: a save kept over a lock was written after the unlock (its history entry is recorded then) */
export const versionHooks: { stored?: (version: FileVersionMeta) => void } = {};

const encoder = new TextEncoder();
/** Over VERSION_MAX_BYTES: such a side is never kept */
export const tooBig = (text: string): boolean => encoder.encode(text).length > VERSION_MAX_BYTES;
const isLocked = (e: unknown): boolean => String(e) === "err.vault.locked";

function keep(save: FileVersionInput, vault: string): void {
  if (kept?.vault !== vault) kept = { vault, saves: [] };
  const i = kept.saves.findIndex((s) => s.sessionId === save.sessionId);
  // Like the backend: the session's first save stays, a later one only brings its after
  if (i < 0) kept.saves.push(save);
  else kept.saves[i] = { ...kept.saves[i], after: save.after, sudo: kept.saves[i].sudo || save.sudo };
}

/** versions_put calls (saves and kept saves) run one after another: an older save of a session never lands last */
let queue: Promise<unknown> = Promise.resolve();
export function serial<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

/**
 * Keeps one editor save. Returns the stored version, or null when nothing was stored now: versions turned off, a side
 * over VERSION_MAX_BYTES, the vault locked (written after the same vault unlocks) or a backend error. Never throws.
 */
export function recordVersion(save: FileVersionInput): Promise<FileVersionMeta | null> {
  if (!settings.keepFileVersions || tooBig(save.before) || tooBig(save.after)) return Promise.resolve(null);
  return serial(() => put(save));
}

async function put(save: FileVersionInput): Promise<FileVersionMeta | null> {
  const vault = vaultId ?? lockedVault;
  if (app.vault === "unlocked") {
    // The session's save kept over the lock is older: this one replaces it (its first before stays), so it is not written after
    const i = kept?.saves.findIndex((s) => s.sessionId === save.sessionId) ?? -1;
    if (kept && i >= 0) {
      const [old] = kept.saves.splice(i, 1);
      save = { ...save, before: old.before, sudo: old.sudo || save.sudo };
    }
    try {
      return await api.versionsPut(save);
    } catch (e) {
      if (!isLocked(e)) {
        console.warn("file version not saved", e);
        return null;
      }
    }
  }
  if (vault) keep(save, vault);
  return null;
}

/** Writes the saves kept for this vault (still kept when the queue gets to them) */
async function writeKept(vault: string): Promise<void> {
  if (kept?.vault !== vault) return;
  const saves = kept.saves;
  kept = null;
  for (const [i, save] of saves.entries()) {
    try {
      const stored = await api.versionsPut(save);
      versionHooks.stored?.(stored);
    } catch (e) {
      if (isLocked(e)) {
        for (const rest of saves.slice(i)) keep(rest, vault);
        return;
      }
      console.warn("file version not saved", e);
    }
  }
}

/** The vault locked (this window, another one, or the backend) */
export function versionsLocked(): void {
  lockedVault = vaultId ?? lockedVault;
  vaultId = null;
}

/** A vault was opened: saves kept over a lock are written if it is the vault they belong to, else dropped */
export function versionsVaultOpened(id: string | null): void {
  vaultId = id;
  lockedVault = null;
  if (!id || kept?.vault !== id) kept = null;
  else void serial(() => writeKept(id));
}

/** Vault reset: nothing stays in memory */
export function resetVersions(): void {
  kept = null;
  vaultId = null;
  lockedVault = null;
}

/** History cleared (the backend deletes the versions with it): saves waiting for an unlock go too */
export function dropKeptVersions(): void {
  kept = null;
}

/** Number and total size (before + after, bytes) of the kept versions */
export async function versionStats(): Promise<{ count: number; bytes: number }> {
  const list = await api.versionsList();
  return { count: list.length, bytes: list.reduce((sum, v) => sum + v.beforeBytes + v.afterBytes, 0) };
}

/** Deletes every kept version; errors are thrown to the caller */
export async function clearVersions(): Promise<void> {
  kept = null;
  // After the saves already queued: they would come back otherwise
  await serial(() => api.versionsClear());
}
