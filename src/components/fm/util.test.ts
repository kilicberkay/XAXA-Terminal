import { describe, expect, it } from "vitest";
import {
  baseName,
  formatSize,
  isLoopback,
  isSafeName,
  joinPath,
  parentPath,
  parseOctal,
  parsePort,
  reviewLines,
  rwx,
  toOctal,
  usagePct,
} from "./util";

describe("fm/util", () => {
  it("satır karşılaştırması eklemelerden sonra korunan satırları işaretlemez", () => {
    const diff = reviewLines("a\nb\nsil\nc\n", "a\nekle\nb\nc\n");
    expect(diff).not.toBeNull();
    expect(diff!.oldLines.filter((line) => line.changed).map((line) => line.text)).toEqual(["sil"]);
    expect(diff!.newLines.filter((line) => line.changed).map((line) => line.text)).toEqual(["ekle"]);
    expect(reviewLines("\n".repeat(500), "")).toBeNull();
  });

  it("POSIX yollar", () => {
    expect(joinPath("/", "a")).toBe("/a");
    expect(joinPath("/home/u", "a")).toBe("/home/u/a");
    expect(parentPath("/home/u")).toBe("/home");
    expect(parentPath("/home/u/")).toBe("/home");
    expect(parentPath("/home")).toBe("/");
    expect(parentPath("/")).toBeNull();
    expect(baseName("/home/u/f.txt")).toBe("f.txt");
    expect(baseName("/home/u/a\\b")).toBe("a\\b");
  });

  it("Windows yollar", () => {
    expect(joinPath("C:\\", "Users")).toBe("C:\\Users");
    expect(joinPath("C:\\Users", "x")).toBe("C:\\Users\\x");
    expect(joinPath("", "C:\\")).toBe("C:\\");
    expect(parentPath("C:\\Users\\x")).toBe("C:\\Users");
    expect(parentPath("C:\\Users")).toBe("C:\\");
    expect(parentPath("C:\\")).toBe("");
    expect(parentPath("")).toBeNull();
    expect(baseName("C:\\Users\\x\\f.txt")).toBe("f.txt");
    expect(baseName("D:/data/dir/")).toBe("dir");
  });

  it("güvenli ad", () => {
    expect(isSafeName("a.txt")).toBe(true);
    for (const n of ["", ".", "..", "../x", "a/b", "a\\b"]) {
      expect(isSafeName(n), n).toBe(false);
    }
  });

  it("izinler", () => {
    expect(rwx(0o755)).toBe("rwxr-xr-x");
    expect(rwx(0o100644)).toBe("rw-r--r--");
    expect(toOctal(0o100644)).toBe("644");
    expect(toOctal(0o4755)).toBe("4755");
    expect(parseOctal("755")).toBe(0o755);
    expect(parseOctal("0644")).toBe(0o644);
    expect(parseOctal("788")).toBeNull();
    expect(parseOctal("75")).toBeNull();
  });

  it("boyut, port, loopback", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(1000, "de")).toBe("1.000 B");
    expect(formatSize(1536)).toBe("1.5 KiB");
    expect(formatSize(5 * 1024 * 1024)).toBe("5.0 MiB");
    expect(formatSize(1536, "tr")).toBe("1,5 KiB");
    expect(formatSize(1536 * 1024 * 1024, "de")).toBe("1,5 GiB");
    expect(parsePort("22")).toBe(22);
    for (const p of ["0", "65536", "", "1.5", "-1", "abc"]) {
      expect(parsePort(p), p).toBeNull();
    }
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("localhost")).toBe(true);
    expect(isLoopback("[::1]")).toBe(true);
    expect(isLoopback("0.0.0.0")).toBe(false);
    expect(isLoopback("198.51.100.15")).toBe(false);
    expect(isLoopback("::")).toBe(false);
  });

  it("kullanım yüzdesi", () => {
    expect(usagePct(1, 2)).toBe(50);
    expect(usagePct(5, 0)).toBe(0);
    expect(usagePct(3, 2)).toBe(100);
  });
});
