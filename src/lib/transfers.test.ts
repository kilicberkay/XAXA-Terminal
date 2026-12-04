import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { deferred, ipc, settle, type Args } from "./test-utils";

type Mod = typeof import("./transfers.svelte");
let m: Mod;
let toasts: typeof import("./toast.svelte").toasts;
let io: ReturnType<typeof ipc>;
/** transferId → arka uçtaki bekleyen aktarım */
let jobs: Map<string, ReturnType<typeof deferred<void>>>;

beforeEach(async () => {
  vi.resetModules();
  io = ipc();
  jobs = new Map();
  const job = (a: Args) => {
    const d = deferred<void>();
    jobs.set(a.transferId as string, d);
    return d.promise;
  };
  io.handlers.sftp_upload = job;
  io.handlers.sftp_download = job;
  m = await import("./transfers.svelte");
  ({ toasts } = await import("./toast.svelte"));
});
afterEach(() => clearMocks());

const up = (name: string, connId = "c1") => ({ connId, direction: "upload" as const, from: `/yerel/${name}`, to: `/uzak/${name}`, name });
const byName = (name: string) => m.transfers.find((t) => t.name === name)!;
const progress = (transferId: string, done: number, total: number, current = "") =>
  io.emit("transfer-progress", { transferId, done, total, current });

describe("kuyruk", () => {
  it("yükleme ve indirme doğru komut ve argümanlarla başlar", async () => {
    m.enqueue(up("a.txt"));
    m.enqueue({ connId: "c2", direction: "download", from: "/uzak/b", to: "/yerel/b", name: "b" });
    await settle();
    expect(io.of("sftp_upload")).toEqual([
      { connId: "c1", localPath: "/yerel/a.txt", remotePath: "/uzak/a.txt", transferId: byName("a.txt").id },
    ]);
    expect(io.of("sftp_download")).toEqual([
      { connId: "c2", remotePath: "/uzak/b", localPath: "/yerel/b", transferId: byName("b").id },
    ]);
    expect(byName("a.txt")).toMatchObject({ status: "running", done: 0, total: 0, error: null });
    expect(byName("a.txt").startedAt).toBeGreaterThan(0);
  });

  it("en fazla 2 aktarım aynı anda çalışır; biten yerini sıradakine bırakır", async () => {
    for (const n of ["1", "2", "3", "4"]) m.enqueue(up(n));
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["running", "running", "queued", "queued"]);
    expect(io.of("sftp_upload")).toHaveLength(2);
    jobs.get(byName("1").id)!.resolve();
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["done", "running", "running", "queued"]);
    jobs.get(byName("2").id)!.reject("ağ hatası");
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["done", "error", "running", "running"]);
  });

  it("kimlikler benzersiz", () => {
    m.enqueue(up("a"));
    m.enqueue(up("a"));
    expect(new Set(m.transfers.map((t) => t.id)).size).toBe(2);
  });
});

describe("ilerleme ve sonuç", () => {
  it("transfer-progress çalışan aktarımı günceller; bitince done = total", async () => {
    const onDone = vi.fn();
    m.enqueue(up("a"), onDone);
    await settle();
    const t = byName("a");
    await progress(t.id, 10, 100, "/yerel/a/1");
    expect(t).toMatchObject({ done: 10, total: 100, current: "/yerel/a/1" });
    await progress("bilinmeyen", 1, 1);
    expect(onDone).not.toHaveBeenCalled();
    jobs.get(t.id)!.resolve();
    await settle();
    expect(t).toMatchObject({ status: "done", done: 100, total: 100 });
    expect(onDone).toHaveBeenCalledOnce();
    // bitmiş aktarıma geç gelen olay yok sayılır
    await progress(t.id, 5, 100);
    expect(t.done).toBe(100);
  });

  it("boyut bilinmiyorsa (total 0) done olduğu gibi kalır", async () => {
    m.enqueue(up("a"));
    await settle();
    jobs.get(byName("a").id)!.resolve();
    await settle();
    expect(byName("a")).toMatchObject({ status: "done", done: 0, total: 0 });
  });

  it("sıradaki aktarıma ilerleme yazılmaz", async () => {
    for (const n of ["1", "2", "3"]) m.enqueue(up(n));
    await settle();
    await progress(byName("3").id, 50, 100);
    expect(byName("3")).toMatchObject({ status: "queued", done: 0, total: 0 });
  });

  it("hata: durum, metin, bildirim; onDone yine çağrılır (yarım dosya için liste yenilensin)", async () => {
    const onDone = vi.fn();
    m.enqueue(up("a"), onDone);
    await settle();
    jobs.get(byName("a").id)!.reject("Disk dolu");
    await settle();
    expect(byName("a")).toMatchObject({ status: "error", error: "Disk dolu" });
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "a: Disk dolu" });
    expect(onDone).toHaveBeenCalledOnce();
  });
});

