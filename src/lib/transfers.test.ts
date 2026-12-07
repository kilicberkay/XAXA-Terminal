import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { deferred, ipc, settle, type Args } from "./test-utils";

type Mod = typeof import("./transfers.svelte");
let m: Mod;
let toasts: typeof import("./toast.svelte").toasts;
let settings: typeof import("./settings.svelte").settings;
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
  io.handlers.transfer_discard = () => undefined;
  m = await import("./transfers.svelte");
  ({ settings } = await import("./settings.svelte"));
  ({ toasts } = await import("./toast.svelte"));
  await (await import("./i18n.svelte")).ready;
});
afterEach(() => {
  clearMocks();
  localStorage.clear();
});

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
      { connId: "c1", localPath: "/yerel/a.txt", remotePath: "/uzak/a.txt", transferId: byName("a.txt").id, resume: false },
    ]);
    expect(io.of("sftp_download")).toEqual([
      { connId: "c2", remotePath: "/uzak/b", localPath: "/yerel/b", transferId: byName("b").id, resume: false },
    ]);
    expect(byName("a.txt")).toMatchObject({ status: "running", done: 0, total: 0, error: null });
    expect(byName("a.txt").startedAt).toBeGreaterThan(0);
  });

  it("kasa kilitliyken sıradakiler başlamaz, açılınca kaldığı yerden sürer", async () => {
    for (const n of ["1", "2", "3"]) m.enqueue(up(n));
    await settle();
    m.holdTransfers(true);
    jobs.get(byName("1").id)!.resolve();
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["done", "running", "queued"]);
    expect(io.of("sftp_upload")).toHaveLength(2);
    m.holdTransfers(false);
    await settle();
    expect(byName("3").status).toBe("running");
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

describe("paralellik ve hız sınırı (ayarlar)", () => {
  it("paralel sayısı ayardan gelir ve artınca bekleyenler hemen başlar", async () => {
    settings.transferParallel = 1;
    for (const n of ["1", "2", "3"]) m.enqueue(up(n));
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["running", "queued", "queued"]);
    settings.transferParallel = 3;
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["running", "running", "running"]);
  });

  it("hız sınırı değişince bayt/sn olarak gönderilir; sınırsız varsayılan açılışta gönderilmez", async () => {
    await settle();
    expect(io.of("transfer_set_limits")).toEqual([]);
    settings.limitDownKBps = 100;
    settings.limitUpKBps = 2;
    await settle();
    expect(io.of("transfer_set_limits").at(-1)).toEqual({ downloadBps: 102400, uploadBps: 2048 });
  });

  it("kayıtlı sınır açılışta uygulanır", async () => {
    localStorage.setItem("xaxa.settings", JSON.stringify({ limitUpKBps: 10 }));
    vi.resetModules();
    io = ipc();
    await import("./transfers.svelte");
    await settle();
    expect(io.of("transfer_set_limits")).toEqual([{ downloadBps: 0, uploadBps: 10240 }]);
  });
});

