import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app, remember } from "../lib/app.svelte";
import { settings } from "../lib/settings.svelte";
import LockScreen from "./LockScreen.svelte";
import { clearMocks, expectAccessibleNames, flush, isModal, mockApi } from "./test-utils";

// settings.svelte.ts yüklenirken matchMedia ister; jsdom'da yok. vi.hoisted içe aktarmalardan önce çalışır.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

const GOOD_PW = "Abcdefgh1jkl";
const OPENED = { profiles_list: () => [], snippets_get: () => [] };
const lock = () => screen.getByRole("dialog", { name: /Ana parola oluşturun|Kasa kilitli|Kasa açılıyor/ }) as HTMLDialogElement;
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const stored = () => JSON.parse(localStorage.getItem("xaxa.settings") ?? "{}") as Record<string, unknown>;

async function type(el: HTMLInputElement, v: string): Promise<void> {
  await fireEvent.input(el, { target: { value: v } });
}

beforeEach(() => {
  clearMocks();
  app.vault = "loading";
  app.vaultError = null;
  app.legacyProfiles = false;
  settings.checkUpdates = null;
});

describe("LockScreen", () => {
  it("modal olarak açılır ve Esc ile kapatılamaz", async () => {
    app.vault = "locked";
    mockApi();
    render(LockScreen);
    expect(isModal(lock())).toBe(true);
    await fireEvent.keyDown(document.body, { key: "Escape" });
    expect(lock().open).toBe(true);
  });

  it("açık temada da koyu görünür", () => {
    app.vault = "locked";
    settings.theme = "light";
    mockApi();
    render(LockScreen);
    expect(lock().classList.contains("dark")).toBe(true);
  });

  describe("yükleniyor", () => {
    it("durum mesajı gösterir", () => {
      mockApi();
      render(LockScreen);
      expect(screen.getByRole("heading", { name: "Kasa açılıyor" })).toBeTruthy();
      expect(screen.getByRole("status").textContent).toContain("Yükleniyor…");
    });

    it("durum alınamadıysa hata ve Tekrar dene gösterir; Tekrar dene durumu yeniden ister", async () => {
      app.vaultError = "IPC hatası";
      const ipc = mockApi({ vault_status: () => ({ exists: true, unlocked: false, legacyProfiles: false }) });
      render(LockScreen);
      expect(screen.getByRole("alert").textContent).toBe("Kasa durumu alınamadı: IPC hatası");
      await fireEvent.click(button("Tekrar dene"));
      await flush();
      expect(ipc.called("vault_status")).toBe(true);
      expect(screen.getByRole("heading", { name: "Kasa kilitli" })).toBeTruthy();
    });
  });

  describe("kasa oluşturma", () => {
    beforeEach(() => {
      app.vault = "setup";
    });

    it("başlık, uyarı, güç göstergesi; parola girilene kadar düğme etkisiz; ilk alana odaklanır", async () => {
      mockApi();
      render(LockScreen);
      await flush();
      expect(screen.getByRole("heading", { name: "Ana parola oluşturun" })).toBeTruthy();
      expect(screen.getByText(/kurtarılamaz/)).toBeTruthy();
      expect(screen.queryByText("Mevcut oturumlarınız kasaya taşınacak.")).toBeNull();
      expect(document.activeElement).toBe(field("Ana parola"));
      expect(button("Kasayı oluştur").disabled).toBe(true);
      expect(screen.getByText(/En az 10 karakter\. Uzun bir cümle/)).toBeTruthy();
      await type(field("Ana parola"), "abcdefghij");
      expect(button("Kasayı oluştur").disabled).toBe(false);
      expect(document.getElementById("lock-new-strength")?.textContent).toMatch(/Güç: Zayıf/);
      await type(field("Ana parola"), "Çok-Güçlü-Parola-2026!");
      expect(document.getElementById("lock-new-strength")?.textContent?.trim()).toBe("Güç: Güçlü");
    });

    it("eski profiller varsa taşınacağını bildirir", () => {
      app.legacyProfiles = true;
      mockApi();
      render(LockScreen);
      expect(screen.getByText("Mevcut oturumlarınız kasaya taşınacak.")).toBeTruthy();
    });

    it("kısa parola ve eşleşmeme hataları gösterilir, istek gönderilmez", async () => {
      const ipc = mockApi();
      render(LockScreen);
      await type(field("Ana parola"), "kısa");
      await type(field("Parolayı tekrarla"), "farklı");
      await fireEvent.click(button("Kasayı oluştur"));
      await flush();
      expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual([
        "En az 10 karakter olmalı",
        "Parolalar eşleşmiyor",
      ]);
      expect(ipc.called("vault_create")).toBe(false);
      expect(field("Ana parola").value).toBe("kısa");

      await type(field("Ana parola"), GOOD_PW);
      await fireEvent.click(button("Kasayı oluştur"));
      await flush();
      expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["Parolalar eşleşmiyor"]);
      expect(ipc.called("vault_create")).toBe(false);
    });

    it("geçerli parolayla oluşturur; güncelleme onayı (varsayılan açık) ayarlara yazılır; kasa açılır", async () => {
      const ipc = mockApi(OPENED);
      render(LockScreen);
      const consent = screen.getByRole("checkbox", { name: /Güncellemeleri otomatik denetle/ }) as HTMLInputElement;
      expect(consent.checked).toBe(true);
      await type(field("Ana parola"), GOOD_PW);
      await type(field("Parolayı tekrarla"), GOOD_PW);
      await fireEvent.click(button("Kasayı oluştur"));
      await flush();
      expect(ipc.argsOf("vault_create")).toEqual([{ password: GOOD_PW }]);
      expect(settings.checkUpdates).toBe(true);
      expect(stored().checkUpdates).toBe(true);
      expect(app.vault).toBe("unlocked");
      expect(ipc.called("profiles_list")).toBe(true);
      expect(ipc.called("snippets_get")).toBe(true);
    });

    it("güncelleme onayı kaldırılırsa false saklanır", async () => {
      mockApi(OPENED);
      render(LockScreen);
      await fireEvent.click(screen.getByRole("checkbox", { name: /Güncellemeleri otomatik denetle/ }));
      await type(field("Ana parola"), GOOD_PW);
      await type(field("Parolayı tekrarla"), GOOD_PW);
      await fireEvent.click(button("Kasayı oluştur"));
      await flush();
      expect(settings.checkUpdates).toBe(false);
      expect(stored().checkUpdates).toBe(false);
    });

    it("istek sürerken düğme 'Oluşturuluyor…' ve alanlar etkisiz", async () => {
      let done!: () => void;
      mockApi({ ...OPENED, vault_create: () => new Promise<void>((r) => (done = r)) });
      render(LockScreen);
      await type(field("Ana parola"), GOOD_PW);
      await type(field("Parolayı tekrarla"), GOOD_PW);
      await fireEvent.click(button("Kasayı oluştur"));
      await flush();
      expect(button("Oluşturuluyor…").disabled).toBe(true);
      expect(field("Ana parola").disabled).toBe(true);
      expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
      done();
      await flush();
      expect(app.vault).toBe("unlocked");
    });

    it("oluşturma başarısızsa hata gösterilir, alanlar temizlenir, güncelleme ayarı yazılmaz", async () => {
      mockApi({ vault_create: () => Promise.reject("Kasa dosyası yazılamadı") });
      render(LockScreen);
      await type(field("Ana parola"), GOOD_PW);
      await type(field("Parolayı tekrarla"), GOOD_PW);
      await fireEvent.click(button("Kasayı oluştur"));
      await flush();
      expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["Kasa dosyası yazılamadı"]);
      expect(field("Ana parola").value).toBe("");
      expect(field("Parolayı tekrarla").value).toBe("");
      expect(document.activeElement).toBe(field("Ana parola"));
      expect(app.vault).toBe("setup");
      expect(settings.checkUpdates).toBeNull();
    });
  });

  describe("kilit açma", () => {
    beforeEach(() => {
      app.vault = "locked";
    });

    it("başlık, parola alanına odak; parola girilene kadar düğme etkisiz", async () => {
      mockApi();
      render(LockScreen);
      await flush();
      expect(screen.getByRole("heading", { name: "Kasa kilitli" })).toBeTruthy();
      expect(document.activeElement).toBe(field("Ana parola"));
      expect(field("Ana parola").autocomplete).toBe("current-password");
      expect(button("Kilidi aç").disabled).toBe(true);
      await type(field("Ana parola"), "x");
      expect(button("Kilidi aç").disabled).toBe(false);
    });

    it("boş gönderim istek göndermez", async () => {
      const ipc = mockApi();
      render(LockScreen);
      await fireEvent.submit(field("Ana parola").form as HTMLFormElement);
      await flush();
      expect(ipc.called("vault_unlock")).toBe(false);
    });

    it("yanlış parolada (arka uç gecikmesi sürerken 'Açılıyor…'), sonra hata alanda gösterilir ve alan temizlenip odaklanır", async () => {
      let fail!: (e: string) => void;
      const ipc = mockApi({ vault_unlock: () => new Promise<void>((_, rej) => (fail = rej)) });
      render(LockScreen);
      await type(field("Ana parola"), "yanlis-parola");
      await fireEvent.click(button("Kilidi aç"));
      await flush();
      expect(ipc.argsOf("vault_unlock")).toEqual([{ password: "yanlis-parola" }]);
      // parola istek gönderilir gönderilmez durumdan silinir
      expect(field("Ana parola").value).toBe("");
      expect(button("Açılıyor…").disabled).toBe(true);
      expect(field("Ana parola").disabled).toBe(true);
      // Çift gönderim yok
      await fireEvent.submit(field("Ana parola").form as HTMLFormElement);
      await flush();
      expect(ipc.argsOf("vault_unlock")).toHaveLength(1);

      fail("Parola yanlış");
      await flush();
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toBe("Parola yanlış");
      expect(field("Ana parola").getAttribute("aria-invalid")).toBe("true");
      expect(field("Ana parola").getAttribute("aria-describedby")).toContain(alert.id);
      expect(field("Ana parola").disabled).toBe(false);
      expect(document.activeElement).toBe(field("Ana parola"));
      expect(button("Kilidi aç")).toBeTruthy();
      expect(app.vault).toBe("locked");
    });

    it("doğru parolada kasa açılır ve veriler yüklenir", async () => {
      const ipc = mockApi({ ...OPENED, profiles_list: () => [] });
      render(LockScreen);
      await type(field("Ana parola"), "dogru-parola");
      await fireEvent.click(button("Kilidi aç"));
      await flush();
      expect(ipc.argsOf("vault_unlock")).toEqual([{ password: "dogru-parola" }]);
      expect(app.vault).toBe("unlocked");
      expect(ipc.called("profiles_list")).toBe(true);
      expect(ipc.called("snippets_get")).toBe(true);
    });
  });

  describe("kasayı sıfırlama", () => {
    beforeEach(() => {
      app.vault = "locked";
    });

    async function openReset(): Promise<HTMLDialogElement> {
      await fireEvent.click(button("Ana parolamı unuttum"));
      await tick();
      return screen.getByRole("dialog", { name: "Kasayı sıfırla" }) as HTMLDialogElement;
    }

    it("onay sözcüğüyle sıfırlar ve kurulum ekranına geçer", async () => {
      const ipc = mockApi();
      render(LockScreen);
      const d = await openReset();
      const submit = within(d).getByRole("button", { name: "Kasayı sıfırla" }) as HTMLButtonElement;
      expect(submit.disabled).toBe(true);
      await type(within(d).getByLabelText(/Onaylamak için/) as HTMLInputElement, "SIFIRLA");
      await fireEvent.click(submit);
      await flush();
      expect(ipc.argsOf("vault_reset")).toHaveLength(1);
      expect(d.open).toBe(false);
      expect(screen.getByRole("heading", { name: "Ana parola oluşturun" })).toBeTruthy();
      expect(document.activeElement).toBe(field("Ana parola"));
    });

    it("Vazgeç sıfırlamaz, kilit ekranı kalır; sıfırlama diyaloğu Esc ile kapanır ama kilit ekranı kapanmaz", async () => {
      const ipc = mockApi();
      render(LockScreen);
      const d = await openReset();
      await fireEvent.click(within(d).getByRole("button", { name: "Vazgeç" }));
      await tick();
      expect(d.open).toBe(false);
      expect(ipc.called("vault_reset")).toBe(false);
      expect(screen.getByRole("heading", { name: "Kasa kilitli" })).toBeTruthy();

      await openReset();
      await fireEvent.keyDown(document.body, { key: "Escape" });
      await tick();
      expect(d.open).toBe(false);
      expect(lock().open).toBe(true);
      expect(ipc.called("vault_reset")).toBe(false);
    });
  });

  it("erişilebilir adlar (kurulum ve kilit)", async () => {
    mockApi();
    app.vault = "setup";
    render(LockScreen);
    await tick();
    expectAccessibleNames(document.body);
    app.vault = "locked";
    await tick();
    expectAccessibleNames(document.body);
  });
});

describe("LockScreen — anahtarlıkla açma", () => {
  it("işaret yokken düğme görünmez; varken anahtarlıkla açar", async () => {
    app.vault = "locked";
    const ipc = mockApi({ vault_unlock_remembered: () => undefined, profiles_list: () => [], snippets_get: () => [] });
    remember.on = false;
    const { unmount } = render(LockScreen);
    expect(screen.queryByRole("button", { name: "Sistem anahtarlığıyla aç" })).toBeNull();
    unmount();
    remember.on = true;
    render(LockScreen);
    await fireEvent.click(screen.getByRole("button", { name: "Sistem anahtarlığıyla aç" }));
    await flush();
    expect(ipc.called("vault_unlock_remembered")).toBe(true);
    expect(app.vault).toBe("unlocked");
    remember.on = false;
  });

  it("oturum içinde kilitlendiyse düğme görünmez (ana parola gerekir)", () => {
    app.vault = "locked";
    mockApi();
    remember.on = true;
    remember.lockedInSession = true;
    render(LockScreen);
    expect(screen.queryByRole("button", { name: "Sistem anahtarlığıyla aç" })).toBeNull();
    remember.on = false;
    remember.lockedInSession = false;
  });
});

