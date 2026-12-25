// SFTP/FTP transfer queue: at most settings.transferParallel (or the profile's maxTransfers) transfers run at once per
// connection; progress comes from the transfer-progress event.
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { untrack } from "svelte";
import { SvelteSet } from "svelte/reactivity";
import { canPause } from "../components/fm/capabilities";
import { caseInsensitiveLocal, isWinPath, joinPath } from "../components/fm/util";
import { api, FOLDER_POLICIES, onTransferProgress, onTransferScan, type FtpConflict, type TransferProgressEvent } from "./api";
import { app, readStore, writeStore } from "./app.svelte";
import { t as tr } from "./i18n.svelte";
import { connLabel, record as recordHistory } from "./history.svelte";
import { notifyTransfer } from "./notify";
import { settings } from "./settings.svelte";
import { errorText, dismiss, toast, toasts } from "./toast.svelte";
import { classify, failedItems, kindTitle, RETRY_DELAYS, type ErrorKind, type FailedItem } from "./transferErrors";
import { tabWindow } from "./windowRole";

export async function compareChecksum(protocol: "ftp" | "sftp", connId: string, remotePath: string, localPath?: string): Promise<void> {
  try {
    const local = localPath ?? await openDialog({ title: tr("fm.checksum"), multiple: false, directory: false });
    if (!local) return;
    toast(tr("fm.checksumRunning", { name: remotePath }));
    const checksum = protocol === "ftp" ? api.ftpChecksum : api.sshChecksum;
    const result = await checksum(connId, remotePath, local);
    const match = result.remote === result.local;
    toast(tr(match ? "fm.checksumMatch" : "fm.checksumMismatch", { name: remotePath }), match ? "success" : "error");
  } catch (err) {
    toast(`${remotePath}: ${errorText(err)}`, "error");
  }
}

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
  /** Raw backend error ("err.key|{params}" or plain text): render with errorText / classify */
  error: string | null;
  startedAt: number;
  /** Milliseconds all runs took so far, without the pauses between them (the running one is added when it ends) */
  elapsed?: number;
  /** Running, but no data has arrived for a while */
  stalled?: boolean;
  /** What is already there is being compared before the rest is transferred */
  checking?: boolean;
  /** Byte count at resume start (speed/ETA are computed only from newly transferred bytes) */
  resumedDone: number;
  /** Resume from the partial file on the next run (pause, retry, "Resume" rule) */
  resume: boolean;
  etag?: string;
  preserveLinks?: boolean;
  /** Remote file protocol for this transfer: read it through protocolOf */
  protocol?: "sftp" | "ftp" | "s3" | "webdav";
  /** Rule applied to existing files inside a folder transfer onto an existing folder */
  policy?: FtpConflict;
  /** When the last run ended (done, error, cancelled) */
  finishedAt?: number;
  /** Folder transfer: files found so far while scanning, final once paths is set */
  files?: number;
  /** Folder transfer: the first planned remote paths (bounded by the backend) */
  paths?: string[];
  /** Bytes/s, a moving average over ~5 s while running; 0 otherwise */
  rate: number;
  /** Automatic retries done since the last manual start */
  attempt: number;
  /** Bytes done when the automatic retries last started over */
  mark?: number;
  /** When the scheduled automatic retry runs (epoch ms); the job stays "error" until then */
  retryAt: number | null;
  /** Files the conflict rule skipped (set by the caller) */
  skippedByPolicy?: number;
  /** Number of failed entries split out into individual retries from this folder transfer */
  retried?: number;
  /** Parent folder transfer id when created by retryFailedItems */
  parentId?: string;
}

/** The transfer's protocol: SFTP unless set (the terminal's uploads and downloads leave it out) */
export const protocolOf = (t: Pick<Transfer, "protocol">): NonNullable<Transfer["protocol"]> => t.protocol ?? "sftp";

type PendingTransfer = Partial<Pick<Transfer, "id">> & Pick<Transfer, "direction" | "from" | "to" | "policy" | "etag" | "preserveLinks"> & {
  profile: string;
  target?: string;
  protocol: NonNullable<Transfer["protocol"]>;
  /** Not restored: its part on the server is deleted at the next connection to the profile */
  discard?: boolean;
};

export function pendingTransfers(profileFor: (conn: string) => string | undefined): PendingTransfer[] {
  const saved: PendingTransfer[] = [];
  for (const t of transfers) {
    if (t.status !== "queued" && t.status !== "paused" && t.status !== "running" && t.retryAt === null) continue;
    const profile = profileFor(t.connId);
    const target = t.dstConnId ? profileFor(t.dstConnId) : undefined;
    if (!profile || (t.direction === "remote" && !target)) continue;
    const { id, direction, from, to, policy, etag, preserveLinks } = t;
    saved.push({ id, profile, target, direction, from, to, policy, etag, preserveLinks, protocol: protocolOf(t) });
  }
  return saved;
}

export function readPending(raw: string | null): PendingTransfer[] {
  if (!raw) return [];
  try {
    const rows = JSON.parse(raw);
    if (!Array.isArray(rows)) return [];
    const path = (v: unknown) => typeof v === "string" && /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(v)
      && !/[\0\r\n]/.test(v) && !v.split(/[\\/]/).includes("..");
    return rows.filter((x) => x && typeof x.profile === "string" && path(x.from) && path(x.to)
      && ["ftp", "sftp", "webdav", "s3"].includes(x.protocol)
      && (x.direction === "upload" || x.direction === "download"
        || (x.direction === "remote" && x.protocol === "sftp" && typeof x.target === "string"))
      && (x.id === undefined || (typeof x.id === "string" && /^[\w-]{1,64}$/.test(x.id)))
      && (x.policy === undefined || FOLDER_POLICIES.includes(x.policy))
      && (x.discard === undefined || typeof x.discard === "boolean")
      && (x.preserveLinks === undefined || typeof x.preserveLinks === "boolean")
      && (x.etag === undefined || typeof x.etag === "string"));
  } catch {
    return [];
  }
}

export async function restoreTransfer(item: PendingTransfer, connId: string, dstConnId?: string): Promise<void> {
  const { id, direction, from, to, protocol, policy, etag, preserveLinks } = item;
  if (direction === "remote" && !dstConnId) return;
  const name = to.split(/[\\/]/).pop() || to;
  // The part it left on the server belongs to the new connection now
  if (id && direction !== "download") await api.transferAdopt(id, dstConnId ?? connId).catch((e) => console.error("transfer_adopt", e));
  if (transfers.some((t) => t.id === id)) return;
  // A restart does not repeat the source deletion. The user reviews the paths and resumes the transfer.
  // On S3 nothing guards a target that appeared since, as the ETag does on WebDAV
  enqueue({ connId, dstConnId, direction, from, to, name, protocol, policy, etag: protocol === "s3" ? undefined : etag, preserveLinks: preserveLinks === true,
    resume: canPause(protocol) && (!!id || (direction === "download" && protocol === "sftp")) }, undefined, true, id);
}

