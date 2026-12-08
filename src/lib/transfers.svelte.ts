// SFTP/FTP transfer queue: at most settings.transferParallel transfers run at once per connection;
// progress comes from the transfer-progress event.
import { untrack } from "svelte";
import { caseInsensitiveLocal } from "../components/fm/util";
import { api, onTransferProgress, onTransferScan, type FtpConflict } from "./api";
import { t as tr } from "./i18n.svelte";
import { notifyTransfer } from "./notify";
import { settings } from "./settings.svelte";
import { errorText, toast } from "./toast.svelte";

export type TransferStatus = "queued" | "running" | "paused" | "done" | "error" | "cancelled";
export type TransferDirection = "upload" | "download" | "remote";

export interface Transfer {
  id: string;
  connId: string;
  /** target SSH connection id for the remote direction */
  dstConnId?: string;
  direction: TransferDirection;
  /** upload: local path, download: remote path */
  from: string;
  /** upload: remote target path, download: local target path */
  to: string;
  name: string;
  status: TransferStatus;
  done: number;
  total: number;
  current: string;
  error: string | null;
  startedAt: number;
  /** Byte count at resume start (speed/ETA are computed only from newly transferred bytes) */
  resumedDone: number;
  /** Resume from the partial file on the next run (pause, retry, "Resume" rule) */
  resume: boolean;
  /** FTP transfer: one transfer per connection */
  ftp?: boolean;
  /** Rule applied to existing files inside a folder transfer onto an existing folder */
  policy?: FtpConflict;
  /** When the last run ended (done, error, cancelled) */
  finishedAt?: number;
  /** Folder transfer: files found so far while scanning, final once paths is set */
  files?: number;
  /** Folder transfer: the first planned remote paths (bounded by the backend) */
  paths?: string[];
}

/** Rust ends a paused transfer with this error: not counted as a failure */
const PAUSED = "err.transfer.paused";

export const transfers = $state<Transfer[]>([]);
export type TransferLogEntry = Pick<
  Transfer,
  "connId" | "direction" | "name" | "from" | "to" | "status" | "error" | "startedAt" | "finishedAt" | "done" | "resumedDone" | "total" | "files" | "paths"
> & { at: number };
export const transferLog = $state<TransferLogEntry[]>([]);

function record(t: Transfer) {
  t.finishedAt = Date.now();
  const { connId, direction, name, from, to, status, error, startedAt, finishedAt, done, resumedDone, total, files, paths } = t;
  transferLog.unshift({ connId, direction, name, from, to, status, error, startedAt, finishedAt, done, resumedDone, total, files, paths, at: finishedAt });
  // ponytail: keeps the last 200 results in memory. Limit: cleared when the app closes. Upgrade: when a persistent audit log is needed.
  if (transferLog.length > 200) transferLog.pop();
}
const onFinish = new Map<string, () => void>();
const cancelRequested = new Set<string>();
const pauseRequested = new Set<string>();
/** Paused by a disconnect, not by the user: resumed when the connection comes back (rebindConnTransfers) */
const autoPaused = new Set<string>();
/** Connections that dropped and have not been rebound yet: their transfers must not resume */
const deadConns = new Set<string>();
/** New connections whose backend rebind (remote .part state) is still in flight */
const rebinding = new Set<string>();

/** A disconnect-paused transfer whose connections are all back and rebound */
function canAutoResume(t: Transfer): boolean {
  return t.status === "paused" && autoPaused.has(t.id) &&
    ![t.connId, t.dstConnId].some((c) => c && (deadConns.has(c) || rebinding.has(c)));
}
/** When a transfer failed: one that failed just before its connection's close event is paused instead */
const failedAt = new Map<string, number>();
/** A socket error may reach a transfer this long before the connection's close event */
const CLOSE_GRACE_MS = 10_000;
/** FTP runs whose first progress event is still due: it carries the offset the backend really starts from (0 if it
 * could not resume), which speed/ETA count from */
const startPending = new Set<string>();
let listening: Promise<unknown> | null = null;

let parallel = settings.transferParallel;
let limits = "0/0"; // Rust starts unlimited: on startup sent only if a limit is saved

