import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// settings.svelte.ts (app.svelte.ts üzerinden) yüklenirken matchMedia ister; jsdom'da yok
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

import type { Snippet } from "../lib/api";
import { app } from "../lib/app.svelte";
import { toasts } from "../lib/toast.svelte";
import SnippetsPanel from "./SnippetsPanel.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

const s1: Snippet = { id: "s1", name: "Disk", command: "df -h", execute: true };
const s2: Snippet = { id: "s2", name: "Güncelle", command: "sudo apt update\nsudo apt upgrade", execute: false };

const dialog = (name: string) => screen.getByRole("dialog", { name });
const openDialogs = () => [...document.querySelectorAll("dialog[open]")].map((d) => d.getAttribute("aria-label"));
const input = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const type = (name: string, value: string) => fireEvent.input(input(name), { target: { value } });
const saveBtn = () => screen.getByRole("button", { name: "Kaydet" }) as HTMLButtonElement;
const formError = () => screen.getByRole("alert").textContent;

function setup(handlers: Record<string, Handler> = {}, list: Snippet[] = [s1, s2]) {
  app.snippets = list;
  const onRun = vi.fn();
  const m = mockApi({ snippets_set: () => undefined, ...handlers });
  const r = render(SnippetsPanel, { onRun });
  return { m, onRun, ...r };
}

