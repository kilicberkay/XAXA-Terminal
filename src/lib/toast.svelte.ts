import type { ClipSource } from "./api";
import { t, translateError } from "./i18n.svelte";

export type ToastKind = "info" | "success" | "error";
export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
  durationMs?: number;
  /** Optional button (e.g. open the profile editor) */
  action?: { label: string; run: () => void };
  /** Runs when the toast times out, is closed or is pushed out, not when its action runs (e.g. a delete waiting for Undo) */
  onExpire?: () => void;
}

type PauseReason = "pointer" | "focus";

interface TimerEntry {
  paused: Set<PauseReason>;
  timer: ReturnType<typeof setTimeout> | null;
  remaining: number;
  startedAt: number;
}

let next = 1;
/**
 * onError sees every new error toast (History keeps them as alerts); onCopy sees text copied with a source (the
 * clipboard history, set by clipboard.svelte.ts)
 */
export const toastHooks: {
  onError: ((message: string) => void) | null;
  onCopy: ((text: string, source: ClipSource, target?: string) => void) | null;
} = { onError: null, onCopy: null };
export const toasts = $state<Toast[]>([]);
/** The newest toast with a button: the key menu's Z runs it */
export const actionToast = (): Toast | undefined => toasts.filter((x) => x.action).at(-1);
const timers = new Map<number, TimerEntry>();
/** How long an Undo toast waits before its change sticks */
export const UNDO_MS = 6000;
/** Keep an error burst from filling the screen: the oldest toast is dropped */
const MAX_TOASTS = 5;
const DEFAULT_MS = { success: 3000, info: 4000, error: 8000 };

function scheduleDismiss(id: number, ms: number): void {
  const prev = timers.get(id);
  if (prev?.timer !== null && prev?.timer !== undefined) clearTimeout(prev.timer);
  // Zero or negative duration: stays until dismissed.
  if (ms <= 0) {
    timers.delete(id);
    return;
  }
  const paused = prev?.paused ?? new Set<PauseReason>();
  const timer = paused.size ? null : setTimeout(() => dismiss(id, true), ms);
  timers.set(id, { timer, paused, remaining: ms, startedAt: Date.now() });
}

export function toast(
  message: string,
  kind: ToastKind = "info",
  ms?: number,
  action?: Toast["action"],
  onExpire?: () => void,
): void {
  const duration = ms ?? (action ? 0 : DEFAULT_MS[kind]);
  // Toasts with an action or expiry callback are never merged: one of the callbacks would be lost.
  const existing = !onExpire && !action && toasts.find(
    (t) => t.message === message && t.kind === kind && !t.onExpire && !t.action && !!t.durationMs === (duration > 0),
  );
  if (existing) {
    existing.durationMs = duration > 0 ? duration : undefined;
    scheduleDismiss(existing.id, duration);
    return;
  }
  if (kind === "error") toastHooks.onError?.(message);
  const id = next++;
  toasts.push({ id, kind, message, ...(duration > 0 ? { durationMs: duration } : {}), ...(action ? { action } : {}), ...(onExpire ? { onExpire } : {}) });
  scheduleDismiss(id, duration);
  // Evict timed toasts without an action first.
  while (toasts.length > MAX_TOASTS) {
    const victim =
      toasts.find((t) => t.durationMs && !t.action && t.kind !== "error") ??
      toasts.find((t) => t.durationMs && !t.action) ??
      toasts.find((t) => !t.action) ??
      toasts[0];
    dismiss(victim.id, true);
  }
}

export function pauseToast(id: number, reason: PauseReason = "pointer"): void {
  const entry = timers.get(id);
  if (!entry) return;
  entry.paused.add(reason);
  if (entry.timer === null) return;
  clearTimeout(entry.timer);
  entry.timer = null;
  entry.remaining = Math.max(0, entry.remaining - (Date.now() - entry.startedAt));
}

export function resumeToast(id: number, reason: PauseReason = "pointer"): void {
  const entry = timers.get(id);
  if (!entry || !entry.paused.delete(reason) || entry.paused.size) return;
  if (!toasts.some((t) => t.id === id)) {
    timers.delete(id);
    return;
  }
  if (entry.remaining <= 0) dismiss(id, true);
  else scheduleDismiss(id, entry.remaining);
}

/** expired: timed out, closed by the user or pushed out (runs onExpire); false when its action ran or its owner removes it */
export function dismiss(id: number, expired = false): void {
  const entry = timers.get(id);
  if (entry?.timer !== null && entry?.timer !== undefined) clearTimeout(entry.timer);
  timers.delete(id);
  const i = toasts.findIndex((t) => t.id === id);
  if (i < 0) return;
  const [gone] = toasts.splice(i, 1);
  if (expired) gone.onExpire?.();
}

/** Turns invoke errors (an "err.*" key from Rust or plain text) into a readable message in the active language */
export function errorText(e: unknown): string {
  return translateError(typeof e === "string" ? e : e instanceof Error ? e.message : String(e));
}

/** Text of one error toast for a batch of items: a single failure as is, several counted with the first one's text */
export const failuresText = (failures: string[], total: number): string =>
  failures.length === 1 ? failures[0] : t("fm.itemsFailed", { count: failures.length, total, error: failures[0] });

/** One error toast (and History alert) for a batch's failures instead of one per item; nothing when none failed */
export function toastFailures(failures: string[], total: number): void {
  if (failures.length) toast(failuresText(failures, total), "error");
}

/**
 * Copies text to the clipboard and reports the outcome in a toast; true when it was copied.
 * source: kept in the clipboard history (left out for secrets such as TOTP codes); target: where it came from.
 */
export async function copyText(text: string, okMsg: string, source?: ClipSource, target?: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    if (source) toastHooks.onCopy?.(text, source, target);
    toast(okMsg, "success");
    return true;
  } catch {
    toast(t("common.copyFailed"), "error");
    return false;
  }
}
