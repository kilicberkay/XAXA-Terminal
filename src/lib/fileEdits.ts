// Remote file edits: one file.edit history entry per editor session with its kept version, and putting a version back.
import { api, type FileVersion } from "./api";
import { app } from "./app.svelte";
import { history, record, type HistoryEvent } from "./history.svelte";
import { recordVersion, tooBig, versionHooks } from "./versions.svelte";
import { checksBaseline, isConflict, isUnreadable, readCurrent, remoteFs, type FileProtocol } from "../components/fm/capabilities";
import { eolKind } from "../components/fm/util";

/** One successful save of a remote text file (built-in or external editor). Texts are raw: line endings and BOM as on the server. */
export interface FileEdit {
  /** One editor session on one file (built-in: open → close; external: watch → stop) */
  sessionId: string;
  protocol: FileProtocol;
  profileId: string | null;
  /** `user@host:port` (connTarget) */
  host: string;
  path: string;
  /** Server text this save replaced; the session keeps the one of its first save */
  before: string;
  /** Text this save wrote */
  after: string;
  sudo: boolean;
}

/** Editor sessions that have their file.edit entry */
const entered = new Set<string>();
/** Server text before each session's first write */
const firstBefore = new Map<string, string>();
/** Saves are stored one after another: a later save must not reach versions_put before an earlier one */
let queue: Promise<void> = Promise.resolve();

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1) || path;
function stripPort(host: string): string {
  const at = host.lastIndexOf("@");
  const user = at >= 0 ? host.slice(0, at + 1) : "";
  const addr = at >= 0 ? host.slice(at + 1) : host;
  if (addr.startsWith("[")) return `${user}${addr.replace(/:\d+$/, "")}`;
  const first = addr.indexOf(":");
  if (first >= 0 && addr.indexOf(":", first + 1) === -1) return `${user}${addr.replace(/:\d+$/, "")}`;
  return host;
}
/** `user@host:/path` from a `user@host:port` label (preserves unbracketed IPv6 literals) */
export const fileTarget = (host: string, path: string): string => `${stripPort(host)}:${path}`;
const format = (raw: string) => ({ eol: eolKind(raw), bom: raw.charCodeAt(0) === 0xfeff });

function enter(sessionId: string, host: string, path: string, extra: Pick<HistoryEvent, "restore" | "tooLarge">): void {
  entered.add(sessionId);
  record("file.edit", baseName(path), { target: fileTarget(host, path), ...extra });
}

/**
 * A successful save: the session's version gets the server text before its first save and this save's text; its
 * file.edit history entry is recorded on the first save. eol/bom are detected here. Never throws.
 */
export function recordFileEdit(edit: FileEdit): Promise<void> {
  if (!firstBefore.has(edit.sessionId)) firstBefore.set(edit.sessionId, edit.before);
  const save = { ...edit, before: firstBefore.get(edit.sessionId) ?? edit.before };
  queue = queue.then(() => store(save));
  return queue;
}

async function store(edit: FileEdit): Promise<void> {
  const { sessionId, profileId, protocol, host, path, before, after, sudo } = edit;
  const big = tooBig(before) || tooBig(after);
  // eol/bom describe `before`, the text a restore writes (an empty before: the file was created)
  const v = await recordVersion({ sessionId, profileId, protocol, host, path, before, after, sudo, ...format(before || after) });
  if (v) history.versions[v.id] = v;
  // Locked: history is not recorded; a version kept for the unlock brings its entry then (versionHooks.stored)
  if (entered.has(sessionId) || app.vault !== "unlocked") return;
  enter(sessionId, host, path, v ? { restore: { kind: "fileVersion", versionId: v.id } } : big ? { tooLarge: true } : {});
}

