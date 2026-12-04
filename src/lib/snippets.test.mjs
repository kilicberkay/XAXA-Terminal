// Çalıştır: node --test src/lib/snippets.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeSnippets, parseSnippets, snippetError } from "./snippets.ts";

test("snippet doğrulama", () => {
  assert.equal(snippetError("ad", "ls"), null);
  assert.ok(snippetError("  ", "ls"));
  assert.ok(snippetError("a".repeat(61), "ls"));
  assert.equal(snippetError("a".repeat(60), "ls"), null);
  assert.ok(snippetError("ad", " \n "));
});

test("snippet yükleme", () => {
  assert.deepEqual(parseSnippets(null), []);
  assert.deepEqual(parseSnippets("{bozuk"), []);
  assert.deepEqual(parseSnippets('{"a":1}'), []);
  const raw = JSON.stringify([
    { id: "1", name: " Disk ", command: "df -h", execute: true },
    { id: "1", name: "kopya", command: "x", execute: false },
    { id: "2", name: "", command: "x" },
    { id: "3", name: "çok satır", command: "a\nb", execute: "evet" },
    { name: "id yok", command: "x" },
    null,
    "metin",
  ]);
  assert.deepEqual(parseSnippets(raw), [
    { id: "1", name: "Disk", command: "df -h", execute: true },
    { id: "3", name: "çok satır", command: "a\nb", execute: false },
  ]);
});

test("eski komutları birleştirme", () => {
  const a = { id: "1", name: "a", command: "x", execute: false };
  const b = { id: "2", name: "b", command: "y", execute: true };
  assert.deepEqual(mergeSnippets([a], [{ ...a, name: "eski" }, b]), [a, b]);
  assert.deepEqual(mergeSnippets([], []), []);
});
