import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { version } from "../../package.json";
import { app } from "../lib/app.svelte";
import { settings, type Settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import { updates } from "../lib/updates.svelte";
import SettingsDialog from "./SettingsDialog.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

// settings.svelte.ts modül yüklenirken matchMedia kullanır; jsdom'da yok
vi.hoisted(() => {
  window.matchMedia ??= ((q: string) =>
    ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));

const initial: Settings = { ...settings };
const sw = (name: string) => screen.getByRole("switch", { name }) as HTMLInputElement;
const btn = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const num = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const status = () => screen.getByRole("status");

beforeEach(() => {
  Object.assign(settings, initial);
  app.settingsOpen = true;
  updates.available = null;
  updates.checking = false;
  updates.dialogOpen = false;
  toasts.length = 0;
  vi.mocked(check).mockReset();
  vi.mocked(openFile).mockReset();
  mockApi();
});
afterEach(() => clearMocks());

describe("SettingsDialog", () => {
  it("dil seçici: sistem dili (tr) ve sözlüğü olan diller; seçim ayara ve html lang'a yansır", async () => {
    render(SettingsDialog);
    const select = screen.getByLabelText("Dil") as HTMLSelectElement;
    const options = [...select.options];
    expect(options[0].value).toBe("system");
    expect(options[0].textContent).toBe("Sistem (Türkçe)");
    expect(options.map((o) => o.value)).toEqual(expect.arrayContaining(["en", "tr"]));
    expect(options.find((o) => o.value === "en")?.lang).toBe("en");
    await fireEvent.change(select, { target: { value: "en" } });
    await tick();
    expect(settings.language).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    // Arayüz yeniden yüklenmeden değişir
    expect(screen.getByLabelText("Language")).toBe(select);
    await fireEvent.change(select, { target: { value: "system" } });
    await tick();
    expect(document.documentElement.lang).toBe("tr");
  });

  it("app.settingsOpen ile açılır; kapatınca bayrak sıfırlanır", async () => {
    render(SettingsDialog);
    expect(screen.getByRole("dialog", { name: "Ayarlar" })).toBeTruthy();
    await fireEvent.click(btn("Kapat"));
    await tick();
    expect(app.settingsOpen).toBe(false);
  });

  it.each([
    ["İmleç yanıp sönsün", "cursorBlink"],
    ["Seçince panoya kopyala", "copyOnSelect"],
    ["Sekmeleri geri yükle", "restoreTabs"],
    ["Kopunca yeniden bağlan", "autoReconnect"],
    ["Ekran görüntüsü koruması", "contentProtection"],
  ] as const)("anahtar '%s' ayarın ilk değerini gösterir ve değiştirir (%s)", async (name, key) => {
    for (const start of [true, false]) {
      settings[key] = start;
      const { unmount } = render(SettingsDialog);
      expect(sw(name).checked).toBe(start);
      await fireEvent.click(sw(name));
      expect(settings[key]).toBe(!start);
      expect(sw(name).checked).toBe(!start);
      unmount();
    }
  });

  it("anahtar dış değişikliği yansıtır", async () => {
    render(SettingsDialog);
    settings.copyOnSelect = true;
    await tick();
    expect(sw("Seçince panoya kopyala").checked).toBe(true);
  });

  it("otomatik denetim: seçilmemişse (null) kapalı görünür; açınca true, kapatınca false olur", async () => {
    settings.checkUpdates = null;
    render(SettingsDialog);
    const s = sw("Güncellemeleri otomatik denetle");
    expect(s.checked).toBe(false);
    await fireEvent.click(s);
    expect(settings.checkUpdates).toBe(true);
    await fireEvent.click(s);
    expect(settings.checkUpdates).toBe(false);
  });

  it("otomatik denetim: true ise açık görünür", () => {
    settings.checkUpdates = true;
    render(SettingsDialog);
    expect(sw("Güncellemeleri otomatik denetle").checked).toBe(true);
  });

  it("tema düğmeleri seçili temayı gösterir ve değiştirir", async () => {
    settings.theme = "light";
    render(SettingsDialog);
    const group = screen.getByRole("group", { name: "Tema" });
    const pressed = () =>
      within(group)
        .getAllByRole("button")
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent?.trim());
    expect(pressed()).toEqual(["Açık"]);
    await fireEvent.click(within(group).getByRole("button", { name: "Koyu" }));
    expect(settings.theme).toBe("dark");
    expect(pressed()).toEqual(["Koyu"]);
    await fireEvent.click(within(group).getByRole("button", { name: "Sistem" }));
    expect(settings.theme).toBe("system");
  });

  it("imleç biçimi düğmeleri seçili biçimi gösterir ve değiştirir", async () => {
    settings.cursorStyle = "bar";
    render(SettingsDialog);
    const group = screen.getByRole("group", { name: "İmleç biçimi" });
    expect(within(group).getByRole("button", { name: "Çizgi" }).getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(within(group).getByRole("button", { name: "Alt çizgi" }));
    expect(settings.cursorStyle).toBe("underline");
    expect(within(group).getByRole("button", { name: "Alt çizgi" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(group).getByRole("button", { name: "Çizgi" }).getAttribute("aria-pressed")).toBe("false");
  });

  it.each([
    ["Yazı boyutu", "fontSize", "16", 16],
    ["Yazı boyutu", "fontSize", "99", 24],
    ["Yazı boyutu", "fontSize", "3", 10],
    ["Yazı boyutu", "fontSize", "", 13],
    ["Geri kaydırma", "scrollback", "5000", 5000],
    ["Geri kaydırma", "scrollback", "999999", 100000],
    ["Geri kaydırma", "scrollback", "1", 1000],
  ] as const)("%s alanı %j → %d (sınıra çekilip alana geri yazılır)", async (label, key, input, expected) => {
    render(SettingsDialog);
    expect(num(label).value).toBe(String(initial[key]));
    await fireEvent.change(num(label), { target: { value: input } });
    expect(settings[key]).toBe(expected);
    expect(num(label).value).toBe(String(expected));
  });

  it("otomatik kilit seçimi ayarı gösterir ve sayı olarak yazar", async () => {
    settings.autoLockMinutes = 5;
    render(SettingsDialog);
    const sel = screen.getByLabelText("Hareketsizlikte otomatik kilitle") as HTMLSelectElement;
    expect(sel.value).toBe("5");
    await fireEvent.change(sel, { target: { value: "0" } });
    expect(settings.autoLockMinutes).toBe(0);
    expect(sel.selectedOptions[0].textContent).toBe("Hiçbir zaman");
  });

  it("Aktarımlar: paralel sayı ve hız sınırları aralığa çekilir; üzerine yazma kuralı seçilir", async () => {
    render(SettingsDialog);
    const par = num("Aynı anda aktarım");
    await fireEvent.change(par, { target: { value: "25" } });
    expect(settings.transferParallel).toBe(10);
    expect(par.value).toBe("10");
    await fireEvent.change(num("İndirme sınırı (KiB/s)"), { target: { value: "512" } });
    await fireEvent.change(num("Yükleme sınırı (KiB/s)"), { target: { value: "-3" } });
    expect([settings.limitDownKBps, settings.limitUpKBps]).toEqual([512, 0]);
    const sel = screen.getByLabelText("Hedefte aynı ad varsa") as HTMLSelectElement;
    expect(sel.value).toBe("ask");
    await fireEvent.change(sel, { target: { value: "newer" } });
    expect(settings.overwritePolicy).toBe("newer");
    expect([...sel.options].map((o) => o.value)).toEqual(["ask", "overwrite", "newer", "resume", "rename", "skip"]);
    expect(sw("Aktarımdan önce onay sor").checked).toBe(true);
    await fireEvent.click(sw("Aktarımdan önce onay sor"));
    expect(settings.confirmTransfer).toBe(false);
  });

  it("Terminal: 'Sağ tık yapıştırsın' anahtarı ayarı değiştirir", async () => {
    render(SettingsDialog);
    expect(sw("Sağ tık yapıştırsın").checked).toBe(false);
    await fireEvent.click(sw("Sağ tık yapıştırsın"));
    expect(settings.rightClickPaste).toBe(true);
  });

  it("harici editör: yazılan değer kırpılarak kaydedilir", async () => {
    render(SettingsDialog);
    const input = screen.getByLabelText("Harici editör") as HTMLInputElement;
    await fireEvent.change(input, { target: { value: "  code --wait  " } });
    expect(settings.externalEditor).toBe("code --wait");
    expect(input.value).toBe("code --wait");
  });

  it("harici editör: Gözat ile seçilen yol yazılır, vazgeçilirse değişmez", async () => {
    settings.externalEditor = "vim";
    render(SettingsDialog);
    const files = screen.getByRole("region", { name: "Dosyalar" });
    vi.mocked(openFile).mockResolvedValueOnce(null);
    await fireEvent.click(within(files).getByRole("button", { name: "Gözat" }));
    await flush();
    expect(settings.externalEditor).toBe("vim");
    vi.mocked(openFile).mockResolvedValueOnce("/usr/bin/code");
    await fireEvent.click(within(files).getByRole("button", { name: "Gözat" }));
    await flush();
    expect(settings.externalEditor).toBe("/usr/bin/code");
    expect((screen.getByLabelText("Harici editör") as HTMLInputElement).value).toBe("/usr/bin/code");
  });

  it("Oturumlar grubu iki oturum anahtarını içerir", () => {
    render(SettingsDialog);
    const group = screen.getByRole("region", { name: "Oturumlar" });
    expect(within(group).getAllByRole("switch").map((s) => s.getAttribute("aria-describedby"))).toEqual([
      "st-restoreTabs-help",
      "st-autoReconnect-help",
    ]);
    expect(within(group).getByRole("switch", { name: "Sekmeleri geri yükle" })).toBeTruthy();
    expect(within(group).getByRole("switch", { name: "Kopunca yeniden bağlan" })).toBeTruthy();
    expect(within(group).getByText(/Yalnızca profil kimlikleri saklanır/)).toBeTruthy();
  });

  it("kısayollar listelenir", () => {
    render(SettingsDialog);
    const keys = screen.getByRole("region", { name: "Kısayollar" });
    const rows = [...keys.querySelectorAll("dt")].map((dt) => [
      dt.textContent?.replace(/\s+/g, " ").trim(),
      dt.nextElementSibling?.textContent?.trim(),
    ]);
    expect(rows).toEqual([
      ["Ctrl+Shift+C / Ctrl+Shift+V", "Kopyala / yapıştır (veya sağ tık)"],
      ["Ctrl+Shift+F", "Terminalde ara"],
      ["Ctrl+Shift+L", "Kasayı kilitle"],
    ]);
  });

  it("erişilebilirlik: tüm denetimlerin adı var", () => {
    render(SettingsDialog);
    expectAccessibleNames(document.body);
  });
});

describe("SettingsDialog — güncellemeler", () => {
  it("kullanılan sürüm gösterilir", () => {
    render(SettingsDialog);
    expect(status().textContent).toBe(`Kullanılan sürüm: v${version}`);
  });

  it("güncel: sonuç metni gösterilir, güncelleme diyaloğu açılmaz", async () => {
    vi.mocked(check).mockResolvedValueOnce(null);
    render(SettingsDialog);
    await fireEvent.click(btn("Şimdi denetle"));
    await flush();
    expect(check).toHaveBeenCalledWith({ timeout: 30_000 });
    expect(status().textContent).toContain("En güncel sürümü kullanıyorsunuz.");
    expect(updates.dialogOpen).toBe(false);
  });

  it("yeni sürüm: sürüm metni gösterilir ve güncelleme diyaloğu açılır", async () => {
    vi.mocked(check).mockResolvedValueOnce({ version: "9.9.9" } as Update);
    render(SettingsDialog);
    await fireEvent.click(btn("Şimdi denetle"));
    await flush();
    expect(status().textContent).toContain("Yeni sürüm var: v9.9.9");
    expect(updates.dialogOpen).toBe(true);
  });

  it("hata: bildirim gösterilir, önceki sonuç metni temizlenir", async () => {
    vi.mocked(check).mockResolvedValueOnce(null).mockRejectedValueOnce("ağ yok");
    render(SettingsDialog);
    await fireEvent.click(btn("Şimdi denetle"));
    await flush();
    expect(status().textContent).toContain("En güncel");
    await fireEvent.click(btn("Şimdi denetle"));
    await flush();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "Güncelleme denetlenemedi: ağ yok"]]);
    expect(status().textContent).toBe(`Kullanılan sürüm: v${version}`);
    expect(btn("Şimdi denetle").disabled).toBe(false);
  });

  it("denetim sürerken düğme devre dışı", async () => {
    let release!: (u: Update | null) => void;
    vi.mocked(check).mockReturnValueOnce(new Promise((r) => (release = r)));
    render(SettingsDialog);
    await fireEvent.click(btn("Şimdi denetle"));
    await flush();
    expect(btn("Şimdi denetle").disabled).toBe(true);
    release(null);
    await flush();
    expect(btn("Şimdi denetle").disabled).toBe(false);
  });
});
