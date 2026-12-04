export type ToastKind = "info" | "success" | "error";
export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
}

let next = 1;
export const toasts = $state<Toast[]>([]);

export function toast(message: string, kind: ToastKind = "info", ms = kind === "error" ? 7000 : 3500): void {
  const id = next++;
  toasts.push({ id, kind, message });
  setTimeout(() => dismiss(id), ms);
}

export function dismiss(id: number): void {
  const i = toasts.findIndex((t) => t.id === id);
  if (i >= 0) toasts.splice(i, 1);
}

/** invoke hatalarını (Rust'tan gelen string) okunur mesaja çevirir */
export function errorText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
}