/** Rust ends a paused transfer with this error: not counted as a failure */
const PAUSED = "err.transfer.paused";
const LOG_KEY = "xaxa.transferLog";

function loadLog(): TransferLogEntry[] {
  try {
    const raw = JSON.parse(localStorage.getItem(LOG_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.slice(0, 100) : [];
  } catch {
    return [];
  }
}

export const transfers = $state<Transfer[]>([]);
export type TransferLogEntry = Pick<
  Transfer,
  "connId" | "dstConnId" | "direction" | "name" | "from" | "to" | "status" | "error" | "startedAt" | "finishedAt" | "elapsed" | "done" | "resumedDone" | "total" | "files" | "paths" | "skippedByPolicy"
> & {
  at: number;
  /** Its connections by profile or address: connection ids change with every connect */
  scopes?: string[];
};
export const transferLog = $state<TransferLogEntry[]>(loadLog());

/** Raised when the log is wiped: transfers started before that are not logged when they end */
let logGen = 0;
export function clearTransferLog(): void {
  logGen++;
  transferLog.splice(0);
  clearTimeout(logTimer);
  logTimer = undefined;
  unsaved = 0;
  writeStore(LOG_KEY, null);
}

/** What a connection is recognised by after a reconnect or restart */
export function connScope(connId: string): string | undefined {
  const c = app.connections[connId];
  return c && (c.profileId ?? c.address);
}

function record(...ended: Transfer[]) {
  const added = ended.map(logEntry).reverse().slice(0, 100);
  if (added.length > 1) transferLog.splice(0, transferLog.length, ...added, ...transferLog);
  else transferLog.unshift(...added);
  // Failures outlive successes: the oldest completed entry (never the one just added) is dropped first
  while (transferLog.length > 100) {
    let i = transferLog.length - 1;
    while (i > 0 && transferLog[i].status !== "done") i--;
    transferLog.splice(i > 0 ? i : 100, 1);
  }
  unsaved += added.length;
  logTimer ??= setTimeout(saveTransferLog, 500);
}

function logEntry(t: Transfer): TransferLogEntry {
  t.finishedAt = Date.now();
  t.rate = 0;
  const { connId, dstConnId, direction, name, from, to, status, error, startedAt, finishedAt, elapsed, done, resumedDone, total, files, paths, skippedByPolicy } = t;
  const scopes = connsOf(t).map(connScope).filter((x) => x !== undefined);
  const entry = { connId, dstConnId, direction, name, from, to, status, error, startedAt, finishedAt, elapsed, done, resumedDone, total, files, paths, skippedByPolicy, at: finishedAt, scopes };
  if (status === "done" || status === "error") {
    const arrow = direction === "upload" ? "↑" : direction === "download" ? "↓" : "⇄";
    const b = historyBatch[status === "done" ? "done" : "fail"];
    b.count++;
    b.name = name;
    b.targets.add(`${arrow} ${connLabel(connId) ?? ""}`.trim());
  }
  return entry;
}
/** The whole log is written at once: with hundreds of small files that must not happen between two of them */
let logTimer: ReturnType<typeof setTimeout> | undefined;
/** Newest entries that are not in the stored log yet */
let unsaved = 0;
export function saveTransferLog(): void {
  if (logTimer === undefined) return;
  clearTimeout(logTimer);
  logTimer = undefined;
  unsaved = 0;
  writeStore(LOG_KEY, JSON.stringify(transferLog));
}
addEventListener("pagehide", saveTransferLog);
// Windows share the stored log: without the other one's entries the next save here would drop them
addEventListener("storage", (e) => {
  if (e.key === LOG_KEY) transferLog.splice(0, transferLog.length, ...[...transferLog.slice(0, unsaved), ...loadLog()].slice(0, 100));
});
const onFinish = new Map<string, () => void>();
const cancelRequested = new Set<string>();
/** WebDAV uploads sent in full whose answer was lost: the server may have stored the file, so "already exists" can be ours */
const maybeStored = new Set<string>();
const LOST_REPLY = new Set<ErrorKind>(["connection", "server", "closed"]);
const pauseRequested = new Set<string>();
/** Paused by a disconnect, not by the user: resumed when the connection comes back (rebindConnTransfers) */
const autoPaused = new SvelteSet<string>();
/** Paused by a dropped connection; resumes when it is back (the UI shows "waiting for reconnect") */
export const isAutoPaused = (t: Pick<Transfer, "id" | "status">): boolean => t.status === "paused" && autoPaused.has(t.id);
/** Connections that dropped and have not been rebound yet: their transfers must not resume */
const deadConns = new Set<string>();
/** New connections whose backend rebind (remote .part state) is still in flight */
const rebinding = new Set<string>();
const connBlocked = (c: string) => deadConns.has(c) || rebinding.has(c);

/** A disconnect-paused transfer whose connections are all back and rebound */
function canAutoResume(t: Transfer): boolean {
  return t.status === "paused" && autoPaused.has(t.id) &&
    !connsOf(t).some(connBlocked);
}
/** When a transfer failed: one that failed just before its connection's close event is paused instead */
const failedAt = new Map<string, number>();
/** A socket error may reach a transfer this long before the connection's close event */
const CLOSE_GRACE_MS = 10_000;
/** An FTP upload stopped while the file it replaces was moved aside: the error names where that file is, so no pause or cancel hides it */
const movedAside = (e: unknown): boolean => typeof e === "string" && e.startsWith("err.ftp.originalMoved|");
/** FTP runs whose first progress event is still due: it carries the offset the backend really starts from (0 if it
 * could not resume), which speed/ETA count from */
const startPending = new Set<string>();
let progressListener: Promise<unknown> | null = null;
let scanListener: Promise<unknown> | null = null;
/** Last progress sample per running transfer, for the speed average */
const samples = new Map<string, { at: number; done: number; movedAt: number; avg: number; weight: number }>();
/** Time constant of the speed average */
const RATE_WINDOW_MS = 5_000;
/** Without a progress event for this long, the time since counts as "nothing transferred" */
const QUIET_MS = 2_000;
const STALLED_MS = 15_000;

function sample(t: Transfer, done: number, now: number): void {
  const prev = samples.get(t.id);
  if (!prev || done < prev.done) {
    samples.set(t.id, { at: now, done, movedAt: now, avg: 0, weight: 0 });
    return;
  }
  if (now <= prev.at) return;
  const a = 1 - Math.exp(-(now - prev.at) / RATE_WINDOW_MS);
  const avg = prev.avg + a * (((done - prev.done) * 1000) / (now - prev.at) - prev.avg);
  // The average starts at 0: divided by the weight collected so far, the first seconds already show the real speed
  const weight = prev.weight + a * (1 - prev.weight);
  const movedAt = done > prev.done ? now : prev.movedAt;
  samples.set(t.id, { at: now, done, movedAt, avg, weight });
  t.stalled = now - movedAt >= STALLED_MS;
  t.rate = t.stalled ? 0 : avg / weight;
}
/** Pending automatic retries */
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
function cancelRetry(t: Transfer): void {
  clearTimeout(retryTimers.get(t.id));
  retryTimers.delete(t.id);
  t.retryAt = null;
}

// The global queue and each connection can go idle separately.
const batchDone = new Map<string | undefined, WeakSet<Transfer>>();
function markBatch(conns: string[]): void {
  for (const c of [undefined, ...conns]) {
    // From the end, where new ones wait: thousands of finished ones before them are not read for each file queued
    let i = transfers.length - 1;
    while (i >= 0) {
      const t = transfers[i];
      if ((c === undefined || usesConn(t, c)) && (t.status === "running" || t.status === "queued" || t.retryAt !== null)) break;
      i--;
    }
    if (i < 0) batchDone.set(c, new WeakSet());
  }
}

/** Successful transfers since the queue was last idle: they share one OS notification */
let doneCount = 0;
let doneName = "";
/** Finished and failed transfers since the queue was last idle: one activity history entry per kind and batch */
const historyBatch = {
  done: { count: 0, name: "", targets: new Set<string>() },
  fail: { count: 0, name: "", targets: new Set<string>() },
};

/**
 * Status bar quick toggle: paused sends "unlimited" to the backend while the saved limits stay in the settings.
 * The backend has one limit for all windows, so they share the flag; the main window starts with it off (a restart
 * applies the saved limits again).
 */
const PAUSED_KEY = "xaxa.speedLimitPaused";
export const speedLimit = $state({ paused: tabWindow && readStore(PAUSED_KEY) === "1" });
addEventListener("storage", (e) => {
  if (e.key === PAUSED_KEY) speedLimit.paused = e.newValue === "1";
});
const wantedLimits = () => (speedLimit.paused ? "0/0" : `${settings.limitDownKBps * 1024}/${settings.limitUpKBps * 1024}`);

let parallel = settings.transferParallel;
let limits = "0/0"; // Rust starts unlimited: on startup sent only if a limit is saved

$effect.root(() => {
  // One success notification per batch: sent once nothing is queued, running or waiting for an automatic retry
  $effect(() => {
    if (transfers.some((t) => t.status === "queued" || t.status === "running" || t.retryAt !== null)) return;
    for (const [kind, b] of Object.entries(historyBatch)) {
      if (!b.count) continue;
      // A single file keeps its own name; a batch is counted
      recordHistory(`transfer.${kind as keyof typeof historyBatch}`, b.name, { target: [...b.targets].join(", "), ...(b.count > 1 && { count: b.count }) });
      Object.assign(b, { count: 0, name: "", targets: new Set() });
    }
    if (!doneCount) return;
    notifyTransfer(doneCount === 1 ? doneName : tr("transfers.doneMany", { count: doneCount }), tr("settings.notifyTransfer"));
    doneCount = 0;
  });
  // A transfer that gets no data sends no events either: its speed must still fall
  const anyRunning = $derived(transfers.some((t) => t.status === "running"));
  $effect(() => {
    if (!anyRunning) return;
    const id = setInterval(() => {
      const now = Date.now();
      for (const t of runningById.values()) {
        const last = samples.get(t.id);
        if (last && now - last.at >= QUIET_MS) sample(t, last.done, now);
      }
    }, 1_000);
    return () => clearInterval(id);
  });
  // When parallelism grows, waiting ones start at once (not on the first run: enqueueing already starts them)
  $effect(() => {
    const n = settings.transferParallel;
    if (n > parallel) untrack(() => pump());
    parallel = n;
  });
  // The speed limit is shared by all transfers; applied to running ones immediately too
  $effect(() => {
    const next = wantedLimits();
    if (next === limits) return;
    const [down, up] = next.split("/").map(Number);
    const before = limits;
    limits = next;
    api.transferSetLimits(down, up).catch((e) => {
      if (limits === next) limits = before;
      console.error("failed to apply speed limit:", e);
    });
  });
  $effect(() => {
    writeStore(PAUSED_KEY, speedLimit.paused ? "1" : null);
  });
});

const runningById = new Map<string, Transfer>();
const runningTransfer = (id: string): Transfer | undefined => {
  const t = runningById.get(id);
  return t?.status === "running" ? t : undefined;
};

/** Running transfers: the first byte count each reported in this run, so where the run began */
const runStart = new Map<string, number>();

/** Whether a failed run got the file further, so that its tries start over. A run that sent everything again counts only
 * if much of it is new; one that went on from the kept part needs a small step. Both steps bound the number of runs. */
function gotFurther(t: Transfer): boolean {
  const gain = t.done - (t.mark ?? 0);
  // One report only: where the run began is not known
  const sent = t.done - (runStart.get(t.id) ?? 0) || t.done;
  return gain > 0 && gain >= Math.min(t.total / 20, 1024 * 1024) && gain >= sent / 4;
}

/** Transfers report ten times a second each, but not together: drawn one by one, eight of them redraw the list in every frame */
const REDRAW_MS = 100;
const unshown = new Map<string, { p: TransferProgressEvent; at: number }>();
let shownAt = 0;
let showTimer: ReturnType<typeof setTimeout> | undefined;
export function showProgress(): void {
  clearTimeout(showTimer);
  showTimer = undefined;
  shownAt = Date.now();
  for (const { p, at } of unshown.values()) applyProgress(p, at);
  unshown.clear();
}

function applyProgress(p: TransferProgressEvent, at: number): void {
  const t = runningTransfer(p.transferId);
  if (!t) return;
  if (startPending.delete(t.id)) t.resumedDone = p.done;
  if (p.checking) t.checking = true;
  else {
    // What was checked did not cross the line now: speed and time left count from here
    if (t.checking) {
      t.checking = false;
      t.resumedDone = p.done;
      samples.delete(t.id);
    }
    sample(t, p.done, at);
  }
  t.done = p.done;
  t.total = p.total;
  t.current = p.current;
}

function listenProgress(): Promise<unknown> {
  progressListener ??= onTransferProgress((p) => {
    const at = Date.now();
    if (!p.checking && !runStart.has(p.transferId) && runningTransfer(p.transferId)) runStart.set(p.transferId, p.done);
    const wait = shownAt + REDRAW_MS - at;
    unshown.set(p.transferId, { p, at });
    // The first event and the end of a check set the byte count that speed is measured from: the next one must not replace them
    if (wait <= 0 || wait > REDRAW_MS || startPending.has(p.transferId) || runningTransfer(p.transferId)?.checking) showProgress();
    else showTimer ??= setTimeout(showProgress, wait);
  }).catch((e) => {
    progressListener = null;
    console.error("Could not set up the transfer-progress listener", e);
  });
  scanListener ??= onTransferScan((e) => {
    const t = runningTransfer(e.transferId);
    if (!t) return;
    t.files = e.files;
    // Only the first plan: after a pause the files that are already done would count as skipped too
    if (e.skipped && !t.paths) t.skippedByPolicy = (t.skippedByPolicy ?? 0) + e.skipped;
    if (e.paths) t.paths = e.paths;
  }).catch((e) => {
    scanListener = null;
    console.error("Could not set up the transfer-scan listener", e);
  });
  return Promise.all([progressListener, scanListener]);
}

export function enqueue(
  t: Pick<Transfer, "connId" | "dstConnId" | "direction" | "from" | "to" | "name" | "protocol" | "etag" | "preserveLinks" | "policy" | "skippedByPolicy" | "parentId"> & { resume?: boolean; total?: number },
  onDone?: () => void,
  held = false,
  id: string = crypto.randomUUID(),
): Transfer {
  void listenProgress();
  if (!held) markBatch(t.dstConnId && t.dstConnId !== t.connId ? [t.connId, t.dstConnId] : [t.connId]);
  const index = transfers.length;
  transfers.push({ resume: false, ...t, preserveLinks: t.preserveLinks ?? settings.preserveLinks, id, status: held ? "paused" : "queued", done: 0, total: t.total ?? 0, current: "", error: null, startedAt: 0, resumedDone: 0, rate: 0, attempt: 0, retryAt: null });
  if (onDone) onFinish.set(id, onDone);
  pumpSoon();
  return transfers[index];
}

/** Target file identity: local path for downloads (case-folded where the file system is), otherwise target connection + remote path */
const destKey = (t: Transfer): string =>
  t.direction === "download"
    ? `local:${caseInsensitiveLocal(t.to) ? t.to.toLowerCase() : t.to}`
    : `${t.direction === "remote" ? t.dstConnId : t.connId}:${t.to}`;

/** Whether the transfer uses this connection as source or target */
const usesConn = (t: Transfer, connId: string): boolean => t.connId === connId || t.dstConnId === connId;

export function mirrorBlocked(connId: string): boolean {
  return transfers.some((job) =>
    (usesConn(job, connId) || job.direction === "download") &&
    (job.status === "running" || job.status === "queued" || job.status === "paused" || job.retryAt !== null));
}


// The backend rejects transfer commands while the vault is locked; the queue waits so it doesn't fail
let held = false;

/** The queue waits when the vault locks and continues where it left off when it unlocks */
export function holdTransfers(on: boolean): void {
  held = on;
  if (!on) pump();
}

/** Connections a transfer loads: its source, and the target too for a server-to-server copy */
const connsOf = (t: Transfer): string[] => (t.dstConnId && t.dstConnId !== t.connId ? [t.connId, t.dstConnId] : [t.connId]);

const profileLimit = (c: string) => app.profiles.find((p) => p.id === app.connections[c]?.profileId)?.maxTransfers;
/** Transfers (and FTP folder download sessions) a connection may run at once: its profile's maxTransfers, else the setting */
const connLimit = (c: string): number => profileLimit(c) || settings.transferParallel;

/** Files up to this size cost round trips, not bandwidth: more of them run at once (as inside an SFTP folder transfer) */
const SMALL = 1024 * 1024;
const SMALL_LANES = 8;
/** Not over FTP, where each one is another login */
const isSmall = (t: Transfer): boolean => t.total > 0 && t.total <= SMALL && protocolOf(t) !== "ftp";
/** The same for small files; a limit the user set for the profile or lowered to 1 holds for them too */
const smallLimit = (c: string): number =>
  profileLimit(c) || (settings.transferParallel > 1 ? Math.max(SMALL_LANES, settings.transferParallel) : 1);

/** What pump has to look at: walking thousands of rows after each finished file would delay the next one. Built again
 * when a row is queued, moved, added or removed; rows that left the queue otherwise are seen by their status */
let schedule: { rows: number; waiting: Transfer[]; running: Set<Transfer>; conns: Set<string>; small: Set<string> } | null = null;
function currentSchedule() {
  if (schedule?.rows === transfers.length) return schedule;
  const waiting = transfers.filter((t) => t.status === "queued");
  return (schedule = {
    rows: transfers.length,
    waiting,
    running: new Set(transfers.filter((t) => t.status === "running")),
    conns: new Set(waiting.flatMap(connsOf)),
    small: new Set(waiting.filter(isSmall).flatMap(connsOf)),
  });
}

function pump(): void {
  if (held) return;
  // Each connection runs up to transferParallel transfers (or its profile's maxTransfers), so one busy server does
  // not stall the others
  const s = currentSchedule();
  const running = new Map<string, number>();
  const runningDests = new Set<string>();
  const count = (t: Transfer) => {
    for (const c of connsOf(t)) running.set(c, (running.get(c) ?? 0) + 1);
    runningDests.add(destKey(t));
  };
  for (const t of s.running) {
    if (t.status === "running") count(t);
    else s.running.delete(t);
  }
  const limits = new Map([...s.conns].map((c) => [c, connBlocked(c) ? [0, 0] : [connLimit(c), smallLimit(c)]]));
  const full = (c: string, small: boolean) => (running.get(c) ?? 0) >= (limits.get(c)?.[small ? 1 : 0] ?? 0);
  const connsFull = () => [...s.conns].every((c) => full(c, s.small.has(c)));
  let allFull = connsFull();
  for (let i = 0; i < s.waiting.length && !allFull; i++) {
    const t = s.waiting[i];
    if (t.status !== "queued") {
      s.waiting.splice(i--, 1);
      continue;
    }
    const small = isSmall(t);
    if (connsOf(t).some((c) => full(c, small))) continue;
    // Two transfers must not write the same target file at once
    if (runningDests.has(destKey(t))) continue;
    count(t);
    s.running.add(t);
    void run(t);
    allFull = connsFull();
  }
}

let pumpQueued = false;
/** One pump for all the transfers queued in the same tick: the first one walks the whole list */
function pumpSoon(): void {
  schedule = null;
  if (pumpQueued) return;
  pumpQueued = true;
  queueMicrotask(() => {
    pumpQueued = false;
    pump();
  });
}

async function run(t: Transfer): Promise<void> {
  const { connId, dstConnId } = t;
  const gen = logGen;
  const total = t.total;
  cancelRequested.delete(t.id);
  pauseRequested.delete(t.id);
  t.status = "running";
  runningById.set(t.id, t);
  t.startedAt = Date.now();
  t.resumedDone = t.done;
  t.rate = 0;
  t.stalled = false;
  t.checking = false;
  t.retryAt = null;
  samples.delete(t.id);
  const proto = protocolOf(t);
  if (proto === "ftp") startPending.add(t.id);
  t.error = null;
  failedAt.delete(t.id);
  try {
    await listenProgress();
    if (cancelRequested.has(t.id)) {
      discard(t.id);
      t.status = "cancelled";
      return;
    }
    if (pauseRequested.has(t.id)) {
      t.status = "paused";
      setResume(t);
      return;
    }
    if (proto === "ftp") {
      const policy = t.policy ?? "overwrite";
      if (t.direction === "upload") await api.ftpUpload(t.connId, t.from, t.to, t.id, policy, t.resume, connLimit(t.connId));
      else await api.ftpDownload(t.connId, t.from, t.to, t.id, policy, t.resume, connLimit(t.connId));
    } else if (proto === "s3") {
      if (t.direction === "upload") await api.s3Upload(t.connId, t.from, t.to, t.id, t.etag === "" && !maybeStored.has(t.id));
      else await api.s3Download(t.connId, t.from, t.to, t.id);
    } else if (proto === "webdav") {
      if (t.direction === "upload") await api.webdavUpload(t.connId, t.from, t.to, t.id, t.etag, maybeStored.has(t.id));
      else await api.webdavDownload(t.connId, t.from, t.to, t.id);
    } else if (t.direction === "upload") await api.sftpUpload(t.connId, t.from, t.to, t.id, t.resume, t.policy, t.preserveLinks);
    else if (t.direction === "remote") {
      // A remote copy without a target connection must not fall back to a download
      if (!t.dstConnId) throw new Error("dstConnId missing");
      await api.sftpRemoteCopy(t.connId, t.from, t.dstConnId, t.to, t.id, t.resume, t.preserveLinks);
    } else await api.sftpDownload(t.connId, t.from, t.to, t.id, t.resume, t.policy, t.preserveLinks);
    showProgress();
    t.status = "done";
    maybeStored.delete(t.id);
    // The target is a new file now: waiting jobs for it were queued with the ETag of the old one
    if (t.direction === "upload")
      for (const x of transfers) if (x !== t && x.etag !== undefined && x.status !== "running" && destKey(x) === destKey(t)) x.etag = undefined;
    for (const c of [undefined, ...connsOf(t)]) batchDone.get(c)?.add(t);
    if (t.total) t.done = t.total;
    doneCount++;
    doneName = t.name;
  } catch (e) {
    showProgress();
    // The backend files a stopped SFTP transfer's part under the connections it started on; if a reconnect replaced them
    // meanwhile, its rebind came too early for this part
    if (proto === "sftp")
      for (const [old, now] of [[connId, t.connId], [dstConnId, t.dstConnId]])
        if (old && now && old !== now) await api.transferRebindConn(old, now).catch(() => {});
    if (cancelRequested.has(t.id) && !movedAside(e)) {
      // SFTP: a stop on a connection that no longer answers leaves the part to be deleted later
      if (proto === "sftp" || pauseRequested.has(t.id) || e === PAUSED) discard(t.id);
      t.status = "cancelled";
      warnIncomplete(t);
    } else if ((pauseRequested.has(t.id) && !movedAside(e)) || e === PAUSED) {
      t.status = "paused";
      setResume(t);
    } else {
      t.status = "error";
      t.error = typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
      failedAt.set(t.id, Date.now());
      const { kind } = classify(t.error);
      if (!LOST_REPLY.has(kind)) maybeStored.delete(t.id);
      else if (t.done >= t.total) maybeStored.add(t.id);
      // A big file may lose its connection many times: only drops without progress in between use up the tries
      if (LOST_REPLY.has(kind) && canPauseTransfer(t)) {
        // Another size: the source changed and the old count says nothing about it. This run does not start the tries
        // over, or a file that keeps growing would be sent for ever
        if (t.total !== total) t.mark = t.done;
        else if (gotFurther(t)) {
          t.attempt = 0;
          t.mark = t.done;
        }
      }
      const delay = RETRY_DELAYS[kind]?.[t.attempt];
      if (delay === undefined) {
        reportFailure(t);
        warnIncomplete(t);
      } else scheduleRetry(t, delay);
    }
  } finally {
    runningById.delete(t.id);
    runStart.delete(t.id);
    t.rate = 0;
    t.elapsed = (t.elapsed ?? 0) + (Date.now() - t.startedAt);
    samples.delete(t.id);
    // A partial file may be at the target after cancel/error too: refresh the listing anyway
    // A paused transfer still gets the completion callback when resumed
    if (t.status !== "paused") {
      autoPaused.delete(t.id);
      // A failure waiting for its automatic retry is logged once its final attempt ends
      if (t.retryAt === null && gen === logGen) record(t);
      onFinish.get(t.id)?.();
      announceEnd(t);
      // A failed or cancelled job may be retried/restarted and needs it again; removing it from the list drops it
      if (t.status === "done") onFinish.delete(t.id);
    }
    cancelRequested.delete(t.id);
    startPending.delete(t.id);
    pauseRequested.delete(t.id);
    // A pause that completed after its connection was already rebound (manual reconnect) resumes here
    if (canAutoResume(t)) resumeTransfer(t.id);
    pump();
  }
}

/** Panes showing the target refresh, also ones opened after the transfer began (a reconnect rebuilds them) */
function announceEnd(t: Transfer): void {
  const detail: TransferEnd = { connId: t.direction === "download" ? null : (t.dstConnId ?? t.connId), to: t.to };
  window.dispatchEvent(new CustomEvent(TRANSFER_END, { detail }));
}
export const TRANSFER_END = "xaxa:transfer-end";
/** connId: null for a local target */
export type TransferEnd = { connId: string | null; to: string };

function scheduleRetry(t: Transfer, delay: number): void {
  t.retryAt = Date.now() + delay;
  retryTimers.set(t.id, setTimeout(() => {
    retryTimers.delete(t.id);
    if (t.status !== "error") return;
    t.attempt++;
    requeue(t);
    pump();
  }, delay));
}

/** Failures less than this apart share one toast; each failure extends the window */
const FAIL_BURST_MS = 3_000;
let burst: { count: number; until: number; message: string; timer?: ReturnType<typeof setTimeout> } | null = null;

/** One toast per burst of failures (updated as more fail) and one OS notification when the burst ends */
function reportFailure(t: Transfer): void {
  const now = Date.now();
  const kind = classify(t.error ?? "").kind;
  // An unknown error has no better title than its own text
  const reason = kind === "unknown" ? errorText(t.error) : kindTitle(kind);
  if (burst && now < burst.until) {
    burst.count++;
    const old = toasts.find((x) => x.kind === "error" && x.message === burst!.message);
    if (old) dismiss(old.id);
    burst.message = tr("transfers.failedMany", { count: burst.count });
  } else burst = { count: 1, until: 0, message: `${t.name}: ${reason}` };
  const b = burst;
  b.until = now + FAIL_BURST_MS;
  // The notification waits for the burst's real end so it carries the final count
  clearTimeout(b.timer);
  b.timer = setTimeout(() => {
    notifyTransfer(b.count === 1 ? t.name : b.message, b.count === 1 ? reason : tr("transfers.failedNotify"));
    if (burst === b) burst = null;
  }, FAIL_BURST_MS);
  toast(b.message, "error");
}

const byId = (id: string): Transfer | undefined => transfers.find((x) => x.id === id);

export async function cancelTransfer(id: string): Promise<void> {
  const t = byId(id);
  if (t) await cancel(t);
}

export function cancelTransfers(list: Transfer[]): void {
  const waiting = list.filter(cancelWaiting);
  if (waiting.length) record(...waiting);
  for (const t of list) if (t.status === "running") void cancel(t);
}

/**
 * After the last try or a cancel: most servers keep the old file until a WebDAV upload is complete, some write into it
 * and are left with a part that looks like the file. It may be someone else's by now, so it is only reported.
 */
function warnIncomplete(t: Transfer): void {
  if (protocolOf(t) !== "webdav" || t.direction !== "upload" || !t.startedAt) return;
  api.webdavUploadLeft(t.connId, t.to, t.id).then(
    (left) => left && toast(tr("transfers.incompleteLeft", { name: t.name }), "error"),
    // Without a connection nothing is known about the file
    (e) => classify(String(e)).key === "err.webdav.moveKept" && toast(`${t.name}: ${errorText(e)}`, "error"),
  );
}

/** Cancels a transfer that is not running; the caller logs it */
function cancelWaiting(t: Transfer): boolean {
  if (t.status !== "queued" && t.status !== "paused" && (t.status !== "error" || t.retryAt === null)) return false;
  autoPaused.delete(t.id);
  cancelRetry(t);
  // The kept partial file (.part) is no longer needed
  if (t.status !== "queued" || t.startedAt) discard(t.id);
  t.status = "cancelled";
  warnIncomplete(t);
  return true;
}

async function cancel(t: Transfer): Promise<void> {
  const { id } = t;
  if (cancelWaiting(t)) return record(t);
  autoPaused.delete(id);
  if (t.status !== "running") return;
  cancelRequested.add(id);
  try {
    await stop(t);
  } catch (e) {
    cancelRequested.delete(id);
    toast(tr("transfers.cancelFailed", { error: errorText(e) }), "error");
  }
}

/** Whether the user can pause this transfer: S3/WebDAV cannot resume, so they only offer cancel */
export const canPauseTransfer = (t: Transfer): boolean => canPause(protocolOf(t));

function setResume(t: Transfer): void {
  if (canPauseTransfer(t)) t.resume = true;
  else {
    t.resume = false;
    t.done = 0;
  }
}

/** Stops a running transfer keeping its partial file; a waiting one leaves the queue but stays in the list */
export async function pauseTransfer(id: string): Promise<void> {
  const t = byId(id);
  if (t) await pause(t);
}

export function pauseTransfers(list: Transfer[]): void {
  for (const t of list) void pause(t);
}

async function pause(t: Transfer): Promise<void> {
  if (!canPauseTransfer(t)) return;
  const { id } = t;
  autoPaused.delete(id);
  if (t.status === "queued" || (t.status === "error" && t.retryAt !== null)) {
    if (t.status === "error") t.resume = true;
    cancelRetry(t);
    t.status = "paused";
    t.error = null;
    return;
  }
  if (t.status !== "running") return;
  pauseRequested.add(id);
  try {
    await (protocolOf(t) === "ftp" ? api.ftpTransferPause(id) : api.transferPause(id));
  } catch (e) {
    pauseRequested.delete(id);
    toast(tr("transferQueue.pauseFailed", { error: errorText(e) }), "error");
  }
}

function requeue(t: Transfer): void {
  markBatch(connsOf(t));
  autoPaused.delete(t.id);
  cancelRetry(t);
  if (t.status === "error") setResume(t);
  t.status = "queued";
  t.error = null;
  schedule = null;
}

/** Queues a paused or failed transfer to resume from its partial file; the automatic retry budget starts over */
export function resumeTransfer(id: string): void {
  const t = byId(id);
  if (t) resumeTransfers([t]);
}

/** Queues them all before the first one starts: a start walks the whole queue */
export function resumeTransfers(list: Transfer[]): void {
  for (const t of list) {
    if (t.status !== "paused" && t.status !== "error") continue;
    t.attempt = 0;
    t.mark = 0;
    requeue(t);
  }
  pump();
}

/** A WebDAV upload that stopped because the target exists or changed: it can go again without that check */
export const canOverwrite = (t: Transfer): boolean =>
  t.status === "error" && t.etag !== undefined && classify(t.error ?? "").key === "err.fs.exists";

export function overwriteTransfer(id: string): void {
  const t = byId(id);
  if (!t || !canOverwrite(t)) return;
  t.etag = undefined;
  resumeTransfer(id);
}

/** Runs a failed transfer now instead of waiting for its automatic retry */
export const retryNow = (id: string): void => resumeTransfer(id);

/** Runs a failed, paused or cancelled transfer again from zero (its partial file is overwritten) */
export function restartTransfer(id: string): void {
  const t = byId(id);
  if (t) restartTransfers([t]);
}

export function restartTransfers(list: Transfer[]): void {
  for (const t of list) {
    if (t.status !== "paused" && t.status !== "error" && t.status !== "cancelled") continue;
    t.attempt = 0;
    t.mark = 0;
    markBatch(connsOf(t));
    autoPaused.delete(t.id);
    cancelRetry(t);
    Object.assign(t, { status: "queued", error: null, resume: false, done: 0, resumedDone: 0, elapsed: 0 });
  }
  schedule = null;
  pump();
}

/** Path below a transfer root; rel uses "/" separators, turned into backslashes under a Windows local root */
const below = (root: string, rel: string): string => joinPath(root, isWinPath(root) ? rel.replaceAll("/", "\\") : rel);

/** Whether a failed folder entry may be transferred again */
const NON_RETRYABLE = new Set<ErrorKind>(["unsafeName", "specialEntry"]);
const retryable = (i: FailedItem): boolean => !NON_RETRYABLE.has(classify(i.error).kind);
/** Whether running a failed transfer again can change anything: not if only unretryable entries are left, or if the
 * target exists and has to be overwritten */
export function canRetryFailed(t: Transfer): boolean {
  if (t.status !== "error" || canOverwrite(t)) return false;
  const items = failedItems(t.error);
  return !items.length || items.some(retryable);
}

/**
 * Queues the failed entries of a partial folder transfer (all, or only rels) as single-file transfers while keeping
 * the parent folder transfer in the list so already-completed files and total stats remain visible.
 */
export function retryFailedItems(id: string, rels?: string[]): void {
  const t = byId(id);
  if (t?.status !== "error" || !t.error) return;
  const items = failedItems(t.error);
  const picked = items.filter((i) => retryable(i) && (!rels || rels.includes(i.rel)));
  if (!picked.length) return;
  const onDone = onFinish.get(t.id);
  for (const { rel } of picked) {
    const { connId, dstConnId, direction, protocol, policy } = t;
    enqueue({ connId, dstConnId, direction, protocol, policy, from: below(t.from, rel), to: below(t.to, rel), name: rel, preserveLinks: t.preserveLinks, parentId: t.id }, onDone);
  }
  t.retried = (t.retried ?? 0) + picked.length;
  const left = items.filter((i) => !picked.includes(i));
  const [key, json] = t.error.split(/\|(.*)/s);
  const params = JSON.parse(json) as Record<string, unknown>;
  // count also covers entries beyond the backend's item cap and ones failedItems dropped
  const count = Math.max(left.length, Number(params.count) - picked.length || 0);
  if (!count) {
    t.status = "done";
    t.error = null;
    t.finishedAt ??= Date.now();
    onFinish.delete(t.id);
    return;
  }
  t.error = `${key}|${JSON.stringify({ ...params, ...skippedParams(count, left) })}`;
}

/** The backend's *.skipped params for the entries still failed (names: the first 3 base names) */
const skippedParams = (count: number, left: FailedItem[]) => ({
  count,
  names: left.slice(0, 3).map((i) => i.rel.split("/").at(-1)).join(", "),
  items: JSON.stringify(left),
});

export function pauseAll(connId: string): void {
  for (const t of transfers) if (usesConn(t, connId)) void pause(t);
}

export function resumeAll(connId: string): void {
  resumeTransfers(transfers.filter((t) => usesConn(t, connId) && t.status === "paused"));
}

/** Retries a connection's failed jobs: only the failed entries of a partial folder job, the others resume */
export function retryFailed(connId: string): void {
  const partial: Transfer[] = [];
  const whole: Transfer[] = [];
  for (const t of transfers) if (usesConn(t, connId) && canRetryFailed(t)) (failedItems(t.error).length ? partial : whole).push(t);
  for (const t of partial) retryFailedItems(t.id);
  resumeTransfers(whole);
}

/**
 * Moves a waiting transfer past the previous/next waiting one in `connId`'s queue (default: its source connection).
 * A server-to-server copy waits in both connections' queues, so the list it is moved in chooses which one applies.
 * Only the neighbor changes side of the transfer; moving it in place keeps the transfer's order in other queues.
 */
export function moveTransfer(id: string, delta: -1 | 1, connId?: string): void {
  const i = transfers.findIndex((x) => x.id === id);
  const t = transfers[i];
  if (t?.status !== "queued") return;
  schedule = null;
  const c = connId ?? t.connId;
  let j = i + delta;
  while (j >= 0 && j < transfers.length && (!usesConn(transfers[j], c) || transfers[j].status !== "queued")) j += delta;
  if (j < 0 || j >= transfers.length) return;
  // Swapping is only safe when no item of the transfer's other queues lies between: crossing one would also
  // change its order there (e.g. a server-to-server copy moved in its target's queue changing the source's).
  const otherConns = connsOf(t).filter((x) => x !== c);
  for (let k = Math.min(i, j) + 1; k < Math.max(i, j); k++)
    if (otherConns.some((x) => usesConn(transfers[k], x))) {
      // Move only the neighbor to the other side of the transfer; every other item keeps its relative order
      const [neighbor] = transfers.splice(j, 1);
      transfers.splice(i, 0, neighbor);
      return;
    }
  [transfers[i], transfers[j]] = [transfers[j], transfers[i]];
}

/** Moves a waiting transfer before all others that wait in `connId`'s queue */
export function moveTransferTop(id: string, connId: string): void {
  const i = transfers.findIndex((x) => x.id === id);
  const t = transfers[i];
  const waits = (x: Transfer) => x.status === "queued" && usesConn(x, connId);
  const first = transfers.findIndex(waits);
  if (t?.status !== "queued" || first < 0 || first >= i) return;
  schedule = null;
  const others = connsOf(t).filter((c) => c !== connId);
  const between = transfers.slice(first, i);
  // As in moveTransfer: its place in its other queue stays, so the ones before it move behind it instead
  if (between.some((x) => others.some((c) => usesConn(x, c)))) {
    const rows = [...between.filter((x) => !waits(x)), t, ...between.filter(waits)];
    rows.forEach((x, k) => (transfers[first + k] = x));
  } else {
    transfers.splice(i, 1);
    transfers.splice(first, 0, t);
  }
}

const discard = (id: string): void => void api.transferDiscard(id).catch(() => {});

/** Stops a running transfer and deletes its partial file */
const stop = (t: Transfer): Promise<void> => (protocolOf(t) === "ftp" ? api.ftpTransferCancel(t.id) : api.transferCancel(t.id));

const CLEARED: Record<"done" | "failed" | "finished", TransferStatus[]> = {
  done: ["done"],
  failed: ["error"],
  finished: ["done", "error", "cancelled"],
};

/** Removes the listed transfers that are not active (done, failed or cancelled) */
export function removeTransfers(ids: string[]): void {
  const idSet = new Set(ids);
  removeWhere((t) => idSet.has(t.id) && CLEARED.finished.includes(t.status));
}

/** Removes a connection's completed ("done"), failed ("failed") or all three kinds of ended ("finished") transfers */
export function clearTransfers(connId: string, which: keyof typeof CLEARED): void {
  // A failure waiting for its automatic retry is still in the queue
  removeWhere((t) => usesConn(t, connId) && t.retryAt === null && CLEARED[which].includes(t.status));
}

export const clearFinished = (connId: string): void => clearTransfers(connId, "finished");

/** Takes them out in one pass: a splice for each would move thousands of rows thousands of times */
function takeOut(gone: Set<Transfer>): void {
  if (!gone.size) return;
  let n = 0;
  for (let i = 0; i < transfers.length; i++) {
    const t = transfers[i];
    if (gone.has(t)) continue;
    if (n !== i) transfers[n] = t;
    n++;
  }
  transfers.length = n;
}

function removeWhere(match: (t: Transfer) => boolean): void {
  const gone = new Set<Transfer>();
  for (let i = transfers.length - 1; i >= 0; i--) {
    const t = transfers[i];
    if (!match(t)) continue;
    // A failed transfer's partial file was kept for retry; it is deleted once removed from the list
    if (t.status === "error") {
      discard(t.id);
      // A failure waiting for its automatic retry was not logged yet
      if (t.retryAt !== null) record(t);
    }
    cancelRetry(t);
    onFinish.delete(t.id);
    autoPaused.delete(t.id);
    failedAt.delete(t.id);
    maybeStored.delete(t.id);
    gone.add(t);
  }
  takeOut(gone);
}

/**
 * Queue totals of one connection (or all); rate = running speeds summed, eta in seconds for the unfinished bytes.
 * pct/eta count running and queued jobs (also ones waiting for an automatic retry) with a known size, plus jobs done
 * since the queue was last idle so a finished big job doesn't make pct jump back; paused jobs are left out.
 */
export function transferSummary(connId?: string, base = connId === undefined ? allTransfers : transferCounts(connId)) {
  const { running, busy, doneBytes, totalBytes, ...s } = base;
  let done = doneBytes;
  let total = totalBytes;
  let rate = 0;
  let knownRate = 0;
  for (const t of running) {
    rate += t.rate;
    if (t.total <= 0) continue;
    done += Math.min(Math.max(0, t.done), t.total);
    total += t.total;
    knownRate += t.rate;
  }
  return {
    ...s,
    active: running.length,
    rate,
    pct: busy && total ? Math.min(100, (done / total) * 100) : 0,
    eta: knownRate > 0 ? Math.max(0, total - done) / knownRate : null,
  };
}

/** The part of transferSummary that walks the whole queue: it reads no progress, so a derived one reruns only when a
 * transfer changes state, not with every progress event */
export function transferCounts(connId?: string) {
  const s = { running: [] as Transfer[], busy: false, queued: 0, paused: 0, failed: 0, partial: 0, done: 0, doneBytes: 0, totalBytes: 0 };
  for (const t of transfers) {
    if (connId !== undefined && !usesConn(t, connId)) continue;
    const { status } = t;
    if (status === "running") {
      s.running.push(t);
      s.busy = true;
      continue;
    }
    const waiting = status === "queued" || t.retryAt !== null;
    // One waiting for its automatic retry counts as queued, not failed
    if (waiting) s.queued++;
    else if (status === "paused") s.paused++;
    else if (status === "done") s.done++;
    else if (status === "error") {
      if (classify(t.error ?? "").kind === "partial") s.partial++;
      else s.failed++;
    }
    s.busy ||= waiting;
    if (t.total > 0 && (waiting || (status === "done" && batchDone.get(connId)?.has(t)))) {
      s.doneBytes += Math.min(Math.max(0, t.done), t.total);
      s.totalBytes += t.total;
    }
  }
  return s;
}

/** Walking a longer queue takes milliseconds, and each file changes state a few times */
const LONG_QUEUE = 500;
const COUNTS_MS = 250;
const recount = $state({ n: 0 });
let recountTimer: ReturnType<typeof setTimeout> | undefined;
let counted = { at: -Infinity, counts: undefined as ReturnType<typeof transferCounts> | undefined };
/** The whole queue's counts, for a long queue at most every COUNTS_MS; the last change always gets counted */
const allTransfers = $derived.by(() => {
  void recount.n;
  const rest = counted.at + COUNTS_MS - Date.now();
  if (transfers.length < LONG_QUEUE || !counted.counts || rest <= 0 || rest > COUNTS_MS)
    counted = { at: Date.now(), counts: transferCounts() };
  else
    recountTimer ??= setTimeout(() => {
      recountTimer = undefined;
      recount.n++;
    }, rest);
  return counted.counts!;
});

/** On a temporary disconnect, stops non-running transfers without removing them; they can resume after reconnecting. */
export function pauseConnTransfers(connId: string): void {
  deadConns.add(connId);
  const now = Date.now();
  for (const t of transfers) {
    if (!usesConn(t, connId)) continue;
    if (t.status === "error" && !movedAside(t.error) && (t.retryAt !== null || now - (failedAt.get(t.id) ?? -Infinity) < CLOSE_GRACE_MS)) {
      // Failed by the same disconnect just before the close event arrived, or waiting for an automatic retry:
      // resume it with the others
      failedAt.delete(t.id);
      cancelRetry(t);
      t.status = "paused";
      setResume(t);
      t.error = null;
      autoPaused.add(t.id);
    } else if (t.status === "queued") {
      t.status = "paused";
      t.error = null;
      autoPaused.add(t.id);
    } else if (t.status === "running" && !pauseRequested.has(t.id)) {
      autoPaused.add(t.id);
      // Leave the status to run()'s catch block: avoids a double-start race and sets resume = true.
      pauseRequested.add(t.id);
      // S3/WebDAV only honour a cancel: stopped, they start over after the reconnect
      const halt = !canPauseTransfer(t) ? stop(t) : protocolOf(t) === "ftp" ? api.ftpTransferPause(t.id) : api.transferPause(t.id);
      void halt.catch(() => {});
    }
  }
}

/** Connections replaced by a reconnect in this app run: old id → new id */
const rebound = new Map<string, string>();
/** The id a connection has now, after any reconnects */
export function currentConn(id: string): string {
  for (let next = rebound.get(id); next !== undefined; next = rebound.get(id)) id = next;
  return id;
}

/**
 * On reconnect, moves the old connection's waiting/paused transfers and history to the new connId and resumes the ones the
 * disconnect paused (ones the user paused stay paused). A server-to-server copy resumes only once both of its
 * connections are back, and nothing resumes if the new connection drops while the backend rebind is in flight.
 * A transfer whose pause is still pending here resumes from run() once the pause completes.
 */
export function rebindConnTransfers(oldConnId: string, newConnId: string): void {
  rebound.set(oldConnId, newConnId);
  const batch = batchDone.get(oldConnId);
  if (batch) batchDone.set(newConnId, batch);
  batchDone.delete(oldConnId);
  deadConns.delete(oldConnId);
  deadConns.delete(newConnId);
  schedule = null;
  for (const t of transfers) {
    if (t.connId === oldConnId) t.connId = newConnId;
    if (t.dstConnId === oldConnId) t.dstConnId = newConnId;
  }
  for (const entry of transferLog) {
    if (entry.connId === oldConnId) entry.connId = newConnId;
    if (entry.dstConnId === oldConnId) entry.dstConnId = newConnId;
  }
  // Remote .part state is keyed by connection: resume only once the backend has moved it (else the upload restarts at 0).
  rebinding.add(newConnId);
  void Promise.resolve(api.transferRebindConn?.(oldConnId, newConnId))
    .catch(() => {})
    .then(() => {
      rebinding.delete(newConnId);
      resumeTransfers(transfers.filter((t) => usesConn(t, newConnId) && canAutoResume(t)));
      pump();
    });
}

/** Clears transfers and completion callbacks of a connection when it closes; resolves once their partial files
 * are cleaned up (an FTP upload part is deleted over the connection, so it must stay open until then) */
export function dropConnTransfers(connId: string): Promise<void> {
  batchDone.delete(connId);
  deadConns.delete(connId);
  const cleanup: Promise<unknown>[] = [];
  const gone = new Set<Transfer>();
  for (let i = transfers.length - 1; i >= 0; i--) {
    const t = transfers[i];
    if (!usesConn(t, connId)) continue;
    onFinish.delete(t.id);
    autoPaused.delete(t.id);
    failedAt.delete(t.id);
    maybeStored.delete(t.id);
    // A failure waiting for its automatic retry was not logged yet
    if (t.retryAt !== null) record(t);
    cancelRetry(t);
    if (t.status === "running") {
      // Running ones leave the list too: no UI is left to clean up the closed connection's list; run() finishes with its own copy
      runningById.delete(t.id);
      cancelRequested.add(t.id);
      cleanup.push(stop(t).catch(() => {}));
    } else if (t.status === "paused" || t.status === "error" || (t.status === "queued" && t.startedAt)) {
      cleanup.push(api.transferDiscard(t.id).catch(() => {}));
    }
    gone.add(t);
  }
  takeOut(gone);
  return Promise.all(cleanup).then(() => {});
}
