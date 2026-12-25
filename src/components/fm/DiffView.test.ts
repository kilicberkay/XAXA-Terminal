import { fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessibleNames } from "../test-utils";
import DiffView from "./DiffView.svelte";

afterEach(() => localStorage.clear());

const text = (n: number, edit: Record<number, string> = {}) =>
  Array.from({ length: n }, (_, i) => (edit[i] ?? `line ${i + 1}`) + "\n").join("");

/** Split layout tests set the legacy preference explicitly; the new-install default is asserted separately. */
function setup(before: string, after: string) {
  localStorage.setItem("xaxa.diffMode", "split");
  localStorage.setItem("xaxa.diffWrap", "0");
  return render(DiffView, { before, after, beforeLabel: "Server version", afterLabel: "Local draft" });
}

const pane = (name: string) => screen.getByRole("region", { name }).querySelector("div.overflow-auto") as HTMLElement;
/** Visible rows of a pane: "12 + text" style, collapsed regions as their label */
const rows = (name: string) =>
  [...pane(name).children].map((el) =>
    [...el.children].length ? [...el.children].map((c) => c.textContent).join("|") : (el.textContent ?? "").trim(),
  );

describe("DiffView", () => {
  it("shows a summary, changed lines with markers and collapsed unchanged regions", () => {
    setup(text(20), text(20, { 9: "changed" }));
    expect(screen.getByRole("status").textContent).toBe("Lines added: 1, removed: 1");
    expect(rows("Server version")).toEqual([
      "6 unchanged lines",
      "7||line 7",
      "8||line 8",
      "9||line 9",
      "10|−|line 10",
      "11||line 11",
      "12||line 12",
      "13||line 13",
      "7 unchanged lines",
    ]);
    expect(rows("Local draft")).toEqual([
      "6 unchanged lines",
      "7||line 7",
      "8||line 8",
      "9||line 9",
      "10|+|changed",
      "11||line 11",
      "12||line 12",
      "13||line 13",
      "7 unchanged lines",
    ]);
    const removed = [...pane("Server version").children][4];
    const added = [...pane("Local draft").children][4];
    expect(removed.className).toContain("bg-danger/10");
    expect(added.className).toContain("bg-success/10");
    expectAccessibleNames(document.body);
  });

  it("a collapsed region is a button that expands it on both sides", async () => {
    setup(text(20), text(20, { 9: "changed" }));
    const buttons = screen.getAllByRole("button", { name: /unchanged lines/ });
    // Only the old side has the buttons; the mirrored labels on the new side are hidden from assistive tech
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(["6 unchanged lines", "7 unchanged lines"]);
    expect(pane("Local draft").firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    await fireEvent.click(buttons[0]);
    expect(rows("Server version").slice(0, 7)).toEqual([
      "1||line 1",
      "2||line 2",
      "3||line 3",
      "4||line 4",
      "5||line 5",
      "6||line 6",
      "7||line 7",
    ]);
    expect(rows("Local draft")[0]).toBe("1||line 1");
    expect(rows("Server version").at(-1)).toBe("7 unchanged lines");
  });

  it("an insertion leaves an empty placeholder row on the old side so rows stay aligned", () => {
    setup("a\nb\n", "a\nnew\nb\n");
    expect(screen.getByRole("status").textContent).toBe("Lines added: 1, removed: 0");
    expect(rows("Server version")).toEqual(["1||a", "", "2||b"]);
    expect(rows("Local draft")).toEqual(["1||a", "2|+|new", "3||b"]);
  });

  it("identical texts: zero counts and one collapsed region", () => {
    setup("a\nb\n", "a\nb\n");
    expect(screen.getByRole("status").textContent).toBe("Lines added: 0, removed: 0");
    expect(rows("Server version")).toEqual(["2 unchanged lines"]);
  });

  it("empty texts render no rows", () => {
    setup("", "");
    expect(rows("Server version")).toEqual([]);
  });

  it("CRLF and BOM differences alone are not shown as changes: the summary says only line endings differ", () => {
    setup("\uFEFFa\r\nb\r\n", "a\nb\n");
    expect(screen.getByRole("status").textContent).toBe("Only line endings differ");
    expect(rows("Server version")).toEqual(["2 unchanged lines"]);
  });

  it("a BOM-only difference says so", () => {
    setup("\uFEFFa\nb\n", "a\nb\n");
    expect(screen.getByRole("status").textContent).toBe("Only the byte order mark (BOM) differs");
  });

  it("a real change next to an EOL change shows the line counts", () => {
    setup("a\r\nb\r\n", "a\nc\n");
    expect(screen.getByRole("status").textContent).toBe("Lines added: 1, removed: 1");
  });

  it("marks a changed last line without a trailing newline", () => {
    setup("a\nb\n", "a\nb");
    expect(rows("Local draft")).toEqual(["1||a", "2|+|b|No newline at end of file"]);
    expect(rows("Server version")).toEqual(["1||a", "2|−|b"]);
  });

  it("no final-newline note when neither side ends with one (e.g. a snippet)", () => {
    setup("a\nb", "a\nc");
    expect(rows("Server version")).toEqual(["1||a", "2|−|b"]);
    expect(rows("Local draft")).toEqual(["1||a", "2|+|c"]);
  });

  it("collapsed-region labels follow their own text direction (UI text inside the LTR code pane)", () => {
    setup(text(20), text(20, { 9: "changed" }));
    const gaps = [...document.querySelectorAll("button, div[aria-hidden='true']")].filter((el) => el.textContent?.includes("unchanged"));
    expect(gaps.length).toBeGreaterThan(0);
    for (const el of gaps) expect(el.getAttribute("dir")).toBe("auto");
  });

  it("RTL lines get dir=auto inside LTR, keyboard-focusable panes", () => {
    setup("שלום\n", "مرحبا\n");
    const line = [...pane("Local draft").querySelectorAll("span[dir]")].map((s) => [s.getAttribute("dir"), s.textContent]);
    expect(line).toEqual([["auto", "مرحبا"]]);
    for (const name of ["Server version", "Local draft"]) {
      expect(pane(name).getAttribute("dir")).toBe("ltr");
      expect(pane(name).tabIndex).toBe(0);
    }
  });

  it("scrolling one pane scrolls the other", async () => {
    setup(text(50), text(50, { 0: "x", 49: "y" }));
    const left = pane("Server version");
    left.scrollTop = 80;
    left.scrollLeft = 12;
    await fireEvent.scroll(left);
    expect(pane("Local draft").scrollTop).toBe(80);
    expect(pane("Local draft").scrollLeft).toBe(12);
  });

  it("too many changes: a notice and the full texts", () => {
    const before = Array.from({ length: 12_000 }, (_, i) => `a${i}`).join("\n");
    const after = Array.from({ length: 12_000 }, (_, i) => `b${i}`).join("\n");
    setup(before, after);
    expect(screen.getByRole("status").textContent).toBe("Too many changes to display");
    const pres = [...document.querySelectorAll("pre")];
    expect(pres.map((p) => p.textContent?.length)).toEqual([before.length, after.length]);
    expect(pres.every((p) => p.tabIndex === 0)).toBe(true);
  });

  it("defaults to Unified view with wrapping enabled, keeping a saved Split/no-wrap preference", () => {
    render(DiffView, { before: "a\nold long line\nb\n", after: "a\nnew long line\nb\n", beforeLabel: "Server version", afterLabel: "Local draft" });
    expect(screen.getByRole("button", { name: "Unified" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Split" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: "Wrap" }).getAttribute("aria-pressed")).toBe("true");
    const region = screen.getByRole("region", { name: "Server version → Local draft" });
    expect(region.querySelector(".whitespace-pre-wrap")).not.toBeNull();
  });

  it("Unified view groups removed/added lines with dual line numbers, line selection, and localStorage persistence", async () => {
    const onSelectLine = vi.fn();
    render(DiffView, {
      before: "keep\nold1\nold2\nend\n",
      after: "keep\nnew1\nnew2\nend\n",
      beforeLabel: "HEAD",
      afterLabel: "Working tree",
      onSelectLine,
    });
    const splitBtn = screen.getByRole("button", { name: "Split" });
    const unifiedBtn = screen.getByRole("button", { name: "Unified" });
    expect(unifiedBtn.getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(splitBtn);
    expect(splitBtn.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("xaxa.diffMode")).toBe("split");
    await fireEvent.click(unifiedBtn);
    expect(unifiedBtn.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("xaxa.diffMode")).toBe("unified");

    const region = screen.getByRole("region", { name: "HEAD → Working tree" });
    const list = region.querySelector("div.overflow-auto") as HTMLElement;
    const lineRows = [...list.children].map((el) => [...el.children].map((c) => c.textContent).join("|"));
    expect(lineRows).toEqual([
      "1|1||keep",
      "2||−|old1",
      "3||−|old2",
      "|2|+|new1",
      "|3|+|new2",
      "4|4||end",
    ]);

    const addedBtn = region.querySelector<HTMLButtonElement>('[data-diff-line="right:2"]')!;
    await fireEvent.click(addedBtn);
    expect(onSelectLine).toHaveBeenCalledWith({ side: "right", line: 2, text: "new1" });
    expectAccessibleNames(document.body);
  });

  it("Wrap toggle switches Split mode into an aligned 2-column wrapped grid and persists preference", async () => {
    setup("a\nold long line\nb\n", "a\nnew long line\nb\n");
    const wrapBtn = screen.getByRole("button", { name: "Wrap" });
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(wrapBtn);
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("xaxa.diffWrap")).toBe("1");

    const region = screen.getByRole("region", { name: "Server version / Local draft" });
    expect(region.querySelector(".whitespace-pre-wrap")).not.toBeNull();
    expectAccessibleNames(document.body);
  });

  it("a long file shows its first lines at once and the rest in steps", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      render(DiffView, { before: "", after: text(1000), beforeLabel: "HEAD", afterLabel: "Working tree" });
      const shown = () => screen.getByRole("group", { name: "HEAD → Working tree" }).children.length;
      expect(shown()).toBe(200);
      screen.getByText("Lines added: 1000, removed: 0");
      for (let i = 0; i < 5; i++) {
        vi.advanceTimersByTime(20);
        flushSync();
      }
      expect(shown()).toBe(1000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
