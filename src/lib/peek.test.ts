import { afterEach, describe, expect, it, vi } from "vitest";
import { paneActions } from "./app.svelte";
import { extractTailLines, PEEK_DEFAULT_LINES, paneTailLines } from "./peek";

afterEach(() => {
  paneActions.clear();
});

describe("extractTailLines", () => {
  it("returns the last N non-empty lines, trimming trailing spaces and stripping ANSI", () => {
    const raw = [
      "",
      "\x1b[32mline 1\x1b[0m   ",
      "   ",
      "line 2",
      "line 3\r",
      "",
      "line 4",
      "line 5",
    ].join("\n");
    expect(extractTailLines(raw, 3)).toEqual(["line 3", "line 4", "line 5"]);
  });

  it("defaults to PEEK_DEFAULT_LINES (15)", () => {
    const raw = Array.from({ length: 30 }, (_, i) => `row ${i + 1}`).join("\n");
    const out = extractTailLines(raw);
    expect(out).toHaveLength(PEEK_DEFAULT_LINES);
    expect(out[0]).toBe("row 16");
    expect(out.at(-1)).toBe("row 30");
  });

  it("handles empty input or non-positive limits", () => {
    expect(extractTailLines("")).toEqual([]);
    expect(extractTailLines("   \n\n  ")).toEqual([]);
    expect(extractTailLines("hello", 0)).toEqual([]);
  });
});

describe("paneTailLines", () => {
  const baseActions = () => ({
    clear: vi.fn(),
    reset: vi.fn(),
    jumpCommand: vi.fn(() => false),
    copyLastOutput: vi.fn(),
    hasCommands: vi.fn(() => false),
    text: vi.fn(async () => ""),
    reattach: vi.fn(async () => {}),
  });

  it("prefers tailLines when registered on paneActions", () => {
    paneActions.set("p1", {
      ...baseActions(),
      tailLines: (n = 15) => [`from tail (${n})`],
      recentText: () => "ignored",
    });
    expect(paneTailLines("p1", 10)).toEqual(["from tail (10)"]);
  });

  it("falls back to recentText when tailLines is absent", () => {
    paneActions.set("p2", {
      ...baseActions(),
      recentText: () => "first\n\nsecond\nthird\n",
    });
    expect(paneTailLines("p2", 2)).toEqual(["second", "third"]);
  });

  it("returns empty array for unknown pane", () => {
    expect(paneTailLines("missing")).toEqual([]);
  });
});
