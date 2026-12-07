// Master password rules. Pure helpers (no DOM; node --test: password.test.mjs). The backend does the final check.

export const MIN_PASSWORD = 10;
/** Translation keys of the strength labels (in score order) */
export const STRENGTH_LABELS = [
  "password.strength0",
  "password.strength1",
  "password.strength2",
  "password.strength3",
  "password.strength4",
] as const;
/** Scores below this show a warning */
export const GOOD = 3;

/** 0: too short (rejected), 1–4: weak…strong. Looks at length and the number of character classes. */
export function passwordScore(pw: string): number {
  const chars = [...pw];
  if (chars.length < MIN_PASSWORD) return 0;
  if (new Set(chars).size < 5) return 1; // repeats like "aaaaaaaaaaaa"
  const classes = [/\p{Ll}/u, /\p{Lu}/u, /\p{N}/u, /[^\p{L}\p{N}]/u].filter((r) => r.test(pw)).length;
  return Math.min(4, 1 + Number(chars.length >= 12) + Number(chars.length >= 16) + Number(classes >= 3));
}

/** New password form errors (translation key; tooShort takes a `min` param); empty string = valid */
export function newPasswordErrors(pw: string, confirm: string): { password: string; confirm: string } {
  return {
    // A whitespace-only password is rejected by the backend too
    password: [...pw].length < MIN_PASSWORD || !pw.trim() ? "password.tooShort" : "",
    confirm: pw !== confirm ? "password.mismatch" : "",
  };
}
