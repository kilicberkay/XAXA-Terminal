// keywordHighlight.ts: rule matching, the regex worker, colors and the xterm decorator
// (real xterm buffer, not opened: no canvas in jsdom; the worker body runs in a Node worker thread)
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Terminal, type IDecoration, type IDecorationOptions } from "@xterm/xterm";
import {
  cleanRules,
  compileRules,
  contrast,
  DEFAULT_HIGHLIGHT_RULES,
  highlightTerminal,
  matchText,
  MAX_SCAN_CHARS,
  paletteColors,
  patternError,
  regexMatches,
  regexTooSlow,
  type HighlightRule,
} from "./keywordHighlight";
import { TEST_REGEX_TIMEOUT_MS, useNodeRegexWorker } from "./test-utils";

let stopWorkers: () => Promise<void>;
beforeAll(async () => {
  stopWorkers = await useNodeRegexWorker();
});
afterAll(() => stopWorkers());

const rule = (pattern: string, o: Partial<HighlightRule> = {}): HighlightRule => ({
  id: pattern,
  pattern,
  regex: false,
  caseSensitive: false,
  wholeWord: true,
  color: "red",
  enabled: true,
  notify: false,
  slow: false,
  ...o,
});
const spans = async (text: string, rules: HighlightRule[]) =>
  (await matchText(text, compileRules(rules), () => {})).map((m) => [text.slice(m.start, m.end), m.rule]);

describe("plain rules", () => {
  it("comma-separated words, literal, whole words by default, longest word first", async () => {
    expect(await spans("errors: error, terror a.b axb", [rule("error, errors, a.b")])).toEqual([
      ["errors", 0],
      ["error", 0],
      ["a.b", 0],
    ]);
    expect(await spans("terror", [rule("error", { wholeWord: false })])).toEqual([["error", 0]]);
    // Word boundaries are Unicode-aware: "hata" inside "hatalı" is not a whole word
    expect(await spans("hatalı hata", [rule("hata")])).toEqual([["hata", 0]]);
  });

  it("case: insensitive unless asked; the default OK rule is case-sensitive", async () => {
    expect(await spans("Error ERROR", [rule("error")])).toEqual([["Error", 0], ["ERROR", 0]]);
    expect(await spans("Error error", [rule("error", { caseSensitive: true })])).toEqual([["error", 0]]);
    expect(await spans("ok OK okay", [...DEFAULT_HIGHLIGHT_RULES])).toEqual([["OK", 3]]);
  });

  it("overlaps: the earlier rule wins; results are in text order", async () => {
    const rules = [rule("fatal error"), rule("error", { color: "yellow" }), rule("success", { color: "green" })];
    expect(await spans("success then fatal error and error", rules)).toEqual([
      ["success", 2],
      ["fatal error", 0],
      ["error", 1],
    ]);
  });

  it("only the first MAX_SCAN_CHARS characters are scanned", async () => {
    const text = "x".repeat(MAX_SCAN_CHARS - 5) + " error"; // one char too long
    expect(await spans(text, [rule("error")])).toEqual([]);
    expect(await spans(text.slice(1), [rule("error")])).toEqual([["error", 0]]);
  });

  it("default rules", async () => {
    expect(await spans("WARNING: build failed, tests passed", [...DEFAULT_HIGHLIGHT_RULES])).toEqual([
      ["WARNING", 1],
      ["failed", 0],
      ["passed", 2],
    ]);
    expect(await spans("errorless okay", [...DEFAULT_HIGHLIGHT_RULES])).toEqual([]);
  });

  it("skipped: disabled, empty, slow and invalid regex rules; stored rules get the new fields", () => {
    expect(patternError("(", true)).toBe("invalid");
    expect(patternError("(", false)).toBeNull();
    const rules = [rule("(", { regex: true }), rule(" , "), rule("x", { enabled: false }), rule("y", { slow: true }), rule("ok")];
    expect(compileRules(rules).map((r) => r.id)).toEqual(["ok"]);
    expect(cleanRules([{ id: "a", pattern: "x" }])).toEqual([rule("x", { id: "a" })]);
  });
});

