import { fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { externalEdits, type ExternalEdit } from "../../lib/externalEdits.svelte";
import { toasts } from "../../lib/toast.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "../test-utils";
import ExternalEditList from "./ExternalEditList.svelte";

// settings.svelte.ts yüklenirken matchMedia ister; jsdom'da yok. vi.hoisted içe aktarmalardan önce çalışır.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

function add(x: Partial<ExternalEdit> & Pick<ExternalEdit, "editId" | "name">): void {
  externalEdits.push({
    connId: "c1",
    remotePath: `/srv/${x.name}`,
    status: "opened",
    message: null,
    savedAt: null,
    ...x,
  });
}

const stopBtn = (name: string) => screen.getByRole("button", { name: `${name} izlemesini durdur` });

afterEach(() => {
  externalEdits.splice(0);
  toasts.splice(0);
  clearMocks();
});

describe("ExternalEditList", () => {
  it("bu bağlantıda açık dosya yoksa hiçbir şey çizilmez", () => {
    add({ editId: "e", name: "baska.txt", connId: "c2" });
    const { container } = render(ExternalEditList, { connId: "c1" });
    expect(container.querySelector("section")).toBeNull();
  });

  it("dosyaları durumlarıyla gösterir", () => {
    const savedAt = new Date(2026, 0, 2, 13, 4, 5).getTime();
    add({ editId: "1", name: "a.txt" });
    add({ editId: "2", name: "b.txt", status: "uploading" });
    add({ editId: "3", name: "c.txt", status: "uploaded", savedAt });
    add({ editId: "4", name: "d.txt", status: "error", message: "bağlantı koptu" });
    add({ editId: "5", name: "e.txt", status: "error" });
    add({ editId: "6", name: "baska.txt", connId: "c2" });
    render(ExternalEditList, { connId: "c1" });

    const region = screen.getByRole("region", { name: "Harici editörde açık dosyalar" });
    const rows = [...region.querySelectorAll("li")].map((li) => li.textContent?.replace(/\s+/g, " ").trim());
    expect(rows).toEqual([
      "a.txt Açıldı Durdur",
      "b.txt Yükleniyor… Durdur",
      "c.txt Kaydedildi 13:04:05 Durdur",
      "d.txt Hata: bağlantı koptu Durdur",
      "e.txt Hata: bilinmiyor Durdur",
    ]);
    expect(screen.getByText("a.txt").getAttribute("title")).toBe("/srv/a.txt");
    expectAccessibleNames(document.body);
  });

  it("Durdur external_edit_stop çağırır ve öğeyi listeden kaldırır", async () => {
    const ipc = mockApi();
    add({ editId: "e1", name: "a.txt" });
    add({ editId: "e2", name: "b.txt" });
    render(ExternalEditList, { connId: "c1" });
    await fireEvent.click(stopBtn("a.txt"));
    await flush();
    expect(ipc.argsOf("external_edit_stop")).toEqual([{ editId: "e1" }]);
    expect(screen.queryByText("a.txt")).toBeNull();
    expect(screen.getByText("b.txt")).toBeTruthy();
  });

  it("son öğe durdurulunca bölüm kaybolur", async () => {
    mockApi();
    add({ editId: "e1", name: "a.txt" });
    render(ExternalEditList, { connId: "c1" });
    await fireEvent.click(stopBtn("a.txt"));
    await flush();
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("durdurma başarısızsa öğe kalır ve hata bildirilir", async () => {
    mockApi({
      external_edit_stop: () => {
        throw "bulunamadı";
      },
    });
    add({ editId: "e1", name: "a.txt" });
    render(ExternalEditList, { connId: "c1" });
    await fireEvent.click(stopBtn("a.txt"));
    await flush();
    expect(screen.getByText("a.txt")).toBeTruthy();
    expect(toasts.map((t) => t.message)).toEqual(["Durdurulamadı: bulunamadı"]);
  });

  it("inceleme modalı: değişiklik yok ipucu, kopyala bildirimi, eşzamanlı kaydırma ve taslağı sil ipucu", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mockApi({
      external_edit_preview: () => ({
        baseline: "line1\nline2",
        remote: "line1\nline2",
        draft: "line1\nline2",
        issue: null,
      }),
    });
    add({ editId: "r1", name: "cfg.ini", review: true, status: "draft" });
    render(ExternalEditList, { connId: "c1" });

    // Taslağı sil düğmesinin ipucu normal izleme durdurma ipucundan farklıdır
    const discardBtn = screen.getByRole("button", { name: "Taslağı sil cfg.ini" });
    expect(discardBtn.getAttribute("title")).toBe("Sunucuya kaydetmeden yerel taslağı sil");

    await fireEvent.click(screen.getByRole("button", { name: "Değişiklikleri incele" }));
    await flush();

    // Değişiklik yokken ipucu görünür ve kaydetme düğmesi devre dışıdır
    expect(screen.getByText("Henüz değişiklik algılanmadı")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Sunucuya kaydet" }) as HTMLButtonElement).disabled).toBe(true);

    // Taslağı kopyala bildirimi gösterir
    await fireEvent.click(screen.getByRole("button", { name: "Taslağı kopyala" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("line1\nline2");
    expect(toasts.map((t) => t.message)).toEqual(["Kopyalandı"]);

    // İki inceleme paneli arasında eşzamanlı kaydırma
    const left = screen.getByRole("region", { name: "Sunucudaki sürüm" }).querySelector("div.overflow-auto") as HTMLElement;
    const right = screen.getByRole("region", { name: "Yerel taslak" }).querySelector("div.overflow-auto") as HTMLElement;
    left.scrollTop = 120;
    left.scrollLeft = 24;
    await fireEvent.scroll(left);
    expect(right.scrollTop).toBe(120);
    expect(right.scrollLeft).toBe(24);
  });
});
