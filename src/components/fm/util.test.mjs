// Çalıştır: node --test src/components/fm/util.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { joinPath, parentPath, baseName, isSafeName, rwx, toOctal, parseOctal, formatSize, parsePort, isLoopback, formatUptime, usagePct } from "./util.ts";

test("POSIX yollar", () => {
  assert.equal(joinPath("/", "a"), "/a");
  assert.equal(joinPath("/home/u", "a"), "/home/u/a");
  assert.equal(parentPath("/home/u"), "/home");
  assert.equal(parentPath("/home/u/"), "/home");
  assert.equal(parentPath("/home"), "/");
  assert.equal(parentPath("/"), null);
  assert.equal(baseName("/home/u/f.txt"), "f.txt");
  assert.equal(baseName("/home/u/a\\b"), "a\\b");
});

test("Windows yollar", () => {
  assert.equal(joinPath("C:\\", "Users"), "C:\\Users");
  assert.equal(joinPath("C:\\Users", "x"), "C:\\Users\\x");
  assert.equal(joinPath("", "C:\\"), "C:\\");
  assert.equal(parentPath("C:\\Users\\x"), "C:\\Users");
  assert.equal(parentPath("C:\\Users"), "C:\\");
  assert.equal(parentPath("C:\\"), "");
  assert.equal(parentPath(""), null);
  assert.equal(baseName("C:\\Users\\x\\f.txt"), "f.txt");
  assert.equal(baseName("D:/data/dir/"), "dir");
});

test("güvenli ad", () => {
  assert.ok(isSafeName("a.txt"));
  for (const n of ["", ".", "..", "../x", "a/b", "a\\b"]) assert.ok(!isSafeName(n), n);
});

test("izinler", () => {
  assert.equal(rwx(0o755), "rwxr-xr-x");
  assert.equal(rwx(0o100644), "rw-r--r--");
  assert.equal(toOctal(0o100644), "644");
  assert.equal(toOctal(0o4755), "4755");
  assert.equal(parseOctal("755"), 0o755);
  assert.equal(parseOctal("0644"), 0o644);
  assert.equal(parseOctal("788"), null);
  assert.equal(parseOctal("75"), null);
});

test("boyut, port, loopback", () => {
  assert.equal(formatSize(512), "512 B");
  assert.equal(formatSize(1536), "1.5 KiB");
  assert.equal(formatSize(5 * 1024 * 1024), "5.0 MiB");
  assert.equal(formatSize(1536, "tr"), "1,5 KiB");
  assert.equal(formatSize(1536 * 1024 * 1024, "de"), "1,5 GiB");
  assert.equal(parsePort("22"), 22);
  for (const p of ["0", "65536", "", "1.5", "-1", "abc"]) assert.equal(parsePort(p), null, p);
  assert.ok(isLoopback("127.0.0.1") && isLoopback("localhost") && isLoopback("[::1]"));
  assert.ok(!isLoopback("0.0.0.0") && !isLoopback("198.51.100.15") && !isLoopback("::"));
});

test("çalışma süresi ve yüzde", () => {
  assert.equal(formatUptime(59), "0dk");
  assert.equal(formatUptime(7 * 60), "7dk");
  assert.equal(formatUptime(5 * 3600 + 12 * 60), "5s 12dk");
  assert.equal(formatUptime(3 * 86400 + 4 * 3600 + 59), "3g 4s");
  assert.equal(usagePct(1, 2), 50);
  assert.equal(usagePct(5, 0), 0);
  assert.equal(usagePct(3, 2), 100);
});
