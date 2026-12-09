// keywordHighlight.ts: rule matching, colors and the xterm decorator (real xterm buffer, not opened: no canvas in jsdom)
import { describe, expect, it, vi } from "vitest";
import { Terminal, type IDecoration, type IDecorationOptions } from "@xterm/xterm";
import {
  compileRules,
  contrast,
  DEFAULT_HIGHLIGHT_RULES,
  findMatches,
  highlightTerminal,
  MAX_SCAN_CHARS,
  paletteColors,
  patternError,
  type HighlightRule,
} from "./keywordHighlight";

const rule = (pattern: string, o: Partial<HighlightRule> = {}): HighlightRule => ({
  id: pattern,
  pattern,
  regex: false,
  caseSensitive: false,
  color: "red",
  enabled: true,
  notify: false,
  ...o,
});
const spans = (text: string, rules: HighlightRule[]) =>
  findMatches(text, compileRules(rules)).map((m) => [text.slice(m.start, m.end), m.rule]);

describe("findMatches", () => {
  it("plain text is literal and case-insensitive unless asked", () => {
    expect(spans("a.b axb A.B", [rule("a.b")])).toEqual([["a.b", 0], ["A.B", 0]]);
    expect(spans("a.b A.B", [rule("a.b", { caseSensitive: true })])).toEqual([["a.b", 0]]);
  });

  it("regex rules", () => {
    expect(spans("Error: disk ERRORS", [rule(String.raw`\berror\b`, { regex: true })])).toEqual([["Error", 0]]);
    expect(spans("port 22 and 8080", [rule(String.raw`\d+`, { regex: true })])).toEqual([["22", 0], ["8080", 0]]);
  });

  it("overlaps: the earlier rule wins, the overlapping later match is dropped; results are in text order", () => {
    const rules = [rule("fatal error"), rule("error", { color: "yellow" }), rule("ok", { color: "green" })];
    expect(spans("ok then fatal error and error", rules)).toEqual([
      ["ok", 2],
      ["fatal error", 0],
      ["error", 1],
    ]);
  });

  it("zero-length matches do not loop or highlight", () => {
    expect(spans("abc", [rule("x*", { regex: true }), rule("b")])).toEqual([["b", 1]]);
  });

  it("only the first MAX_SCAN_CHARS characters are scanned", () => {
    const text = "x".repeat(MAX_SCAN_CHARS - 2) + "error";
    expect(spans(text, [rule("err")])).toEqual([]);
    expect(spans(text, [rule("e")])).toEqual([["e", 0]]);
  });

  it("default rules", () => {
    expect(spans("WARNING: build failed, tests passed", [...DEFAULT_HIGHLIGHT_RULES])).toEqual([
      ["WARNING", 1],
      ["failed", 0],
      ["passed", 2],
    ]);
    expect(spans("errorless okay", [...DEFAULT_HIGHLIGHT_RULES])).toEqual([]);
  });
});

describe("patternError / compileRules", () => {
  it("invalid and catastrophic regexes are reported and skipped; plain text never fails", () => {
    expect(patternError("(", true)).toBe("invalid");
    expect(patternError("[a-", true)).toBe("invalid");
    expect(patternError("(a+)+$", true)).toBe("slow");
    expect(patternError(String.raw`(\w*){2,}`, true)).toBe("slow");
    expect(patternError(String.raw`(error|warn)\d+`, true)).toBeNull();
    expect(patternError("(", false)).toBeNull();
    const ok = rule("ok");
    expect(
      compileRules([rule("(", { regex: true }), rule("(a+)+", { regex: true }), rule(""), rule("x", { enabled: false }), ok]),
    ).toEqual([expect.objectContaining({ pattern: "ok" })]);
    // A plain "(" is literal text
    expect(spans("f(x)", [rule("(")])).toEqual([["(", 0]]);
  });
});

describe("paletteColors", () => {
  it("uses the theme's color, the bright one if contrast is too low, the fallback if not #RRGGBB", () => {
    const c = paletteColors({ background: "#282828", red: "#cc241d", brightRed: "#ff7f7f", green: "#b8bb26", yellow: "rgb(1,2,3)" });
    expect(c.green).toBe("#b8bb26");
    expect(c.red).toBe("#ff7f7f");
    expect(c.yellow).toBe("#DDAB48");
    for (const v of Object.values(c)) expect(contrast(v, "#282828")).toBeGreaterThanOrEqual(4.5);
  });
});

// ---- xterm decorator ----

const write = (t: Terminal, s: string) => new Promise<void>((r) => t.write(s, r));

