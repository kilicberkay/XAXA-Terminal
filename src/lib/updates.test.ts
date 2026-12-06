import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { DownloadEvent, Update } from "@tauri-apps/plugin-updater";
import { deferred, ipc, settle, stubMatchMedia } from "./test-utils";

const h = vi.hoisted(() => ({ check: vi.fn(), relaunch: vi.fn() }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: h.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: h.relaunch }));

type Mod = typeof import("./updates.svelte");
let m: Mod;
let settings: typeof import("./settings.svelte").settings;
let toasts: typeof import("./toast.svelte").toasts;
let io: ReturnType<typeof ipc>;

const MANAGED_TEXT = "Bu kurulum paket yöneticisiyle güncellenir (ör. pacman -Syu).";
const DAY = 24 * 60 * 60 * 1000;

async function load(managed: boolean | Error = false): Promise<void> {
  vi.resetModules();
  io = ipc();
  io.handlers.updates_managed_externally = () => (managed instanceof Error ? Promise.reject(managed.message) : managed);
  m = await import("./updates.svelte");
  ({ settings } = await import("./settings.svelte"));
  ({ toasts } = await import("./toast.svelte"));
  await (await import("./i18n.svelte")).ready;
  await settle();
}

/** downloadAndInstall verilen olayları sırayla yollar; her olaydan sonraki ilerleme kaydedilir */
function fakeUpdate(events: DownloadEvent[], fail?: string) {
  const seen: (number | null)[] = [];
  const u = {
    version: "9.9.9",
    downloadAndInstall: vi.fn(async (cb: (e: DownloadEvent) => void) => {
      for (const e of events) {
        cb(e);
        seen.push(m.updates.progress);
      }
      if (fail) throw fail;
    }),
  };
  return { u: u as unknown as Update, seen, fn: u.downloadAndInstall };
}

