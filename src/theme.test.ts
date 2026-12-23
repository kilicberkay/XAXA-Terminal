import { afterEach, expect, it } from "vitest";
import html from "../index.html?raw";
import script from "../public/theme.js?raw";

/** Runs the script of index.html with the given settings record; `system`: the OS prefers dark. */
function dark(settings: string | null, system: boolean): boolean {
  document.documentElement.className = "";
  const storage = { getItem: (key: string) => (key === "xaxa.settings" ? settings : null) };
  new Function("localStorage", "matchMedia", script)(storage, () => ({ matches: system }));
  return document.documentElement.classList.contains("dark");
}

afterEach(() => {
  document.documentElement.className = "";
});

it("opens in the theme of the settings", () => {
  for (const system of [true, false]) {
    expect(dark('{"theme":"dark"}', system)).toBe(true);
    expect(dark('{"theme":"light"}', system)).toBe(false);
    expect(dark('{"theme":"system"}', system)).toBe(system);
  }
});

it("without usable settings opens in the theme of the system", () => {
  for (const system of [true, false]) {
    for (const settings of [null, "", "{broken", "null", "[]", "5", '{"theme":7}']) expect(dark(settings, system)).toBe(system);
  }
});

it("works when the storage is blocked", () => {
  const blocked = Object.defineProperty({}, "localStorage", {
    get: () => {
      throw new DOMException("denied", "SecurityError");
    },
  });
  // `with` reads localStorage where the script does, like the real getter
  new Function("window", "matchMedia", `with (window) {${script}}`)(blocked, () => ({ matches: true }));
  expect(document.documentElement.classList.contains("dark")).toBe(true);
});

it("runs before the page is drawn", () => {
  expect(html.indexOf('<script src="/theme.js"></script>')).toBeGreaterThan(0);
  expect(html.indexOf("theme.js")).toBeLessThan(html.indexOf("<body>"));
});