describe("regex rules (worker)", () => {
  it("match in the worker with the rule's case flag", async () => {
    expect(await spans("port 22 and 8080", [rule(String.raw`\d+`, { regex: true })])).toEqual([["22", 0], ["8080", 0]]);
    expect(await spans("Code E42 e7", [rule(String.raw`e\d+`, { regex: true, caseSensitive: true })])).toEqual([["e7", 0]]);
  });

  it.each([
    String.raw`(a|a)*b`,
    String.raw`(a|aa)+$`,
    String.raw`((a+))+$`,
    String.raw`(a+){10}$`,
    String.raw`^(.*?,){11}P`,
    String.raw`\w*\w*\w*\w*!`,
  ])("catastrophic %s is reported slow instead of hanging", async (p) => {
    // Fake timeout clock, real worker: the answer comes exactly when the job's budget runs out (worker start-up is not
    // part of the budget, so a loaded machine cannot make this flaky)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let result: boolean | undefined;
      void regexTooSlow(p, false).then((r) => (result = r));
      await vi.waitUntil(() => vi.getTimerCount() > 0, { timeout: 10_000 });
      vi.advanceTimersByTime(TEST_REGEX_TIMEOUT_MS - 1);
      await Promise.resolve();
      expect(result).toBeUndefined();
      vi.advanceTimersByTime(1);
      await vi.waitUntil(() => result !== undefined);
      expect(result).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it("a normal regex passes the check, also right after a slow one", async () => {
    expect(await regexTooSlow(String.raw`(a+)+$`, false)).toBe(true);
    expect(await regexTooSlow(String.raw`\berror\b`, false)).toBe(false);
  }, 30_000);

  it("a slow rule at runtime reports its id and the other rules still match", async () => {
    const onSlow = vi.fn();
    const rules = compileRules([rule("(a|a)*b", { id: "bad", regex: true }), rule(String.raw`a{3}`, { id: "good", regex: true })]);
    const [m] = await regexMatches(["a".repeat(MAX_SCAN_CHARS)], rules, onSlow);
    expect(onSlow).toHaveBeenCalledWith("bad");
    expect(m.length).toBeGreaterThan(0);
    expect(m.every((x) => x.rule === 1)).toBe(true);
  }, 30_000);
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
  const onSlow = vi.fn();
  const h = highlightTerminal(term, { onNotify, onSlow });
  h.setRules(compileRules(rules), { ...paletteColors({}), red: "#ff0000", green: "#00ff00" });
  h.scan(); // the first scan after a rule change only records the screen
  /** Live decorations as [row, x, width, color] */
  const live = () =>
    decos.filter((x) => !x.d.isDisposed).map(({ opts }) => [opts.marker.line, opts.x, opts.width, opts.foregroundColor]);
  return { term, h, live, onNotify, onSlow };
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

  it("text the program colored itself (colors, inverse) is left alone", async () => {
    const { term, h, live } = setup(30);
    await write(term, "\x1b[41;37m error \x1b[0m error \x1b[7merror\x1b[0m \x1b[31merr\x1b[0mor\r\n");
    h.scan();
    // " error " badge (0-6) skipped, plain error (8-12) decorated, inverse (14-18) skipped, "err" red: only "or"
    expect(live()).toEqual([
      [0, 8, 5, "#ff0000"],
      [0, 23, 2, "#ff0000"],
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

  it("a resize reflows: decorations follow the new rows and columns", async () => {
    const { term, h, live } = setup(20);
    await write(term, "123456789012345 error\r\n"); // wraps at 20
    h.scan();
    expect(live()).toEqual([
      [0, 16, 4, "#ff0000"],
      [1, 0, 1, "#ff0000"],
    ]);
    term.resize(40, 4);
    h.scan();
    expect(live()).toEqual([[0, 16, 5, "#ff0000"]]);
    term.resize(10, 4);
    h.scan();
    expect(live()).toEqual([[1, 6, 4, "#ff0000"], [2, 0, 1, "#ff0000"]]);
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

  it("notify: new output only, with the matched text; not old content after a rule change or alt screen exit", async () => {
    const { term, h, onNotify } = setup(20, 3);
    await write(term, "ok\r\nok\r\n");
    h.scan();
    expect(onNotify).toHaveBeenCalledOnce();
    expect(onNotify.mock.calls[0][1]).toBe("ok");
    term.scrollToTop();
    h.scan();
    term.scrollToBottom();
    h.scan();
    h.setRules(compileRules([rule("ok", { notify: true })]), paletteColors({}));
    await write(term, "\x1b[?1049h\x1b[?1049l");
    h.scan();
    expect(onNotify).toHaveBeenCalledOnce();
    await write(term, "ok again\r\n");
    h.scan();
    expect(onNotify).toHaveBeenCalledTimes(2);
  });

  it("notify: rows after a frame-budget cut still notify in the next frame", async () => {
    const { term, h, onNotify } = setup(20, 4);
    await write(term, "a\r\nb ok\r\n");
    let calls = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (calls++ < 2 ? 0 : 100));
    h.scan(); // scans row 0, then runs out of time
    now.mockRestore();
    expect(onNotify).not.toHaveBeenCalled();
    h.scan();
    expect(onNotify).toHaveBeenCalledOnce();
  });

  it("notify: new output on the screen while the view is scrolled up", async () => {
    const { term, h, onNotify } = setup(20, 3);
    await write(term, "line\r\n".repeat(8));
    h.scan();
    h.scan();
    term.scrollToTop();
    h.scan(); // records the screen
    await write(term, "ok\r\n");
    h.scan();
    expect(term.buffer.active.viewportY).toBeLessThan(term.buffer.active.baseY);
    expect(onNotify).toHaveBeenCalledOnce();
  });

  it("regex rules: decorated once the worker answers; a stored hostile rule turns itself off without blocking", async () => {
    const { term, h, live, onSlow } = setup(80, 4, [
      rule("(a|a)*b", { id: "bad", regex: true }),
      rule(String.raw`code \d+`, { id: "re", regex: true, color: "green" }),
    ]);
    await write(term, "a".repeat(60) + " code 42\r\n");
    // The main thread never runs a regex rule: every RegExp execution goes through exec (also test/matchAll/replace)
    const exec = vi.spyOn(RegExp.prototype, "exec");
    h.scan();
    const ran = exec.mock.contexts.map((r) => (r as RegExp).source);
    exec.mockRestore();
    expect(ran.filter((src) => src.includes("(a|a)*b") || src.includes(String.raw`code \d+`))).toEqual([]);
    expect(live()).toEqual([]);
    // Wait ceilings only (worker start-up under load), not timing assertions
    await vi.waitFor(() => expect(onSlow).toHaveBeenCalledWith("bad"), { timeout: 10_000 });
    await vi.waitFor(
      () => {
        h.scan();
        expect(live()).toEqual([[0, 61, 7, "#00ff00"]]);
      },
      { timeout: 10_000 },
    );
  }, 30_000);
});
