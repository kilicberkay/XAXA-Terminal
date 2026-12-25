import { describe, expect, it } from "vitest";
import {
  buildLogicalLine,
  extractViewportLinks,
  findLinkAtCell,
  findLinksForRow,
  isLikelyPathCandidate,
  parseFileUri,
  splitPathLocation,
  trimUrlPunctuation,
  type BufferCellLike,
  type BufferLike,
} from "./terminalLinks";

interface FakeLineSpec {
  text: string;
  wrapped?: boolean;
  cells?: BufferCellLike[];
}

function makeBuffer(lines: Array<string | FakeLineSpec>): BufferLike {
  const rows = lines.map((entry) => {
    const spec: FakeLineSpec = typeof entry === "string" ? { text: entry } : entry;
    return {
      isWrapped: !!spec.wrapped,
      translateToString: (trimRight = false) => (trimRight ? spec.text.replace(/\s+$/, "") : spec.text),
      ...(spec.cells ? { getCell: (x: number) => spec.cells![x] } : {}),
    };
  });
  return {
    length: rows.length,
    getLine: (y) => rows[y],
  };
}

describe("terminalLinks", () => {
  it("trims trailing punctuation while preserving balanced parentheses, brackets, and braces", () => {
    expect(trimUrlPunctuation("https://example.com/path).")).toBe("https://example.com/path");
    expect(trimUrlPunctuation("https://en.wikipedia.org/wiki/Rust_(lang),")).toBe(
      "https://en.wikipedia.org/wiki/Rust_(lang)",
    );
    expect(trimUrlPunctuation("https://example.com/api?a[0]=1]")).toBe("https://example.com/api?a[0]=1");
    expect(trimUrlPunctuation("https://example.com/api?a[0]=1")).toBe("https://example.com/api?a[0]=1");
    expect(trimUrlPunctuation("https://example.com/{id}}.;!")).toBe("https://example.com/{id}");
  });

  it("stitches URLs wrapped across 2-line and 3+ line TUI box-drawing borders (OpenCode / Pi / Claude style)", () => {
    const buf = makeBuffer([
      "╭──────────────────────────────────────────╮",
      "│ See https://github.com/kilicberkay/xaxa- │",
      "│ terminal/pull/123 for details            │",
      "╰──────────────────────────────────────────╯",
    ]);
    const logical = buildLogicalLine(buf, 1);
    expect(logical.text).toContain("https://github.com/kilicberkay/xaxa-terminal/pull/123");

    const row2Links = findLinksForRow(buf, 2, false);
    expect(row2Links).toHaveLength(1);
    expect(row2Links[0].kind).toBe("web");
    expect(row2Links[0].target).toBe("https://github.com/kilicberkay/xaxa-terminal/pull/123");
    expect(row2Links[0].spans.map((s) => s.y)).toEqual([2, 3]);

    // Clicking on the continuation row still resolves the complete stitched URL
    const hit = findLinkAtCell(buf, 3, 5, false);
    expect(hit?.target).toBe("https://github.com/kilicberkay/xaxa-terminal/pull/123");

    // 3-line TUI box wrap resolves identically from top, middle, and bottom rows
    const buf3 = makeBuffer([
      "╭────────────────────────────╮",
      "│ https://example.com/very/  │",
      "│ long/middle/segment/with/  │",
      "│ final/page?q=1 done        │",
      "╰────────────────────────────╯",
    ]);
    const expected = "https://example.com/very/long/middle/segment/with/final/page?q=1";
    for (const row of [2, 3, 4]) {
      const links = findLinksForRow(buf3, row, false);
      expect(links, `row ${row}`).toHaveLength(1);
      expect(links[0].target).toBe(expected);
      expect(links[0].spans.map((s) => s.y)).toEqual([2, 3, 4]);
    }
  });

  it("preserves trailing spaces across xterm soft-wrapped rows without merging adjacent words", () => {
    const buf = makeBuffer([
      { text: "See link: " },
      { text: "https://example.com/a", wrapped: true },
      { text: "bc/def next", wrapped: true },
    ]);
    const logical = buildLogicalLine(buf, 1);
    expect(logical.text).toBe("See link: https://example.com/abc/def next");
    const links = findLinksForRow(buf, 2, false);
    expect(links).toHaveLength(1);
    expect(links[0].target).toBe("https://example.com/abc/def");
    expect(links[0].spans).toEqual([
      { y: 2, startX: 1, endX: 21 },
      { y: 3, startX: 1, endX: 6 },
    ]);
  });

  it("resolves a long soft-wrapped URL whole from every row and in the picker, and never a cut one", () => {
    const wrap = (text: string) =>
      Array.from({ length: Math.ceil(text.length / 80) }, (_, i) => ({ text: text.slice(i * 80, (i + 1) * 80), wrapped: i > 0 }));
    for (const length of [638, 1300]) {
      const url = "https://login.example.com/oauth?state=".padEnd(length, "abc/def-");
      const rows = wrap(url);
      const buf = makeBuffer(rows);
      rows.forEach((_, i) => expect(findLinksForRow(buf, i + 1, false).map((m) => m.target), `row ${i + 1}`).toEqual([url]));
      expect(extractViewportLinks(buf, 0, rows.length, false).map((m) => m.target)).toEqual([url]);
    }
    // Longer than what is joined: no row offers a part of it, neighbors in the same line stay
    const huge = wrap(`https://a.example ${"https://b.example/".padEnd(9000, "x/y")} https://c.example`);
    const targets = extractViewportLinks(makeBuffer(huge), 0, huge.length, false).map((m) => m.target);
    expect(targets).toEqual(["https://c.example", "https://a.example"]);
    // The same for a box longer than the rows joined in it
    const box = makeBuffer(["https://x.example/a/", ...Array.from({ length: 7 }, () => "bcd/")].map((s) => `│ ${s.padEnd(20)} │`));
    expect(findLinksForRow(box, 1, false)).toEqual([]);
    expect(findLinksForRow(box, 5, false)[0].target).toBe(`https://x.example/a/${"bcd/".repeat(7)}`);
  });

  it("ends URLs at Markdown emphasis, JSON escapes and CJK punctuation but keeps a URL's own underscore", () => {
    const targets = (text: string) => findLinksForRow(makeBuffer([text]), 1, false).map((m) => m.target);
    for (const text of [
      "**https://x.com/a**",
      "**Docs: https://x.com/a**",
      "_https://x.com/a_",
      "**_https://x.com/a_**.",
      "~~https://x.com/a~~",
      '{"u":"https://x.com/a\\nfoo"}',
      "见 https://x.com/a。次",
    ])
      expect(targets(text), text).toEqual(["https://x.com/a"]);
    expect(targets("https://x.com/token_")).toEqual(["https://x.com/token_"]);
  });

  it("never takes the rest of a path for an absolute one and cuts grep output after the line", () => {
    const found = (text: string) => findLinksForRow(makeBuffer([text]), 1, false).map((m) => [m.target, m.line, m.col]);
    expect(found("Masaüstü/Projects/a.ts")).toEqual([["Masaüstü/Projects/a.ts", undefined, undefined]]);
    expect(found("src/routes/[id]/+page.svelte:3")).toEqual([]);
    expect(found("app/(group)/page.tsx")).toEqual([]);
    expect(found("/abs/a.ts:42:const x = 1")).toEqual([["/abs/a.ts", 42, undefined]]);
    expect(found("/abs/a.ts:42:7:const x = 1")).toEqual([["/abs/a.ts", 42, 7]]);
    expect(found("/abs/a.ts:42:7")).toEqual([["/abs/a.ts", 42, 7]]);
    expect(found("C:\\p\\a.ts:42:const x")).toEqual([["C:\\p\\a.ts", 42, undefined]]);
    // Slash commands look like paths: only the file system tells
    expect(findLinksForRow(makeBuffer(["type /help"]), 1, false)[0].needsStat).toBe(true);
  });

  it("does not stitch TUI lines across sentence terminators or list markers", () => {
    const buf = makeBuffer([
      "│ https://example.com/a; │",
      "│ continuation           │",
      "│ https://example.com/b  │",
      "│ - bullet item          │",
    ]);
    expect(findLinksForRow(buf, 1, false)[0].target).toBe("https://example.com/a");
    expect(findLinksForRow(buf, 3, false)[0].target).toBe("https://example.com/b");
  });

  it("computes accurate 1-based terminal cell spans after CJK and emoji wide characters", () => {
    // Each CJK char occupies 2 cells: "中文" (4 cells) + " " (1 cell) => URL starts at col 6
    const bufFallback = makeBuffer(["中文 https://example.com/ok"]);
    const fallbackLinks = findLinksForRow(bufFallback, 1, false);
    expect(fallbackLinks).toHaveLength(1);
    expect(fallbackLinks[0].spans).toEqual([{ y: 1, startX: 6, endX: 27 }]);
    expect(findLinkAtCell(bufFallback, 1, 5, false)).toBeNull();
    expect(findLinkAtCell(bufFallback, 1, 6, false)?.target).toBe("https://example.com/ok");

    // Surrogate-pair emoji (UTF-16 length 2, display width 2): "🚀 " (3 cells) => URL starts at col 4
    const bufEmoji = makeBuffer(["🚀 https://example.com/go"]);
    expect(findLinksForRow(bufEmoji, 1, false)[0].spans).toEqual([{ y: 1, startX: 4, endX: 25 }]);

    // Explicit xterm getCell() path with 2-cell wide glyph + trailing width-0 placeholder cell
    const url = "https://a.co/x";
    const cells: BufferCellLike[] = [
      { getWidth: () => 2, getChars: () => "中" },
      { getWidth: () => 0, getChars: () => "" },
      { getWidth: () => 1, getChars: () => " " },
      ...[...url].map((ch) => ({ getWidth: () => 1, getChars: () => ch })),
    ];
    const bufCells = makeBuffer([{ text: `中 ${url}`, cells }]);
    expect(findLinksForRow(bufCells, 1, false)[0].spans).toEqual([{ y: 1, startX: 4, endX: 17 }]);
  });

  it("parses file:// URIs including Windows drive paths, remote hosts, #Lline-range, and rejects malformed URIs", () => {
    expect(parseFileUri("file:///home/berkay/my%20app/src/main.ts#L42:10")).toEqual({
      host: "",
      path: "/home/berkay/my app/src/main.ts",
      line: 42,
      col: 10,
    });
    expect(parseFileUri("file:///C:/Users/berkay/Desktop/notes.md:15")).toEqual({
      host: "",
      path: "C:/Users/berkay/Desktop/notes.md",
      line: 15,
    });
    expect(parseFileUri("file://ProdHost/var/log/app.log#L10-L20")).toEqual({
      host: "prodhost",
      path: "/var/log/app.log",
      line: 10,
    });
    expect(parseFileUri("file:///tmp/a.txt?raw=1")).toEqual({
      host: "",
      path: "/tmp/a.txt",
    });
    expect(parseFileUri("file:///tmp/bad%ZZ.txt")).toBeNull();
    expect(parseFileUri("file:///tmp/evil%00.txt")).toBeNull();
    expect(parseFileUri("https://example.com")).toBeNull();
  });

  it("detects POSIX, home, relative (with (line,col)), Markdown links, and Windows paths", () => {
    const buf = makeBuffer([
      "Error at ./src/components/TerminalPane.svelte:1025:12",
      'Opened "C:\\Program Files\\XAXA\\readme.txt" and D:/Projects/xaxa/README.md:8',
      "Folder: ~/Desktop/Projects/xaxa-terminal",
      "Remote: /var/log/nginx/error.log:99",
      "See [./src/foo.ts](https://example.com/docs) and src/app.ts(12,4)",
    ]);

    const r1 = findLinksForRow(buf, 1, false);
    expect(r1[0]).toMatchObject({
      kind: "local-path",
      target: "./src/components/TerminalPane.svelte",
      needsStat: true,
      line: 1025,
      col: 12,
    });

    const r2 = findLinksForRow(buf, 2, false);
    expect(r2.map((m) => m.target)).toEqual([
      "C:\\Program Files\\XAXA\\readme.txt",
      "D:/Projects/xaxa/README.md",
    ]);
    expect(r2[1].line).toBe(8);
    // Windows paths are ignored in remote SSH mode
    expect(findLinksForRow(buf, 2, true)).toEqual([]);

    const r3 = findLinksForRow(buf, 3, false);
    expect(r3[0]).toMatchObject({ kind: "local-path", target: "~/Desktop/Projects/xaxa-terminal" });

    // In remote SSH mode, POSIX paths are classified as remote-path (routed to SFTP)
    const r4 = findLinksForRow(buf, 4, true);
    expect(r4[0]).toMatchObject({ kind: "remote-path", target: "/var/log/nginx/error.log", line: 99, needsStat: false });

    // Markdown link [./src/foo.ts](https://...) separates path & URL cleanly; bare relative (line,col) sets needsStat
    const r5 = findLinksForRow(buf, 5, false);
    expect(r5.map((m) => ({ kind: m.kind, target: m.target, line: m.line, col: m.col, needsStat: m.needsStat }))).toEqual([
      { kind: "web", target: "https://example.com/docs", line: undefined, col: undefined, needsStat: undefined },
      { kind: "local-path", target: "./src/foo.ts", line: undefined, col: undefined, needsStat: true },
      { kind: "local-path", target: "src/app.ts", line: 12, col: 4, needsStat: true },
    ]);
  });

  it("rejects false positives like dates, fractions, MIME types, and UNC paths", () => {
    expect(isLikelyPathCandidate("12/25")).toBe(false);
    expect(isLikelyPathCandidate("1/2")).toBe(false);
    expect(isLikelyPathCandidate("application/json")).toBe(false);
    expect(isLikelyPathCandidate("//evil-server/share")).toBe(false);
    expect(isLikelyPathCandidate("\\\\evil-server\\share")).toBe(false);
    expect(splitPathLocation("src/App.svelte(12,4)")).toEqual({ path: "src/App.svelte", line: 12, col: 4 });
  });

  it("extracts deduplicated viewport links newest-first, skips wrapped spans once, and enforces 100-item cap", () => {
    const buf = makeBuffer([
      "Visit https://first.example.com",
      "Edit /etc/hosts",
      "Visit https://first.example.com again",
      "│ https://wrapped.example.com/a │",
      "│ b/c                           │",
      "Visit https://second.example.com",
    ]);
    const list = extractViewportLinks(buf, 0, 6, false);
    expect(list.map((l) => l.target)).toEqual([
      "https://second.example.com",
      "https://wrapped.example.com/ab/c",
      "https://first.example.com",
      "/etc/hosts",
    ]);

    // 100-item cap & lookback boundary
    const many = makeBuffer(Array.from({ length: 140 }, (_, i) => `https://item-${i}.example.com`));
    const capped = extractViewportLinks(many, 100, 40, false, 100);
    expect(capped).toHaveLength(100);
    expect(capped[0].target).toBe("https://item-139.example.com");
    expect(capped[99].target).toBe("https://item-40.example.com");
  });

  it("detects bare localhost:PORT and 0.0.0.0:PORT dev server addresses and rejects out-of-range ports", () => {
    const buf = makeBuffer([
      "  ➜  Local:   localhost:5173/dashboard",
      "  Server listening on 0.0.0.0:3000 and 127.0.0.1:8080/health",
      "  Invalid port localhost:99999 ignored",
    ]);
    const r1 = findLinksForRow(buf, 1, false);
    expect(r1[0]).toMatchObject({ kind: "web", raw: "localhost:5173/dashboard", target: "http://localhost:5173/dashboard" });

    const r2 = findLinksForRow(buf, 2, false);
    expect(r2.map((m) => m.target)).toEqual(["http://localhost:3000", "http://127.0.0.1:8080/health"]);

    expect(findLinksForRow(buf, 3, false)).toEqual([]);
  });

  it("does not stitch TUI box lines with adjacent non-box lines, ignores Windows drives in remote mode, handles long trailing parens, and caps mega-lines at 4096 chars", () => {
    // Upward and downward box-to-non-box boundaries must never stitch
    const boundary = makeBuffer([
      "https://before.example.com/a",
      "│ b/c                         │",
      "│ https://inside.example.com/x │",
      "y/z plain text",
    ]);
    expect(findLinksForRow(boundary, 1, false).map((m) => m.target)).toEqual(["https://before.example.com/a"]);
    expect(findLinksForRow(boundary, 3, false).map((m) => m.target)).toEqual(["https://inside.example.com/x"]);
    expect(findLinksForRow(boundary, 4, false)).toEqual([]);

    // Quoted & unquoted Windows drive paths are completely ignored in remote SSH mode
    const winBuf = makeBuffer([
      'C:\\Users\\dev\\app.ts:10 and "D:\\Program Files\\Tool\\cfg.json" and D:/work/src/index.ts:4',
    ]);
    expect(findLinksForRow(winBuf, 1, true)).toEqual([]);
    expect(findLinksForRow(winBuf, 1, false).map((m) => m.target)).toEqual([
      "D:\\Program Files\\Tool\\cfg.json",
      "C:\\Users\\dev\\app.ts",
      "D:/work/src/index.ts",
    ]);

    // Long run of unbalanced trailing closing brackets trims in linear time
    const manyParens = `https://example.com/path${")".repeat(500)}`;
    expect(trimUrlPunctuation(manyParens)).toBe("https://example.com/path");

    // Pathological mega-line (> 4096 chars) is skipped safely without regex stalls
    const megaLine = `${"a".repeat(4100)} https://example.com/too-far`;
    expect(findLinksForRow(makeBuffer([megaLine]), 1, false)).toEqual([]);
  });
});