beforeEach(async () => {
  localStorage.clear();
  stubMatchMedia();
  h.check.mockReset().mockResolvedValue(null);
  h.relaunch.mockReset().mockResolvedValue(undefined);
  await load();
});
afterEach(() => {
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Sınıf örneği: $state düz nesneyi proxy'ler, kimlik karşılaştırması bozulur */
const handle = (version: string, close: () => Promise<void>) =>
  new (class {
    version = version;
    close = close;
  })() as unknown as Update;

describe("checkNow", () => {
  it("30 sn zaman aşımıyla denetler; bulunan sürüm saklanır ve sonraki denetimde yeni sürüm kontrol edilir", async () => {
    // gerçek Update bir sınıf örneği: $state onu vekile sarmaz
    const close = vi.fn().mockResolvedValue(undefined);
    const u1 = new (class {
      version = "2.0.0";
      close = close;
    })() as unknown as Update;
    const u2 = new (class {
      version = "2.1.0";
    })() as unknown as Update;
    h.check.mockResolvedValueOnce(u1).mockResolvedValueOnce(u2);
    expect(await m.checkNow()).toBe(u1);
    expect(h.check).toHaveBeenCalledWith({ timeout: 30_000 });
    expect(m.updates.available).toBe(u1);
    expect(await m.checkNow()).toBe(u2);
    expect(m.updates.available).toBe(u2);
    expect(close).toHaveBeenCalledOnce();
    expect(h.check).toHaveBeenCalledTimes(2);
  });

  it("yeni sürüm yoksa null; checking denetim süresince true", async () => {
    const d = deferred<null>();
    h.check.mockReturnValue(d.promise);
    const p = m.checkNow();
    await settle();
    expect(m.updates.checking).toBe(true);
    d.resolve(null);
    expect(await p).toBeNull();
    expect(m.updates.checking).toBe(false);
  });

  it("hata çağırana fırlatılır, checking sıfırlanır", async () => {
    h.check.mockRejectedValue(new Error("ağ yok"));
    await expect(m.checkNow()).rejects.toThrow("ağ yok");
    expect(m.updates.checking).toBe(false);
  });

  it("eşzamanlı checkNow çağrıları tek denetimi paylaşır", async () => {
    const d = deferred<Update | null>();
    h.check.mockReturnValue(d.promise);
    const p1 = m.checkNow();
    const p2 = m.checkNow();
    await settle();
    expect(h.check).toHaveBeenCalledOnce();
    const u = new (class {
      version = "3.0.0";
      close = vi.fn().mockResolvedValue(undefined);
    })() as unknown as Update;
    d.resolve(u);
    expect(await p1).toBe(u);
    expect(await p2).toBe(u);
  });

  it("önceki available üzerine yazılmadan önce close() çağrılır", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const old = new (class {
      version = "1.0.0";
      close = close;
    })() as unknown as Update;
    const next = new (class {
      version = "2.0.0";
      close = vi.fn().mockResolvedValue(undefined);
    })() as unknown as Update;
    const d = deferred<Update | null>();
    h.check.mockReturnValue(d.promise);
    const p = m.checkNow();
    await settle();
    m.updates.available = old;
    d.resolve(next);
    expect(await p).toBe(next);
    expect(close).toHaveBeenCalledOnce();
  });
  it.each(["downloading", "ready", "installed"] as const)("phase %s iken indirilen güncelleme kapatılmaz ve değiştirilmez", async (phase) => {
    const close = vi.fn().mockResolvedValue(undefined);
    const cur = handle("2.0.0", close);
    m.updates.available = cur;
    m.updates.phase = phase;
    expect(await m.checkNow()).toBe(cur);
    expect(h.check).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(m.updates.phase).toBe(phase);
  });

  it("denetim sürerken indirme başlarsa eldeki güncelleme korunur, yeni sonuç kapatılır", async () => {
    const cur = handle("2.0.0", vi.fn().mockResolvedValue(undefined));
    const nextClose = vi.fn().mockResolvedValue(undefined);
    const next = handle("3.0.0", nextClose);
    const d = deferred<Update | null>();
    h.check.mockReturnValue(d.promise);
    m.updates.available = cur;
    const p = m.checkNow();
    await settle();
    m.updates.phase = "downloading";
    d.resolve(next);
    expect(await p).toBe(cur);
    expect(m.updates.available).toBe(cur);
    expect(nextClose).toHaveBeenCalledOnce();
  });
});

describe("paket yöneticisiyle güncellenen kurulum (Arch)", () => {
  beforeEach(() => load(true));

  it("managed işaretlenir; elle denetim açıklayıcı mesajla reddedilir", async () => {
    expect(m.updates.managed).toBe(true);
    await expect(m.checkNow()).rejects.toThrow(MANAGED_TEXT);
    expect(h.check).not.toHaveBeenCalled();
  });

  it("otomatik denetim hiç yapılmaz", async () => {
    settings.checkUpdates = true;
    await m.autoCheck();
    expect(h.check).not.toHaveBeenCalled();
  });

  it("komut hata verirse yönetilmiyor sayılır", async () => {
    await load(new Error("komut yok"));
    expect(m.updates.managed).toBe(false);
    await m.checkNow();
    expect(h.check).toHaveBeenCalledOnce();
  });
});

describe("otomatik denetim", () => {
  it.each([null, false])("checkUpdates = %s iken denetlenmez", async (v) => {
    settings.checkUpdates = v;
    await m.autoCheck();
    expect(h.check).not.toHaveBeenCalled();
  });

  it("izin verildiyse denetler; hata sessizce geçilir (bildirim yok)", async () => {
    settings.checkUpdates = true;
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    h.check.mockRejectedValue("dev sürümü");
    const before = toasts.length;
    await m.autoCheck();
    expect(h.check).toHaveBeenCalledOnce();
    expect(debug).toHaveBeenCalledWith("güncelleme denetimi başarısız:", "dev sürümü");
    expect(toasts.length).toBe(before);
  });

  it("süren denetim varken yenisi başlatılmaz", async () => {
    settings.checkUpdates = true;
    const d = deferred<null>();
    h.check.mockReturnValue(d.promise);
    const first = m.checkNow();
    await settle();
    await m.autoCheck();
    expect(h.check).toHaveBeenCalledOnce();
    d.resolve(null);
    await first;
  });

  it("startAutoChecks: 10 sn sonra bir kez, sonra 24 saatte bir; ikinci çağrı zamanlayıcı eklemez", async () => {
    vi.useFakeTimers();
    settings.checkUpdates = true;
    m.startAutoChecks();
    m.startAutoChecks();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(h.check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.check).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(DAY - 10_000 - 1);
    expect(h.check).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(h.check).toHaveBeenCalledTimes(3);
  });

  it("zamanlayıcılar izin sonradan kapatılırsa denetlemez", async () => {
    vi.useFakeTimers();
    settings.checkUpdates = false;
    m.startAutoChecks();
    await vi.advanceTimersByTimeAsync(DAY + 10_000);
    expect(h.check).not.toHaveBeenCalled();
  });
});

describe("indirme ve kurulum", () => {
  it("güncelleme yoksa hiçbir şey yapmaz", async () => {
    await m.downloadAndInstall();
    expect(m.updates.phase).toBe("idle");
  });

  it("boyut biliniyorsa ilerleme oranı, 1'i geçmez; bitince installed", async () => {
    const { u, seen } = fakeUpdate([
      { event: "Started", data: { contentLength: 1000 } },
      { event: "Progress", data: { chunkLength: 250 } },
      { event: "Progress", data: { chunkLength: 500 } },
      { event: "Progress", data: { chunkLength: 400 } },
      { event: "Finished" },
    ]);
    m.updates.available = u;
    await m.downloadAndInstall();
    expect(seen).toEqual([null, 0.25, 0.75, 1, 1]);
    expect(m.updates.phase).toBe("installed");
  });

  it("boyut bilinmiyorsa ilerleme null kalır, bitişte 1", async () => {
    const { u, seen } = fakeUpdate([
      { event: "Started", data: {} },
      { event: "Progress", data: { chunkLength: 100 } },
      { event: "Finished" },
    ]);
    m.updates.available = u;
    await m.downloadAndInstall();
    expect(seen).toEqual([null, null, 1]);
  });

  it("indirme sürerken downloading; ikinci çağrı yok sayılır", async () => {
    const d = deferred<void>();
    const fn = vi.fn(() => d.promise);
    m.updates.available = { downloadAndInstall: fn } as unknown as Update;
    m.updates.progress = 0.5;
    const p = m.downloadAndInstall();
    expect(m.updates.phase).toBe("downloading");
    expect(m.updates.progress).toBeNull();
    await m.downloadAndInstall();
    expect(fn).toHaveBeenCalledOnce();
    d.resolve();
    await p;
    expect(m.updates.phase).toBe("installed");
  });

  it("hata bildirim olur; durum yeniden denenebilir hâle döner", async () => {
    const { u, fn } = fakeUpdate([{ event: "Started", data: { contentLength: 10 } }, { event: "Progress", data: { chunkLength: 5 } }], "imza geçersiz");
    m.updates.available = u;
    await m.downloadAndInstall();
    expect(m.updates).toMatchObject({ phase: "idle", progress: null });
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "Güncelleme kurulamadı: imza geçersiz" });
    await m.downloadAndInstall();
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe("yeniden başlatma", () => {
  it("relaunch çağrılır", async () => {
    await m.restart();
    expect(h.relaunch).toHaveBeenCalledOnce();
  });

  it("hata bildirilir", async () => {
    h.relaunch.mockRejectedValue("izin yok");
    await m.restart();
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "Yeniden başlatılamadı: izin yok" });
  });
});
