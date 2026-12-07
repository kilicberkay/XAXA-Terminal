import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { describe, expect, it, vi } from "vitest";
import { expectAccessibleNames } from "./test-utils";
import ContextMenu, { type MenuItem } from "./ContextMenu.svelte";

function setup(extra: Partial<MenuItem>[] = []) {
  const runs = { a: vi.fn(), b: vi.fn(), c: vi.fn() };
  const items: MenuItem[] = [
    { label: "Edit", icon: "edit", run: runs.a },
    { label: "Copy path", icon: "copy", sep: true, run: runs.b },
    { label: "Delete", icon: "trash", danger: true, run: runs.c },
    ...(extra as MenuItem[]),
  ];
  const onclose = vi.fn();
  const r = render(ContextMenu, { x: 40, y: 50, items, onclose });
  return { ...r, runs, onclose };
}

const item = (name: string) => screen.getByRole("menuitem", { name });

describe("ContextMenu", () => {
  it("shows items in order, marks the separator and the danger item, focuses the first item", async () => {
    setup();
    await tick();
    const menu = screen.getByRole("menu");
    expect(screen.getAllByRole("menuitem").map((b) => b.textContent?.trim())).toEqual(["Edit", "Copy path", "Delete"]);
    expect(screen.getAllByRole("separator")).toHaveLength(1);
    expect(item("Delete").className).toContain("menu-item-danger");
    expect(document.activeElement).toBe(item("Edit"));
    expect(menu.style.left).toBe("40px");
    expect(menu.style.top).toBe("50px");
    expectAccessibleNames(document.body);
  });

  it("clicking an item closes the menu and runs only that item's action", async () => {
    const { runs, onclose } = setup();
    await fireEvent.click(item("Copy path"));
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(runs.b).toHaveBeenCalledTimes(1);
    expect(runs.a).not.toHaveBeenCalled();
    expect(runs.c).not.toHaveBeenCalled();
  });

  it("on close, focus returns to the opener; new focus outside the menu is left alone", async () => {
    const opener = document.createElement("button");
    const other = document.createElement("input");
    document.body.append(opener, other);
    opener.focus();
    const first = setup();
    await tick();
    expect(document.activeElement).toBe(item("Edit"));
    first.unmount();
    expect(document.activeElement).toBe(opener);

    // If the action focused another element (e.g. an opened dialog), focus is not taken back.
    const second = setup();
    await tick();
    other.focus();
    second.unmount();
    expect(document.activeElement).toBe(other);
    opener.remove();
    other.remove();
  });

  it("arrow keys wrap around, Home/End go to the ends", async () => {
    setup();
    await tick();
    const menu = screen.getByRole("menu");
    await fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Copy path"));
    await fireEvent.keyDown(menu, { key: "ArrowDown" });
    await fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Edit"));
    await fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(item("Delete"));
    await fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(item("Edit"));
    await fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(item("Delete"));
  });

  it.each(["Escape", "Tab"])("%s closes the menu without running an action", async (key) => {
    const { runs, onclose } = setup();
    await tick();
    await fireEvent.keyDown(screen.getByRole("menu"), { key });
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(runs.a).not.toHaveBeenCalled();
  });

  it("Esc does not propagate to listeners below", async () => {
    setup();
    await tick();
    const outer = vi.fn();
    document.body.addEventListener("keydown", outer);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    document.body.removeEventListener("keydown", outer);
    expect(outer).not.toHaveBeenCalled();
  });

  it("clicking outside closes, clicking inside does not", async () => {
    const { onclose } = setup();
    await fireEvent.pointerDown(item("Edit"));
    expect(onclose).not.toHaveBeenCalled();
    await fireEvent.pointerDown(document.body);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("closes when the window loses focus or is resized", async () => {
    const { onclose } = setup();
    await fireEvent.blur(window);
    await fireEvent(window, new Event("resize"));
    expect(onclose).toHaveBeenCalledTimes(2);
  });
});
