// SFTP aktarım kuyruğu: en fazla MAX_PARALLEL aktarım aynı anda çalışır; ilerleme transfer-progress olayından gelir.
import { api, onTransferProgress } from "./api";
import { t as tr } from "./i18n.svelte";
import { errorText, toast } from "./toast.svelte";

export type TransferStatus = "queued" | "running" | "done" | "error" | "cancelled";
export type TransferDirection = "upload" | "download";

export interface Transfer {
  id: string;
  connId: string;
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
}

const MAX_PARALLEL = 2;

export const transfers = $state<Transfer[]>([]);
const onFinish = new Map<string, () => void>();
const cancelRequested = new Set<string>();
let listening = false;

function listenProgress(): void {
  if (listening) return;
  listening = true;
  onTransferProgress((p) => {
    const t = transfers.find((x) => x.id === p.transferId);
    if (!t || t.status !== "running") return;
    t.done = p.done;
    t.total = p.total;
    t.current = p.current;
  }).catch((e) => console.error("transfer-progress dinlenemedi:", e));
}

export function enqueue(
  t: Pick<Transfer, "connId" | "direction" | "from" | "to" | "name">,
  onDone?: () => void,
): void {
  listenProgress();
  const id = crypto.randomUUID();
  transfers.push({ ...t, id, status: "queued", done: 0, total: 0, current: "", error: null, startedAt: 0 });
  if (onDone) onFinish.set(id, onDone);
  pump();
}

function pump(): void {
  let running = transfers.filter((t) => t.status === "running").length;
  for (const t of transfers) {
    if (running >= MAX_PARALLEL) break;
    if (t.status !== "queued") continue;
    running++;
    void run(t);
  }
}

async function run(t: Transfer): Promise<void> {
  t.status = "running";
  t.startedAt = Date.now();
  try {
    if (t.direction === "upload") await api.sftpUpload(t.connId, t.from, t.to, t.id);
    else await api.sftpDownload(t.connId, t.from, t.to, t.id);
    t.status = "done";
    if (t.total) t.done = t.total;
  } catch (e) {
    if (cancelRequested.has(t.id)) {
      t.status = "cancelled";
    } else {
      t.status = "error";
      t.error = errorText(e);
      toast(tr("session.labeledError", { label: t.name, error: t.error }), "error");
    }
  } finally {
    // İptal/hata sonrası da hedefte yarım dosya olabilir: listeyi yine de yenile
    onFinish.get(t.id)?.();
    onFinish.delete(t.id);
    cancelRequested.delete(t.id);
    pump();
  }
}

export async function cancelTransfer(id: string): Promise<void> {
  const t = transfers.find((x) => x.id === id);
  if (!t) return;
  if (t.status === "queued") {
    t.status = "cancelled";
    onFinish.delete(id);
    return;
  }
  if (t.status !== "running") return;
  cancelRequested.add(id);
  try {
    await api.transferCancel(id);
  } catch (e) {
    cancelRequested.delete(id);
    toast(tr("transfers.cancelFailed", { error: errorText(e) }), "error");
  }
}

export function clearFinished(connId: string): void {
  for (let i = transfers.length - 1; i >= 0; i--) {
    const t = transfers[i];
    if (t.connId === connId && t.status !== "queued" && t.status !== "running") transfers.splice(i, 1);
  }
}
