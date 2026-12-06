import { describe, expect, it } from "vitest";
import { GOOD, MIN_PASSWORD, newPasswordErrors, passwordScore, STRENGTH_LABELS } from "./password";

describe("passwordScore", () => {
  it("temel parola gücü örnekleri", () => {
    expect(passwordScore("")).toBe(0);
    expect(passwordScore("aaaaaaaaaaaaaaaaaaaa")).toBe(1);
    expect(passwordScore("Abcdefgh1j")).toBe(2);
    expect(passwordScore("Abcdefgh1jkl")).toBeGreaterThanOrEqual(GOOD);
    expect(passwordScore("dört kelimelik uzun parola")).toBeGreaterThanOrEqual(GOOD);
    expect(passwordScore("Çok-Güçlü-Parola-2026!")).toBe(4);
    expect(passwordScore("🔑".repeat(9))).toBe(0);
  });

  it("uzunluk eşikleri: 9/10, 11/12, 15/16 (tek karakter sınıfı)", () => {
    expect(passwordScore("abcdefghi")).toBe(0);
    expect(passwordScore("abcdefghij")).toBe(1);
    expect(passwordScore("abcdefghijk")).toBe(1);
    expect(passwordScore("abcdefghijkl")).toBe(2);
    expect(passwordScore("abcdefghijklmno")).toBe(2);
    expect(passwordScore("abcdefghijklmnop")).toBe(3);
  });

  it("farklı karakter sayısı: 4 → zayıf (1), 5 → normal puan", () => {
    expect(passwordScore("abcdabcdabcdabcd")).toBe(1);
    expect(passwordScore("abcdeabcdeabcdea")).toBe(3);
  });

  it("karakter sınıfı: 2 sınıf bonus vermez, 3 sınıf +1; en fazla 4", () => {
    expect(passwordScore("abcdefghi1")).toBe(1);
    expect(passwordScore("abcdefgh1!")).toBe(2);
    expect(passwordScore("Abcdefgh1!")).toBe(2);
    expect(passwordScore("Abcdefgh1!abcdefgh")).toBe(4);
  });

  it("Unicode harf ve rakamlar sınıf sayılır (Türkçe büyük harf, Arapça rakam)", () => {
    expect(passwordScore("Ğabcdefgh٣")).toBe(2);
  });

  it("uzunluk kod noktasıyla ölçülür", () => {
    expect(passwordScore("🔑🗝🔒🔓🛡🔑🗝🔒🔓🛡")).toBe(1);
  });

  it("etiketler puanlarla eşleşir, GOOD orta üstü", () => {
    expect(STRENGTH_LABELS).toHaveLength(5);
    expect(STRENGTH_LABELS[GOOD]).toBe("password.strength3");
  });
});

describe("newPasswordErrors sınırları", () => {
  it("tam MIN_PASSWORD kabul, bir eksik ret; emoji kod noktası sayılır", () => {
    expect(newPasswordErrors("a".repeat(MIN_PASSWORD), "a".repeat(MIN_PASSWORD)).password).toBe("");
    expect(newPasswordErrors("a".repeat(MIN_PASSWORD - 1), "").password).toBe("password.tooShort");
    expect(newPasswordErrors("🔑".repeat(MIN_PASSWORD), "🔑".repeat(MIN_PASSWORD))).toEqual({ password: "", confirm: "" });
  });

  it("boş parola ve onay: uzunluk hatası, eşleşme hatası yok", () => {
    expect(newPasswordErrors("", "")).toEqual({ password: "password.tooShort", confirm: "" });
  });

  it("yalnız boşluktan oluşan parola reddedilir", () => {
    expect(newPasswordErrors(" ".repeat(MIN_PASSWORD), " ".repeat(MIN_PASSWORD)).password).toBe("password.tooShort");
  });

  it("onay büyük/küçük harf ve boşluk duyarlı", () => {
    expect(newPasswordErrors("abcdefghij", "ABCDEFGHIJ").confirm).toBe("password.mismatch");
    expect(newPasswordErrors("abcdefghij", "abcdefghij ").confirm).toBe("password.mismatch");
  });
});
