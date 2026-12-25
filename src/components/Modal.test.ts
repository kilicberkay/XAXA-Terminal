import { fireEvent, render, screen } from "@testing-library/svelte";
import { createRawSnippet, tick } from "svelte";
import { describe, expect, it, vi } from "vitest";
import Modal from "./Modal.svelte";
import { expectAccessibleNames, flush, isModal } from "./test-utils";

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
    const labelId = dialog().getAttribute("aria-labelledby")!;
    expect(document.getElementById(labelId)?.tagName).toBe("H2");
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
    await flush();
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

  it("reopened before the browser's queued close event arrives: stays open and the close is reported once", async () => {
    const onclose = vi.fn();
    const { rerender } = render(Modal, { open: true, title: "X", children, onclose });
    await rerender({ open: false });
    await rerender({ open: true });
    await new Promise((r) => setTimeout(r));
    expect(dialog().open).toBe(true);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("focuses the first field of the content instead of the Close button", async () => {
    render(Modal, { open: true, title: "X", children, footer });
    await tick();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Field" }));
  });

  it("without a field the content container gets focus; an autofocus element is left alone", async () => {
    const text = createRawSnippet(() => ({ render: () => `<p id="m-body">Delete it?</p>` }));
    render(Modal, { open: true, title: "X", children: text, footer, describedby: "m-body" });
    await tick();
    expect(document.activeElement).toBe(screen.getByText("Delete it?").parentElement);
    expect(dialog().getAttribute("aria-describedby")).toBe("m-body");

    const auto = createRawSnippet(() => ({ render: () => `<div><input aria-label="A" /><button autofocus>Go</button></div>` }));
    document.body.innerHTML = "";
    render(Modal, { open: true, title: "Y", children: auto });
    await tick();
    expect(document.activeElement).not.toBe(screen.getByRole("textbox", { name: "A" }));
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

  it("with a guard Esc is taken as a key press: Chromium's second Esc closes a dialog without a refusable cancel", async () => {
    let allow = false;
    const onclose = vi.fn();
    render(Modal, { open: true, title: "X", children, onBeforeClose: () => allow, onclose });
    const field = screen.getByRole("textbox", { name: "Field" });
    for (let i = 0; i < 3; i++) expect(await fireEvent.keyDown(field, { key: "Escape" })).toBe(false);
    // An Esc the page never saw: closed by the browser, opened again by the guard
    dialog().dispatchEvent(new Event("cancel"));
    dialog().close();
    await flush();
    expect(dialog().open).toBe(true);
    expect(onclose).not.toHaveBeenCalled();
    allow = true;
    await fireEvent.keyDown(field, { key: "Escape" });
    await flush();
    expect(dialog().open).toBe(false);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("a held Esc asks the guard once: its repeats do not answer the question", async () => {
    const onBeforeClose = vi.fn(() => onBeforeClose.mock.calls.length > 1);
    render(Modal, { open: true, title: "X", children, onBeforeClose });
    const field = screen.getByRole("textbox", { name: "Field" });
    await fireEvent.keyDown(field, { key: "Escape" });
    for (let i = 0; i < 3; i++) expect(await fireEvent.keyDown(field, { key: "Escape", repeat: true })).toBe(false);
    expect(onBeforeClose).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(true);
  });

  it("a guard ignores an Esc that a popup inside took or that belongs to a nested dialog", async () => {
    const onBeforeClose = vi.fn(() => false);
    const nested = createRawSnippet(() => ({ render: () => `<div><input aria-label="Popup" /><dialog open><input aria-label="Inner" /></dialog></div>` }));
    render(Modal, { open: true, title: "X", children: nested, onBeforeClose });
    const popup = screen.getByRole("textbox", { name: "Popup" });
    popup.addEventListener("keydown", (e) => e.preventDefault());
    await fireEvent.keyDown(popup, { key: "Escape" });
    const inner = screen.getByRole("textbox", { name: "Inner" });
    const stop = (e: Event) => e.stopPropagation();
    document.body.addEventListener("keydown", stop); // the test dialog's own Esc handling is not wanted here
    await fireEvent.keyDown(inner, { key: "Escape" });
    document.body.removeEventListener("keydown", stop);
    expect(onBeforeClose).not.toHaveBeenCalled();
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
    await flush();
    expect(dialog().open).toBe(false);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("gives the focus back to the dialog it was opened from", async () => {
    render(Modal, { open: true, title: "Below", children });
    const field = screen.getByRole("textbox", { name: "Field" });
    field.focus();
    const above = render(Modal, { open: true, title: "Above", children: footer });
    (document.activeElement as HTMLElement).blur();
    above.unmount();
    expect(document.activeElement).toBe(field);
  });
});
