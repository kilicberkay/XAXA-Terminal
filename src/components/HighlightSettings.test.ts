import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { beforeEach, describe, expect, it } from "vitest";
import { defaultRules } from "../lib/keywordHighlight";
import { settings } from "../lib/settings.svelte";
import HighlightSettings from "./HighlightSettings.svelte";

const patterns = () => screen.getAllByRole("textbox", { name: "Pattern" }) as HTMLInputElement[];
const rule = (n: number) => within(screen.getByRole("listitem", { name: `Rule ${n}` }));

beforeEach(() => {
  settings.keywordHighlight = false;
  settings.highlightRules = defaultRules();
});

describe("HighlightSettings", () => {
  it("toggles the feature; off by default", async () => {
    render(HighlightSettings);
    const sw = screen.getByRole("switch", { name: "Highlight keywords" }) as HTMLInputElement;
    expect(sw.checked).toBe(false);
    await fireEvent.click(sw);
    expect(settings.keywordHighlight).toBe(true);
  });

  it("an invalid or catastrophic regex shows an inline error; the preview keeps working", async () => {
    render(HighlightSettings);
    const input = patterns()[0];
    await fireEvent.input(input, { target: { value: "(fail" } });
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(rule(1).getByRole("alert").textContent).toBe("Invalid regular expression");
    await fireEvent.input(input, { target: { value: "(e+)+" } });
    expect(rule(1).getByRole("alert").textContent).toMatch(/can freeze the terminal/);
    // The broken rule is skipped, the others still color the preview
    expect([...document.querySelectorAll("span[style^='color']")].map((s) => s.textContent)).toEqual(["WARN", "OK"]);
    await fireEvent.input(input, { target: { value: "fail" } });
    expect(rule(1).queryByRole("alert")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBe("false");
  });

  it("add, reorder and delete rules with focus kept on the controls", async () => {
    render(HighlightSettings);
    await fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    await tick();
    expect(patterns()).toHaveLength(4);
    expect(document.activeElement).toBe(patterns()[3]);
    await fireEvent.input(patterns()[3], { target: { value: "timeout" } });
    await fireEvent.click(rule(4).getByRole("button", { name: "Move up" }));
    await tick();
    expect(settings.highlightRules.map((r) => r.pattern)[2]).toBe("timeout");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Move up");
    await fireEvent.click(rule(3).getByRole("button", { name: "Delete rule" }));
    await tick();
    expect(settings.highlightRules.map((r) => r.id)).toEqual(["default-error", "default-warn", "default-ok"]);
    expect(rule(1).getByRole("button", { name: "Move up" })).toHaveProperty("disabled", true);
    expect(rule(3).getByRole("button", { name: "Move down" })).toHaveProperty("disabled", true);
  });
});
