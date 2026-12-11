import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defaultRules } from "../lib/keywordHighlight";
import { settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import { useNodeRegexWorker } from "../lib/test-utils";
import HighlightSettings from "./HighlightSettings.svelte";

const patterns = () => screen.getAllByRole("textbox", { name: /^Pattern of rule/ }) as HTMLInputElement[];
const rule = (n: number) => within(screen.getByRole("listitem", { name: `Rule ${n}` }));
const colored = () => [...document.querySelectorAll("span[style^='color']")].map((s) => s.textContent);

let stopWorkers: () => Promise<void>;
beforeAll(async () => {
  stopWorkers = await useNodeRegexWorker();
});
afterAll(() => stopWorkers());

beforeEach(() => {
  settings.keywordHighlight = false;
  settings.highlightRules = defaultRules();
});

describe("HighlightSettings", () => {
  it("toggles the feature; off by default with a note", async () => {
    render(HighlightSettings);
    const sw = screen.getByRole("switch", { name: "Highlight keywords" }) as HTMLInputElement;
    expect(sw.checked).toBe(false);
    expect(screen.getByText(/Highlighting is off/)).toBeTruthy();
    await fireEvent.click(sw);
    expect(settings.keywordHighlight).toBe(true);
    expect(screen.queryByText(/Highlighting is off/)).toBeNull();
  });

  it("the preview colors matches of the default rules", async () => {
    render(HighlightSettings);
    await waitFor(() => expect(colored()).toEqual(["WARN", "failed", "OK"]));
  });

  it("an invalid regex shows its error after blur, not while typing", async () => {
    render(HighlightSettings);
    await fireEvent.click(rule(1).getByRole("checkbox", { name: "Regular expression" }));
    const input = patterns()[0];
    await fireEvent.input(input, { target: { value: "(fail" } });
    expect(input.getAttribute("aria-invalid")).toBe("false");
    await fireEvent.blur(input);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe("Invalid regular expression");
    // The broken rule is skipped, the others still color the preview
    await waitFor(() => expect(colored()).toEqual(["WARN", "OK"]));
  });

  it("a catastrophic regex is turned off (stays off when stored) until the pattern changes", async () => {
    render(HighlightSettings);
    await fireEvent.click(rule(1).getByRole("checkbox", { name: "Regular expression" }));
    const input = patterns()[0];
    await fireEvent.input(input, { target: { value: "(a|a)*b" } });
    await fireEvent.blur(input);
    await waitFor(() => expect(settings.highlightRules[0].slow).toBe(true), { timeout: 10_000 });
    expect(rule(1).getByText(/Too slow/)).toBeTruthy();
    await fireEvent.input(input, { target: { value: "fail(ed)?" } });
    expect(settings.highlightRules[0].slow).toBe(false);
    await fireEvent.blur(input);
    await waitFor(() => expect(colored()).toEqual(["WARN", "failed", "OK"]));
    expect(settings.highlightRules[0].slow).toBe(false);
  }, 30_000);

  it("add, reorder and delete rules; focus and announcements follow", async () => {
    render(HighlightSettings);
    await fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    await tick();
    expect(patterns()).toHaveLength(5);
    expect(document.activeElement).toBe(patterns()[4]);
    await fireEvent.input(patterns()[4], { target: { value: "timeout" } });
    await fireEvent.click(screen.getByRole("button", { name: "Move rule 5 up" }));
    await tick();
    expect(settings.highlightRules[3].pattern).toBe("timeout");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Move rule 4 up");
    expect(screen.getByText("Moved to position 4")).toBeTruthy();
    // Delete moves focus to the row that takes its place, the previous row at the end, Add when empty
    await fireEvent.click(screen.getByRole("button", { name: "Delete rule 4" }));
    await tick();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Delete rule 4");
    await fireEvent.click(screen.getByRole("button", { name: "Delete rule 4" }));
    await tick();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Delete rule 3");
    for (let n = 3; n > 0; n--) await fireEvent.click(screen.getByRole("button", { name: `Delete rule ${n}` }));
    await tick();
    expect(document.activeElement?.textContent).toBe("Add rule");
  });

  it("a deleted rule can be brought back in its place with Undo", async () => {
    toasts.splice(0);
    render(HighlightSettings);
    const before = settings.highlightRules.map((r) => r.id);
    await fireEvent.click(screen.getByRole("button", { name: "Delete rule 2" }));
    expect(settings.highlightRules.map((r) => r.id)).toEqual(before.filter((_, i) => i !== 1));
    const undo = toasts.find((x) => x.message === "Highlight rule removed");
    expect(undo?.action?.label).toBe("Undo");
    undo!.action!.run();
    expect(settings.highlightRules.map((r) => r.id)).toEqual(before);
    toasts.splice(0);
  });
});
