import { describe, expect, it } from "vitest";
import {
  baseName,
  detectEol,
  restoreEol,
  toLf,
  extOf,
  decide,
  excludeMatcher,
  nameMatcher,
  crumbStart,
  formatSize,
  isLoopback,
  isSafeName,
  joinPath,
  parentPath,
  parseOctal,
  parsePort,
  rwx,
  toOctal,
  usagePct,
} from "./util";

describe("fm/util", () => {
  it("detectEol: LF, CRLF, CR, BOM and no line break", () => {
    expect(detectEol("a\nb\n")).toEqual({ eol: "\n", bom: false });
    expect(detectEol("a\r\nb\r\n")).toEqual({ eol: "\r\n", bom: false });
    expect(detectEol("a\rb\r")).toEqual({ eol: "\r", bom: false });
    expect(detectEol("\uFEFFa\r\nb")).toEqual({ eol: "\r\n", bom: true });
    expect(detectEol("single line")).toEqual({ eol: "\n", bom: false });
    expect(detectEol("")).toEqual({ eol: "\n", bom: false });
    // A BOM is only a BOM at the start
    expect(detectEol("a\uFEFF\n").bom).toBe(false);
  });

  it("detectEol: mixed endings use the most frequent one, ties go to LF", () => {
    expect(detectEol("a\r\nb\r\nc\nd").eol).toBe("\r\n");
    expect(detectEol("a\nb\nc\r\nd").eol).toBe("\n");
    expect(detectEol("a\nb\r\n").eol).toBe("\n");
    expect(detectEol("a\rb\rc\r\n").eol).toBe("\r");
  });

  it("toLf drops the BOM and normalizes CRLF and CR like a textarea", () => {
    expect(toLf("\uFEFFa\r\nb\rc\nd")).toBe("a\nb\nc\nd");
    expect(toLf("plain\n")).toBe("plain\n");
    const area = document.createElement("textarea");
    area.value = "a\r\nb\rc";
    expect(toLf("a\r\nb\rc")).toBe(area.value);
  });

  it("restoreEol round-trips LF, CRLF, CR, BOM and a missing trailing newline", () => {
    for (const raw of ["a\nb\n", "a\r\nb\r\n", "a\rb", "\uFEFFa\r\nb", "\uFEFF", "", "x\r\ny"]) {
      expect(restoreEol(toLf(raw), detectEol(raw))).toBe(raw);
    }
    // Mixed: every line gets the dominant ending
    const mixed = "a\r\nb\r\nc\n";
    expect(restoreEol(toLf(mixed), detectEol(mixed))).toBe("a\r\nb\r\nc\r\n");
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

  it("exclude mask: patterns separated by commas or spaces; an empty mask excludes nothing", () => {
    const names = ["app.log", "node_modules", ".git", "src", "Thumbs.db"];
    expect(names.filter(excludeMatcher("*.log, node_modules .git"))).toEqual(["app.log", "node_modules", ".git"]);
    expect(names.filter(excludeMatcher("thumbs,,"))).toEqual(["Thumbs.db"]);
    expect(names.filter(excludeMatcher(" , "))).toEqual([]);
  });

  it("extension: last part, lowercased; none for folders and dotfiles", () => {
    expect(extOf({ name: "a.tar.GZ", kind: "file" })).toBe("gz");
    expect(extOf({ name: ".bashrc", kind: "file" })).toBe("");
    expect(extOf({ name: "v1.2", kind: "dir" })).toBe("");
    expect(extOf({ name: "Makefile", kind: "file" })).toBe("");
  });
});

describe("decide: size rules", () => {
  const dst = { name: "a.txt", path: "/t/a.txt", kind: "file", size: 10, mtime: 100, perms: null } as const;
  const src = (size: number | undefined, mtime: number | undefined, kind: "file" | "dir" = "file") => ({ name: "a.txt", path: "/s/a.txt", kind, size, mtime });
  const none = new Set<string>();
  const write = { action: "write", name: "a.txt", resume: false };

  it("'size' overwrites only when both sizes are known and differ, whatever the dates", () => {
    expect(decide("size", src(11, 50), dst, none)).toEqual(write);
    expect(decide("size", src(10, 200), dst, none)).toEqual({ action: "skip" });
    expect(decide("size", src(undefined, 200), dst, none)).toEqual({ action: "skip" });
    expect(decide("size", src(0, 200, "dir"), dst, none)).toEqual({ action: "skip" });
    expect(decide("size", src(3, 200), { ...dst, kind: "dir" }, none)).toEqual({ action: "skip" });
  });

  it("'sizeOrNewer' overwrites when the sizes differ or the source is strictly newer", () => {
    expect(decide("sizeOrNewer", src(11, 50), dst, none)).toEqual(write);
    expect(decide("sizeOrNewer", src(10, 101), dst, none)).toEqual(write);
    expect(decide("sizeOrNewer", src(10, 100), dst, none)).toEqual({ action: "skip" });
    expect(decide("sizeOrNewer", src(undefined, undefined), dst, none)).toEqual({ action: "skip" });
  });
});