describe("duraklat, sürdür, yeniden dene", () => {
  it("çalışan aktarım duraklatılır (bildirim yok, onDone bekler); sürdürünce resume=true ile yeniden başlar", async () => {
    const onDone = vi.fn();
    m.enqueue(up("a"), onDone);
    await settle();
    const t = byName("a");
    const before = toasts.length;
    await m.pauseTransfer(t.id);
    expect(io.of("transfer_pause")).toEqual([{ transferId: t.id }]);
    jobs.get(t.id)!.reject("err.transfer.paused");
    await settle();
    expect(t).toMatchObject({ status: "paused", error: null, resume: true });
    expect(toasts.length).toBe(before);
    expect(onDone).not.toHaveBeenCalled();

    m.resumeTransfer(t.id);
    await settle();
    expect(t.status).toBe("running");
    expect(io.of("sftp_upload").at(-1)).toMatchObject({ transferId: t.id, resume: true });
    jobs.get(t.id)!.resolve();
    await settle();
    expect(t.status).toBe("done");
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("'err.transfer.paused' hatası istek olmadan da duraklatma sayılır", async () => {
    m.enqueue(up("a"));
    await settle();
    jobs.get(byName("a").id)!.reject("err.transfer.paused");
    await settle();
    expect(byName("a").status).toBe("paused");
  });

  it("başarısız aktarım resume=true ile yeniden denenir; bekleyen duraklatılırsa hiç başlamaz", async () => {
    settings.transferParallel = 1;
    const refresh = vi.fn();
    m.enqueue(up("a"), refresh);
    m.enqueue(up("b"));
    await settle();
    await m.pauseTransfer(byName("b").id);
    expect(byName("b").status).toBe("paused");
    jobs.get(byName("a").id)!.reject("bağlantı koptu");
    await settle();
    expect(byName("a").status).toBe("error");
    expect(io.of("sftp_upload")).toHaveLength(1);
    m.resumeTransfer(byName("a").id);
    await settle();
    expect(byName("a")).toMatchObject({ status: "running", error: null });
    expect(io.of("sftp_upload").at(-1)).toMatchObject({ transferId: byName("a").id, resume: true });
    jobs.get(byName("a").id)!.resolve();
    await settle();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("tümünü duraklat / sürdür yalnızca o bağlantıda; duraklatılmış aktarım iptal edilebilir", async () => {
    settings.transferParallel = 1;
    m.enqueue(up("a"));
    m.enqueue(up("b"));
    m.enqueue(up("x", "c2"));
    await settle();
    m.pauseAll("c1");
    await settle();
    jobs.get(byName("a").id)!.reject("err.transfer.paused");
    await settle();
    expect(["a", "b"].map((n) => byName(n).status)).toEqual(["paused", "paused"]);
    expect(byName("x").status).toBe("running");
    await m.cancelTransfer(byName("b").id);
    expect(byName("b").status).toBe("cancelled");
    // Duraklatılmış aktarımın yarım parçası iptalde silinir
    expect(io.of("transfer_discard")).toEqual([{ transferId: byName("b").id }]);
    m.resumeAll("c1");
    expect(byName("a").status).toBe("queued");
    expect(byName("b").status).toBe("cancelled");
  });
});

describe("sıra", () => {
  it("bekleyen aktarım aynı bağlantının bekleyenleri arasında yukarı/aşağı taşınır", async () => {
    settings.transferParallel = 1;
    for (const n of ["run", "a", "b"]) m.enqueue(up(n));
    m.enqueue(up("x", "c2"));
    m.enqueue(up("c"));
    await settle();
    m.moveTransfer(byName("c").id, -1);
    expect(m.transfers.map((t) => t.name)).toEqual(["run", "a", "c", "x", "b"]);
    m.moveTransfer(byName("a").id, -1); // önünde bekleyen yok (run çalışıyor)
    m.moveTransfer(byName("run").id, 1); // çalışan taşınmaz
    expect(m.transfers.map((t) => t.name)).toEqual(["run", "a", "c", "x", "b"]);
    m.moveTransfer(byName("a").id, 1);
    expect(m.transfers.map((t) => t.name)).toEqual(["run", "c", "a", "x", "b"]);
  });

  it("temizleme başarısız aktarımın saklanan parçasını siler, bitenlerinkini istemez", async () => {
    m.enqueue(up("ok"));
    m.enqueue(up("bad"));
    await settle();
    jobs.get(byName("ok").id)!.resolve();
    jobs.get(byName("bad").id)!.reject("err.sftp.error");
    await settle();
    const bad = byName("bad").id;
    m.clearFinished("c1");
    await settle();
    expect(m.transfers).toEqual([]);
    expect(io.of("transfer_discard")).toEqual([{ transferId: bad }]);
  });

  it("temizleme duraklatılmışları silmez", async () => {
    m.enqueue(up("a"));
    await settle();
    jobs.get(byName("a").id)!.reject("err.transfer.paused");
    await settle();
    m.clearFinished("c1");
    expect(m.transfers.map((t) => t.name)).toEqual(["a"]);
  });
});

describe("dayanıklılık ve bağlantı kapanışı", () => {
  it("duraklatıp hemen iptal edince (err.transfer.paused) yarım parça silinir", async () => {
    m.enqueue(up("a"));
    await settle();
    const t = byName("a");
    await m.pauseTransfer(t.id);
    await m.cancelTransfer(t.id);
    jobs.get(t.id)!.reject("err.transfer.paused");
    await settle();
    expect(t.status).toBe("cancelled");
    expect(io.of("transfer_discard")).toEqual([{ transferId: t.id }]);
  });

  it("transfer_set_limits başarısız olursa önbellek zehirlenmez", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let fail = true;
    io.handlers.transfer_set_limits = () => (fail ? Promise.reject("hata") : undefined);
    settings.limitDownKBps = 50;
    await settle();
    expect(io.of("transfer_set_limits")).toHaveLength(1);
    fail = false;
    settings.limitDownKBps = 0;
    await settle();
    // önbellek 0/0 olarak kaldığı için 0'a dönünce çağrı gerekmez; tekrar 50'ye geçince yeniden gönderilir
    settings.limitDownKBps = 50;
    await settle();
    expect(io.of("transfer_set_limits")).toHaveLength(2);
    errSpy.mockRestore();
  });

  it("transfer-progress dinleyicisi ilk denemede başarısız olursa sonraki aktarımda yeniden kurulur", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (...a: unknown[]) => Promise<unknown> } })
      .__TAURI_INTERNALS__;
    const real = internals.invoke;
    let fail = true;
    internals.invoke = (cmd, ...rest) => {
      if (cmd === "plugin:event|listen" && fail) {
        fail = false;
        return Promise.reject("dinlenemedi");
      }
      return real(cmd, ...rest);
    };
    m.enqueue(up("a"));
    await settle();
    jobs.get(byName("a").id)!.resolve();
    await settle();
    m.enqueue(up("b"));
    await settle();
    const b = byName("b");
    await progress(b.id, 40, 100);
    expect(b).toMatchObject({ done: 40, total: 100 });
    errSpy.mockRestore();
  });

  it("dropConnTransfers o bağlantının tüm aktarımlarını (çalışan dahil, iptal edilerek) ve onFinish geri çağrılarını temizler", async () => {
    settings.transferParallel = 1;
    const onDoneRun = vi.fn();
    const onDoneQueued = vi.fn();
    m.enqueue(up("run", "c1"), onDoneRun);
    m.enqueue(up("q", "c1"), onDoneQueued);
    m.enqueue(up("other", "c2"));
    await settle();
    const runId = byName("run").id;
    m.dropConnTransfers("c1");
    expect(m.transfers.map((t) => t.name)).toEqual(["other"]);
    expect(io.of("transfer_cancel")).toEqual([{ transferId: runId }]);
    jobs.get(runId)!.reject("kapandı");
    await settle();
    expect(m.transfers.map((t) => t.name)).toEqual(["other"]);
    expect(onDoneRun).not.toHaveBeenCalled();
    expect(onDoneQueued).not.toHaveBeenCalled();
  });

  it("duraklatıp sürdürünce resumedDone başlangıç baytını kaydeder", async () => {
    m.enqueue(up("a"));
    await settle();
    const t = byName("a");
    expect(t.resumedDone).toBe(0);
    await progress(t.id, 500, 1000);
    await m.pauseTransfer(t.id);
    jobs.get(t.id)!.reject("err.transfer.paused");
    await settle();
    expect(t.status).toBe("paused");
    expect(t.done).toBe(500);

    m.resumeTransfer(t.id);
    await settle();
    expect(t.status).toBe("running");
    expect(t.resumedDone).toBe(500);
  });

  it("retryFailed yalnızca o bağlantının hatalı aktarımlarını yeniden sıraya alır", async () => {
    settings.transferParallel = 2;
    m.enqueue(up("a", "c1"));
    m.enqueue(up("b", "c1"));
    m.enqueue(up("other", "c2"));
    await settle();
    jobs.get(byName("a").id)!.reject("hata1");
    jobs.get(byName("b").id)!.reject("hata2");
    await settle();
    jobs.get(byName("other").id)!.reject("hata3");
    await settle();
    expect(byName("a").status).toBe("error");
    expect(byName("b").status).toBe("error");
    expect(byName("other").status).toBe("error");

    m.retryFailed("c1");
    await settle();
    expect(byName("a").status).toBe("running");
    expect(byName("b").status).toBe("running");
    expect(byName("other").status).toBe("error");
  });

  describe("uzak → uzak kopya", () => {
    const remote = (name: string, dst = "d1") => ({ connId: "c1", dstConnId: dst, direction: "remote" as const, from: `/a/${name}`, to: `/b/${name}`, name });

    it("hedef bağlantıyla sftp_remote_copy çağrılır; aynı hedef dosyaya ikinci kopya beklemede kalır", async () => {
      io.handlers.sftp_remote_copy = (a: Args) => {
        const d = deferred<void>();
        jobs.set(a.transferId as string, d);
        return d.promise;
      };
      m.enqueue(remote("x"));
      m.enqueue({ ...remote("x"), connId: "c9" });
      // Hedef bağlantıya aynı yola yükleme de aynı dosyadır
      m.enqueue({ ...up("x", "d1"), to: "/b/x", name: "y" });
      await settle();
      expect(io.of("sftp_remote_copy")).toHaveLength(1);
      expect(io.of("sftp_remote_copy")[0]).toMatchObject({ srcConnId: "c1", dstConnId: "d1", srcPath: "/a/x", dstPath: "/b/x" });
      expect(m.transfers.map((t) => t.status)).toEqual(["running", "queued", "queued"]);
    });

    it("hedef bağlantısı yoksa indirmeye düşmez, hata olur", async () => {
      m.enqueue({ ...remote("x"), dstConnId: undefined });
      await settle();
      expect(io.of("sftp_download")).toEqual([]);
      expect(byName("x").status).toBe("error");
    });

    it("toplu işlemler hedef bağlantıyla da eşleşir", async () => {
      io.handlers.sftp_remote_copy = () => Promise.reject("hata");
      m.enqueue(remote("x"));
      await settle();
      expect(byName("x").status).toBe("error");
      m.clearFinished("d1");
      expect(m.transfers).toEqual([]);
    });
  });
});

