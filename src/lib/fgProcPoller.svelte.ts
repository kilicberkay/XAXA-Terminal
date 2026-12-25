/**
 * Shared batched foreground-process poller for local terminal panes (Linux `/proc/<pid>/stat`).
 * Consolidates all panes into a single `localTermFgProc` IPC call every 3s, pauses when the
 * vault is locked or the document is hidden, and is a no-op on non-Linux platforms.
 */
import { api } from "./api";
import { app } from "./app.svelte";

export const FG_PROC_POLL_MS = 3000;
const MAX_BATCH = 64;

const isLinux =
  typeof navigator !== "undefined" && /Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent);

type FgProcCallback = (proc: string | null) => void;

const listeners = new Map<string, FgProcCallback>();
let timer: ReturnType<typeof setInterval> | undefined;
let inFlight = false;
let visibilityAttached = false;

function isPollable(): boolean {
  if (!isLinux) return false;
  if (listeners.size === 0) return false;
  if (app.vault === "locked") return false;
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return false;
  if (typeof api.localTermFgProc !== "function") return false;
  return true;
}

async function pollOnce(): Promise<void> {
  if (inFlight || !isPollable()) return;
  inFlight = true;
  try {
    const allIds = [...listeners.keys()];
    for (let i = 0; i < allIds.length; i += MAX_BATCH) {
      if (!isPollable()) break;
      const batch = allIds.slice(i, i + MAX_BATCH);
      const map = await api.localTermFgProc(batch).catch(() => null);
      if (!map) continue;
      for (const id of batch) {
        const cb = listeners.get(id);
        if (cb) cb(map[id] ?? null);
      }
    }
  } finally {
    inFlight = false;
  }
}

function startTimer(): void {
  if (!timer && listeners.size > 0 && (typeof document === "undefined" || document.visibilityState === "visible")) {
    timer = setInterval(() => {
      void pollOnce();
    }, FG_PROC_POLL_MS);
  }
}

function stopTimer(): void {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
}

function onVisibilityChange(): void {
  if (typeof document === "undefined") return;
  if (document.visibilityState === "visible") {
    if (listeners.size > 0) {
      startTimer();
      void pollOnce();
    }
  } else {
    stopTimer();
  }
}

function startPoller(): void {
  if (!isLinux) return;
  startTimer();
  if (!visibilityAttached && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
    visibilityAttached = true;
  }
}

function stopPoller(): void {
  stopTimer();
  if (visibilityAttached && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    visibilityAttached = false;
  }
}

/** Registers a local terminal pane for batched foreground-process polling; returns an unregister callback. */
export function registerFgProc(termId: string, cb: FgProcCallback): () => void {
  if (!isLinux) return () => {};
  listeners.set(termId, cb);
  startPoller();
  return () => {
    if (listeners.get(termId) === cb) {
      listeners.delete(termId);
    }
    if (listeners.size === 0) {
      stopPoller();
    }
  };
}

/** Tests: tear down timer and clear all listeners. */
export function resetFgProcPoller(): void {
  listeners.clear();
  inFlight = false;
  stopPoller();
}