$effect.root(() => {
  // When parallelism grows, waiting ones start at once (not on the first run: enqueueing already starts them)
  $effect(() => {
    const n = settings.transferParallel;
    if (n > parallel) untrack(() => pump());
    parallel = n;
  });
  // The speed limit is shared by all transfers; applied to running ones immediately too
  $effect(() => {
    const down = settings.limitDownKBps * 1024;
    const up = settings.limitUpKBps * 1024;
    const next = `${down}/${up}`;
    if (next === limits) return;
    api.transferSetLimits(down, up).then(
      () => {
        if (`${settings.limitDownKBps * 1024}/${settings.limitUpKBps * 1024}` === next) limits = next;
      },
      (e) => console.error("failed to apply speed limit:", e),
    );
  });
});

const runningTransfer = (id: string): Transfer | undefined => transfers.find((x) => x.id === id && x.status === "running");

function listenProgress(): Promise<unknown> {
  listening ??= Promise.all([
    onTransferProgress((p) => {
      const t = runningTransfer(p.transferId);
      if (!t) return;
      if (startPending.delete(t.id)) t.resumedDone = p.done;
      t.done = p.done;
      t.total = p.total;
      t.current = p.current;
    }),
    onTransferScan((e) => {
      const t = runningTransfer(e.transferId);
      if (!t) return;
      t.files = e.files;
      if (e.paths) t.paths = e.paths;
    }),
  ]).catch((e) => {
    listening = null;
    console.error("failed to listen for transfer-progress:", e);
  });
  return listening;
}

export function enqueue(
  t: Pick<Transfer, "connId" | "dstConnId" | "direction" | "from" | "to" | "name" | "ftp" | "policy"> & { resume?: boolean },
  onDone?: () => void,
  held = false,
): Transfer {
  void listenProgress();
  const id = crypto.randomUUID();
  const index = transfers.length;
  transfers.push({ resume: false, ...t, id, status: held ? "paused" : "queued", done: 0, total: 0, current: "", error: null, startedAt: 0, resumedDone: 0 });
  if (onDone) onFinish.set(id, onDone);
  pump();
  return transfers[index];
}

/** Target file identity: local path for downloads (case-folded where the file system is), otherwise target connection + remote path */
const destKey = (t: Transfer): string =>
  t.direction === "download"
    ? `local:${caseInsensitiveLocal(t.to) ? t.to.toLowerCase() : t.to}`
    : `${t.direction === "remote" ? t.dstConnId : t.connId}:${t.to}`;

/** Whether the transfer uses this connection as source or target */
const usesConn = (t: Transfer, connId: string): boolean => t.connId === connId || t.dstConnId === connId;

// The backend rejects transfer commands while the vault is locked; the queue waits so it doesn't fail
let held = false;

/** The queue waits when the vault locks and continues where it left off when it unlocks */
export function holdTransfers(on: boolean): void {
  held = on;
  if (!on) pump();
}

/** Connections a transfer loads: its source, and the target too for a server-to-server copy */
const connsOf = (t: Transfer): string[] => (t.dstConnId && t.dstConnId !== t.connId ? [t.connId, t.dstConnId] : [t.connId]);

function pump(): void {
  if (held) return;
  // Each connection runs up to transferParallel transfers, so one busy server does not stall the others
  const running = new Map<string, number>();
  const count = (t: Transfer) => connsOf(t).forEach((c) => running.set(c, (running.get(c) ?? 0) + 1));
  transfers.filter((t) => t.status === "running").forEach(count);
  for (const t of transfers) {
    if (t.status !== "queued") continue;
    if (connsOf(t).some((c) => (running.get(c) ?? 0) >= settings.transferParallel)) continue;
    // Two transfers must not write the same target file at once
    if (transfers.some((other) => other.status === "running" &&
      destKey(other) === destKey(t))) continue;
    count(t);
    void run(t);
  }
}

