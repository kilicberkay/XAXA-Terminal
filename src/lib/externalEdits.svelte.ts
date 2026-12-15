// Remote files open in an external editor: status comes from the external-edit event; removed from the list on "closed".
import { api, onExternalEdit, type ExternalEditEvent, type ExternalEditStatus } from "./api";
import { getProtocolMeta } from "./protocols";
import { settings } from "./settings.svelte";
import { t } from "./i18n.svelte";
import { errorText, toast } from "./toast.svelte";
import { app, connTarget } from "./app.svelte";
import { endFileEdit, recordFileEdit, recordTooLargeEdit } from "./fileEdits";
import type { FileProtocol } from "../components/fm/capabilities";

export interface ExternalEdit {
  editId: string;
  connId: string;
  remotePath: string;
  name: string;
  status: Exclude<ExternalEditStatus, "closed">;
  message: string | null;
  /** last successful upload (ms) */
  savedAt: number | null;
  review?: true;
  offline?: true;
  /** The server copy changed, nothing was uploaded: the list opens the review once and clears this */
  conflict?: true;
}

export const externalEdits = $state<ExternalEdit[]>([]);
let listening: Promise<unknown> | null = null;
const MAX_CLOSED = 200;
const recentlyClosed = new Set<string>();
/** Edits opened from this window: events reach every window, only the opener keeps their versions and history entry */
const owned = new Set<string>();

const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1) || p;

function markClosed(editId: string): void {
  owned.delete(editId);
  endFileEdit(editId);
  recentlyClosed.add(editId);
  if (recentlyClosed.size > MAX_CLOSED) {
    const oldest = recentlyClosed.values().next().value;
    if (oldest !== undefined) recentlyClosed.delete(oldest);
  }
}

function remove(editId: string): void {
  const i = externalEdits.findIndex((x) => x.editId === editId);
  if (i >= 0) externalEdits.splice(i, 1);
}

/** An uploaded save becomes the session's file version (raw server texts, as the backend read and wrote them) */
function keepVersion(e: ExternalEditEvent): void {
  if (!owned.has(e.editId)) return;
  const file = { sessionId: e.editId, host: connTarget(e.connId), path: e.remotePath };
  const c = e.capture;
  if (typeof c?.before === "string" && typeof c.after === "string") {
    const profileId = app.connections[e.connId]?.profileId ?? null;
    void recordFileEdit({ ...file, protocol: e.protocol, profileId, before: c.before, after: c.after, sudo: false });
  } else if (e.tooLarge) void recordTooLargeEdit(file);
  // Binary: not kept and not recorded
}

function listen(): Promise<unknown> {
  listening ??= onExternalEdit((e) => {
    if (e.status === "closed") {
      markClosed(e.editId);
      return remove(e.editId);
    }
    // A late watcher event of a closed or stopped edit must not bring it back
    if (recentlyClosed.has(e.editId)) return;
    let x = externalEdits.find((v) => v.editId === e.editId);
    if (!x) {
      externalEdits.push({ ...e, status: e.status, name: nameOf(e.remotePath), savedAt: null });
      x = externalEdits[externalEdits.length - 1];
    }
    const wasBlocked = x.status === "blocked";
    x.status = e.status;
    // On reconnect the backend moves the edit to the new connection and sends "draft".
    x.connId = e.connId;
    if (e.status === "draft" || e.status === "offline" || e.status === "conflict") x.review = true;
    if (e.status === "offline") x.offline = true;
    else delete x.offline;
    x.message = e.message === null ? null : errorText(e.message);
    if (e.status === "uploaded") {
      x.savedAt = Date.now();
      toast(t("externalEdit.uploaded", { name: x.name }), "success", 2000);
      keepVersion(e);
    } else if (e.status === "conflict") {
      x.conflict = true;
      toast(t("externalEdit.conflict", { name: x.name }), "info", 6000);
    } else if (e.status === "blocked") {
      // Re-sent after a failed overwrite: one toast per block
      if (!wasBlocked) toast(t("externalEdit.blocked", { name: x.name }), "info", 8000);
    } else if (e.status === "error") {
      toast(t("session.labeledError", { label: x.name, error: x.message ?? t("externalEdit.error") }), "error");
    }
  }).catch((e) => {
    listening = null;
    throw e;
  });
  return listening;
}

export async function openExternal(connId: string, remotePath: string, review?: true): Promise<void> {
  try {
    // Events may arrive before invoke returns: set up the listener first
    await listen();
    // empty = system default
    const editor = settings.externalEditor || null;
    const editId = await api.externalEditOpen(connId, remotePath, editor, review);
    if (recentlyClosed.delete(editId)) return;
    owned.add(editId);
    const active = externalEdits.find((x) => x.editId === editId);
    if (active) {
      if (review) active.review = true;
    } else {
      externalEdits.push({ editId, connId, remotePath, name: nameOf(remotePath), status: "opened", message: null, savedAt: null,
        ...(review && { review }) });
    }
  } catch (e) {
    toast(t("externalEdit.openFailed", { error: errorText(e) }), "error");
  }
}

/** A blocked edit: the user confirmed replacing the changed server copy; auto upload resumes. Never throws. */
export async function overwriteExternal(editId: string): Promise<void> {
  try {
    await api.externalEditOverwrite(editId);
  } catch (e) {
    toast(t("externalEdit.overwriteFailed", { error: errorText(e) }), "error");
  }
}

/** Display name of a file protocol (FTP, S3, WebDAV); with `connId`, its TLS variant (FTPS, FTPES, WebDAVS) */
export function protocolName(protocol: FileProtocol, connId?: string): string {
  if (protocol === "sftp") return "SFTP";
  const tab = connId ? app.tabs.find((x) => x.connId === connId) : undefined;
  return getProtocolMeta(tab?.ftpReq?.protocol ?? (tab?.webdavReq?.tls ? "webdavs" : protocol)).label;
}

const unavailableNoted = new Set<string>();

/** External editing is not available for this connection's protocol: said once per connection (session) */
export function noteExternalUnavailable(connId: string, protocol: FileProtocol): void {
  if (unavailableNoted.has(connId)) return;
  unavailableNoted.add(connId);
  toast(t("externalEdit.unavailable", { protocol: protocolName(protocol, connId) }), "info", 6000);
}

export async function stopExternal(editId: string): Promise<void> {
  try {
    await api.externalEditStop(editId);
    markClosed(editId);
    remove(editId);
  } catch (e) {
    toast(t("externalEdit.stopFailed", { error: errorText(e) }), "error");
  }
}
