import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// settings.svelte.ts yüklenirken matchMedia ister; jsdom'da yok
vi.hoisted(() => {
  window.matchMedia ??= ((media: string) => ({
    matches: false,
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));

import { relaunch } from "@tauri-apps/plugin-process";
import { check, type DownloadEvent, type Update } from "@tauri-apps/plugin-updater";
import { app } from "../lib/app.svelte";
import { settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import { updates } from "../lib/updates.svelte";
import UpdateNotice from "./UpdateNotice.svelte";
import { expectAccessibleNames, flush } from "./test-utils";

const checkMock = vi.mocked(check);
const relaunchMock = vi.mocked(relaunch);

type OnEvent = (e: DownloadEvent) => void;

/** Test kontrolünde indirme: olaylar `emit` ile, sonuç `finish`/`fail` ile */
function fakeUpdate(over: Partial<Update> = {}) {
  const ctl = { emit: (() => {}) as OnEvent, finish: () => {}, fail: (_e: unknown) => {} };
  const downloadAndInstall = vi.fn(
    (cb?: OnEvent) =>
      new Promise<void>((res, rej) => {
        ctl.emit = cb ?? (() => {});
        ctl.finish = res;
        ctl.fail = rej;
      }),
  );
  const u = {
    version: "1.2.0",
    currentVersion: "1.1.0",
    date: "2026-12-01T12:00:00Z",
    body: "Hata düzeltmeleri",
    downloadAndInstall,
    ...over,
  } as unknown as Update;
  return { u, ctl, downloadAndInstall };
}

const dialog = () => document.querySelector("dialog") as HTMLDialogElement | null;
const consent = () => screen.queryByRole("region", { name: "Güncellemeler otomatik denetlensin mi?" });
const badge = () => screen.queryByRole("button", { name: /Güncelleme: v/ });
const storedSettings = () => JSON.parse(localStorage.getItem("xaxa.settings") ?? "{}");

async function openWith(over: Partial<Update> = {}) {
  const f = fakeUpdate(over);
  updates.available = f.u;
  updates.dialogOpen = true;
  render(UpdateNotice);
  await tick();
  return f;
}

describe("UpdateNotice", () => {
  beforeEach(() => {
    toasts.length = 0;
    updates.available = null;
    updates.checking = false;
    updates.phase = "idle";
    updates.progress = null;
    updates.dialogOpen = false;
    updates.managed = false;
    settings.checkUpdates = null;
    app.vault = "unlocked";
    app.connections = {};
    checkMock.mockReset().mockResolvedValue(null);
    relaunchMock.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // startAutoChecks modül genelinde bir kez çalışır; bu yüzden ilk test olmalı
  it("otomatik denetim kasa açılınca başlar: ~10 sn sonra ilk denetim", async () => {
    vi.useFakeTimers();
    settings.checkUpdates = true;
    app.vault = "locked";
    render(UpdateNotice);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(checkMock).not.toHaveBeenCalled();

    app.vault = "unlocked";
    await vi.advanceTimersByTimeAsync(9_999);
    expect(checkMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(checkMock).toHaveBeenCalledTimes(1);
    expect(checkMock).toHaveBeenCalledWith({ timeout: 30_000 });
  });

  it("kasa kilitliyken onay kartı ve rozet gösterilmez", () => {
    app.vault = "locked";
    updates.available = fakeUpdate().u;
    render(UpdateNotice);
    expect(consent()).toBeNull();
    expect(badge()).toBeNull();
  });

  it("henüz seçim yapılmadıysa onay kartı sorulur; yanıt verilene kadar istek gönderilmez", async () => {
    render(UpdateNotice);
    const card = consent()!;
    expect(card).not.toBeNull();
    expect(within(card).getByText(/kimlik bilgisi gönderilmez/)).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Evet" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Hayır" })).toBeTruthy();
    await flush();
    expect(checkMock).not.toHaveBeenCalled();
  });

  it("Hayır: tercih false olarak saklanır, kart kapanır, denetim yapılmaz", async () => {
    render(UpdateNotice);
    await fireEvent.click(within(consent()!).getByRole("button", { name: "Hayır" }));
    await flush();
    expect(settings.checkUpdates).toBe(false);
    expect(storedSettings().checkUpdates).toBe(false);
    expect(consent()).toBeNull();
    expect(checkMock).not.toHaveBeenCalled();
  });

  it("Evet: tercih true olarak saklanır, kart kapanır ve hemen denetlenir", async () => {
    render(UpdateNotice);
    await fireEvent.click(within(consent()!).getByRole("button", { name: "Evet" }));
    await flush();
    expect(settings.checkUpdates).toBe(true);
    expect(storedSettings().checkUpdates).toBe(true);
    expect(consent()).toBeNull();
    expect(checkMock).toHaveBeenCalledTimes(1);
  });

  it("Evet sonrası yeni sürüm bulunursa rozet görünür", async () => {
    checkMock.mockResolvedValue(fakeUpdate().u);
    render(UpdateNotice);
    await fireEvent.click(within(consent()!).getByRole("button", { name: "Evet" }));
    await flush();
    expect(badge()?.textContent?.trim()).toBe("Güncelleme: v1.2.0");
  });

  it("paket yöneticisi güncelliyorsa veya tercih zaten verildiyse kart gösterilmez", async () => {
    updates.managed = true;
    const { unmount } = render(UpdateNotice);
    expect(consent()).toBeNull();
    unmount();
    updates.managed = false;
    settings.checkUpdates = false;
    render(UpdateNotice);
    expect(consent()).toBeNull();
  });

  it("yeni sürüm varsa rozet görünür; tıklanınca ayrıntı penceresi açılır", async () => {
    settings.checkUpdates = true;
    updates.available = fakeUpdate().u;
    render(UpdateNotice);
    expect(dialog()?.open).toBe(false);
    await fireEvent.click(badge()!);
    expect(updates.dialogOpen).toBe(true);
    expect(dialog()?.open).toBe(true);
    expect(screen.getByRole("dialog", { name: "Güncelleme: v1.2.0" })).toBeTruthy();
  });

  it("yeni sürüm yoksa rozet ve pencere yok", () => {
    settings.checkUpdates = true;
    render(UpdateNotice);
    expect(badge()).toBeNull();
    expect(dialog()).toBeNull();
  });

  it("pencere sürüm bilgilerini ve tarihini gösterir; Kapat kapatır", async () => {
    await openWith();
    const d = within(dialog()!);
    const pairs = [...dialog()!.querySelectorAll("dt")].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]);
    expect(pairs).toEqual([
      ["Yeni sürüm", "v1.2.0"],
      ["Kullanılan sürüm", "v1.1.0"],
      ["Yayın tarihi", "1 Aralık 2026"],
    ]);
    expect(d.getByText("Hata düzeltmeleri")).toBeTruthy();
    // Başlıktaki × ve alttaki metin düğmesi ikisi de "Kapat"; alttakine basılır
    const closers = d.getAllByRole("button", { name: "Kapat" });
    expect(closers).toHaveLength(2);
    await fireEvent.click(closers[1]);
    await tick();
    expect(updates.dialogOpen).toBe(false);
    expect(dialog()?.open).toBe(false);
  });

  it("geçersiz tarih ve boş sürüm notu gösterilmez", async () => {
    await openWith({ date: "bozuk", body: "   " });
    expect(within(dialog()!).queryByText("Yayın tarihi")).toBeNull();
    expect(within(dialog()!).queryByText("Sürüm notları")).toBeNull();
  });

  it("sürüm notları düz metin olarak gösterilir; HTML öğe oluşturmaz", async () => {
    const body = `  <img src=x onerror="alert(1)"><script>alert(2)</script><b>kalın</b> & <a href="javascript:alert(3)">bağlantı</a>\n2. satır  `;
    await openWith({ body });
    const pre = dialog()!.querySelector("pre")!;
    expect(pre.textContent).toBe(body.trim());
    expect(pre.children).toHaveLength(0);
    for (const sel of ["img", "script", "b", "a"]) expect(dialog()!.querySelector(sel)).toBeNull();
  });

  it("yeniden başlatma uyarısı açık bağlantı sayısını gösterir", async () => {
    app.connections = {
      a: { label: "web", profileId: null, status: "connected" },
      b: { label: "db", profileId: "p1", status: "connected" },
      c: { label: "eski", profileId: null, status: "closed" },
      d: { label: "yeni", profileId: null, status: "connecting" },
    };
    await openWith();
    const warn = within(dialog()!).getByText(/açık SSH oturumları kapanır/);
    expect(warn.textContent).toContain("kapanır (şu an 2 bağlantı açık).");

    app.connections.a.status = "closed";
    await tick();
    expect(warn.textContent).toContain("(şu an 1 bağlantı açık)");

    app.connections = {};
    await tick();
    expect(warn.textContent).toContain("açık SSH oturumları kapanır.");
    expect(warn.textContent).not.toContain("şu an");
  });

  it("indirme ilerlemesi yüzde olarak gösterilir; bitince yeniden başlatma istenir", async () => {
    const { ctl, downloadAndInstall } = await openWith();
    const d = within(dialog()!);
    await fireEvent.click(d.getByRole("button", { name: "İndir ve yükle" }));
    expect(downloadAndInstall).toHaveBeenCalledTimes(1);
    expect((d.getByRole("button", { name: "İndir ve yükle" }) as HTMLButtonElement).disabled).toBe(true);
    expect(d.getByRole("status").textContent?.trim()).toBe("İndiriliyor…");

    ctl.emit({ event: "Started", data: { contentLength: 1000 } });
    ctl.emit({ event: "Progress", data: { chunkLength: 250 } });
    await tick();
    const bar = d.getByRole("progressbar", { name: "İndirme ilerlemesi" }) as HTMLProgressElement;
    expect(bar.value).toBe(0.25);
    expect(d.getByRole("status").textContent?.trim()).toBe("İndiriliyor: %25");

    ctl.emit({ event: "Progress", data: { chunkLength: 755 } });
    await tick();
    expect(d.getByRole("status").textContent?.trim()).toBe("İndiriliyor: %100");

    ctl.emit({ event: "Finished" });
    ctl.finish();
    await flush();
    expect(d.getByRole("status").textContent).toBe("Güncelleme kuruldu. Etkinleşmesi için yeniden başlatın.");
    expect(d.queryByRole("button", { name: "İndir ve yükle" })).toBeNull();
    expect(relaunchMock).not.toHaveBeenCalled();

    await fireEvent.click(d.getByRole("button", { name: "Yeniden başlat" }));
    await flush();
    expect(relaunchMock).toHaveBeenCalledTimes(1);
  });

  it("boyut bilinmiyorsa belirsiz ilerleme gösterilir", async () => {
    const { ctl } = await openWith();
    await fireEvent.click(screen.getByRole("button", { name: "İndir ve yükle" }));
    ctl.emit({ event: "Started", data: {} });
    ctl.emit({ event: "Progress", data: { chunkLength: 500 } });
    await tick();
    expect(screen.getByRole("status").textContent?.trim()).toBe("İndiriliyor…");
    expect(screen.getByRole("progressbar").hasAttribute("value")).toBe(false);
  });

  it("indirme/kurulum hatası bildirilir ve yeniden denenebilir", async () => {
    const { ctl, downloadAndInstall } = await openWith();
    await fireEvent.click(screen.getByRole("button", { name: "İndir ve yükle" }));
    ctl.fail("imza doğrulanamadı");
    await flush();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "Güncelleme kurulamadı: imza doğrulanamadı"]]);
    expect(screen.queryByRole("progressbar")).toBeNull();
    const btn = screen.getByRole("button", { name: "İndir ve yükle" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    await fireEvent.click(btn);
    expect(downloadAndInstall).toHaveBeenCalledTimes(2);
  });

  it("yeniden başlatma hatası bildirilir", async () => {
    relaunchMock.mockRejectedValue(new Error("izin yok"));
    const { ctl } = await openWith();
    await fireEvent.click(screen.getByRole("button", { name: "İndir ve yükle" }));
    ctl.finish();
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "Yeniden başlat" }));
    await flush();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "Yeniden başlatılamadı: izin yok"]]);
  });

  it("erişilebilirlik: kart, rozet ve pencere durumlarında denetimlerin adı var", async () => {
    updates.available = fakeUpdate().u;
    render(UpdateNotice);
    expect(consent()).not.toBeNull();
    expect(badge()).not.toBeNull();
    expectAccessibleNames(document.body);
    await fireEvent.click(badge()!);
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "İndir ve yükle" }));
    expectAccessibleNames(document.body);
  });
});
