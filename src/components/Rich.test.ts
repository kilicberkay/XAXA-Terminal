import { render } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import Rich from "./Rich.svelte";

const html = (el: Element) => el.innerHTML.replace(/<!---->/g, "");

describe("Rich", () => {
  it("wraps the marked parts in the given element, with no extra whitespace", () => {
    const { container } = render(Rich, { key: "settings.currentVersion", params: { version: "v1.2.3" }, tag: "span", tagClass: "font-mono", dir: "ltr" });
    expect(html(container)).toBe('Current version: <span class="font-mono" dir="ltr">v1.2.3</span>');
  });

  it("defaults to <strong> without class or dir", () => {
    const { container } = render(Rich, { key: "security.khRemoveConfirm", params: { host: "203.0.113.5", algorithm: "ssh-ed25519" } });
    expect(container.querySelectorAll("strong:not([class]):not([dir])").length).toBe(2);
    expect(container.textContent).not.toMatch(/<|>/);
  });
});
