import { describe, expect, it } from "vitest";
import { ACCENT_VARS, accentVars, contrast, DEFAULT_ACCENT, validAccent } from "./accent";

describe("accentVars", () => {
  it("the default, empty and invalid colours set nothing", () => {
    for (const c of ["", DEFAULT_ACCENT, DEFAULT_ACCENT.toUpperCase(), "red", "#12345", "#12345g", "url(x)"]) {
      expect(accentVars(c)).toEqual({});
    }
    expect(validAccent("#00AAff")).toBe(true);
    expect(validAccent("#00aaff;")).toBe(false);
  });

  it.each(["#000000", "#ffffff", "#ffff00", "#0000ff", "#1e3a8a", "#22c55e", "#7c3aed", "#ff0000", "#808080"])(
    "%s keeps text and controls readable in both themes",
    (c) => {
      const v = accentVars(c);
      expect(Object.keys(v)).toEqual(ACCENT_VARS);
      const base = v["--color-primary-500"];
      const strong = v["--color-primary-700"];
      // Dark theme: accent text on surface / raised
      expect(contrast(base, "#17171d")).toBeGreaterThanOrEqual(4.5);
      expect(contrast(base, "#202027")).toBeGreaterThanOrEqual(4.5);
      // Light theme: switches and borders on white
      expect(contrast(base, "#ffffff")).toBeGreaterThanOrEqual(3);
      // Light theme links on the page, white text on primary buttons and their hover
      expect(contrast(strong, "#f4f4f6")).toBeGreaterThanOrEqual(4.5);
      expect(contrast(strong, "#ffffff")).toBeGreaterThanOrEqual(4.5);
      expect(contrast(v["--btn-primary-hover"], "#ffffff")).toBeGreaterThanOrEqual(4.5);
      expect(v["--primary-rgb"]).toMatch(/^\d{1,3} \d{1,3} \d{1,3}$/);
    },
  );

  it("a colour that already fits is kept", () => {
    expect(accentVars("#4a90e2")["--color-primary-500"]).toBe("#4a90e2");
  });
});
