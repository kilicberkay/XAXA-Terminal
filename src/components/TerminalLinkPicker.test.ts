import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalLinkMatch } from "../lib/terminalLinks";
import TerminalLinkPicker from "./TerminalLinkPicker.svelte";
import { expectAccessibleNames, flush } from "./test-utils";

const sampleLinks: TerminalLinkMatch[] = [
  { kind: "web", raw: "https://example.com/docs", target: "https://example.com/docs", spans: [] },
  { kind: "local-path", raw: "./src/App.svelte:42", target: "./src/App.svelte", line: 42, spans: [] },
  { kind: "file-uri", raw: "file:///var/log/app.log", target: "/var/log/app.log", fileHost: "", spans: [] },
  { kind: "remote-path", raw: "/etc/nginx/nginx.conf", target: "/etc/nginx/nginx.conf", spans: [] },
];

afterEach(() => {
  cleanup();
});

describe("TerminalLinkPicker", () => {
  it("implements WAI-ARIA combobox/listbox without nested buttons inside options and sets dir='ltr' on raw targets", async () => {
    const { container } = render(TerminalLinkPicker, {
      open: true,
      links: sampleLinks,
      onopen: vi.fn(),
      onreveal: vi.fn(),
      oncopy: vi.fn(),
      onclose: vi.fn(),
    });
    await flush();
    expectAccessibleNames(container);

    const input = screen.getByRole<HTMLInputElement>("combobox");
    const listbox = screen.getByRole("listbox", { name: "Open link or path" });
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBeTruthy();

    const options = within(listbox).getAllByRole("option");
    expect(options).toHaveLength(4);
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(options[0].id).toBe(input.getAttribute("aria-activedescendant"));

    // No nested <button> inside role="option"
    for (const opt of options) {
      expect(opt.querySelector("button")).toBeNull();
      expect(opt.querySelector("[dir='ltr']")?.textContent).toBeTruthy();
    }

    // Badges
    expect(options.map((o) => o.querySelector("span")?.textContent?.trim())).toEqual(["WEB", "PATH", "FILE", "SFTP"]);
  });

  it("filters by raw/target/kind, resets selected to 0 on query change, and shows empty status", async () => {
    render(TerminalLinkPicker, {
      open: true,
      links: sampleLinks,
      onopen: vi.fn(),
      onreveal: vi.fn(),
      oncopy: vi.fn(),
      onclose: vi.fn(),
    });
    const input = screen.getByRole<HTMLInputElement>("combobox");

    await fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");

    // Filtering resets selection back to 0
    await fireEvent.input(input, { target: { value: "remote-path" } });
    const filtered = screen.getAllByRole("option");
    expect(filtered).toHaveLength(1);
    expect(filtered[0].textContent).toContain("/etc/nginx/nginx.conf");
    expect(filtered[0].getAttribute("aria-selected")).toBe("true");

    // Empty state
    await fireEvent.input(input, { target: { value: "does-not-exist" } });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("No links or paths");
  });

  it("supports ArrowDown/ArrowUp/Ctrl+N/Ctrl+P/Home/End wrap-around and Enter/Shift+Enter reveal rules", async () => {
    const onopen = vi.fn();
    const onreveal = vi.fn();
    const oncopy = vi.fn();
    const onclose = vi.fn();
    const { rerender } = render(TerminalLinkPicker, {
      open: true,
      links: sampleLinks,
      isRemote: false,
      onopen,
      onreveal,
      oncopy,
      onclose,
    });
    const input = screen.getByRole<HTMLInputElement>("combobox");

    // ArrowUp wraps to last item (index 3)
    await fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(screen.getAllByRole("option")[3].getAttribute("aria-selected")).toBe("true");

    // ArrowDown wraps back to 0
    await fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[0].getAttribute("aria-selected")).toBe("true");

    // Ctrl+N moves down to 1 (local-path)
    await fireEvent.keyDown(input, { key: "n", ctrlKey: true });
    expect(screen.getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");

    // End jumps to 3, Home jumps to 0, Ctrl+P wraps to 3
    await fireEvent.keyDown(input, { key: "End" });
    expect(screen.getAllByRole("option")[3].getAttribute("aria-selected")).toBe("true");
    await fireEvent.keyDown(input, { key: "Home" });
    expect(screen.getAllByRole("option")[0].getAttribute("aria-selected")).toBe("true");
    await fireEvent.keyDown(input, { key: "p", ctrlKey: true });
    expect(screen.getAllByRole("option")[3].getAttribute("aria-selected")).toBe("true");

    // Shift+Enter on web item opens (cannot reveal)
    await fireEvent.keyDown(input, { key: "Home" });
    await fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(onopen).toHaveBeenLastCalledWith(sampleLinks[0]);
    expect(onreveal).not.toHaveBeenCalled();

    // Shift+Enter on local-path reveals
    await fireEvent.keyDown(input, { key: "ArrowDown" });
    await fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(onreveal).toHaveBeenLastCalledWith(sampleLinks[1]);

    // Shift+Enter on file-uri reveals when local (!isRemote)
    await fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("button", { name: "Reveal in folder" })).toBeTruthy();
    await fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(onreveal).toHaveBeenLastCalledWith(sampleLinks[2]);

    // When isRemote=true, file-uri CANNOT be revealed (hidden button + Shift+Enter calls onopen instead)
    onopen.mockClear();
    onreveal.mockClear();
    await rerender({
      open: true,
      links: [sampleLinks[2]],
      isRemote: true,
      onopen,
      onreveal,
      oncopy,
      onclose,
    });
    expect(screen.queryByRole("button", { name: "Reveal in folder" })).toBeNull();
    await fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(onreveal).not.toHaveBeenCalled();
    expect(onopen).toHaveBeenCalledWith(sampleLinks[2]);
  });

  it("Ctrl+C copies selected item only when the search input has no text selection", async () => {
    const oncopy = vi.fn();
    const onclose = vi.fn();
    render(TerminalLinkPicker, {
      open: true,
      links: sampleLinks,
      onopen: vi.fn(),
      onreveal: vi.fn(),
      oncopy,
      onclose,
    });
    const input = screen.getByRole<HTMLInputElement>("combobox");
    await fireEvent.input(input, { target: { value: "example" } });

    // Non-empty input selection: let browser copy input text instead of closing picker
    input.setSelectionRange(0, 4);
    await fireEvent.keyDown(input, { key: "c", code: "KeyC", ctrlKey: true });
    expect(oncopy).not.toHaveBeenCalled();
    expect(onclose).not.toHaveBeenCalled();

    // Collapsed caret: copies selected link and closes
    input.setSelectionRange(4, 4);
    await fireEvent.keyDown(input, { key: "c", code: "KeyC", ctrlKey: true });
    expect(oncopy).toHaveBeenCalledWith(sampleLinks[0]);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("handles option click, footer buttons, IME composition guard, reopen query reset, and shrinking links clamping", async () => {
    const onopen = vi.fn();
    const onreveal = vi.fn();
    const oncopy = vi.fn();
    const onclose = vi.fn();
    const { rerender } = render(TerminalLinkPicker, {
      open: true,
      links: sampleLinks,
      isRemote: false,
      onopen,
      onreveal,
      oncopy,
      onclose,
    });
    const input = screen.getByRole<HTMLInputElement>("combobox");

    // IME composing ignores navigation & Enter
    await fireEvent.keyDown(input, { key: "ArrowDown", isComposing: true });
    await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(screen.getAllByRole("option")[0].getAttribute("aria-selected")).toBe("true");
    expect(onopen).not.toHaveBeenCalled();

    // Clicking an option opens it and closes the picker
    await fireEvent.click(screen.getAllByRole("option")[1]);
    expect(onopen).toHaveBeenLastCalledWith(sampleLinks[1]);
    expect(onclose).toHaveBeenCalledTimes(1);

    // Select local-path via keyboard and click footer Reveal & Copy & Open buttons
    await fireEvent.keyDown(input, { key: "ArrowDown" });
    await fireEvent.click(screen.getByRole("button", { name: "Reveal in folder" }));
    expect(onreveal).toHaveBeenLastCalledWith(sampleLinks[1]);

    await fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(oncopy).toHaveBeenLastCalledWith(sampleLinks[1]);

    await fireEvent.click(screen.getByRole("button", { name: "Open path" }));
    expect(onopen).toHaveBeenLastCalledWith(sampleLinks[1]);

    // Shrinking links clamps selected index into valid range
    await fireEvent.keyDown(input, { key: "End" });
    expect(screen.getAllByRole("option")[3].getAttribute("aria-selected")).toBe("true");
    await rerender({ links: sampleLinks.slice(0, 2) });
    await flush();
    expect(screen.getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");

    // Closing and reopening clears query and resets selection to 0
    await fireEvent.input(input, { target: { value: "App.svelte" } });
    expect(input.value).toBe("App.svelte");
    await rerender({ open: false, links: sampleLinks, isRemote: false, onopen, onreveal, oncopy, onclose });
    await rerender({ open: true, links: sampleLinks, isRemote: false, onopen, onreveal, oncopy, onclose });
    await flush();
    expect(screen.getByRole<HTMLInputElement>("combobox").value).toBe("");
    expect(screen.getAllByRole("option")[0].getAttribute("aria-selected")).toBe("true");
  });
});
