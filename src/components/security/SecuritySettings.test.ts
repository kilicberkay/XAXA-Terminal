import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app, remember } from "../../lib/app.svelte";
import { settings } from "../../lib/settings.svelte";
import { toasts } from "../../lib/toast.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "../test-utils";
import SecuritySettings from "./SecuritySettings.svelte";

const dlg = vi.hoisted(() => {
  // settings.svelte.ts yüklenirken matchMedia ister; jsdom'da yok. vi.hoisted içe aktarmalardan önce çalışır.
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
  return { open: vi.fn(), save: vi.fn() };
});
vi.mock("@tauri-apps/plugin-dialog", () => dlg);

const FILTERS = [{ name: "XAXA dışa aktarma", extensions: ["xaxa-export"] }];
const GOOD_PW = "Abcdefgh1jkl";
const lastToast = () => toasts.at(-1);
const stored = () => JSON.parse(localStorage.getItem("xaxa.settings") ?? "{}") as Record<string, unknown>;
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const openDialog = (name: string) => screen.getByRole("dialog", { name }) as HTMLDialogElement;
const modal = (name: string) => document.querySelector(`dialog[aria-label="${name}"]`) as HTMLDialogElement;

async function type(el: HTMLInputElement, v: string): Promise<void> {
  await fireEvent.input(el, { target: { value: v } });
}

async function submit(dialogName: string, button: string): Promise<void> {
  await fireEvent.click(within(openDialog(dialogName)).getByRole("button", { name: button }));
  await flush();
}

beforeEach(() => {
  clearMocks();
  toasts.length = 0;
  dlg.open.mockReset();
  dlg.save.mockReset();
});