describe("SnippetsPanel", () => {
  beforeEach(() => {
    toasts.length = 0;
  });
  afterEach(() => {
    clearMocks();
    vi.restoreAllMocks();
  });

  it("kayıtlı komut yokken açıklama gösterilir", () => {
    setup({}, []);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByText(/Sık kullandığınız komutları kaydedin/)).toBeTruthy();
  });

  it("komutlar ad ve ilk satırıyla listelenir; düğme adı çalıştırma biçimini söyler", () => {
    setup();
    const items = within(screen.getByRole("list", { name: "Kayıtlı komutlar" })).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    const run1 = screen.getByRole("button", { name: "Disk komutunu çalıştır" });
    expect(run1.textContent).toContain("df -h");
    const run2 = screen.getByRole("button", { name: "Güncelle komutunu terminale yaz" });
    expect(run2.textContent).toContain("sudo apt update");
    expect(run2.textContent).not.toContain("upgrade");
    expect(run2.getAttribute("title")).toBe("sudo apt update\nsudo apt upgrade\n(Enter gönderilmez)");
    expect(screen.getByRole("button", { name: "Düzenle: Disk" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sil: Güncelle" })).toBeTruthy();
  });

  it("tıklanınca komut, çalıştırma (Enter) bilgisiyle gönderilir", async () => {
    const { onRun, m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Disk komutunu çalıştır" }));
    expect(onRun).toHaveBeenLastCalledWith("df -h", true, "Disk");
    await fireEvent.click(screen.getByRole("button", { name: "Güncelle komutunu terminale yaz" }));
    expect(onRun).toHaveBeenLastCalledWith("sudo apt update\nsudo apt upgrade", false, "Güncelle");
    expect(onRun).toHaveBeenCalledTimes(2);
    expect(m.called("snippets_set")).toBe(false);
  });

  it("yeni komut eklenir: snippets_set tam liste ile çağrılır, ad kırpılır, komut korunur", async () => {
    vi.spyOn(crypto, "randomUUID").mockReturnValue("0000-new" as ReturnType<Crypto["randomUUID"]>);
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Yeni komut" }));
    expect(openDialogs()).toEqual(["Yeni komut"]);
    expect(input("Ad").value).toBe("");
    expect((screen.getByRole("checkbox", { name: "Enter ile çalıştır" }) as HTMLInputElement).checked).toBe(false);

    await type("Ad", "  Loglar  ");
    await fireEvent.input(screen.getByLabelText("Komut"), { target: { value: "  tail -f /var/log/syslog\n" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Enter ile çalıştır" }));
    await fireEvent.click(saveBtn());
    await flush();

    const added = { id: "0000-new", name: "Loglar", command: "  tail -f /var/log/syslog\n", execute: true };
    expect(m.argsOf("snippets_set")).toEqual([{ snippets: [s1, s2, added] }]);
    expect(app.snippets).toEqual([s1, s2, added]);
    expect(openDialogs()).toEqual([]);
    expect(screen.getByRole("button", { name: "Loglar komutunu çalıştır" })).toBeTruthy();
  });

  it("boş ad ve boş komut reddedilir; hata alanla ilişkilendirilir", async () => {
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Yeni komut" }));
    expect(formError()).toBe("");
    expect(input("Ad").getAttribute("aria-invalid")).toBe("false");

    await fireEvent.click(saveBtn());
    expect(formError()).toBe("Ad gerekli");
    expect(input("Ad").getAttribute("aria-invalid")).toBe("true");
    expect(input("Ad").getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);

    await type("Ad", "Bir ad");
    expect(formError()).toBe("Komut gerekli");
    expect(input("Ad").getAttribute("aria-invalid")).toBe("false");
    const cmd = screen.getByLabelText("Komut");
    expect(cmd.getAttribute("aria-invalid")).toBe("true");
    expect(cmd.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);

    await fireEvent.input(cmd, { target: { value: "   \n " } });
    await fireEvent.click(saveBtn());
    expect(formError()).toBe("Komut gerekli");
    expect(m.called("snippets_set")).toBe(false);
    expect(openDialogs()).toEqual(["Yeni komut"]);
  });

  it("60 karakterden uzun ad reddedilir", async () => {
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Yeni komut" }));
    expect(input("Ad").maxLength).toBe(60);
    await type("Ad", "x".repeat(61));
    await fireEvent.input(screen.getByLabelText("Komut"), { target: { value: "ls" } });
    await fireEvent.click(saveBtn());
    expect(formError()).toBe("Ad en fazla 60 karakter olabilir");
    expect(input("Ad").getAttribute("aria-invalid")).toBe("true");
    expect(m.called("snippets_set")).toBe(false);
  });

  it("düzenleme: form doldurulur, aynı kimlikle yerinde güncellenir", async () => {
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Düzenle: Disk" }));
    expect(openDialogs()).toEqual(["Komutu düzenle"]);
    expect(input("Ad").value).toBe("Disk");
    expect((screen.getByLabelText("Komut") as HTMLTextAreaElement).value).toBe("df -h");
    expect((screen.getByRole("checkbox", { name: "Enter ile çalıştır" }) as HTMLInputElement).checked).toBe(true);

    await type("Ad", "Disk alanı");
    await fireEvent.click(screen.getByRole("checkbox", { name: "Enter ile çalıştır" }));
    await fireEvent.click(saveBtn());
    await flush();

    const edited = { id: "s1", name: "Disk alanı", command: "df -h", execute: false };
    expect(m.argsOf("snippets_set")).toEqual([{ snippets: [edited, s2] }]);
    expect(app.snippets).toEqual([edited, s2]);
    expect(openDialogs()).toEqual([]);
    expect(screen.getByRole("button", { name: "Disk alanı komutunu terminale yaz" })).toBeTruthy();
  });

  it("düzenleme vazgeçilirse kayıt değişmez", async () => {
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Düzenle: Disk" }));
    await type("Ad", "Başka");
    await fireEvent.click(within(dialog("Komutu düzenle")).getAllByRole("button", { name: "Vazgeç" }).at(-1)!);
    // Yazılan metin varken önce onay istenir
    expect(openDialogs()).toEqual(["Komutu düzenle"]);
    const banner = within(dialog("Komutu düzenle")).getByText(/Kaydedilmemiş değişiklikler var/).closest("[role=alert]")!;
    await fireEvent.click(within(banner as HTMLElement).getByRole("button", { name: "Vazgeç" }));
    expect(openDialogs()).toEqual([]);
    expect(m.called("snippets_set")).toBe(false);
    expect(app.snippets).toEqual([s1, s2]);
  });

  it("Esc yazılan metni sessizce atmaz; değişiklik yoksa doğrudan kapanır", async () => {
    setup();
    await fireEvent.click(screen.getByRole("button", { name: "Yeni komut" }));
    await fireEvent.keyDown(document.body, { key: "Escape" });
    expect(openDialogs()).toEqual([]);

    await fireEvent.click(screen.getByRole("button", { name: "Yeni komut" }));
    await fireEvent.input(screen.getByLabelText("Komut"), { target: { value: "tail -f log" } });
    await fireEvent.keyDown(document.body, { key: "Escape" });
    expect(openDialogs()).toEqual(["Yeni komut"]);
    expect(screen.getByText(/Kaydedilmemiş değişiklikler var/)).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Düzenlemeye devam et" }));
    expect(screen.queryByText(/Kaydedilmemiş değişiklikler var/)).toBeNull();
    expect((screen.getByLabelText("Komut") as HTMLTextAreaElement).value).toBe("tail -f log");
  });

  it("kaydetme hatası bildirilir; form açık kalır ve liste değişmez", async () => {
    const { m } = setup({
      snippets_set: () => {
        throw "Kasa kilitli";
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Düzenle: Disk" }));
    await type("Ad", "Yeni ad");
    await fireEvent.click(saveBtn());
    await flush();
    expect(m.argsOf("snippets_set")).toHaveLength(1);
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "Komutlar kaydedilemedi: Kasa kilitli"]]);
    expect(openDialogs()).toEqual(["Komutu düzenle"]);
    expect(app.snippets).toEqual([s1, s2]);
    expect(saveBtn().disabled).toBe(false);
  });

  it("kayıt sürerken Kaydet devre dışıdır ve ikinci kayıt gönderilmez", async () => {
    let resolve!: () => void;
    const { m } = setup({ snippets_set: () => new Promise<void>((r) => (resolve = r)) });
    await fireEvent.click(screen.getByRole("button", { name: "Düzenle: Disk" }));
    await fireEvent.click(saveBtn());
    await flush();
    expect(saveBtn().disabled).toBe(true);
    await fireEvent.submit(saveBtn().form!);
    expect(m.argsOf("snippets_set")).toHaveLength(1);
    resolve();
    await flush();
    expect(openDialogs()).toEqual([]);
  });

  it("silme onay ister; onaylanınca listeden çıkarılarak kaydedilir", async () => {
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Sil: Disk" }));
    expect(openDialogs()).toEqual(["Komutu sil"]);
    expect(within(dialog("Komutu sil")).getByText("“Disk” komutu silinecek.")).toBeTruthy();
    expect(m.called("snippets_set")).toBe(false);

    await fireEvent.click(within(dialog("Komutu sil")).getByRole("button", { name: "Sil" }));
    await flush();
    expect(m.argsOf("snippets_set")).toEqual([{ snippets: [s2] }]);
    expect(app.snippets).toEqual([s2]);
    expect(openDialogs()).toEqual([]);
    expect(screen.queryByRole("button", { name: "Disk komutunu çalıştır" })).toBeNull();
  });

  it("silmeden vazgeçilirse hiçbir şey kaydedilmez", async () => {
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Sil: Disk" }));
    await fireEvent.click(within(dialog("Komutu sil")).getByRole("button", { name: "Vazgeç" }));
    expect(openDialogs()).toEqual([]);
    expect(m.called("snippets_set")).toBe(false);
    expect(app.snippets).toEqual([s1, s2]);
  });

  it("silme hatası bildirilir ve onay penceresi açık kalır", async () => {
    setup({
      snippets_set: () => {
        throw "disk dolu";
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Sil: Disk" }));
    await fireEvent.click(within(dialog("Komutu sil")).getByRole("button", { name: "Sil" }));
    await flush();
    expect(toasts.map((t) => t.message)).toEqual(["Komutlar kaydedilemedi: disk dolu"]);
    expect(openDialogs()).toEqual(["Komutu sil"]);
    expect(app.snippets).toEqual([s1, s2]);
  });

  it("erişilebilirlik: liste, form ve silme onayında denetimlerin adı var", async () => {
    setup();
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "Yeni komut" }));
    await fireEvent.click(saveBtn());
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));
    await fireEvent.click(screen.getByRole("button", { name: "Sil: Disk" }));
    expectAccessibleNames(document.body);
  });

  it("5'ten fazla komut varken arama kutusu görünür ve ad/komuta göre süzer", async () => {
    const many: Snippet[] = Array.from({ length: 6 }, (_, i) => ({
      id: `s${i}`,
      name: `Komut ${i}`,
      command: i === 3 ? "docker ps" : i === 4 ? "uname -a # LINUX" : `echo ${i}`,
      execute: false,
    }));
    setup({}, many);
    const search = screen.getByRole("searchbox", { name: "Komutları filtrele" });
    await fireEvent.input(search, { target: { value: "docker" } });
    expect(within(screen.getByRole("list", { name: "Kayıtlı komutlar" })).getAllByRole("listitem")).toHaveLength(1);

    // Türkçe arayüzde "LINUX" "lınux" olmaz
    await fireEvent.input(search, { target: { value: "linux" } });
    expect(within(screen.getByRole("list", { name: "Kayıtlı komutlar" })).getAllByRole("listitem")).toHaveLength(1);

    await fireEvent.input(search, { target: { value: "olmayan-komut" } });
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByText("Eşleşen komut yok.")).toBeTruthy();
  });

  it("Ctrl+Enter / Cmd+Enter ile komut metin alanından kaydedilir", async () => {
    const { m } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Düzenle: Disk" }));
    const cmd = screen.getByLabelText("Komut");
    await fireEvent.keyDown(cmd, { key: "Enter", ctrlKey: true });
    await flush();
    expect(m.argsOf("snippets_set")).toHaveLength(1);
    expect(openDialogs()).toEqual([]);
  });

  it("klavye odak halkası focus-visible:ring-2 kullanır", () => {
    setup();
    const btn = screen.getByRole("button", { name: "Disk komutunu çalıştır" });
    expect(btn.className).toContain("focus-visible:ring-2");
  });

  it("çoklu komut etkinken execute=true komutlarda satır içi yayın onayı ister", async () => {
    app.multiExec = true;
    try {
      const { onRun } = setup();
      // execute=false olan doğrudan gönderilir
      await fireEvent.click(screen.getByRole("button", { name: "Güncelle komutunu terminale yaz" }));
      expect(onRun).toHaveBeenCalledTimes(1);

      // execute=true olan önce onay ister
      await fireEvent.click(screen.getByRole("button", { name: "Disk komutunu çalıştır" }));
      expect(onRun).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Tüm bölmelere gönderilsin mi?")).toBeTruthy();

      // Vazgeç onayı kapatır, çalıştırmaz
      await fireEvent.click(screen.getByRole("button", { name: "İptal" }));
      expect(screen.queryByText("Tüm bölmelere gönderilsin mi?")).toBeNull();
      expect(onRun).toHaveBeenCalledTimes(1);

      // Tekrar tıklayıp Çalıştır ile onaylayınca çalışır
      await fireEvent.click(screen.getByRole("button", { name: "Disk komutunu çalıştır" }));
      await fireEvent.click(screen.getByRole("button", { name: "Çalıştır" }));
      expect(onRun).toHaveBeenCalledTimes(2);
      expect(onRun).toHaveBeenLastCalledWith("df -h", true, "Disk");
    } finally {
      app.multiExec = false;
    }
  });
});
