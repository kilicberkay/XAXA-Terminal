import { render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

// jsdom has no matchMedia; settings.svelte calls it when the module loads
vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

import { settings } from "../lib/settings.svelte";
import StatusDot from "./StatusDot.svelte";

afterEach(() => {
  settings.animateStatus = true;
});

const shape = (svg: SVGElement) => [...svg.children].map((c) => c.tagName.toLowerCase()).join(",");

describe("StatusDot", () => {
  it.each([
    ["blocked", 10, "circle,circle,circle", "Waiting"],
    ["working", 10, "circle", "Working"],
    ["done", 10, "circle", "Done"],
    ["error", 10, "rect", "Error"],
    ["error", 8, "path", "Error"],
    ["idle", 10, "circle", "Ready"],
  ] as const)("%s at %ipx draws %s with a screen reader label", (state, size, tags, label) => {
    const { container } = render(StatusDot, { state, size });
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("width")).toBe(String(size));
    expect(shape(svg)).toBe(tags);
    expect(container.querySelector(".sr-only")!.textContent).toBe(label);
  });

  it("strokes stay 1.5px at both sizes", () => {
    const at = (size: 10 | 8) => render(StatusDot, { state: "idle", size }).container.querySelector("circle")!.getAttribute("stroke-width");
    expect(at(10)).toBe("1.5");
    expect(at(8)).toBe("1.875");
  });

  it("working is a ¾ arc and done is filled; idle is a hollow ring", () => {
    const arc = render(StatusDot, { state: "working" }).container.querySelector("circle")!;
    expect(arc.getAttribute("stroke-dasharray")).toBe("20 6.7");
    expect(render(StatusDot, { state: "done" }).container.querySelector("circle")!.getAttribute("fill")).toBe("currentColor");
    expect(render(StatusDot, { state: "idle" }).container.querySelector("circle")!.getAttribute("fill")).toBe("none");
  });

  it("waiting pulses a halo and working spins, both phase-locked to the document clock", () => {
    const blocked = render(StatusDot, { state: "blocked" }).container;
    const halo = blocked.querySelector<SVGElement>(".halo")!;
    expect(halo).not.toBeNull();
    expect(halo.style.animationDelay).toMatch(/^-[\d.]+ms$/);
    const working = render(StatusDot, { state: "working" }).container.querySelector("svg")!;
    expect(working.classList.contains("spin")).toBe(true);
    expect(working.style.animationDelay).toMatch(/^-[\d.]+ms$/);
  });

  it("no animation when the setting is off or the caller keeps the dot still", () => {
    settings.animateStatus = false;
    for (const state of ["blocked", "working"] as const) {
      const { container } = render(StatusDot, { state });
      expect(container.querySelector(".halo, .spin")).toBeNull();
    }
    settings.animateStatus = true;
    const still = render(StatusDot, { state: "blocked", animate: false }).container;
    expect(still.querySelector(".halo")).toBeNull();
    // The static shape is still there: ring + centre dot
    expect(shape(still.querySelector("svg")!)).toBe("circle,circle");
  });

  it("the tooltip adds why it waits and a fallback source, not OSC 7501", () => {
    const tip = (props: Record<string, unknown>) => render(StatusDot, { state: "blocked", ...props }).container.querySelector("[title]")!.getAttribute("title");
    expect(tip({ kind: "permission", source: "osc7501" })).toBe("Waiting · Needs approval");
    expect(tip({ source: "command" })).toBe("Waiting · long command");
    expect(tip({ title: "2 waiting" })).toBe("2 waiting");
  });
});