describe("SecuritySettings", () => {
  describe("otomatik kilit", () => {
    it("seçenekleri listeler; seçim ayara yazılır ve saklanır", async () => {
      render(SecuritySettings);
      const select = screen.getByRole("combobox", { name: "Hareketsizlikte otomatik kilitle" }) as HTMLSelectElement;
      const options = within(select).getAllByRole("option").map((o) => o.textContent);
      expect(options).toEqual(["Hiçbir zaman", "5 dakika", "15 dakika", "30 dakika", "60 dakika"]);
      expect(select.value).toBe(String(settings.autoLockMinutes));
      await fireEvent.change(select, { target: { value: "30" } });
      await tick();
      expect(settings.autoLockMinutes).toBe(30);
      expect(stored().autoLockMinutes).toBe(30);
      await fireEvent.change(select, { target: { value: "0" } });
      await tick();
      expect(settings.autoLockMinutes).toBe(0);
      expect(stored().autoLockMinutes).toBe(0);
    });
  });

  describe("ekran görüntüsü koruması", () => {
    it("anahtar ayarı açıp kapatır ve saklar", async () => {
      settings.contentProtection = false;
      render(SecuritySettings);
      const sw = screen.getByRole("switch", { name: "Ekran görüntüsü koruması" }) as HTMLInputElement;
      expect(sw.checked).toBe(false);
      await fireEvent.click(sw);
      await tick();
      expect(settings.contentProtection).toBe(true);
      expect(stored().contentProtection).toBe(true);
      await fireEvent.click(sw);
      await tick();
      expect(settings.contentProtection).toBe(false);
      expect(stored().contentProtection).toBe(false);
    });
  });

  describe("ana parolayı değiştir", () => {
    async function openChange(): Promise<void> {
      await fireEvent.click(screen.getByRole("button", { name: "Ana parolayı değiştir" }));
      await tick();
    }

    it("boş gönderimde hatalar gösterilir, istek gönderilmez", async () => {
      const ipc = mockApi();
      render(SecuritySettings);
      await openChange();
      expect(openDialog("Ana parolayı değiştir")).toBeTruthy();
      expect(screen.queryByText(/^Dosya:/)).toBeNull();
      await submit("Ana parolayı değiştir", "Değiştir");
      const alerts = screen.getAllByRole("alert").map((a) => a.textContent);
      expect(alerts).toEqual(["Parola gerekli", "En az 10 karakter olmalı"]);
      expect(ipc.called("vault_change_password")).toBe(false);
    });

    it("yeni parolalar eşleşmezse istek gönderilmez", async () => {
      const ipc = mockApi();
      render(SecuritySettings);
      await openChange();
      await type(field("Mevcut ana parola"), "eski-parola");
      await type(field("Yeni ana parola"), GOOD_PW);
      await type(field("Parolayı tekrarla"), GOOD_PW + "x");
      await submit("Ana parolayı değiştir", "Değiştir");
      expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["Parolalar eşleşmiyor"]);
      expect(ipc.called("vault_change_password")).toBe(false);
    });

    it("geçerli gönderimde değiştirir, bildirir ve kapanır", async () => {
      const ipc = mockApi();
      render(SecuritySettings);
      await openChange();
      await type(field("Mevcut ana parola"), "eski-parola");
      await type(field("Yeni ana parola"), GOOD_PW);
      await type(field("Parolayı tekrarla"), GOOD_PW);
      await submit("Ana parolayı değiştir", "Değiştir");
      expect(ipc.argsOf("vault_change_password")).toEqual([{ current: "eski-parola", next: GOOD_PW }]);
      expect(lastToast()).toMatchObject({ kind: "success", message: "Ana parola değiştirildi" });
      expect(modal("Ana parolayı değiştir").open).toBe(false);
    });

    it("yanlış mevcut parolada açık kalır, hatayı gösterir, alanları temizler ve ilk alana odaklanır", async () => {
      mockApi({ vault_change_password: () => Promise.reject("Parola yanlış") });
      render(SecuritySettings);
      await openChange();
      await type(field("Mevcut ana parola"), "yanlis-parola");
      await type(field("Yeni ana parola"), GOOD_PW);
      await type(field("Parolayı tekrarla"), GOOD_PW);
      await submit("Ana parolayı değiştir", "Değiştir");
      expect(openDialog("Ana parolayı değiştir").open).toBe(true);
      expect(screen.getByRole("alert").textContent).toBe("Parola yanlış");
      expect(field("Mevcut ana parola").value).toBe("");
      expect(field("Yeni ana parola").value).toBe("");
      expect(field("Parolayı tekrarla").value).toBe("");
      expect(document.activeElement).toBe(field("Mevcut ana parola"));
      expect((screen.getByRole("button", { name: "Değiştir" }) as HTMLButtonElement).disabled).toBe(false);
      expect(lastToast()).toBeUndefined();
    });

    it("istek sürerken gönder düğmesi ve alanlar etkisiz", async () => {
      let done!: () => void;
      const ipc = mockApi({ vault_change_password: () => new Promise<void>((r) => (done = r)) });
      render(SecuritySettings);
      await openChange();
      await type(field("Mevcut ana parola"), "eski-parola");
      await type(field("Yeni ana parola"), GOOD_PW);
      await type(field("Parolayı tekrarla"), GOOD_PW);
      await submit("Ana parolayı değiştir", "Değiştir");
      expect((screen.getByRole("button", { name: "Değiştir" }) as HTMLButtonElement).disabled).toBe(true);
      expect(field("Mevcut ana parola").disabled).toBe(true);
      done();
      await flush();
      expect(ipc.argsOf("vault_change_password")).toHaveLength(1);
      expect(modal("Ana parolayı değiştir").open).toBe(false);
    });

    it("Vazgeç kapatır; yeniden açılınca alanlar boş", async () => {
      const ipc = mockApi();
      render(SecuritySettings);
      await openChange();
      await type(field("Mevcut ana parola"), "eski-parola");
      await fireEvent.click(within(openDialog("Ana parolayı değiştir")).getByRole("button", { name: "Vazgeç" }));
      await tick();
      expect(modal("Ana parolayı değiştir").open).toBe(false);
      await openChange();
      expect(field("Mevcut ana parola").value).toBe("");
      expect(ipc.calls.filter((c) => c.cmd !== "vault_location_get")).toEqual([]);
    });
  });

  describe("dışa aktar", () => {
    it("kaydetme diyaloğu doğru argümanlarla açılır; dosya parolasıyla dışa aktarır", async () => {
      dlg.save.mockResolvedValue("/home/u/yedek.xaxa-export");
      const ipc = mockApi();
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "Dışa aktar (şifreli)" }));
      await flush();
      expect(dlg.save).toHaveBeenCalledExactlyOnceWith({
        title: "Şifreli dışa aktar",
        defaultPath: "xaxa-yedek.xaxa-export",
        filters: FILTERS,
      });
      const d = openDialog("Şifreli dışa aktar");
      expect(d.textContent).toContain("Dosya: /home/u/yedek.xaxa-export");
      expect(d.textContent).toContain("tüm oturumları ve kayıtlı parolaları içerir");
      expect(screen.queryByLabelText("Mevcut ana parola")).toBeNull();

      await submit("Şifreli dışa aktar", "Dışa aktar");
      expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["En az 10 karakter olmalı"]);
      expect(ipc.called("vault_export")).toBe(false);

      await type(field("Dosya parolası"), GOOD_PW);
      await type(field("Parolayı tekrarla"), GOOD_PW);
      await submit("Şifreli dışa aktar", "Dışa aktar");
      expect(ipc.argsOf("vault_export")).toEqual([{ path: "/home/u/yedek.xaxa-export", password: GOOD_PW }]);
      expect(lastToast()).toMatchObject({ kind: "success", message: "Şifreli dışa aktarma kaydedildi" });
      expect(modal("Şifreli dışa aktar").open).toBe(false);
    });

    it("kaydetme iptal edilirse form açılmaz", async () => {
      dlg.save.mockResolvedValue(null);
      const ipc = mockApi();
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "Dışa aktar (şifreli)" }));
      await flush();
      expect(document.querySelector("dialog[open]")).toBeNull();
      expect(ipc.calls.filter((c) => c.cmd !== "vault_location_get")).toEqual([]);
    });

    it("diyalog hatası bildirilir", async () => {
      dlg.save.mockRejectedValue("diyalog açılamadı");
      mockApi();
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "Dışa aktar (şifreli)" }));
      await flush();
      expect(lastToast()).toMatchObject({ kind: "error", message: "diyalog açılamadı" });
      expect(document.querySelector("dialog[open]")).toBeNull();
    });

    it("dışa aktarma başarısızsa hata formda gösterilir", async () => {
      dlg.save.mockResolvedValue("/salt-okunur/y.xaxa-export");
      mockApi({ vault_export: () => Promise.reject("Dosya yazılamadı") });
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "Dışa aktar (şifreli)" }));
      await flush();
      await type(field("Dosya parolası"), GOOD_PW);
      await type(field("Parolayı tekrarla"), GOOD_PW);
      await submit("Şifreli dışa aktar", "Dışa aktar");
      expect(screen.getByRole("alert").textContent).toBe("Dosya yazılamadı");
      expect(openDialog("Şifreli dışa aktar").open).toBe(true);
    });
  });

  describe("içe aktar", () => {
    it("açma diyaloğu doğru argümanlarla açılır; dosya parolasıyla içe aktarır, sayıyı bildirir ve verileri yeniler", async () => {
      dlg.open.mockResolvedValue("/home/u/yedek.xaxa-export");
      const ipc = mockApi({ vault_import: () => 3, profiles_list: () => [], snippets_get: () => [] });
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "İçe aktar" }));
      await flush();
      expect(dlg.open).toHaveBeenCalledExactlyOnceWith({
        title: "İçe aktar",
        multiple: false,
        directory: false,
        filters: FILTERS,
      });
      expect(openDialog("İçe aktar").textContent).toContain("Dosya: /home/u/yedek.xaxa-export");
      expect(screen.queryByLabelText("Parolayı tekrarla")).toBeNull();

      await submit("İçe aktar", "İçe aktar");
      expect(screen.getByRole("alert").textContent).toBe("Parola gerekli");
      expect(ipc.called("vault_import")).toBe(false);

      await type(field("Dosya parolası"), "kisa");
      await submit("İçe aktar", "İçe aktar");
      expect(ipc.argsOf("vault_import")).toEqual([{ path: "/home/u/yedek.xaxa-export", password: "kisa" }]);
      expect(lastToast()).toMatchObject({ kind: "success", message: "3 profil eklendi" });
      expect(ipc.called("profiles_list")).toBe(true);
      expect(ipc.called("snippets_get")).toBe(true);
      expect(modal("İçe aktar").open).toBe(false);
    });

    it("seçim iptal edilirse form açılmaz", async () => {
      dlg.open.mockResolvedValue(null);
      mockApi();
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "İçe aktar" }));
      await flush();
      expect(document.querySelector("dialog[open]")).toBeNull();
    });

    it("yanlış dosya parolasında hata gösterilir, veriler yenilenmez", async () => {
      dlg.open.mockResolvedValue("/y.xaxa-export");
      const ipc = mockApi({ vault_import: () => Promise.reject("Parola yanlış veya dosya bozuk") });
      render(SecuritySettings);
      await fireEvent.click(screen.getByRole("button", { name: "İçe aktar" }));
      await flush();
      await type(field("Dosya parolası"), "yanlis");
      await submit("İçe aktar", "İçe aktar");
      expect(screen.getByRole("alert").textContent).toBe("Parola yanlış veya dosya bozuk");
      expect(openDialog("İçe aktar").open).toBe(true);
      expect(ipc.called("profiles_list")).toBe(false);
    });
  });

  it("Yönet… güvenilen sunucu anahtarları diyaloğunu açar", async () => {
    const ipc = mockApi({ known_hosts_list: () => [] });
    render(SecuritySettings);
    await fireEvent.click(screen.getByRole("button", { name: "Yönet… Güvenilen sunucu anahtarları" }));
    await flush();
    expect(openDialog("Güvenilen sunucu anahtarları").open).toBe(true);
    expect(ipc.called("known_hosts_list")).toBe(true);
  });

  it("Kasayı şimdi kilitle düğmesi lockVault çağırır", async () => {
    app.vault = "unlocked";
    const ipc = mockApi({ vault_lock: () => undefined });
    render(SecuritySettings);
    await fireEvent.click(screen.getByRole("button", { name: "Kasayı şimdi kilitle" }));
    await flush();
    expect(ipc.called("vault_lock")).toBe(true);
    expect(app.vault).toBe("locked");
  });

  it("Tehlikeli bölgedeki Kasayı sıfırla onay diyaloğunu açar, kendisi sıfırlamaz", async () => {
    const ipc = mockApi();
    render(SecuritySettings);
    const zone = screen.getByRole("group", { name: "Tehlikeli bölge" });
    await fireEvent.click(within(zone).getByRole("button", { name: "Kasayı sıfırla" }));
    await tick();
    expect(openDialog("Kasayı sıfırla").open).toBe(true);
    expect(ipc.called("vault_reset")).toBe(false);
  });

  it("erişilebilir adlar (ana görünüm ve parola değiştirme formu)", async () => {
    mockApi();
    render(SecuritySettings);
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "Ana parolayı değiştir" }));
    await tick();
    expectAccessibleNames(document.body);
  });
});

describe("SecuritySettings — bu cihazda hatırla", () => {
  it("anahtar açılınca vault_remember çağrılır; hata olursa anahtar geri döner", async () => {
    remember.on = false;
    let fail = false;
    const ipc = mockApi({ vault_remember: () => (fail ? Promise.reject("err.vault.keychain|{\"error\":\"yok\"}") : undefined) });
    render(SecuritySettings);
    const sw = screen.getByRole("switch", { name: "Bu cihazda hatırla" }) as HTMLInputElement;
    await fireEvent.click(sw);
    await flush();
    expect(ipc.argsOf("vault_remember")).toEqual([{ enabled: true }]);
    expect(remember.on).toBe(true);

    fail = true;
    await fireEvent.click(sw);
    await flush();
    expect(sw.checked).toBe(true);
    expect(remember.on).toBe(true);
    expect(toasts.at(-1)?.message).toContain("Sistem anahtarlığı hatası");
    remember.on = false;
    localStorage.clear();
  });
});

