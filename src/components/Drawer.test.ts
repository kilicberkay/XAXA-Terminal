import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// settings.svelte.ts (via app.svelte.ts) needs matchMedia when it loads; jsdom has none
vi.hoisted(() => {
  window.matchMedia ??= ((media: string) => ({
    matches: false,
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

import { closeDrawer, drawer, openDrawer } from "../lib/drawer.svelte";
import { isRtl, loadLocale } from "../lib/i18n.svelte";
import { settings } from "../lib/settings.svelte";
import Drawer from "./Drawer.svelte";
import { clearMocks, expectAccessibleNames, mockApi } from "./test-utils";

const content = createRawSnippet(() => ({ render: () => "<div><button>First</button><input aria-label='Field' /></div>" }));

function renderDrawer() {
  const onclose = vi.fn(() => closeDrawer());
  const r = render(Drawer, { title: "Snippets", onclose, children: content });
  return { onclose, ...r };
}

beforeEach(() => {
  mockApi();
  localStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
});

afterEach(() => {
  clearMocks();
  drawer.open = null;
  document.body.innerHTML = "";
});

describe("Drawer", () => {
  it("is a labelled region; focus moves to the first field on open", () => {
    renderDrawer();
    const aside = document.getElementById("app-drawer")!;
    expect(aside.getAttribute("aria-labelledby")).toBe(screen.getByRole("heading", { name: "Snippets" }).id);
    expect(document.activeElement).toBe(screen.getByLabelText("Field"));
    expectAccessibleNames(aside);
  });

  it("starts at a list's row, never at the resize bar", () => {
    const rows = createRawSnippet(() => ({
      render: () => '<div><div role="separator" tabindex="0"></div><button>Pause</button><div role="listitem" tabindex="0">a.txt</div></div>',
    }));
    const { unmount } = render(Drawer, { title: "Transfers", onclose: () => {}, children: rows });
    expect(document.activeElement?.textContent).toBe("a.txt");
    unmount();
    const empty = createRawSnippet(() => ({ render: () => '<div><div role="separator" tabindex="0"></div><button>Pause</button></div>' }));
    render(Drawer, { title: "Transfers", onclose: () => {}, children: empty });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Pause" }));
  });

  it("a small window narrows the drawer only while it is small", async () => {
    localStorage.setItem("xaxa.drawerWidth", "600");
    renderDrawer();
    const width = () => document.getElementById("app-drawer")!.style.width;
    const wide = width();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 500 });
    await fireEvent(window, new Event("resize"));
    expect(width()).not.toBe(wide);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
    await fireEvent(window, new Event("resize"));
    expect(width()).toBe(wide);
  });

  it("Esc closes the drawer and returns focus to the element focused before it opened", async () => {
    const trigger = document.createElement("button");
    document.body.append(trigger);
    trigger.focus();
    openDrawer("snippets");
    const { onclose } = renderDrawer();
    expect(document.activeElement).not.toBe(trigger);
    await fireEvent.keyDown(screen.getByLabelText("Field"), { key: "Escape" });
    expect(onclose).toHaveBeenCalledOnce();
    expect(drawer.open).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("falls back to the footer toggle when the saved element is gone", () => {
    const gone = document.createElement("button");
    document.body.append(gone);
    gone.focus();
    openDrawer("history");
    gone.remove();
    const toggle = document.createElement("button");
    toggle.dataset.drawerToggle = "history";
    document.body.append(toggle);
    closeDrawer();
    expect(document.activeElement).toBe(toggle);
  });

  it("Esc inside a nested dialog (e.g. the snippet editor) leaves the drawer open", async () => {
    const onclose = vi.fn();
    const nested = createRawSnippet(() => ({ render: () => "<div><dialog open><input aria-label='Nested' /></dialog></div>" }));
    render(Drawer, { title: "Snippets", onclose, children: nested });
    await fireEvent.keyDown(screen.getByLabelText("Nested"), { key: "Escape" });
    expect(onclose).not.toHaveBeenCalled();
    // A defaultPrevented Esc (another control handled it) is ignored too
    const aside = document.getElementById("app-drawer")!;
    const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    e.preventDefault();
    aside.dispatchEvent(e);
    expect(onclose).not.toHaveBeenCalled();
  });

  it("Esc during IME composition leaves the drawer open", async () => {
    const onclose = vi.fn();
    render(Drawer, { title: "Snippets", onclose, children: content });
    const field = screen.getByLabelText("Field");
    await fireEvent.keyDown(field, { key: "Escape", isComposing: true });
    expect(onclose).not.toHaveBeenCalled();
    await fireEvent.keyDown(field, { key: "Escape" });
    expect(onclose).toHaveBeenCalledOnce();
  });

  it("keyboard resize clamps between 280 px and half the window and stores the width (mirrored in RTL)", async () => {
    renderDrawer();
    const sep = screen.getByRole("separator", { name: "Resize panel" });
    const aside = document.getElementById("app-drawer")!;
    expect(aside.style.width).toBe("360px");
    await fireEvent.keyDown(sep, { key: "ArrowLeft" });
    expect(aside.style.width).toBe("380px");
    expect(localStorage.getItem("xaxa.drawerWidth")).toBe("380");
    for (let i = 0; i < 20; i++) await fireEvent.keyDown(sep, { key: "ArrowRight" });
    expect(aside.style.width).toBe("280px");
    for (let i = 0; i < 30; i++) await fireEvent.keyDown(sep, { key: "ArrowLeft" });
    expect(aside.style.width).toBe("600px");
    expect(localStorage.getItem("xaxa.drawerWidth")).toBe("600");

    settings.language = "ar";
    try {
      // The lazy dictionary import is slow on a cold, loaded first run: wait for it, not for waitFor's 1 s default
      await loadLocale("ar");
      await waitFor(() => expect(isRtl()).toBe(true));
      await fireEvent.keyDown(sep, { key: "ArrowRight" });
      // Already at the maximum: ArrowLeft narrows it in RTL
      await fireEvent.keyDown(sep, { key: "ArrowLeft" });
      expect(aside.style.width).toBe("580px");
    } finally {
      settings.language = "system";
    }
  });

  it("the stored width is restored and clamped", () => {
    localStorage.setItem("xaxa.drawerWidth", "5000");
    renderDrawer();
    expect(document.getElementById("app-drawer")!.style.width).toBe("600px");
  });

  it("floats over the main content when docking would leave it under 480 px (sidebar + file panel at 900 px)", async () => {
    const row = document.createElement("div");
    const sidebar = document.createElement("nav");
    const main = document.createElement("main");
    main.innerHTML = "<div><aside data-file-panel></aside></div>";
    row.append(sidebar, main);
    document.body.append(row);
    const size = (el: HTMLElement, prop: "clientWidth" | "offsetWidth", value: number) =>
      Object.defineProperty(el, prop, { configurable: true, value });
    size(row, "clientWidth", 900);
    size(sidebar, "offsetWidth", 240);
    settings.sidePanelWidth = 300;
    const onclose = vi.fn();
    render(Drawer, { target: row, props: { title: "Snippets", onclose, children: content } });
    const aside = document.getElementById("app-drawer")!;
    await waitFor(() => expect(aside.dataset.overlay).toBe("true"));
    expect(aside.className).toContain("absolute");
    // Esc still closes it
    await fireEvent.keyDown(screen.getByLabelText("Field"), { key: "Escape" });
    expect(onclose).toHaveBeenCalled();

    // A wide window docks it again
    size(row, "clientWidth", 1800);
    window.dispatchEvent(new Event("resize"));
    await waitFor(() => expect(aside.dataset.overlay).toBeUndefined());
    expect(aside.className).toContain("relative");
  });
});
