import { fireEvent, render, screen } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import { app, openLocal } from "../lib/app.svelte";
import LayoutPicker from "./LayoutPicker.svelte";

describe("LayoutPicker", () => {
  it("tıklayınca açılır, düzen seçilince güncellenir ve Escape ile kapanır", async () => {
    app.tabs = [];
    app.order = [];
    app.activeId = null;
    openLocal(null);
    const tab = app.tabs[0];

    render(LayoutPicker, { tab });
    const btn = screen.getByRole("button", { name: "Bölme düzeni" });
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(btn.getAttribute("aria-haspopup")).toBe("true");

    await fireEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    const group = screen.getByRole("group", { name: "Bölme düzeni" });
    expect(btn.getAttribute("aria-controls")).toBe(group.id);

    await fireEvent.keyDown(group, { key: "Escape" });
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("group", { name: "Bölme düzeni" })).toBeNull();
  });

  it("bir ızgara düzenine tıklayınca sekmeyi günceller ve kapatır", async () => {
    app.tabs = [];
    app.order = [];
    app.activeId = null;
    openLocal(null);
    const tab = app.tabs[0];

    render(LayoutPicker, { tab });
    const opener = screen.getByRole("button", { name: "Bölme düzeni" });
    await fireEvent.click(opener);
    const grid2x2 = screen.getByRole("button", { name: /2.*×.*2/i });
    grid2x2.focus();
    await fireEvent.click(grid2x2);
    expect(tab.layout).toEqual({ cols: 2, rows: 2 });
    expect(screen.queryByRole("group", { name: "Bölme düzeni" })).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("dokunmatik pointerenter menüyü açmaz", async () => {
    app.tabs = [];
    app.order = [];
    app.activeId = null;
    openLocal(null);
    const tab = app.tabs[0];

    render(LayoutPicker, { tab });
    const btn = screen.getByRole("button", { name: "Bölme düzeni" });
    await fireEvent.pointerEnter(btn.parentElement!, { pointerType: "touch" });
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    void vi;
  });
});
