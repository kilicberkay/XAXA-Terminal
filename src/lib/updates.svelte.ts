import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { api } from "./api";
import { t } from "./i18n.svelte";
import { settings } from "./settings.svelte";
import { errorText, toast } from "./toast.svelte";

const DAY = 24 * 60 * 60 * 1000;

/** idle → downloading → ready (arka planda indirildi) → installed (yeniden başlatma bekler) */
export type UpdatePhase = "idle" | "downloading" | "ready" | "installed";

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

const managedReady = api.updatesManagedExternally().then(
  (m) => (updates.managed = m),
  () => false,
);

let inflight: Promise<Update | null> | null = null;

/** GitHub'daki latest.json'u sorgular; yeni sürüm yoksa null. Hata fırlatır. */
export async function checkNow(): Promise<Update | null> {
  if (inflight) return inflight;
  if (updates.checking) return null;
  // İndirilen/indirilmekte olan güncelleme kapatılıp yerine indirilmemiş biri konmasın
  if (updates.phase !== "idle") return updates.available;
  let run: Promise<Update | null> | null = null;
  run = (async () => {
    try {
      if (await managedReady) throw new Error(t("update.managed"));
      updates.checking = true;
      try {
        const next = await check({ timeout: 30_000 });
        const old = updates.available as Update | null;
        // Denetim sürerken indirme başladıysa eldeki güncelleme korunur, yenisi bırakılır
        if (updates.phase !== "idle") {
          if (next && next !== old) void next.close?.().catch(() => {});
          return old;
        }
        if (old && old !== next) void old.close?.().catch(() => {});
        updates.available = next;
        return updates.available;
      } finally {
        updates.checking = false;
      }
    } finally {
      if (inflight === run) inflight = null;
    }
  })();
  inflight = run;
  return run;
}

/** Otomatik denetim: yalnızca izin verildiyse; ağ yok / geliştirme sürümü gibi hatalar sessizce geçilir */
export async function autoCheck(): Promise<void> {
  if (settings.checkUpdates !== true || updates.checking || inflight) return;
  if (await managedReady) return;
  if (settings.checkUpdates !== true || updates.checking || inflight) return;
  try {
    const found = await checkNow();
    if (found && settings.autoDownloadUpdates && updates.phase === "idle") {
      void downloadInBackground();
    }
  } catch (e) {
    console.debug("güncelleme denetimi başarısız:", errorText(e));
  }
}

/** Arka planda sessizce indirir ve minisign imzasını doğrular; kurulum kullanıcı onayında veya çıkışta yapılır. */
export async function downloadInBackground(): Promise<void> {
  const u = updates.available;
  if (!u || updates.phase !== "idle" || typeof u.download !== "function") return;
  updates.phase = "downloading";
  updates.progress = null;
  let total = 0;
  let done = 0;
  try {
    await u.download((ev) => {
      if (ev.event === "Started") total = ev.data.contentLength ?? 0;
      else if (ev.event === "Progress") {
        done += ev.data.chunkLength;
        updates.progress = total ? Math.min(1, done / total) : null;
      } else updates.progress = 1;
    });
    updates.phase = "ready";
  } catch (e) {
    updates.phase = "idle";
    updates.progress = null;
    console.debug("arka plan güncelleme indirmesi başarısız:", errorText(e));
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
  if (!u || (updates.phase !== "idle" && updates.phase !== "ready")) return;
  const alreadyDownloaded = updates.phase === "ready";
  updates.phase = "downloading";
  updates.progress = alreadyDownloaded ? 1 : null;
  let total = 0;
  let done = 0;
  try {
    // İmza tauri.conf.json'daki ortak anahtarla Rust tarafında doğrulanır; uymazsa kurulum yapılmaz.
    if (alreadyDownloaded && typeof u.install === "function") {
      await u.install();
    } else {
      await u.downloadAndInstall((ev) => {
        if (ev.event === "Started") total = ev.data.contentLength ?? 0;
        else if (ev.event === "Progress") {
          done += ev.data.chunkLength;
          updates.progress = total ? Math.min(1, done / total) : null;
        } else updates.progress = 1;
      });
    }
    updates.phase = "installed";
  } catch (e) {
    updates.phase = alreadyDownloaded ? "ready" : "idle";
    updates.progress = null;
    toast(t("update.installFailed", { error: errorText(e) }), "error");
  }
}

export async function restart(): Promise<void> {
  try {
    await relaunch();
  } catch (e) {
    toast(t("update.restartFailed", { error: errorText(e) }), "error");
  }
}
