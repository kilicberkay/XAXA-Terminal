// Remote files open in an external editor: status comes from the external-edit event; removed from the list on "closed".
import { api, onExternalEdit, type ExternalEditEvent, type ExternalEditStatus } from "./api";
import { settings } from "./settings.svelte";
import { t } from "./i18n.svelte";
import { errorText, toast } from "./toast.svelte";
import { app, connTarget, focusPane, paneConnId } from "./app.svelte";
import { endFileEdit, recordFileEdit, recordTooLargeEdit } from "./fileEdits";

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

/** The review opens in the connection's file panel: brings up the tab and panel, or undefined if they are in view */
function reviewPlace(connId: string): (() => void) | undefined {
  const tab = app.tabs.find((x) => x.connId === connId || x.panes.some((p) => paneConnId(x, p) === connId));
  if (!tab || (tab.id === app.activeId && (tab.kind === "sftp" || tab.sidePanel))) return undefined;
  return () => {
    app.activeId = tab.id;
    if (tab.kind !== "sftp") tab.sidePanel = true;
    const pane = tab.panes.find((p) => paneConnId(tab, p) === connId);
    if (pane) focusPane(tab, pane);
  };
}

function listen(): Promise<unknown> {
  listening ??= onExternalEdit((e) => {
    if (e.status === "closed") {
      const gone = externalEdits.find((v) => v.editId === e.editId);
      markClosed(e.editId);
      remove(e.editId);
      // The backend ended it (connection lost): the editor stays open, but its saves no longer reach the server
      if (gone && e.message !== null) {
        toast(t("externalEdit.closed", { name: gone.name, error: errorText(e.message) }), "error");
      }
      return;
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
    const moved = x.connId !== e.connId;
    // On reconnect the backend moves the edit to the new connection and sends "draft".
    x.connId = e.connId;
    if (e.status === "draft" || e.status === "offline" || e.status === "conflict") x.review = true;
    if (e.status === "offline") x.offline = true;
    else if (moved) delete x.offline; // a save in the editor while disconnected also sends "draft"
    x.message = e.message === null ? null : errorText(e.message);
    if (e.status === "uploaded") {
      x.savedAt = Date.now();
      toast(t("externalEdit.uploaded", { name: x.name }), "success", 2000);
      keepVersion(e);
      // File panes showing this folder refresh themselves
      const dir = e.remotePath.slice(0, e.remotePath.lastIndexOf("/")) || "/";
      window.dispatchEvent(new CustomEvent("xaxa:remote-saved", { detail: { connId: e.connId, dir } }));
    } else if ((e.status === "offline" || e.status === "draft") && x.message !== null) {
      // The connection went down before the last save was uploaded: names the folder of the kept copy
      toast(t("session.labeledError", { label: x.name, error: x.message }), "error");
    } else if (e.status === "conflict") {
      x.conflict = true;
      const show = reviewPlace(e.connId);
      toast(t("externalEdit.conflict", { name: x.name }), "info", show ? undefined : 6000,
        show && { label: t("fmEditor.reviewInspect"), run: show });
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

export async function stopExternal(editId: string): Promise<void> {
  try {
    await api.externalEditStop(editId);
    markClosed(editId);
    remove(editId);
  } catch (e) {
    toast(t("externalEdit.stopFailed", { error: errorText(e) }), "error");
  }
}
