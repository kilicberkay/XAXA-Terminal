import { render } from "@testing-library/svelte";
import { expect, it } from "vitest";
import Icon from "./Icon.svelte";

it("icon renders as svg and is hidden from screen readers", () => {
  const { container } = render(Icon, { name: "search" });
  const svg = container.querySelector("svg");
  expect(svg).not.toBeNull();
  expect(svg?.getAttribute("aria-hidden")).toBe("true");
});