async function run(t: Transfer): Promise<void> {
  t.status = "running";
  t.startedAt = Date.now();
  t.resumedDone = t.done;
  if (t.ftp) startPending.add(t.id);
  t.error = null;
  failedAt.delete(t.id);
  try {
    await listenProgress();
    if (t.ftp) {
      const policy = t.policy ?? "overwrite";
      if (t.direction === "upload") await api.ftpUpload(t.connId, t.from, t.to, t.id, policy, t.resume);
      else await api.ftpDownload(t.connId, t.from, t.to, t.id, policy, t.resume, settings.transferParallel);
    }
    else if (t.direction === "upload") await api.sftpUpload(t.connId, t.from, t.to, t.id, t.resume, t.policy);
    else if (t.direction === "remote") {
      // A remote copy without a target connection must not fall back to a download
      if (!t.dstConnId) throw new Error("dstConnId missing");
      await api.sftpRemoteCopy(t.connId, t.from, t.dstConnId, t.to, t.id, t.resume);
    }
    else await api.sftpDownload(t.connId, t.from, t.to, t.id, t.resume, t.policy);
    t.status = "done";
    if (t.total) t.done = t.total;
    notifyTransfer(t.name, tr("settings.notifyTransfer"));
  } catch (e) {
    if (cancelRequested.has(t.id)) {
      if (pauseRequested.has(t.id) || e === PAUSED) discard(t.id);
      t.status = "cancelled";
    } else if (pauseRequested.has(t.id) || e === PAUSED) {
      t.status = "paused";
      t.resume = true;
    } else {
      t.status = "error";
      t.error = errorText(e);
      failedAt.set(t.id, Date.now());
      toast(tr("session.labeledError", { label: t.name, error: t.error }), "error");
    }
  } finally {
    // A partial file may be at the target after cancel/error too: refresh the listing anyway
    // A paused transfer still gets the completion callback when resumed
    if (t.status !== "paused") {
      autoPaused.delete(t.id);
      record(t);
      onFinish.get(t.id)?.();
      if (t.status !== "error") onFinish.delete(t.id);
    }
    cancelRequested.delete(t.id);
    startPending.delete(t.id);
    pauseRequested.delete(t.id);
    // A pause that completed after its connection was already rebound (manual reconnect) resumes here
    if (canAutoResume(t)) resumeTransfer(t.id);
    pump();
  }
}

export async function cancelTransfer(id: string): Promise<void> {
  autoPaused.delete(id);
  const t = transfers.find((x) => x.id === id);
  if (!t) return;
  if (t.status === "queued" || t.status === "paused") {
    // The paused one's partial file (.part) is no longer needed
    if (t.status === "paused") discard(id);
    t.status = "cancelled";
    record(t);
    onFinish.delete(id);
    return;
  }
  if (t.status !== "running") return;
  cancelRequested.add(id);
  try {
    await stop(t);
  } catch (e) {
    cancelRequested.delete(id);
    toast(tr("transfers.cancelFailed", { error: errorText(e) }), "error");
  }
}

/** Stops a running transfer keeping its partial file; a waiting one leaves the queue but stays in the list */
export async function pauseTransfer(id: string): Promise<void> {
  autoPaused.delete(id);
  const t = transfers.find((x) => x.id === id);
  if (t?.status === "queued") {
    t.status = "paused";
    return;
  }
  if (t?.status !== "running") return;
  pauseRequested.add(id);
  try {
    await (t.ftp ? api.ftpTransferPause(id) : api.transferPause(id));
  } catch (e) {
    pauseRequested.delete(id);
    toast(tr("transferQueue.pauseFailed", { error: errorText(e) }), "error");
  }
}

/** Queues a paused or failed transfer to resume from its partial file */
export function resumeTransfer(id: string): void {
  autoPaused.delete(id);
  const t = transfers.find((x) => x.id === id);
  if (t?.status !== "paused" && t?.status !== "error") return;
  if (t.status === "error") t.resume = true;
  t.status = "queued";
  t.error = null;
  pump();
}

export function pauseAll(connId: string): void {
  for (const t of transfers) if (usesConn(t, connId)) void pauseTransfer(t.id);
}

export function resumeAll(connId: string): void {
  for (const t of transfers) if (usesConn(t, connId) && t.status === "paused") resumeTransfer(t.id);
}

export function retryFailed(connId: string): void {
  for (const t of transfers) if (usesConn(t, connId) && t.status === "error") resumeTransfer(t.id);
}

/** Swaps a waiting transfer with the previous/next waiting one on the same connection (order = start order) */
export function moveTransfer(id: string, delta: -1 | 1): void {
  const i = transfers.findIndex((x) => x.id === id);
  const t = transfers[i];
  if (t?.status !== "queued") return;
  let j = i + delta;
  while (j >= 0 && j < transfers.length && (transfers[j].connId !== t.connId || transfers[j].status !== "queued")) j += delta;
  if (j < 0 || j >= transfers.length) return;
  [transfers[i], transfers[j]] = [transfers[j], transfers[i]];
}

