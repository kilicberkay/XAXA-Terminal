import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { describe, expect, it, vi } from "vitest";
import { expectAccessibleNames } from "./test-utils";
import ContextMenu, { type MenuItem } from "./ContextMenu.svelte";

function setup(extra: Partial<MenuItem>[] = []) {
  const runs = { a: vi.fn(), b: vi.fn(), c: vi.fn() };
  const items: MenuItem[] = [
    { label: "Düzenle", icon: "edit", run: runs.a },
    { label: "Yolu kopyala", icon: "copy", sep: true, run: runs.b },
    { label: "Sil", icon: "trash", danger: true, run: runs.c },
    ...(extra as MenuItem[]),
  ];
  const onclose = vi.fn();
  const r = render(ContextMenu, { x: 40, y: 50, items, onclose });
  return { ...r, runs, onclose };
}

const item = (name: string) => screen.getByRole("menuitem", { name });

describe("ContextMenu", () => {
  it("öğeleri sırayla gösterir, ayırıcıyı ve tehlikeli öğeyi işaretler, ilk öğeye odaklanır", async () => {
    setup();
    await tick();
    const menu = screen.getByRole("menu");
    expect(screen.getAllByRole("menuitem").map((b) => b.textContent?.trim())).toEqual(["Düzenle", "Yolu kopyala", "Sil"]);
    expect(screen.getAllByRole("separator")).toHaveLength(1);
    expect(item("Sil").className).toContain("menu-item-danger");
    expect(document.activeElement).toBe(item("Düzenle"));
    expect(menu.style.left).toBe("40px");
    expect(menu.style.top).toBe("50px");
    expectAccessibleNames(document.body);
  });

  it("öğeye tıklamak menüyü kapatır ve yalnızca o öğenin eylemini çalıştırır", async () => {
    const { runs, onclose } = setup();
    await fireEvent.click(item("Yolu kopyala"));
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(runs.b).toHaveBeenCalledTimes(1);
    expect(runs.a).not.toHaveBeenCalled();
    expect(runs.c).not.toHaveBeenCalled();
  });

  it("kapanınca odak menüyü açan öğeye döner; menü dışındaki yeni odağa dokunmaz", async () => {
    const opener = document.createElement("button");
    const other = document.createElement("input");
    document.body.append(opener, other);
    opener.focus();
    const first = setup();
    await tick();
    expect(document.activeElement).toBe(item("Düzenle"));
    first.unmount();
    expect(document.activeElement).toBe(opener);

    // Eylem başka bir öğeye odaklandıysa (ör. açılan diyalog) odak geri alınmaz.
    const second = setup();
    await tick();
    other.focus();
    second.unmount();
    expect(document.activeElement).toBe(other);
    opener.remove();
    other.remove();
  });

  it("ok tuşları döngüsel gezinir, Home/End uçlara gider", async () => {
    setup();
    await tick();
    const menu = screen.getByRole("menu");
    await fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Yolu kopyala"));
    await fireEvent.keyDown(menu, { key: "ArrowDown" });
    await fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(item("Düzenle"));
    await fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(item("Sil"));
    await fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(item("Düzenle"));
    await fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(item("Sil"));
  });

  it.each(["Escape", "Tab"])("%s menüyü kapatır, eylem çalışmaz", async (key) => {
    const { runs, onclose } = setup();
    await tick();
    await fireEvent.keyDown(screen.getByRole("menu"), { key });
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(runs.a).not.toHaveBeenCalled();
  });

  it("Esc alttaki dinleyicilere yayılmaz", async () => {
    setup();
    await tick();
    const outer = vi.fn();
    document.body.addEventListener("keydown", outer);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    document.body.removeEventListener("keydown", outer);
    expect(outer).not.toHaveBeenCalled();
  });

  it("dışarıya tıklamak kapatır, menü içine tıklamak kapatmaz", async () => {
    const { onclose } = setup();
    await fireEvent.pointerDown(item("Düzenle"));
    expect(onclose).not.toHaveBeenCalled();
    await fireEvent.pointerDown(document.body);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("pencere odağı kaybedince veya yeniden boyutlanınca kapanır", async () => {
    const { onclose } = setup();
    await fireEvent.blur(window);
    await fireEvent(window, new Event("resize"));
    expect(onclose).toHaveBeenCalledTimes(2);
  });
});
