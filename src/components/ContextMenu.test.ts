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

describe("ContextMenu — submenus, disabled items and filter", () => {
  function setupSub() {
    const pick = vi.fn();
    const items: MenuItem[] = [
      { label: "Edit", icon: "edit", run: vi.fn() },
      { label: "Off", icon: "x", disabled: true, run: pick },
      {
        label: "Color",
        icon: "check",
        children: [
          { label: "Red", icon: "check", swatch: "bg-red-500", run: () => pick("red") },
          { label: "Blue", icon: "check", run: () => pick("blue") },
        ],
      },
    ];
    const onclose = vi.fn();
    render(ContextMenu, { x: 0, y: 0, items, onclose });
    return { pick, onclose };
  }

  it("checked items are menuitemradio with aria-checked and stay keyboard-navigable", async () => {
    const pick = vi.fn();
    const items: MenuItem[] = [
      { label: "One", icon: "terminal", checked: true, run: () => pick(1) },
      { label: "Two", icon: "terminal", checked: false, run: () => pick(2) },
    ];
    render(ContextMenu, { x: 0, y: 0, items, onclose: vi.fn() });
    await tick();
    expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
    const radios = screen.getAllByRole("menuitemradio");
    expect(radios.map((r) => r.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    expect(document.activeElement).toBe(radios[0]);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(radios[1]);
    await fireEvent.click(radios[1]);
    expect(pick).toHaveBeenCalledWith(2);
  });

  it("a disabled item can't run and arrow keys skip it", async () => {
    const { pick, onclose } = setupSub();
    await tick();
    expect((item("Off") as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(item("Off"));
    expect(pick).not.toHaveBeenCalled();
    expect(onclose).not.toHaveBeenCalled();
    await fireEvent.keyDown(screen.getAllByRole("menu")[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Color"));
  });

  it("opens the submenu to the left of the main menu when there is no room at the right edge", async () => {
    setupSub();
    await tick();
    const right = window.innerWidth - 4;
    const rect = new DOMRect(right - 180, 40, 180, 120);
    const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
    try {
      await fireEvent.click(item("Color"));
      await tick();
      expect(screen.getAllByRole("menu")[1].style.left).toBe(`${rect.left - rect.width}px`);
    } finally {
      bounds.mockRestore();
    }
  });

  it("ArrowRight opens a submenu and focuses its first item; ArrowLeft closes it and focus goes back", async () => {
    setupSub();
    await tick();
    item("Color").focus();
    expect(item("Color").getAttribute("aria-haspopup")).toBe("menu");
    await fireEvent.keyDown(item("Color"), { key: "ArrowRight" });
    await tick();
    expect(item("Color").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByRole("menu")).toHaveLength(2);
    expect(document.activeElement).toBe(item("Red"));
    // Arrow keys stay inside the submenu
    await fireEvent.keyDown(item("Red"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Blue"));
    await fireEvent.keyDown(item("Blue"), { key: "ArrowLeft" });
    await tick();
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(document.activeElement).toBe(item("Color"));
  });

  it("Escape in a submenu closes only the submenu", async () => {
    const { onclose } = setupSub();
    await tick();
    await fireEvent.click(item("Color"));
    await tick();
    await fireEvent.keyDown(item("Red"), { key: "Escape" });
    await tick();
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(onclose).not.toHaveBeenCalled();
  });

  it("a submenu item runs its action and closes the whole menu", async () => {
    const { pick, onclose } = setupSub();
    await fireEvent.click(item("Color"));
    await tick();
    expect(item("Red").querySelector(".bg-red-500")).toBeTruthy();
    await fireEvent.click(item("Blue"));
    expect(pick).toHaveBeenCalledWith("blue");
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("long menus get a filter field matching label and hint; Enter runs the first match", async () => {
    const run = vi.fn();
    const items: MenuItem[] = Array.from({ length: 16 }, (_, i) => ({
      label: `host-${i}`,
      icon: "server",
      hint: i === 7 ? "Staging" : undefined,
      run: () => run(i),
    }));
    const onclose = vi.fn();
    render(ContextMenu, { x: 0, y: 0, items, onclose });
    await tick();
    const box = screen.getByRole("searchbox", { name: "Filter…" });
    expect(document.activeElement).toBe(box);
    await fireEvent.input(box, { target: { value: "stag" } });
    expect(screen.getAllByRole("menuitem").map((b) => b.textContent?.trim())).toEqual(["host-7 Staging"]);
    await fireEvent.keyDown(box, { key: "Enter" });
    expect(run).toHaveBeenCalledWith(7);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("in the filter, Enter opens the first enabled submenu and does not run the next command", async () => {
    const run = vi.fn();
    setup([
      { label: "Host offline", icon: "server", disabled: true },
      { label: "Host group", icon: "server", children: [{ label: "Staging", icon: "server" }] },
      ...Array.from({ length: 11 }, (_, i): MenuItem => ({ label: `Host ${i}`, icon: "server", run })),
    ]);
    const box = screen.getByRole("searchbox");
    await fireEvent.input(box, { target: { value: "host" } });
    await fireEvent.keyDown(box, { key: "Enter" });
    expect(run).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(item("Staging"));
    await fireEvent.keyDown(item("Staging"), { key: "Escape" });
    expect(document.activeElement).toBe(box);
  });

  it("while typing with an IME, Enter, Escape and arrow keys do not affect the menu", async () => {
    const { runs, onclose } = setup(Array.from({ length: 13 }, () => ({ label: "Host", icon: "server" })));
    const box = screen.getByRole("searchbox");
    for (const key of ["ArrowDown", "Enter", "Escape"]) {
      await fireEvent.keyDown(box, { key, isComposing: true });
    }
    expect(document.activeElement).toBe(box);
    expect(runs.a).not.toHaveBeenCalled();
    expect(onclose).not.toHaveBeenCalled();
  });

  it("the menu can be closed with Escape when all options are disabled", async () => {
    const onclose = vi.fn();
    render(ContextMenu, { x: 0, y: 0, items: [{ label: "Off", icon: "x", disabled: true }], onclose });
    await tick();
    const menu = screen.getByRole("menu");
    expect(document.activeElement).toBe(menu);
    await fireEvent.keyDown(menu, { key: "Escape" });
    expect(onclose).toHaveBeenCalledOnce();
  });

  it("short menus have no filter field", () => {
    setup();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("a 15-item menu (e.g. a session row) has no filter field and focuses its first item", async () => {
    const items: MenuItem[] = Array.from({ length: 15 }, (_, i) => ({ label: `item-${i}`, icon: "server", run: vi.fn() }));
    render(ContextMenu, { x: 0, y: 0, items, onclose: vi.fn() });
    await tick();
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(document.activeElement).toBe(item("item-0"));
  });

  it("typing a letter moves focus to the next item starting with it, wrapping around", async () => {
    setup([{ label: "Duplicate", icon: "copy", run: vi.fn() }]);
    await tick();
    const menu = screen.getByRole("menu");
    await fireEvent.keyDown(menu, { key: "d" });
    expect(document.activeElement).toBe(item("Delete"));
    await fireEvent.keyDown(menu, { key: "D" });
    expect(document.activeElement).toBe(item("Duplicate"));
    await fireEvent.keyDown(menu, { key: "d" });
    expect(document.activeElement).toBe(item("Delete"));
    await fireEvent.keyDown(menu, { key: "c" });
    expect(document.activeElement).toBe(item("Copy path"));
    await fireEvent.keyDown(menu, { key: "z" });
    expect(document.activeElement).toBe(item("Copy path"));
  });

  // Heights in the 768 px window of jsdom; the menu is 500 px high
  it.each([
    ["room below", 40, 68, { top: "70px", max: "694px" }],
    ["too little room below, more above", 700, 728, { top: "196px", max: "692px" }],
    ["too little room on both sides, more below", 300, 328, { top: "330px", max: "434px" }],
    ["too little room on both sides, more above", 450, 478, { top: "4px", max: "442px" }],
  ])("never covers its own button: %s", async (_name, top, bottom, want) => {
    const button = document.createElement("button");
    button.getBoundingClientRect = () => ({ top, bottom, left: 100, right: 128, width: 28, height: 28 }) as DOMRect;
    vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 200, height: 500 } as DOMRect);
    const items: MenuItem[] = [{ label: "Edit", icon: "edit", run: vi.fn() }];
    const props = { x: 100, y: bottom + 2, items, onclose: vi.fn() };
    try {
      const { unmount } = render(ContextMenu, { ...props, button });
      await tick();
      const style = screen.getByRole("menu").style;
      expect({ top: style.top, max: style.maxHeight }).toEqual(want);
      unmount();
      // At the pointer (no button) it moves up as far as it needs
      render(ContextMenu, props);
      await tick();
      expect(screen.getByRole("menu").style.top).toBe(`${Math.min(bottom + 2, 264)}px`);
      expect(screen.getByRole("menu").style.maxHeight).toBe("");
    } finally {
      vi.restoreAllMocks();
    }
  });
});
