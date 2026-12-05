import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast, toasts } from "../lib/toast.svelte";
import Toasts from "./Toasts.svelte";
import { expectAccessibleNames } from "./test-utils";

const region = () => screen.getByRole("status", { hidden: true });
const items = () => [...region().querySelectorAll(".toast")] as HTMLElement[];
const texts = () => items().map((t) => t.querySelector("p")?.textContent);
const iconClass =(el: HTMLElement) => el.querySelector("svg")?.getAttribute("class") ?? "";

describe("Toasts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    toasts.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("bildirim yokken boş, kibar canlı bölge çizilir", () => {
    render(Toasts);
    expect(region().getAttribute("aria-live")).toBe("polite");
    expect(items()).toHaveLength(0);
  });

  it("depodaki bildirimleri sırayla ve türüne göre ikonla gösterir", async () => {
    render(Toasts);
    toast("Bilgi mesajı");
    toast("Kaydedildi", "success");
    toast("Bağlantı koptu", "error");
    await tick();
    const list = items();
    expect(list.map((t) => t.querySelector("p")?.textContent)).toEqual(["Bilgi mesajı", "Kaydedildi", "Bağlantı koptu"]);
    expect(iconClass(list[0])).toContain("text-link");
    expect(iconClass(list[1])).toContain("text-success");
    expect(iconClass(list[2])).toContain("text-danger");
    // İkon ekran okuyucudan gizli; tür metin olarak da okunmalı
    expect(list.map((t) => t.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "Bilgi: Bilgi mesajı",
      "Başarılı: Kaydedildi",
      "Hata: Bağlantı koptu",
    ]);
    expectAccessibleNames(document.body);
  });

  it("mesaj HTML olarak yorumlanmaz", async () => {
    render(Toasts);
    toast(`<img src=x onerror="alert(1)">`, "error");
    await tick();
    expect(region().querySelector("img")).toBeNull();
    expect(screen.getByText(`<img src=x onerror="alert(1)">`)).toBeTruthy();
  });

  it("Kapat düğmesi yalnızca o bildirimi kaldırır", async () => {
    render(Toasts);
    toast("Birinci");
    toast("İkinci");
    await tick();
    const buttons = screen.getAllByRole("button", { name: "Bildirimi kapat" });
    expect(buttons).toHaveLength(2);
    await fireEvent.click(buttons[0]);
    expect(texts()).toEqual(["İkinci"]);
    expect(toasts.map((t) => t.message)).toEqual(["İkinci"]);
  });

  it("bilgi/başarı 3,5 sn, hata 7 sn sonra kendiliğinden kapanır", async () => {
    render(Toasts);
    toast("Bilgi");
    toast("Tamam", "success");
    toast("Hata", "error");
    await tick();
    expect(items()).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(3499);
    expect(items()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(texts()).toEqual(["Hata"]);

    await vi.advanceTimersByTimeAsync(3499);
    expect(items()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(items()).toHaveLength(0);
  });

  it("elle kapatılan bildirimin zamanlayıcısı sonradan başka bildirimi kapatmaz", async () => {
    render(Toasts);
    toast("Eski");
    await tick();
    await fireEvent.click(screen.getByRole("button", { name: "Bildirimi kapat" }));
    await vi.advanceTimersByTimeAsync(1000);
    toast("Yeni");
    await tick();
    // Eski'nin zamanlayıcısı 3,5 sn'de tetiklenir; Yeni 4,5 sn'ye kadar kalmalı
    await vi.advanceTimersByTimeAsync(2600);
    expect(texts()).toEqual(["Yeni"]);
    await vi.advanceTimersByTimeAsync(900);
    expect(items()).toHaveLength(0);
  });

  it("popover='manual' ile üst katmana çıkar ve bildirimler bitince kapanır", async () => {
    render(Toasts);
    const el = region();
    expect(el.getAttribute("popover")).toBe("manual");
    const showSpy = vi.spyOn(el, "showPopover");
    const hideSpy = vi.spyOn(el, "hidePopover");

    toast("Üst katman");
    await tick();
    expect(showSpy).toHaveBeenCalledTimes(1);
    expect(el.hasAttribute("data-popover-open")).toBe(true);

    await fireEvent.click(screen.getByRole("button", { name: "Bildirimi kapat" }));
    await tick();
    expect(hideSpy).toHaveBeenCalledTimes(1);
    expect(el.hasAttribute("data-popover-open")).toBe(false);
  });

  it("bildirim metni seçilebilir ve hata bildirimleri role='alert' taşır", async () => {
    render(Toasts);
    toast("Bilgi", "info");
    toast("Kritik hata", "error");
    await tick();
    const list = items();
    expect(list[0].getAttribute("role")).toBeNull();
    expect(list[1].getAttribute("role")).toBe("alert");
    expect(list[1].querySelector("p")?.className).toContain("select-text");
  });

  it("üzerine gelinince zamanlayıcı duraklar, ayrılınca kalan süreyle devam eder", async () => {
    render(Toasts);
    toast("Duraklat", "info", 2000);
    await tick();
    const el = items()[0];
    await vi.advanceTimersByTimeAsync(1000);
    await fireEvent.pointerEnter(el);
    await vi.advanceTimersByTimeAsync(5000);
    expect(items()).toHaveLength(1);
    await fireEvent.pointerLeave(el);
    await vi.advanceTimersByTimeAsync(999);
    expect(items()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(items()).toHaveLength(0);
  });
});
