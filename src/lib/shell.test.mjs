// Çalıştır: node --test src/lib/shell.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOsc7, cdLine, unsafeForTerminal, OSC7_HOOK } from "./shell.ts";

test("parseOsc7", () => {
  assert.equal(parseOsc7("file://web1/var/www/htdocs"), "/var/www/htdocs");
  assert.equal(parseOsc7("file:///tmp"), "/tmp");
  assert.equal(parseOsc7("file://h/d/a%20b%25c/ü'q"), "/d/a b%c/ü'q");
  assert.equal(parseOsc7("file://h/d/n%0Al"), "/d/n\nl");
  assert.equal(parseOsc7("file://h/raw/100%"), "/raw/100%"); // çözülemezse ham
  assert.equal(parseOsc7("http://h/x"), null);
  assert.equal(parseOsc7("file://h"), null);
  assert.equal(parseOsc7(""), null);
});

test("cdLine", () => {
  assert.equal(cdLine("/var/www"), " cd -- '/var/www'\r");
  assert.equal(cdLine("/a b/it's"), " cd -- '/a b/it'\\''s'\r");
});

test("unsafeForTerminal", () => {
  assert.equal(unsafeForTerminal("/a b/ü"), false);
  assert.equal(unsafeForTerminal("/a\nb"), true);
  assert.equal(unsafeForTerminal("/a\x15b"), true);
  assert.equal(unsafeForTerminal("/a\x7fb"), true);
});

test("OSC7_HOOK tek satır, boşlukla başlar, CR ile biter", () => {
  assert.ok(OSC7_HOOK.startsWith(" "));
  assert.ok(OSC7_HOOK.endsWith("\r"));
  assert.ok(!/[\n\r]/.test(OSC7_HOOK.slice(0, -1)));
});
