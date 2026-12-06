import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { app } from "./app.svelte";
import { settings } from "./settings.svelte";

const lastBellAt = new Map<string, number>();
const BELL_COOLDOWN_MS = 5_000;
const lastCmdAt = new Map<string, number>();
const CMD_COOLDOWN_MS = 5_000;

/** İzin bir kez istenir; ret önbelleklenmez: izin sonradan OS ayarından verilirse isPermissionGranted görür */
let requested = false;
/** Eşzamanlı bildirimler tek izin denetimini paylaşır (izin isteği üst üste açılmasın) */
let checking: Promise<boolean> | null = null;

function ensurePermission(): Promise<boolean> {
  if (checking) return checking;
  const p = (async () => {
    try {
      if (await isPermissionGranted()) return true;
      if (requested) return false;
      requested = true;
      return (await requestPermission()) === "granted";
    } catch {
      return false;
    }
  })();
  checking = p;
  void p.finally(() => {
    if (checking === p) checking = null;
  });
  return p;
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
  // Kapanan sekmelerin kayıtları birikmesin: süresi geçenler atılır
  for (const [id, at] of lastBellAt) if (now - at >= BELL_COOLDOWN_MS) lastBellAt.delete(id);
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

export function notifyCommandDone(tabId: string, title: string, exitCode: number | null, body: string): void {
  const enabled = (settings as { notifyCommandDone?: boolean }).notifyCommandDone ?? settings.notifyBell;
  if (!enabled) return;
  const now = Date.now();
  const prev = lastCmdAt.get(tabId) ?? 0;
  if (now - prev < CMD_COOLDOWN_MS) return;
  for (const [id, at] of lastCmdAt) if (now - at >= CMD_COOLDOWN_MS) lastCmdAt.delete(id);
  lastCmdAt.set(tabId, now);
  const msg = exitCode !== null && exitCode !== 0 && !body.includes(String(exitCode)) ? `${body} (${exitCode})` : body;
  void sendIfBackground(title, msg);
}
