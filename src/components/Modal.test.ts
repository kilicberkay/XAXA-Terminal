import { fireEvent, render, screen } from "@testing-library/svelte";
import { createRawSnippet, tick } from "svelte";
import { describe, expect, it, vi } from "vitest";
import Modal from "./Modal.svelte";
import { expectAccessibleNames, isModal } from "./test-utils";

const children = createRawSnippet(() => ({ render: () => `<p>Content <input aria-label="Field" /></p>` }));
const footer = createRawSnippet(() => ({ render: () => `<button type="button">OK</button>` }));

const dialog = () => document.querySelector("dialog") as HTMLDialogElement;

describe("Modal", () => {
  it("when closed, content is not rendered and the dialog does not open", () => {
    render(Modal, { open: false, title: "Title", children });
    expect(dialog().open).toBe(false);
    expect(screen.queryByText(/Content/)).toBeNull();
  });

  it("when open, opens modally; title, content and footer are visible; the dialog is named by the title", () => {
    render(Modal, { open: true, title: "Profile", children, footer });
    expect(dialog().open).toBe(true);
    expect(isModal(dialog())).toBe(true);
    expect(dialog().getAttribute("aria-label")).toBe("Profile");
    expect(screen.getByRole("dialog", { name: "Profile" })).toBe(dialog());
    expect(screen.getByRole("heading", { name: "Profile" })).toBeTruthy();
    expect(screen.getByText(/Content/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "OK" })).toBeTruthy();
    expectAccessibleNames(document.body);
  });

  it("Close button closes and calls onclose", async () => {
    const onclose = vi.fn();
    render(Modal, { open: true, title: "X", children, onclose });
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await tick();
    expect(dialog().open).toBe(false);
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Content/)).toBeNull();
  });

  it("Esc closes and calls onclose", async () => {
    const onclose = vi.fn();
    render(Modal, { open: true, title: "X", children, onclose });
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await tick();
    expect(dialog().open).toBe(false);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("closes when the open prop becomes false and reopens when true", async () => {
    const { rerender } = render(Modal, { open: true, title: "X", children });
    await rerender({ open: false });
    expect(dialog().open).toBe(false);
    await rerender({ open: true });
    expect(dialog().open).toBe(true);
    expect(screen.getByText(/Content/)).toBeTruthy();
  });

  it("footer is not rendered when not given", () => {
    render(Modal, { open: true, title: "X", children });
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("with flush=true the body container has no p-4", () => {
    const { rerender } = render(Modal, { open: true, title: "X", children });
    const body = () => screen.getByText(/Content/).parentElement!;
    expect(body().classList.contains("p-4")).toBe(true);
    rerender({ open: true, title: "X", flush: true, children });
    expect(body().classList.contains("p-4")).toBe(false);
  });

  it("if onBeforeClose returns false, the Close button and Esc do not close", async () => {
    let allow = false;
    const onBeforeClose = vi.fn(() => allow);
    const onclose = vi.fn();
    render(Modal, { open: true, title: "X", children, onBeforeClose, onclose });

    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await tick();
    expect(dialog().open).toBe(true);
    expect(onclose).not.toHaveBeenCalled();

    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await tick();
    expect(dialog().open).toBe(true);
    expect(onclose).not.toHaveBeenCalled();

    allow = true;
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await tick();
    expect(dialog().open).toBe(false);
    expect(onclose).toHaveBeenCalledTimes(1);
  });
});