const discard = (id: string): void => void api.transferDiscard(id).catch(() => {});

/** Stops a running transfer and deletes its partial file */
const stop = (t: Transfer): Promise<void> => (t.ftp ? api.ftpTransferCancel(t.id) : api.transferCancel(t.id));

export function clearFinished(connId: string): void {
  for (let i = transfers.length - 1; i >= 0; i--) {
    const t = transfers[i];
    if (usesConn(t, connId) && (t.status === "done" || t.status === "error" || t.status === "cancelled")) {
      // A failed transfer's partial file was kept for retry; it is deleted once removed from the list
      if (t.status === "error") discard(t.id);
      onFinish.delete(t.id);
      autoPaused.delete(t.id);
      failedAt.delete(t.id);
      transfers.splice(i, 1);
    }
  }
}

/** On a temporary disconnect, stops non-running transfers without removing them; they can resume after reconnecting. */
export function pauseConnTransfers(connId: string): void {
  deadConns.add(connId);
  const now = Date.now();
  for (const t of transfers) {
    if (!usesConn(t, connId)) continue;
    if (t.status === "error" && now - (failedAt.get(t.id) ?? -Infinity) < CLOSE_GRACE_MS) {
      // Failed by the same disconnect just before the close event arrived: resume it with the others
      failedAt.delete(t.id);
      t.status = "paused";
      t.resume = true;
      t.error = null;
      autoPaused.add(t.id);
    } else if (t.status === "queued") {
      t.status = "paused";
      t.error = null;
      autoPaused.add(t.id);
    } else if (t.status === "running") {
      autoPaused.add(t.id);
      // Leave the status to run()'s catch block: avoids a double-start race and sets resume = true.
      pauseRequested.add(t.id);
      void (t.ftp ? api.ftpTransferPause(t.id) : api.transferPause(t.id)).catch(() => {});
    }
  }
}

/**
 * On reconnect, moves the old connection's waiting/paused transfers and history to the new connId and resumes the ones the
 * disconnect paused (ones the user paused stay paused). A server-to-server copy resumes only once both of its
 * connections are back, and nothing resumes if the new connection drops while the backend rebind is in flight.
 * A transfer whose pause is still pending here resumes from run() once the pause completes.
 */
export function rebindConnTransfers(oldConnId: string, newConnId: string): void {
  deadConns.delete(oldConnId);
  deadConns.delete(newConnId);
  for (const t of transfers) {
    if (t.connId === oldConnId) t.connId = newConnId;
    if (t.dstConnId === oldConnId) t.dstConnId = newConnId;
  }
  for (const entry of transferLog) {
    if (entry.connId === oldConnId) entry.connId = newConnId;
  }
  // Remote .part state is keyed by connection: resume only once the backend has moved it (else the upload restarts at 0).
  rebinding.add(newConnId);
  void Promise.resolve(api.transferRebindConn?.(oldConnId, newConnId))
    .catch(() => {})
    .then(() => {
      rebinding.delete(newConnId);
      for (const t of transfers) if (usesConn(t, newConnId) && canAutoResume(t)) resumeTransfer(t.id);
    });
}

/** Clears transfers and completion callbacks of a connection when it closes; resolves once their partial files
 * are cleaned up (an FTP upload part is deleted over the connection, so it must stay open until then) */
export function dropConnTransfers(connId: string): Promise<void> {
  deadConns.delete(connId);
  const cleanup: Promise<unknown>[] = [];
  for (let i = transfers.length - 1; i >= 0; i--) {
    const t = transfers[i];
    if (!usesConn(t, connId)) continue;
    onFinish.delete(t.id);
    autoPaused.delete(t.id);
    failedAt.delete(t.id);
    if (t.status === "running") {
      // Running ones leave the list too: no UI is left to clean up the closed connection's list; run() finishes with its own copy
      cancelRequested.add(t.id);
      cleanup.push(stop(t).catch(() => {}));
    } else if (t.status === "paused" || t.status === "error") cleanup.push(api.transferDiscard(t.id).catch(() => {}));
    transfers.splice(i, 1);
  }
  return Promise.all(cleanup).then(() => {});
}
