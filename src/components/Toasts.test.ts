import { fireEvent, render, screen } from "@testing-library/svelte";
import { createRawSnippet, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import source from "./Toasts.svelte?raw";
import { toast, toasts } from "../lib/toast.svelte";
import Toasts from "./Toasts.svelte";
import Modal from "./Modal.svelte";
import { expectAccessibleNames, flush } from "./test-utils";

const region = () => document.querySelector<HTMLElement>('[popover="manual"]')!;
const items = () => [...region().querySelectorAll(".toast")] as HTMLElement[];
const texts = () => items().map((t) => t.querySelector("p")?.textContent);
const iconClass =(el: HTMLElement) => el.querySelector("svg")?.getAttribute("class") ?? "";

describe("Toasts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    toasts.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the countdown keyframes keep the name the utility class uses (Svelte scopes plain @keyframes)", () => {
    expect(source).toContain("animate-[toast-shrink_");
    expect(source).toContain("@keyframes -global-toast-shrink");
  });

  it("renders an empty popover container when there are no toasts", () => {
    render(Toasts);
    expect(region()).toBeTruthy();
    expect(items()).toHaveLength(0);
  });

  it("shows stored toasts in order with an icon per kind", async () => {
    render(Toasts);
    toast("Info message");
    toast("Saved", "success");
    toast("Connection lost", "error");
    await tick();
    const list = items();
    expect(list.map((t) => t.querySelector("p")?.textContent)).toEqual(["Info message", "Saved", "Connection lost"]);
    expect(iconClass(list[0])).toContain("text-link");
    expect(iconClass(list[1])).toContain("text-success");
    expect(iconClass(list[2])).toContain("text-danger");
    // The icon is hidden from screen readers; the kind must also be read as text
    expect(list.map((t) => t.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "Info: Info message",
      "Success: Saved",
      "Error: Connection lost",
    ]);
    expectAccessibleNames(document.body);
  });

  it("does not interpret the message as HTML", async () => {
    render(Toasts);
    toast(`<img src=x onerror="alert(1)">`, "error");
    await tick();
    expect(region().querySelector("img")).toBeNull();
    expect(screen.getByText(`<img src=x onerror="alert(1)">`)).toBeTruthy();
  });

  it("inside the open dialog its buttons work and the dialog stays; the toast outlives the dialog", async () => {
    vi.useRealTimers();
    render(Toasts);
    const undo = vi.fn();
    toast("Deleted", "info", 0, { label: "Undo", run: undo });
    await tick();
    const onclose = vi.fn();
    const modal = render(Modal, { open: true, title: "Compose", onclose, children: createRawSnippet(() => ({ render: () => "<input>" })) });
    await flush();
    const dialog = screen.getByRole("dialog", { name: "Compose" });
    expect(dialog.contains(region())).toBe(true);
    const button = screen.getByRole("button", { name: "Undo" });
    await fireEvent.pointerDown(button);
    await fireEvent.click(button);
    expect(undo).toHaveBeenCalledOnce();
    expect(onclose).not.toHaveBeenCalled();

    toast("Saved", "success", 0);
    await flush();
    modal.unmount();
    await flush();
    expect(region().isConnected).toBe(true);
    expect(texts()).toEqual(["Saved"]);
  });

  it("the close button removes only that toast", async () => {
    render(Toasts);
    toast("First");
    toast("Second");
    await tick();
    const buttons = screen.getAllByRole("button", { name: "Dismiss notification" });
    expect(buttons).toHaveLength(2);
    await fireEvent.click(buttons[0]);
    expect(texts()).toEqual(["Second"]);
    expect(toasts.map((t) => t.message)).toEqual(["Second"]);
  });

  it("success closes after 3, info after 4 and error after 8 seconds", async () => {
    render(Toasts);
    toast("Info");
    toast("Done", "success");
    toast("Error", "error");
    await tick();
    expect(items()).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(2999);
    expect(items()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(texts()).toEqual(["Info", "Error"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(texts()).toEqual(["Error"]);
    await vi.advanceTimersByTimeAsync(3999);
    expect(texts()).toEqual(["Error"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(items()).toHaveLength(0);
  });

  it("the timer stays paused while focus remains on the notice, even after the pointer leaves", async () => {
    render(Toasts);
    toast("Hata", "error");
    await tick();
    const el = items()[0];
    await vi.advanceTimersByTimeAsync(7000);
    await fireEvent.pointerEnter(el);
    await fireEvent.focusIn(el);
    await fireEvent.pointerLeave(el);
    await vi.advanceTimersByTimeAsync(9000);
    expect(items()).toHaveLength(1);
    await fireEvent.focusOut(el);
    await vi.advanceTimersByTimeAsync(999);
    expect(items()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(items()).toHaveLength(0);
  });

  it("error toasts have a Copy button that copies the message", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(Toasts);
    toast("Info only");
    toast("Disk full at 192.0.2.10", "error");
    await tick();
    const copyButtons = screen.getAllByRole("button", { name: "Copy message" });
    expect(copyButtons).toHaveLength(1);
    await fireEvent.click(copyButtons[0]);
    expect(writeText).toHaveBeenCalledWith("Disk full at 192.0.2.10");
    await tick();
    expect(texts()).toContain("Copied to clipboard");
  });

  it("the timer of a manually closed toast does not close another toast later", async () => {
    render(Toasts);
    toast("Old");
    await tick();
    await fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
    await vi.advanceTimersByTimeAsync(1000);
    toast("New");
    await tick();
    // The first timer ends at 4 s; the new toast stays until 5 s.
    await vi.advanceTimersByTimeAsync(3100);
    expect(texts()).toEqual(["New"]);
    await vi.advanceTimersByTimeAsync(900);
    expect(items()).toHaveLength(0);
  });

  it("goes to the top layer with popover='manual', stays open and re-raises only above an open dialog", async () => {
    render(Toasts);
    const el = region();
    expect(el.getAttribute("popover")).toBe("manual");
    const showSpy = vi.spyOn(el, "showPopover");
    const hideSpy = vi.spyOn(el, "hidePopover");

    toast("Top layer");
    await tick();
    expect(showSpy).toHaveBeenCalledTimes(1);
    expect(el.hasAttribute("data-popover-open")).toBe(true);

    await fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
    await tick();
    // The live regions stay mounted and shown: hiding and reshowing would announce old alerts again
    expect(hideSpy).not.toHaveBeenCalled();
    toast("Second");
    await tick();
    expect(hideSpy).not.toHaveBeenCalled();

    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    toast("Above the dialog");
    await tick();
    // Moved into the dialog, then raised for the new toast
    expect(dialog.contains(el)).toBe(true);
    expect(hideSpy).toHaveBeenCalledTimes(1);
    expect(showSpy).toHaveBeenCalledTimes(3);
    dialog.remove();
  });

  it("toast text is selectable; only the newest toast is announced, through mounted live regions", async () => {
    render(Toasts);
    const alert = region().querySelector('[role="alert"]')!;
    const status = region().querySelector('[role="status"]')!;
    toast("Info", "info");
    await tick();
    await vi.advanceTimersByTimeAsync(50);
    expect(status.textContent).toBe("Info: Info");
    toast("Critical error", "error");
    await tick();
    await vi.advanceTimersByTimeAsync(50);
    expect(alert.textContent).toBe("Critical error");
    expect(status.textContent).toBe("");
    const list = items();
    expect(list.every((el) => el.getAttribute("role") === "group" && !el.hasAttribute("aria-live"))).toBe(true);
    expect(list[1].querySelector("p")?.className).toContain("select-text");
    // Cleared again so showing the popover once more does not repeat it
    await vi.advanceTimersByTimeAsync(3000);
    expect(alert.textContent).toBe("");
    expect(region().contains(alert)).toBe(true);
  });

  it("pauses the timer on hover and resumes with the remaining time on leave", async () => {
    render(Toasts);
    toast("Pause", "info", 2000);
    await tick();
    const el = items()[0];
    await vi.advanceTimersByTimeAsync(1000);
    await fireEvent.pointerEnter(el);
    await vi.advanceTimersByTimeAsync(5000);
    expect(items()).toHaveLength(1);
    await fireEvent.pointerLeave(el);
    await vi.advanceTimersByTimeAsync(999);
    expect(items()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(items()).toHaveLength(0);
  });
});