function setup(cols = 20, rows = 4, rules: HighlightRule[] = [rule("error"), rule("ok", { color: "green", notify: true })]) {
  const term = new Terminal({ cols, rows, scrollback: 50, allowProposedApi: true });
  const decos: { opts: IDecorationOptions; d: IDecoration }[] = [];
  const orig = term.registerDecoration.bind(term);
  vi.spyOn(term, "registerDecoration").mockImplementation((opts) => {
    const d = orig(opts)!;
    decos.push({ opts, d });
    return d;
  });
  const onNotify = vi.fn();
  const h = highlightTerminal(term, onNotify);
  h.setRules(compileRules(rules), { ...paletteColors({}), red: "#ff0000", green: "#00ff00" });
  /** Live decorations as [row, x, width, color] */
  const live = () =>
    decos.filter((x) => !x.d.isDisposed).map(({ opts }) => [opts.marker.line, opts.x, opts.width, opts.foregroundColor]);
  return { term, h, live, onNotify };
}

describe("highlightTerminal", () => {
  it("decorates matches with the rule color", async () => {
    const { term, h, live } = setup();
    await write(term, "an error, ok\r\n");
    h.scan();
    expect(live()).toEqual([
      [0, 3, 5, "#ff0000"],
      [0, 10, 2, "#00ff00"],
    ]);
  });

  it("a match across a wrapped row gets one decoration per row", async () => {
    const { term, h, live } = setup(10);
    await write(term, "12345678 error\r\n"); // "12345678 e" | "rror"
    h.scan();
    expect(live()).toEqual([
      [0, 9, 1, "#ff0000"],
      [1, 0, 4, "#ff0000"],
    ]);
  });

  it("wide characters take two cells; a surrogate pair is two UTF-16 units in one cell", async () => {
    const { term, h, live } = setup();
    await write(term, "中文 error 🙂 ok\r\n");
    h.scan();
    // 中(0-1) 文(2-3) space(4) error(5-9) space(10) 🙂(11, one cell without the Unicode 11 addon) space(12) ok(13-14)
    expect(live()).toEqual([
      [0, 5, 5, "#ff0000"],
      [0, 13, 2, "#00ff00"],
    ]);
  });

  it("a flood (a screen of new lines since the last scan) is not decorated until it settles; notify still works", async () => {
    const { term, h, live, onNotify } = setup(20, 3);
    await write(term, "error\r\n".repeat(5) + "ok");
    h.scan();
    expect(live()).toEqual([]);
    expect(onNotify).toHaveBeenCalledOnce();
    h.scan(); // the follow-up scan after the output settled
    expect(live()).toHaveLength(3);
  });

  it("only the viewport is decorated; rows that scroll out are disposed", async () => {
    const { term, h, live } = setup(20, 3);
    await write(term, "error 1\r\nline\r\nline\r\nline\r\nerror 2");
    h.scan(); // a flood: skipped
    h.scan();
    expect(live()).toEqual([[4, 0, 5, "#ff0000"]]);
    term.scrollToTop();
    h.scan();
    expect(live()).toEqual([[0, 0, 5, "#ff0000"]]);
    term.scrollToBottom();
    await write(term, "\r\nok");
    h.scan();
    expect(live()).toEqual([
      [4, 0, 5, "#ff0000"],
      [5, 0, 2, "#00ff00"],
    ]);
  });

  it("a rewritten line is redecorated; clear, the alternate screen and dispose remove everything", async () => {
    const { term, h, live } = setup();
    await write(term, "error");
    h.scan();
    await write(term, "\r\x1b[Kfine ok");
    h.scan();
    expect(live()).toEqual([[0, 5, 2, "#00ff00"]]);
    await write(term, "\r\n");
    term.clear(); // keeps only the cursor row
    h.scan();
    expect(live()).toEqual([]);
    await write(term, "error\r\n\x1b[?1049h");
    h.scan();
    expect(live()).toEqual([]);
    await write(term, "\x1b[?1049l");
    h.scan();
    expect(live()).toHaveLength(1);
    h.dispose();
    expect(live()).toEqual([]);
  });

  it("notify rules fire for new output only, at most once per scan", async () => {
    const { term, h, onNotify } = setup(20, 3);
    await write(term, "ok\r\nok\r\n");
    h.scan();
    expect(onNotify).toHaveBeenCalledOnce();
    expect(onNotify.mock.calls[0][0]).toMatchObject({ pattern: "ok" });
    // Scrolling back to old lines or an unchanged screen does not notify again
    term.scrollToTop();
    h.scan();
    term.scrollToBottom();
    h.scan();
    await write(term, "nothing\r\n");
    h.scan();
    expect(onNotify).toHaveBeenCalledOnce();
  });
});
