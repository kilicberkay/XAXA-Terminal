import { render } from "@testing-library/svelte";
import { expect, it } from "vitest";
import Icon from "./Icon.svelte";

it("ikon svg olarak çizilir ve ekran okuyucudan gizlenir", () => {
  const { container } = render(Icon, { name: "search" });
  const svg = container.querySelector("svg");
  expect(svg).not.toBeNull();
  expect(svg?.getAttribute("aria-hidden")).toBe("true");
});