describe("iptal", () => {
  it("çalışan aktarım: transfer_cancel gönderilir, arka uç hatası iptal sayılır (bildirim yok)", async () => {
    const onDone = vi.fn();
    m.enqueue(up("a"), onDone);
    await settle();
    const t = byName("a");
    const before = toasts.length;
    await m.cancelTransfer(t.id);
    expect(io.of("transfer_cancel")).toEqual([{ transferId: t.id }]);
    jobs.get(t.id)!.reject("İptal edildi");
    await settle();
    expect(t).toMatchObject({ status: "cancelled", error: null });
    expect(toasts.length).toBe(before);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("iptal isteği başarısızsa bildirilir ve sonraki hata normal hata olur", async () => {
    io.handlers.transfer_cancel = () => Promise.reject("bulunamadı");
    m.enqueue(up("a"));
    await settle();
    const t = byName("a");
    await m.cancelTransfer(t.id);
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "İptal edilemedi: bulunamadı" });
    jobs.get(t.id)!.reject("bağlantı koptu");
    await settle();
    expect(t).toMatchObject({ status: "error", error: "bağlantı koptu" });
  });

  it("sıradaki aktarım hiç başlamadan iptal edilir; onDone çağrılmaz", async () => {
    const onDone = vi.fn();
    m.enqueue(up("1"));
    m.enqueue(up("2"));
    m.enqueue(up("3"), onDone);
    await settle();
    await m.cancelTransfer(byName("3").id);
    expect(byName("3").status).toBe("cancelled");
    expect(io.of("transfer_cancel")).toEqual([]);
    jobs.get(byName("1").id)!.resolve();
    await settle();
    expect(io.of("sftp_upload").map((a) => a.transferId)).not.toContain(byName("3").id);
    expect(onDone).not.toHaveBeenCalled();
  });

  it("bitmiş veya bilinmeyen aktarımda etkisiz", async () => {
    m.enqueue(up("a"));
    await settle();
    jobs.get(byName("a").id)!.resolve();
    await settle();
    await m.cancelTransfer(byName("a").id);
    await m.cancelTransfer("yok");
    expect(io.of("transfer_cancel")).toEqual([]);
    expect(byName("a").status).toBe("done");
  });
});

describe("temizleme", () => {
  it("yalnızca o bağlantının bitmiş/hatalı/iptal aktarımları silinir", async () => {
    for (const n of ["ok", "err", "run", "q"]) m.enqueue(up(n));
    m.enqueue(up("baska", "c2"));
    await settle();
    jobs.get(byName("ok").id)!.resolve();
    jobs.get(byName("err").id)!.reject("x");
    await settle(); // run ve q başladı, baska sırada
    await m.cancelTransfer(byName("baska").id);
    m.enqueue(up("q2"));
    m.clearFinished("c1");
    expect(m.transfers.map((t) => t.name)).toEqual(["run", "q", "baska", "q2"]);
    m.clearFinished("c2");
    expect(m.transfers.map((t) => t.name)).toEqual(["run", "q", "q2"]);
  });
});
