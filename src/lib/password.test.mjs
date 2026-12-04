// Çalıştır: node --test src/lib/password.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { GOOD, newPasswordErrors, passwordScore } from "./password.ts";

test("parola gücü", () => {
  assert.equal(passwordScore(""), 0);
  assert.equal(passwordScore("abcdefghi"), 0);
  assert.equal(passwordScore("abcdefghij"), 1);
  assert.equal(passwordScore("aaaaaaaaaaaaaaaaaaaa"), 1);
  assert.equal(passwordScore("abcdefghijkl"), 2);
  assert.equal(passwordScore("Abcdefgh1j"), 2);
  assert.ok(passwordScore("Abcdefgh1jkl") >= GOOD);
  assert.ok(passwordScore("dört kelimelik uzun parola") >= GOOD);
  assert.equal(passwordScore("Çok-Güçlü-Parola-2026!"), 4);
  // karakter sayısı kod noktası olarak: 9 emoji kısa
  assert.equal(passwordScore("🔑".repeat(9)), 0);
});

test("yeni parola doğrulama", () => {
  assert.deepEqual(newPasswordErrors("abcdefghij", "abcdefghij"), { password: "", confirm: "" });
  assert.ok(newPasswordErrors("kısa", "kısa").password);
  assert.ok(newPasswordErrors("abcdefghij", "abcdefghik").confirm);
});
