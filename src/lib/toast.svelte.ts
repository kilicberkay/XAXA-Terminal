import { translateError } from "./i18n.svelte";

export type ToastKind = "info" | "success" | "error";
export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
  /** Optional button (e.g. open the profile editor) */
  action?: { label: string; run: () => void };
}

interface TimerEntry {
  timer: ReturnType<typeof setTimeout> | null;
  remaining: number;
  startedAt: number;
}

let next = 1;
/** onError sees every new error toast (History keeps them as alerts) */
export const toastHooks: { onError: ((message: string) => void) | null } = { onError: null };
export const toasts = $state<Toast[]>([]);
const timers = new Map<number, TimerEntry>();
/** Keep an error burst from filling the screen: the oldest toast is dropped */
const MAX_TOASTS = 5;

function scheduleDismiss(id: number, ms: number): void {
  const prev = timers.get(id);
  if (prev?.timer !== null && prev?.timer !== undefined) clearTimeout(prev.timer);
  // ms <= 0: stays until dismissed (errors by default, so the message can be read and copied)
  if (ms <= 0) {
    timers.delete(id);
    return;
  }
  const timer = setTimeout(() => dismiss(id), ms);
  timers.set(id, { timer, remaining: ms, startedAt: Date.now() });
}

export function toast(message: string, kind: ToastKind = "info", ms = kind === "error" ? 0 : 3500, action?: Toast["action"]): void {
  const existing = toasts.find((t) => t.message === message && t.kind === kind);
  if (existing) {
    scheduleDismiss(existing.id, ms);
    return;
  }
  if (kind === "error") toastHooks.onError?.(message);
  const id = next++;
  toasts.push({ id, kind, message, ...(action ? { action } : {}) });
  scheduleDismiss(id, ms);
  while (toasts.length > MAX_TOASTS) dismiss(toasts[0].id);
}

export function pauseToast(id: number): void {
  const entry = timers.get(id);
  if (!entry || entry.timer === null) return;
  clearTimeout(entry.timer);
  entry.timer = null;
  entry.remaining = Math.max(0, entry.remaining - (Date.now() - entry.startedAt));
}

export function resumeToast(id: number): void {
  const entry = timers.get(id);
  if (!entry || entry.timer !== null) return;
  if (!toasts.some((t) => t.id === id)) {
    timers.delete(id);
    return;
  }
  if (entry.remaining <= 0) dismiss(id);
  else scheduleDismiss(id, entry.remaining);
}

export function dismiss(id: number): void {
  const entry = timers.get(id);
  if (entry?.timer !== null && entry?.timer !== undefined) clearTimeout(entry.timer);
  timers.delete(id);
  const i = toasts.findIndex((t) => t.id === id);
  if (i >= 0) toasts.splice(i, 1);
}

/** Turns invoke errors (an "err.*" key from Rust or plain text) into a readable message in the active language */
export function errorText(e: unknown): string {
  return translateError(typeof e === "string" ? e : e instanceof Error ? e.message : String(e));
}