describe("FTP", () => {
  const ftpUp = (name: string, connId = "f1") => ({ ...up(name, connId), ftp: true });
  beforeEach(() => {
    const job = (a: Args) => {
      const d = deferred<void>();
      jobs.set(a.transferId as string, d);
      return d.promise;
    };
    io.handlers.ftp_upload = job;
    io.handlers.ftp_download = job;
    io.handlers.ftp_transfer_cancel = () => undefined;
  });

  it("ftp komutlarıyla kurala göre başlar; aynı bağlantıda tek aktarım çalışır", async () => {
    m.enqueue({ ...ftpUp("dir"), policy: "newer" });
    m.enqueue({ connId: "f1", direction: "download", from: "/uzak/b", to: "/yerel/b", name: "b", ftp: true });
    m.enqueue(ftpUp("c", "f2"));
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["running", "queued", "running"]);
    expect(io.of("ftp_upload")[0]).toEqual({
      connId: "f1", localPath: "/yerel/dir", remotePath: "/uzak/dir", transferId: byName("dir").id, policy: "newer",
    });
    expect(io.of("sftp_upload")).toEqual([]);
    await progress(byName("dir").id, 5, 10);
    expect(byName("dir")).toMatchObject({ done: 5, total: 10 });
    jobs.get(byName("dir").id)!.resolve();
    await settle();
    expect(byName("b").status).toBe("running");
    expect(io.of("ftp_download")).toEqual([
      { connId: "f1", remotePath: "/uzak/b", localPath: "/yerel/b", transferId: byName("b").id, policy: "overwrite" },
    ]);
  });

  it("iptal ve duraklatma ftp_transfer_cancel gönderir; duraklatılan baştan yeniden başlar", async () => {
    m.enqueue(ftpUp("a"));
    m.enqueue(ftpUp("b"));
    await settle();
    const [a, b] = [byName("a"), byName("b")];
    await m.cancelTransfer(a.id);
    expect(io.of("ftp_transfer_cancel")).toEqual([{ transferId: a.id }]);
    expect(io.of("transfer_cancel")).toEqual([]);
    jobs.get(a.id)!.reject("err.sftp.cancelled");
    await settle();
    expect(a.status).toBe("cancelled");
    expect(b.status).toBe("running");
    await m.pauseTransfer(b.id);
    expect(io.of("ftp_transfer_cancel").at(-1)).toEqual({ transferId: b.id });
    expect(io.of("transfer_pause")).toEqual([]);
    jobs.get(b.id)!.reject("err.sftp.cancelled");
    await settle();
    expect(b.status).toBe("paused");
    m.resumeTransfer(b.id);
    await settle();
    expect(io.of("ftp_upload").filter((x) => x.transferId === b.id)).toHaveLength(2);
  });
});
