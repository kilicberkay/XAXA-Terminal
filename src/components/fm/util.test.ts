import { describe, expect, it } from "vitest";
import {
  baseName,
  extOf,
  nameMatcher,
  crumbStart,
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
  it("line diff does not mark lines kept after insertions", () => {
    const diff = reviewLines("a\nb\nremoved\nc\n", "a\nadded\nb\nc\n");
    expect(diff).not.toBeNull();
    expect(diff!.oldLines.filter((line) => line.changed).map((line) => line.text)).toEqual(["removed"]);
    expect(diff!.newLines.filter((line) => line.changed).map((line) => line.text)).toEqual(["added"]);
    expect(reviewLines("\n".repeat(500), "")).toBeNull();
  });

  it("POSIX paths", () => {
    expect(joinPath("/", "a")).toBe("/a");
    expect(joinPath("/home/u", "a")).toBe("/home/u/a");
    expect(parentPath("/home/u")).toBe("/home");
    expect(parentPath("/home/u/")).toBe("/home");
    expect(parentPath("/home")).toBe("/");
    expect(parentPath("/")).toBeNull();
    expect(baseName("/home/u/f.txt")).toBe("f.txt");
    expect(baseName("/home/u/a\\b")).toBe("a\\b");
  });

  it("Windows paths", () => {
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

  it("safe name", () => {
    expect(isSafeName("a.txt")).toBe(true);
    for (const n of ["", ".", "..", "../x", "a/b", "a\\b"]) {
      expect(isSafeName(n), n).toBe(false);
    }
  });

  it("permissions", () => {
    expect(rwx(0o755)).toBe("rwxr-xr-x");
    expect(rwx(0o100644)).toBe("rw-r--r--");
    expect(toOctal(0o100644)).toBe("644");
    expect(toOctal(0o4755)).toBe("4755");
    expect(parseOctal("755")).toBe(0o755);
    expect(parseOctal("0644")).toBe(0o644);
    expect(parseOctal("788")).toBeNull();
    expect(parseOctal("75")).toBeNull();
  });

  it("size, port, loopback", () => {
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
    expect(isLoopback("192.0.2.5")).toBe(false);
    expect(isLoopback("::")).toBe(false);
  });

  it("usage percent", () => {
    expect(usagePct(1, 2)).toBe(50);
    expect(usagePct(5, 0)).toBe(0);
    expect(usagePct(3, 2)).toBe(100);
  });
});

describe("crumbStart", () => {
  const deep = ["/", "home", "xaxa", "projects", "deep-folder"];
  it("keeps everything when it fits", () => {
    expect(crumbStart(["/", "home", "xaxa"], 400)).toEqual({ start: 1, root: true });
  });
  it("folds leading segments but keeps the last one", () => {
    expect(crumbStart(deep, 200)).toEqual({ start: 4, root: true });
  });
  it("drops the root when root, ellipsis and last do not fit", () => {
    expect(crumbStart(deep, 10)).toEqual({ start: 4, root: false });
  });
});

describe("nameMatcher / extOf", () => {
  it("plain text matches a substring, * and ? make a case-insensitive glob over the whole name", () => {
    expect(["app.log", "x.LOG", "log.txt", "a.log.gz"].filter(nameMatcher("*.log"))).toEqual(["app.log", "x.LOG"]);
    expect(["a1.txt", "a12.txt"].filter(nameMatcher("a?.txt"))).toEqual(["a1.txt"]);
    expect(["Readme.md", "notes"].filter(nameMatcher("READ"))).toEqual(["Readme.md"]);
    expect(["a+b(1).txt", "ab1.txt"].filter(nameMatcher("a+b(*).txt"))).toEqual(["a+b(1).txt"]);
    expect(nameMatcher("  ")("anything")).toBe(true);
  });

  it("extension: last part, lowercased; none for folders and dotfiles", () => {
    expect(extOf({ name: "a.tar.GZ", kind: "file" })).toBe("gz");
    expect(extOf({ name: ".bashrc", kind: "file" })).toBe("");
    expect(extOf({ name: "v1.2", kind: "dir" })).toBe("");
    expect(extOf({ name: "Makefile", kind: "file" })).toBe("");
  });
});
