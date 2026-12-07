// SFTP/FTP aktarım kuyruğu: en fazla settings.transferParallel aktarım aynı anda çalışır (FTP'de bağlantı başına bir);
// ilerleme transfer-progress olayından gelir.
import { untrack } from "svelte";
import { api, onTransferProgress, type FtpConflict } from "./api";
import { t as tr } from "./i18n.svelte";
import { notifyTransfer } from "./notify";
import { settings } from "./settings.svelte";
import { errorText, toast } from "./toast.svelte";

export type TransferStatus = "queued" | "running" | "paused" | "done" | "error" | "cancelled";
export type TransferDirection = "upload" | "download" | "remote";

export interface Transfer {
  id: string;
  connId: string;
  /** remote yönünde hedef SSH bağlantı kimliği */
  dstConnId?: string;
  direction: TransferDirection;
  /** upload: yerel yol, download: uzak yol */
  from: string;
  /** upload: uzak hedef yol, download: yerel hedef yol */
  to: string;
  name: string;
  status: TransferStatus;
  done: number;
  total: number;
  current: string;
  error: string | null;
  startedAt: number;
  /** Sürdürme başlangıcındaki bayt sayısı (hız/ETA yalnızca yeni aktarılan baytlardan hesaplanır) */
  resumedDone: number;
  /** Bir sonraki çalıştırmada yarım parçadan sürdür (duraklatma, yeniden deneme, "Sürdür" kuralı) */
  resume: boolean;
  /** FTP aktarımı: sürdürme yok (duraklatılan baştan başlar), bağlantı başına tek aktarım */
  ftp?: boolean;
  /** FTP klasör aktarımında var olan dosyalara uygulanan kural */
  policy?: FtpConflict;
}

/** Rust duraklatılan aktarımı bu hatayla bitirir: başarısızlık sayılmaz */
const PAUSED = "err.transfer.paused";

export const transfers = $state<Transfer[]>([]);
export const transferLog = $state<(Pick<Transfer, "connId" | "direction" | "name" | "from" | "to" | "status" | "error"> & { at: number })[]>([]);

function record({ connId, direction, name, from, to, status, error }: Transfer) {
  transferLog.unshift({ connId, direction, name, from, to, status, error, at: Date.now() });
  // ponytail: Günlük bellekte son 200 sonucu saklar. Sınır: Uygulama kapanınca silinir. Yükseltme: Kalıcı denetim kaydı istendiğinde.
  if (transferLog.length > 200) transferLog.pop();
}
const onFinish = new Map<string, () => void>();
const cancelRequested = new Set<string>();
const pauseRequested = new Set<string>();
let listening: Promise<unknown> | null = null;

let parallel = settings.transferParallel;
let limits = "0/0"; // Rust tarafı sınırsız başlar: açılışta yalnızca kayıtlı sınır varsa gönderilir

$effect.root(() => {
  // Paralellik artınca bekleyenler hemen başlar (ilk çalıştırmada değil: sıraya alma zaten başlatır)
  $effect(() => {
    const n = settings.transferParallel;
    if (n > parallel) untrack(() => pump());
    parallel = n;
  });
  // Hız sınırı tüm aktarımlar için ortak; çalışanlara da anında uygulanır
  $effect(() => {
    const down = settings.limitDownKBps * 1024;
    const up = settings.limitUpKBps * 1024;
    const next = `${down}/${up}`;
    if (next === limits) return;
    api.transferSetLimits(down, up).then(
      () => {
        if (`${settings.limitDownKBps * 1024}/${settings.limitUpKBps * 1024}` === next) limits = next;
      },
      (e) => console.error("hız sınırı uygulanamadı:", e),
    );
  });
});

