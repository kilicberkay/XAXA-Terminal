// Ana parola kuralları. Saf yardımcılar (DOM yok; node --test: password.test.mjs). Son kontrol backend'de.

export const MIN_PASSWORD = 10;
/** Güç etiketlerinin çeviri anahtarları (puan sırasıyla) */
export const STRENGTH_LABELS = [
  "password.strength0",
  "password.strength1",
  "password.strength2",
  "password.strength3",
  "password.strength4",
] as const;
/** Bu puanın altı uyarı gösterir */
export const GOOD = 3;

/** 0: çok kısa (kabul edilmez), 1–4: zayıf…güçlü. Uzunluk ve karakter türü sayısına bakar. */
export function passwordScore(pw: string): number {
  const chars = [...pw];
  if (chars.length < MIN_PASSWORD) return 0;
  if (new Set(chars).size < 5) return 1; // "aaaaaaaaaaaa" gibi tekrarlar
  const classes = [/\p{Ll}/u, /\p{Lu}/u, /\p{N}/u, /[^\p{L}\p{N}]/u].filter((r) => r.test(pw)).length;
  return Math.min(4, 1 + Number(chars.length >= 12) + Number(chars.length >= 16) + Number(classes >= 3));
}

/** Yeni parola formu hataları (çeviri anahtarı; tooShort `min` parametresi alır); boş string = geçerli */
export function newPasswordErrors(pw: string, confirm: string): { password: string; confirm: string } {
  return {
    // Yalnız boşluktan oluşan parola backend'de de reddedilir
    password: [...pw].length < MIN_PASSWORD || !pw.trim() ? "password.tooShort" : "",
    confirm: pw !== confirm ? "password.mismatch" : "",
  };
}
