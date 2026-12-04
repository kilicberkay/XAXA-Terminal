import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { api } from "./api";
import { settings } from "./settings.svelte";
import { errorText, toast } from "./toast.svelte";

const DAY = 24 * 60 * 60 * 1000;

/** idle → (indir) downloading → installed (Linux/macOS yeniden başlatma bekler; Windows kurucu uygulamayı kendisi kapatır) */
export type UpdatePhase = "idle" | "downloading" | "installed";

export const updates = $state({
  /** Sunucunun duyurduğu, imzası indirmede doğrulanacak yeni sürüm */
  available: null as Update | null,
  checking: false,
  phase: "idle" as UpdatePhase,
  /** 0..1; boyut bilinmiyorsa null */
  progress: null as number | null,
  dialogOpen: false,
  /** Paket yöneticisi güncelliyor (Arch): denetim ve onay kartı yok */
  managed: false,
});

const MANAGED_TEXT = "Bu kurulum paket yöneticisiyle güncellenir (ör. pacman -Syu).";
const managedReady = api.updatesManagedExternally().then(
  (m) => (updates.managed = m),
  () => false,
);

/** GitHub'daki latest.json'u sorgular; yeni sürüm yoksa null. Hata fırlatır. */
export async function checkNow(): Promise<Update | null> {
  if (updates.available) return updates.available;
  if (await managedReady) throw new Error(MANAGED_TEXT);
  updates.checking = true;
  try {
    updates.available = await check({ timeout: 30_000 });
    return updates.available;
  } finally {
    updates.checking = false;
  }
}

/** Otomatik denetim: yalnızca izin verildiyse; ağ yok / geliştirme sürümü gibi hatalar sessizce geçilir */
export async function autoCheck(): Promise<void> {
  if (settings.checkUpdates !== true || updates.checking || (await managedReady)) return;
  try {
    await checkNow();
  } catch (e) {
    console.debug("güncelleme denetimi başarısız:", errorText(e));
  }
}

let started = false;
/** Kasa ilk açıldığında çağrılır: ~10 sn sonra bir kez, sonra çalıştığı sürece 24 saatte bir */
export function startAutoChecks(): void {
  if (started) return;
  started = true;
  setTimeout(autoCheck, 10_000);
  setInterval(autoCheck, DAY);
}

export async function downloadAndInstall(): Promise<void> {
  const u = updates.available;
  if (!u || updates.phase !== "idle") return;
  updates.phase = "downloading";
  updates.progress = null;
  let total = 0;
  let done = 0;
  try {
    // İmza tauri.conf.json'daki ortak anahtarla Rust tarafında doğrulanır; uymazsa kurulum yapılmaz.
    await u.downloadAndInstall((ev) => {
      if (ev.event === "Started") total = ev.data.contentLength ?? 0;
      else if (ev.event === "Progress") {
        done += ev.data.chunkLength;
        updates.progress = total ? Math.min(1, done / total) : null;
      } else updates.progress = 1;
    });
    updates.phase = "installed";
  } catch (e) {
    updates.phase = "idle";
    updates.progress = null;
    toast(`Güncelleme kurulamadı: ${errorText(e)}`, "error");
  }
}

export async function restart(): Promise<void> {
  try {
    await relaunch();
  } catch (e) {
    toast(`Yeniden başlatılamadı: ${errorText(e)}`, "error");
  }
}
