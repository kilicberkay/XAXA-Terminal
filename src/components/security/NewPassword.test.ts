import { fireEvent, render, screen } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import { expectAccessibleNames } from "../test-utils";
import NewPassword from "./NewPassword.svelte";

const pw = () => screen.getByLabelText("Ana parola") as HTMLInputElement;
const confirm = () => screen.getByLabelText("Parolayı tekrarla") as HTMLInputElement;
const strength = () => document.getElementById("n-strength")?.textContent?.replace(/\s+/g, " ").trim();

async function type(el: HTMLInputElement, v: string): Promise<void> {
  await fireEvent.input(el, { target: { value: v } });
}

describe("NewPassword", () => {
  it("boşken kuralı anlatır; parola alanı güç metniyle açıklanır", () => {
    render(NewPassword, { id: "n" });
    expect(strength()).toBe("En az 10 karakter. Uzun bir cümle veya karışık karakterler kullanın.");
    expect(pw().getAttribute("aria-describedby")).toBe("n-strength");
    expect(pw().autocomplete).toBe("new-password");
    expect(confirm().autocomplete).toBe("new-password");
  });

  it.each([
    ["kısa", "Güç: Çok kısa"],
    ["abcdefghij", "Güç: Zayıf — daha uzun bir parola veya büyük harf, rakam ve sembol ekleyin."],
    ["abcdefghijkl", "Güç: Orta — daha uzun bir parola veya büyük harf, rakam ve sembol ekleyin."],
    ["Abcdefgh1jkl", "Güç: İyi"],
    ["Çok-Güçlü-Parola-2026!", "Güç: Güçlü"],
  ])("güç göstergesi: %s → %s", async (value, text) => {
    render(NewPassword, { id: "n" });
    await type(pw(), value);
    expect(strength()).toBe(text);
  });

  it("gönderim denenmeden hata gösterilmez", async () => {
    render(NewPassword, { id: "n" });
    await type(pw(), "kısa");
    await type(confirm(), "farklı");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("denendiyse kısa parola ve eşleşmeme hataları ilgili alanlarda gösterilir", async () => {
    render(NewPassword, { id: "n", tried: true, value: "kısa", confirm: "farklı" });
    const alerts = screen.getAllByRole("alert").map((a) => a.textContent);
    expect(alerts).toEqual(["En az 10 karakter olmalı", "Parolalar eşleşmiyor"]);
    expect(pw().getAttribute("aria-invalid")).toBe("true");
    expect(confirm().getAttribute("aria-invalid")).toBe("true");
    expect(pw().getAttribute("aria-describedby")).toBe("n-pw-err n-strength");
  });

  it("denendiyse ve geçerliyse hata yok; düzeltilince hata kaybolur", async () => {
    render(NewPassword, { id: "n", tried: true, value: "Abcdefgh1jkl", confirm: "Abcdefgh1jk" });
    expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["Parolalar eşleşmiyor"]);
    await type(confirm(), "Abcdefgh1jkl");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("etiket özelleştirilebilir ve devre dışı bırakılabilir", () => {
    render(NewPassword, { id: "n", label: "Yeni ana parola", disabled: true });
    expect((screen.getByLabelText("Yeni ana parola") as HTMLInputElement).disabled).toBe(true);
    expect(confirm().disabled).toBe(true);
  });

  it("erişilebilir adlar", () => {
    const { container } = render(NewPassword, { id: "n", tried: true, value: "x", confirm: "y" });
    expectAccessibleNames(container);
  });
});
