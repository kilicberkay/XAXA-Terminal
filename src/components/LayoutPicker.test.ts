import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { describe, expect, it, vi } from "vitest";
import { app, openLocal } from "../lib/app.svelte";
import LayoutPicker from "./LayoutPicker.svelte";

describe("LayoutPicker", () => {
  it("opens on click, updates when a layout is picked and closes with Escape", async () => {
    app.tabs = [];
    app.order = [];
    app.activeId = null;
    openLocal(null);
    const tab = app.tabs[0];

    render(LayoutPicker, { tab });
    const btn = screen.getByRole("button", { name: "Pane layout" });
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(btn.getAttribute("aria-haspopup")).toBe("dialog");

    await fireEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    const group = screen.getByRole("dialog", { name: "Pane layout" });
    expect(btn.getAttribute("aria-controls")).toBe(group.id);

    await fireEvent.keyDown(group, { key: "Escape" });
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog", { name: "Pane layout" })).toBeNull();
  });

  it("clicking a grid layout updates the tab and closes", async () => {
    app.tabs = [];
    app.order = [];
    app.activeId = null;
    openLocal(null);
    const tab = app.tabs[0];

    render(LayoutPicker, { tab });
    const opener = screen.getByRole("button", { name: "Pane layout" });
    await fireEvent.click(opener);
    const grid2x2 = screen.getByRole("button", { name: /2.*×.*2/i });
    grid2x2.focus();
    await fireEvent.click(grid2x2);
    expect(tab.layout).toEqual({ cols: 2, rows: 2 });
    expect(screen.queryByRole("dialog", { name: "Pane layout" })).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("keyboard: focus does not open it; Enter or ArrowDown does; the grid is one tab stop; arrows move; Enter picks", async () => {
    app.tabs = [];
    app.order = [];
    app.activeId = null;
    openLocal(null);
    const tab = app.tabs[0];

    render(LayoutPicker, { tab });
    const opener = screen.getByRole("button", { name: "Pane layout" });
    opener.focus();
    await fireEvent.focus(opener);
    expect(opener.getAttribute("aria-expanded")).toBe("false");
    // Enter on a button is a click
    await fireEvent.click(opener);
    expect(opener.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Single pane" }));
    await fireEvent.click(opener);
    expect(opener.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.keyDown(opener, { key: "ArrowDown" });
    await tick();
    const cells = screen.getAllByRole("button").filter((b) => b !== opener);
    // The current layout (single pane) is focused first
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Single pane" }));
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(cells[1]);
    // One tab stop: the focused cell
    await tick();
    expect(cells.filter((c) => c.tabIndex === 0)).toEqual([cells[1]]);
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(cells[6]);
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(cells[6]);
    await fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(cells[cells.length - 1]);
    await fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(cells[0]);
    // ArrowUp from the first row goes back to the button
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(opener);

    await fireEvent.keyDown(opener, { key: "ArrowDown" });
    await tick();
    const grid = screen.getByRole("button", { name: /2.*×.*2/i });
    grid.focus();
    await fireEvent.click(grid); // Enter on a button
    expect(tab.layout).toEqual({ cols: 2, rows: 2 });
    expect(screen.queryByRole("dialog", { name: "Pane layout" })).toBeNull();
    // Focus returns to the button without reopening the panel
    expect(document.activeElement).toBe(opener);
    expect(opener.getAttribute("aria-expanded")).toBe("false");
  });

  it.each([
    ["left", -126, 188, "136px"],
    ["right", 900, 1214, "-200px"],
    ["nowhere", 160, 474, ""],
  ])("a panel that would stick out on the %s moves back into the window", async (_side, left, right, moved) => {
    app.tabs = [];
    app.order = [];
    openLocal(null);
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left, right } as DOMRect);
    vi.stubGlobal("innerWidth", 1024);
    try {
      render(LayoutPicker, { tab: app.tabs[0] });
      await fireEvent.click(screen.getByRole("button", { name: "Pane layout" }));
      await tick();
      expect(screen.getByRole("dialog", { name: "Pane layout" }).style.translate).toBe(moved);
    } finally {
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("touch pointerenter does not open the menu", async () => {
    app.tabs = [];
    app.order = [];
    app.activeId = null;
    openLocal(null);
    const tab = app.tabs[0];

    render(LayoutPicker, { tab });
    const btn = screen.getByRole("button", { name: "Pane layout" });
    await fireEvent.pointerEnter(btn.parentElement!, { pointerType: "touch" });
    expect(btn.getAttribute("aria-expanded")).toBe("false");
  });
});
