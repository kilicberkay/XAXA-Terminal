import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { app } from "./app.svelte";
import { settings } from "./settings.svelte";

const lastBellAt = new Map<string, number>();
const BELL_COOLDOWN_MS = 5_000;

let permissionChecked = false;
let permissionAllowed = false;

async function ensurePermission(): Promise<boolean> {
  if (permissionChecked) return permissionAllowed;
  try {
    let granted = await isPermissionGranted();
    if (!granted) {
      const res = await requestPermission();
      granted = res === "granted";
    }
    permissionChecked = true;
    permissionAllowed = granted;
    return granted;
  } catch {
    return false;
  }
}

/** Pencere odaksız veya gizliyken yalnızca metadata içeren yerel OS bildirimi gönderir (içerik/kimlik bilgisi asla gönderilmez). */
async function sendIfBackground(title: string, body: string): Promise<void> {
  if (app.vault !== "unlocked") return;
  if (typeof document !== "undefined" && document.hasFocus() && document.visibilityState === "visible") return;
  if (!(await ensurePermission())) return;
  try {
    sendNotification({ title, body });
  } catch {
    // test veya desteklenmeyen ortamda sessizce geç
  }
}

export function notifyBell(tabId: string, title: string, body: string): void {
  if (!settings.notifyBell) return;
  const now = Date.now();
  const prev = lastBellAt.get(tabId) ?? 0;
  if (now - prev < BELL_COOLDOWN_MS) return;
  lastBellAt.set(tabId, now);
  void sendIfBackground(title, body);
}

export function notifyTransfer(title: string, body: string): void {
  if (!settings.notifyTransfer) return;
  void sendIfBackground(title, body);
}

export function notifyDisconnect(title: string, body: string): void {
  if (!settings.notifyDisconnect) return;
  void sendIfBackground(title, body);
}
