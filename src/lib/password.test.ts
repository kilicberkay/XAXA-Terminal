// @vitest-environment node
import { describe, expect, it } from "vitest";
import { GOOD, MIN_PASSWORD, newPasswordErrors, passwordScore, STRENGTH_LABELS } from "./password";

describe("passwordScore", () => {
  it("basic password strength examples", () => {
    expect(passwordScore("")).toBe(0);
    expect(passwordScore("aaaaaaaaaaaaaaaaaaaa")).toBe(1);
    expect(passwordScore("Abcdefgh1j")).toBe(2);
    expect(passwordScore("Abcdefgh1jkl")).toBeGreaterThanOrEqual(GOOD);
    expect(passwordScore("correct horse battery staple")).toBeGreaterThanOrEqual(GOOD);
    expect(passwordScore("Very-Strong-Passphrase-2026!")).toBe(4);
    expect(passwordScore("🔑".repeat(9))).toBe(0);
  });

  it("length thresholds: 9/10, 11/12, 15/16 (single character class)", () => {
    expect(passwordScore("abcdefghi")).toBe(0);
    expect(passwordScore("abcdefghij")).toBe(1);
    expect(passwordScore("abcdefghijk")).toBe(1);
    expect(passwordScore("abcdefghijkl")).toBe(2);
    expect(passwordScore("abcdefghijklmno")).toBe(2);
    expect(passwordScore("abcdefghijklmnop")).toBe(3);
  });

  it("distinct characters: 4 → weak (1), 5 → normal score", () => {
    expect(passwordScore("abcdabcdabcdabcd")).toBe(1);
    expect(passwordScore("abcdeabcdeabcdea")).toBe(3);
  });

  it("character classes: 2 classes give no bonus, 3 classes +1; at most 4", () => {
    expect(passwordScore("abcdefghi1")).toBe(1);
    expect(passwordScore("abcdefgh1!")).toBe(2);
    expect(passwordScore("Abcdefgh1!")).toBe(2);
    expect(passwordScore("Abcdefgh1!abcdefgh")).toBe(4);
  });

  it("Unicode letters and digits count as classes (Turkish uppercase Ğ, Arabic digit)", () => {
    expect(passwordScore("Ğabcdefgh٣")).toBe(2);
  });

  it("length is measured in code points", () => {
    expect(passwordScore("🔑🗝🔒🔓🛡🔑🗝🔒🔓🛡")).toBe(1);
  });

  it("labels match scores, GOOD is above medium", () => {
    expect(STRENGTH_LABELS).toHaveLength(5);
    expect(STRENGTH_LABELS[GOOD]).toBe("password.strength3");
  });
});

describe("newPasswordErrors limits", () => {
  it("exactly MIN_PASSWORD accepted, one less rejected; an emoji counts as one code point", () => {
    expect(newPasswordErrors("a".repeat(MIN_PASSWORD), "a".repeat(MIN_PASSWORD)).password).toBe("");
    expect(newPasswordErrors("a".repeat(MIN_PASSWORD - 1), "").password).toBe("password.tooShort");
    expect(newPasswordErrors("🔑".repeat(MIN_PASSWORD), "🔑".repeat(MIN_PASSWORD))).toEqual({ password: "", confirm: "" });
  });

  it("empty password and confirmation: length error, no mismatch error", () => {
    expect(newPasswordErrors("", "")).toEqual({ password: "password.tooShort", confirm: "" });
  });

  it("a whitespace-only password is rejected", () => {
    expect(newPasswordErrors(" ".repeat(MIN_PASSWORD), " ".repeat(MIN_PASSWORD)).password).toBe("password.tooShort");
  });

  it("confirmation is case- and whitespace-sensitive", () => {
    expect(newPasswordErrors("abcdefghij", "ABCDEFGHIJ").confirm).toBe("password.mismatch");
    expect(newPasswordErrors("abcdefghij", "abcdefghij ").confirm).toBe("password.mismatch");
  });
});