function listenProgress(): Promise<unknown> {
  listening ??= onTransferProgress((p) => {
    const t = transfers.find((x) => x.id === p.transferId);
    if (!t || t.status !== "running") return;
    t.done = p.done;
    t.total = p.total;
    t.current = p.current;
  }).catch((e) => {
    listening = null;
    console.error("transfer-progress dinlenemedi:", e);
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

/** Hedef dosyanın kimliği: indirmede yerel yol, diğerlerinde hedef bağlantı + uzak yol */
const destKey = (t: Transfer): string =>
  t.direction === "download" ? `local:${t.to}` : `${t.direction === "remote" ? t.dstConnId : t.connId}:${t.to}`;

/** Aktarım bu bağlantıyı kaynak ya da hedef olarak kullanıyor mu */
const usesConn = (t: Transfer, connId: string): boolean => t.connId === connId || t.dstConnId === connId;

// Kasa kilitliyken backend aktarım komutlarını reddeder; kuyruk hataya düşmesin diye bekletilir
let held = false;

/** Kasa kilitlenince kuyruk bekler, açılınca kaldığı yerden sürer */
export function holdTransfers(on: boolean): void {
  held = on;
  if (!on) pump();
}

function pump(): void {
  if (held) return;
  let running = transfers.filter((t) => t.status === "running").length;
  for (const t of transfers) {
    if (running >= settings.transferParallel) break;
    if (t.status !== "queued") continue;
    // Aynı hedef dosyaya iki aktarım aynı anda yazmasın; FTP aktarım bağlantısı aktarımları sırayla taşır
    if (transfers.some((other) => other.status === "running" &&
      (destKey(other) === destKey(t) || (t.ftp && other.ftp && other.connId === t.connId)))) continue;
    running++;
    void run(t);
  }
}

async function run(t: Transfer): Promise<void> {
  t.status = "running";
  t.startedAt = Date.now();
  t.resumedDone = t.done;
  t.error = null;
  try {
    await listenProgress();
    if (t.ftp) {
      const policy = t.policy ?? "overwrite";
      if (t.direction === "upload") await api.ftpUpload(t.connId, t.from, t.to, t.id, policy);
      else await api.ftpDownload(t.connId, t.from, t.to, t.id, policy);
    }
    else if (t.direction === "upload") await api.sftpUpload(t.connId, t.from, t.to, t.id, t.resume);
    else if (t.direction === "remote") {
      // Hedef bağlantısız uzak kopya indirmeye düşmesin
      if (!t.dstConnId) throw new Error("dstConnId eksik");
      await api.sftpRemoteCopy(t.connId, t.from, t.dstConnId, t.to, t.id, t.resume);
    }
    else await api.sftpDownload(t.connId, t.from, t.to, t.id, t.resume);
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
      toast(tr("session.labeledError", { label: t.name, error: t.error }), "error");
    }
  } finally {
    // İptal/hata sonrası da hedefte yarım dosya olabilir: listeyi yine de yenile
    // Duraklatılan aktarım sürdürülünce yine bitiş bildirimi alır
    if (t.status !== "paused") {
      record(t);
      onFinish.get(t.id)?.();
      if (t.status !== "error") onFinish.delete(t.id);
    }
    cancelRequested.delete(t.id);
    pauseRequested.delete(t.id);
    pump();
  }
}

export async function cancelTransfer(id: string): Promise<void> {
  const t = transfers.find((x) => x.id === id);
  if (!t) return;
  if (t.status === "queued" || t.status === "paused") {
    // Duraklatılmışın yarım parçası (.part) artık gerekmez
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

/** Çalışan aktarım parçasını saklayarak durur; bekleyen sıradan çıkar ama listede kalır */
export async function pauseTransfer(id: string): Promise<void> {
  const t = transfers.find((x) => x.id === id);
  if (t?.status === "queued") {
    t.status = "paused";
    return;
  }
  if (t?.status !== "running") return;
  pauseRequested.add(id);
  try {
    await (t.ftp ? stop(t) : api.transferPause(id));
  } catch (e) {
    pauseRequested.delete(id);
    toast(tr("transferQueue.pauseFailed", { error: errorText(e) }), "error");
  }
}

/** Duraklatılmış ya da başarısız aktarımı yarım parçadan sürdürmek üzere sıraya alır */
export function resumeTransfer(id: string): void {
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

/** Bekleyen aktarımı aynı bağlantının bir önceki/sonraki bekleyeniyle yer değiştirir (sıra = başlama sırası) */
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

/** Çalışan aktarımı durdurur; FTP parça saklamaz, duraklatılan FTP aktarımı sürdürülünce baştan başlar */
const stop = (t: Transfer): Promise<void> => (t.ftp ? api.ftpTransferCancel(t.id) : api.transferCancel(t.id));

export function clearFinished(connId: string): void {
  for (let i = transfers.length - 1; i >= 0; i--) {
    const t = transfers[i];
    if (usesConn(t, connId) && (t.status === "done" || t.status === "error" || t.status === "cancelled")) {
      // Başarısız aktarımın parçası yeniden deneme için saklanıyordu; listeden çıkınca silinir
      if (t.status === "error") discard(t.id);
      onFinish.delete(t.id);
      transfers.splice(i, 1);
    }
  }
}

/** Geçici kopmada çalışmayan aktarımları silmeden durdurur; yeniden bağlanınca sürdürülebilir. */
export function pauseConnTransfers(connId: string): void {
  for (const t of transfers) {
    if (!usesConn(t, connId)) continue;
    if (t.status === "queued") {
      t.status = "paused";
      t.error = null;
    } else if (t.status === "running") {
      // Statüyü run() catch bloğuna bırak: çift başlatma yarışını önler ve resume = true yapar.
      pauseRequested.add(t.id);
      void api.transferPause(t.id).catch(() => {});
    }
  }
}

/** Yeniden bağlanmada eski bağlantının bekleyen/duraklatılmış aktarımlarını ve geçmişini yeni connId'ye taşır. */
export function rebindConnTransfers(oldConnId: string, newConnId: string): void {
  for (const t of transfers) {
    if (t.connId === oldConnId) t.connId = newConnId;
    if (t.dstConnId === oldConnId) t.dstConnId = newConnId;
  }
  for (const entry of transferLog) {
    if (entry.connId === oldConnId) entry.connId = newConnId;
  }
  void api.transferRebindConn?.(oldConnId, newConnId)?.catch(() => {});
}

/** Bağlantı kapandığında o bağlantıya ait aktarımları ve bitiş geri çağrılarını temizler */
export function dropConnTransfers(connId: string): void {
  for (let i = transfers.length - 1; i >= 0; i--) {
    const t = transfers[i];
    if (!usesConn(t, connId)) continue;
    onFinish.delete(t.id);
    if (t.status === "running") {
      // Çalışan da listeden çıkar: kapanan bağlantının listesini temizleyecek arayüz kalmaz; run() kendi kopyasıyla biter
      cancelRequested.add(t.id);
      void stop(t).catch(() => {});
    } else if (t.status === "paused" || t.status === "error") discard(t.id);
    transfers.splice(i, 1);
  }
}
