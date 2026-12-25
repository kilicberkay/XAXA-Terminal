import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// settings.svelte.ts (via app.svelte.ts) needs matchMedia when it loads; jsdom has none
vi.hoisted(() => {
  window.matchMedia ??= ((media: string) => ({
    matches: false,
    media,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
});

import type { ClipEdit, ClipEntry } from "../lib/api";
import { app, openLocal, paneActions, setPaneTerm } from "../lib/app.svelte";
import { clipboardLocked, flushClipboard } from "../lib/clipboard.svelte";
import { drawer } from "../lib/drawer.svelte";
import { settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import ClipboardPanel from "./ClipboardPanel.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

const now = Date.now();
const entry = (id: string, text: string, extra: Partial<ClipEntry> = {}): ClipEntry => ({
  id,
  text,
  at: now - 60_000,
  source: "terminal",
  pinned: false,
  ...extra,
});

let saved: ClipEntry[];
let writeText: ReturnType<typeof vi.fn>;

async function setup(entries: ClipEntry[]) {
  saved = entries;
  const m = mockApi({
    clipboard_get: () => saved,
    clipboard_add: ({ entries: add }) => {
      for (const e of add as ClipEntry[]) {
        const old = saved.find((x) => x.text === e.text);
        saved = [{ ...e, id: old?.id ?? e.id, pinned: old?.pinned ?? false }, ...saved.filter((x) => x.text !== e.text)];
      }
      return saved;
    },
    clipboard_edit: ({ edit }) => {
      const ed = edit as ClipEdit;
      if (ed.clear) saved = saved.filter((e) => e.pinned && !ed.clearPinned);
      saved = saved.filter((e) => !ed.remove?.includes(e.id));
      if (ed.pin) saved = saved.map((e) => (e.id === ed.pin!.id ? { ...e, pinned: ed.pin!.pinned } : e));
      return saved;
    },
  });
  const r = render(ClipboardPanel);
  await flush();
  return { m, ...r };
}

const rowTexts = () => screen.queryAllByRole("listitem").map((li) => li.querySelector("[data-clip-row] span")?.textContent);

describe("ClipboardPanel", () => {
  beforeEach(() => {
    toasts.length = 0;
    app.vault = "unlocked";
    app.tabs = [];
    app.order = [];
    app.activeId = null;
    settings.clipboardHistory = true;
    clipboardLocked();
    drawer.open = "clipboard";
    drawer.snippetDraft = null;
    writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  });
  afterEach(() => {
    clipboardLocked();
    drawer.open = null;
    clearMocks();
    vi.restoreAllMocks();
  });

  it("lists pinned first, then newest first, with source, target and the first line; every control is named", async () => {
    const { container } = await setup([
      entry("1", "  \nls -la\npwd", { target: "alice@192.0.2.10:22" }),
      entry("2", "make build", { source: "paste" }),
      entry("3", "uptime", { pinned: true, source: "app" }),
    ]);
    expect(rowTexts()).toEqual(["uptime", "ls -la", "make build"]);
    expect(screen.getByRole("list", { name: "Clipboard history" })).toBeTruthy();
    const first = screen.getAllByRole("listitem")[1];
    expect(first.textContent).toContain("Terminal");
    expect(first.textContent).toContain("alice@192.0.2.10:22");
    expect(first.querySelector("[data-clip-row] span")!.getAttribute("dir")).toBe("auto");
    expect(screen.getByRole("button", { name: "Copy: ls -la" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pin: uptime" }).getAttribute("aria-pressed")).toBe("true");
    expectAccessibleNames(container);
  });

  it("labels carry the first 40 characters; the full text expands", async () => {
    const long = `echo ${"x".repeat(60)}\nsecond line`;
    await setup([entry("1", long)]);
    const label = `Show full text: ${long.slice(0, 40)}…`;
    const expand = screen.getByRole("button", { name: label });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(expand);
    expect(expand.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText((_, el) => el?.tagName === "PRE" && el.textContent === long)).toBeTruthy();
  });

  it("search and source filter the list", async () => {
    await setup([entry("1", "ls -la"), entry("2", "make build", { source: "paste" }), entry("3", "Report", { target: "web-01" })]);
    await fireEvent.change(screen.getByLabelText("Filter by source"), { target: { value: "paste" } });
    expect(rowTexts()).toEqual(["make build"]);
    await fireEvent.change(screen.getByLabelText("Filter by source"), { target: { value: "all" } });
    await fireEvent.input(screen.getByLabelText("Search clipboard history"), { target: { value: "WEB" } });
    expect(rowTexts()).toEqual(["Report"]);
    await fireEvent.input(screen.getByLabelText("Search clipboard history"), { target: { value: "nothing-like-this" } });
    expect(screen.getByText("No matching entries")).toBeTruthy();
  });

  it("copying again moves the entry to the top without a duplicate", async () => {
    await setup([entry("1", "ls -la"), entry("2", "df -h")]);
    await fireEvent.click(screen.getByRole("button", { name: "Copy: df -h" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("df -h");
    expect(rowTexts()).toEqual(["df -h", "ls -la"]);
    await flushClipboard();
    expect(saved.map((e) => [e.id, e.text])).toEqual([
      ["2", "df -h"],
      ["1", "ls -la"],
    ]);
  });

  it("the button used keeps the focus when its row moves (copy, pin)", async () => {
    await setup([entry("a", "one"), entry("b", "two"), entry("c", "three")]);
    const row = screen.getByRole("button", { name: "Copy: three" });
    row.focus();
    await fireEvent.click(row);
    await flush();
    expect(rowTexts()[0]).toBe("three");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy: three" }));
    const pin = screen.getByRole("button", { name: "Pin: two" });
    pin.focus();
    await fireEvent.click(pin);
    await flush();
    expect(rowTexts()[0]).toBe("two");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Pin: two" }));
  });

  it("arrow keys move between rows; Enter copies", async () => {
    await setup([entry("1", "one"), entry("2", "two"), entry("3", "three")]);
    const [a, b, c] = screen.getAllByRole("button", { name: /^Copy: / });
    a.focus();
    await fireEvent.keyDown(a, { key: "ArrowDown" });
    expect(document.activeElement).toBe(b);
    await fireEvent.keyDown(b, { key: "End" });
    expect(document.activeElement).toBe(c);
    // From a row's action button too
    await fireEvent.keyDown(screen.getByRole("button", { name: "Delete: three" }), { key: "ArrowUp" });
    expect(document.activeElement).toBe(b);
    await fireEvent.keyDown(b, { key: "Home" });
    expect(document.activeElement).toBe(a);
    // A <button>: the browser turns Enter into a click
    await fireEvent.click(a);
    expect(writeText).toHaveBeenCalledWith("one");
  });

  it("paste goes to the focused terminal's paste; without a terminal it says so", async () => {
    await setup([entry("1", "echo hi")]);
    await fireEvent.click(screen.getByRole("button", { name: "Paste into terminal: echo hi" }));
    expect(toasts.map((t) => t.message)).toEqual(["Focus a terminal to paste into"]);
    openLocal(null);
    const pane = app.tabs[0].panes[0];
    setPaneTerm(pane, "t1");
    const paste = vi.fn();
    paneActions.set(pane.id, { paste } as unknown as Parameters<typeof paneActions.set>[1]);
    try {
      await fireEvent.click(screen.getByRole("button", { name: "Paste into terminal: echo hi" }));
      expect(paste).toHaveBeenCalledWith("echo hi");
      pane.termId = null; // its shell ended
      toasts.length = 0;
      await fireEvent.click(screen.getByRole("button", { name: "Paste into terminal: echo hi" }));
      expect(paste).toHaveBeenCalledOnce();
      expect(toasts).toHaveLength(1);
    } finally {
      paneActions.delete(pane.id);
    }
  });

  it("save as snippet switches the drawer to snippets with the text", async () => {
    await setup([entry("1", "systemctl status nginx")]);
    await fireEvent.click(screen.getByRole("button", { name: "Save as snippet: systemctl status nginx" }));
    expect(drawer.open).toBe("snippets");
    expect(drawer.snippetDraft).toBe("systemctl status nginx");
  });

  it("a deleted entry comes back with Undo, pinned as it was", async () => {
    const { m } = await setup([entry("1", "one", { pinned: true }), entry("2", "two")]);
    await fireEvent.click(screen.getByRole("button", { name: "Delete: one" }));
    await flush();
    expect(rowTexts()).toEqual(["two"]);
    expect(toasts.at(-1)!.message).toBe("Deleted: one");
    toasts.at(-1)!.action!.run();
    await flush();
    expect(rowTexts()).toEqual(["one", "two"]);
    expect(screen.getByRole("button", { name: "Pin: one" }).getAttribute("aria-pressed")).toBe("true");
    expect(m.argsOf("clipboard_edit").at(-1)).toEqual({ edit: { pin: { id: "1", pinned: true } } });
  });

  it("pin, delete (focus moves on) and clear with or without pinned", async () => {
    const { m } = await setup([entry("1", "one"), entry("2", "two"), entry("3", "three")]);
    await fireEvent.click(screen.getByRole("button", { name: "Pin: three" }));
    await flush();
    expect(rowTexts()).toEqual(["three", "one", "two"]);
    expect(m.argsOf("clipboard_edit")).toEqual([{ edit: { pin: { id: "3", pinned: true } } }]);

    await fireEvent.click(screen.getByRole("button", { name: "Delete: one" }));
    await flush();
    expect(rowTexts()).toEqual(["three", "two"]);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy: two" }));

    await fireEvent.click(screen.getByRole("button", { name: "Clear clipboard history…" }));
    const dialog = screen.getByRole("dialog", { name: "Clear clipboard history" });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Clear" }));
    await flush();
    expect(rowTexts()).toEqual(["three"]);

    await fireEvent.click(screen.getByRole("button", { name: "Clear clipboard history…" }));
    const again = screen.getByRole("dialog", { name: "Clear clipboard history" });
    const withPinned = within(again).getByRole("checkbox", { name: "Also delete pinned entries" }) as HTMLInputElement;
    expect(withPinned.checked).toBe(false);
    await fireEvent.click(withPinned);
    await fireEvent.click(within(again).getByRole("button", { name: "Clear" }));
    await flush();
    expect(m.argsOf("clipboard_edit").slice(-2)).toEqual([{ edit: { clear: true, clearPinned: false } }, { edit: { clear: true, clearPinned: true } }]);
    expect(screen.getByText("Nothing copied yet")).toBeTruthy();
  });

  it("says when recording is off; a pin over the limit shows the backend's error", async () => {
    settings.clipboardHistory = false;
    await setup([entry("1", "one")]);
    expect(screen.getByText(/Clipboard history is off/)).toBeTruthy();
    mockApi({
      clipboard_edit: () => {
        throw "err.clipboard.pinLimit";
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Pin: one" }));
    await flush();
    expect(toasts.map((t) => t.message)).toEqual(["You can pin up to 50 entries (2 MiB in total). Unpin one first."]);
  });
});