/** A save whose texts are not kept (an external save over the version size limit): its entry says why. Never throws. */
export function recordTooLargeEdit(edit: Pick<FileEdit, "sessionId" | "host" | "path">): Promise<void> {
  queue = queue.then(() => {
    if (!entered.has(edit.sessionId) && app.vault === "unlocked") enter(edit.sessionId, edit.host, edit.path, { tooLarge: true });
  });
  return queue;
}

/** The editor session ended: its first before is no longer needed (its entry stays recorded) */
export function endFileEdit(sessionId: string): void {
  firstBefore.delete(sessionId);
}

versionHooks.stored = (v) => {
  history.versions[v.id] = v;
  if (!entered.has(v.sessionId)) enter(v.sessionId, v.host, v.path, { restore: { kind: "fileVersion", versionId: v.id } });
};

/** same: the server still has what the edit wrote; changed: someone wrote after it; unreadable: binary or too large */
export type FileState = "same" | "changed" | "missing" | "unreadable";
/** What the user reviewed: the server text (null when missing or unreadable) and its state */
export interface FileSeen {
  current: string | null;
  state: FileState;
}

/** Reads the server file to compare with the version; other read errors are thrown */
export async function readFileState(v: FileVersion & { protocol: FileProtocol }, connId: string): Promise<FileSeen> {
  try {
    const current = await readCurrent(remoteFs(v.protocol, connId), v.path);
    if (current === null) return { current, state: "missing" };
    return { current, state: current === v.after ? "same" : "changed" };
  } catch (e) {
    if (isUnreadable(e)) return { current: null, state: "unreadable" };
    throw e;
  }
}

/** The write replaces the file in place (FTP, sudo): a dropped connection can leave it cut short */
export const writesInPlace = (v: FileVersion): boolean => v.protocol === "ftp" || v.sudo;

/**
 * Writes the version's `before` (its exact bytes: line endings and BOM) if the server still has what the user reviewed.
 * false: the file changed meanwhile and nothing was written. A restore is kept as a new version (before = the server
 * text it replaced) with a history.restore entry, so it can be undone; an unreadable file has no text to keep.
 */
export async function restoreFile(
  e: HistoryEvent,
  v: FileVersion & { protocol: FileProtocol },
  connId: string,
  seen: FileSeen,
  sudoPassword = "",
): Promise<boolean> {
  const rfs = remoteFs(v.protocol, connId);
  const unreadable = seen.state === "unreadable";
  // SFTP has no "create only if still missing" write: a file recreated meanwhile is caught by reading first, like FTP
  const readFirst = v.sudo || !checksBaseline(v.protocol) || (v.protocol === "sftp" && seen.state === "missing");
  if (readFirst) {
    // An unreadable file cannot be compared: the user confirmed replacing it as it is
    if (!unreadable) {
      const now = await readCurrent(rfs, v.path).catch((err: unknown) => {
        if (isUnreadable(err)) return undefined;
        throw err;
      });
      if (now !== seen.current) return false;
    }
    if (v.sudo) await api.sftpWriteTextSudo(connId, v.path, v.before, sudoPassword || null);
    else await rfs.writeText(v.path, v.before);
  } else {
    try {
      // Missing: no baseline (WebDAV creates only if still missing); unreadable: replaced without a check
      await rfs.writeText(v.path, v.before, unreadable ? null : (seen.current ?? undefined));
    } catch (err) {
      if (isConflict(err)) return false;
      throw err;
    }
  }
  const before = seen.current ?? "";
  const stored = unreadable
    ? null
    : await recordVersion({
        sessionId: crypto.randomUUID(),
        profileId: v.profileId,
        protocol: v.protocol,
        host: v.host,
        path: v.path,
        before,
        after: v.before,
        sudo: v.sudo,
        ...format(before || v.before),
      });
  if (stored) history.versions[stored.id] = stored;
  record("history.restore", e.label, {
    ref: e.id,
    ...(e.target ? { target: e.target } : {}),
    ...(stored ? { restore: { kind: "fileVersion", versionId: stored.id } } : {}),
  });
  return true;
}
