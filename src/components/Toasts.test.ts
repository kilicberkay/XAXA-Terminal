import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast, toasts } from "../lib/toast.svelte";
import Toasts from "./Toasts.svelte";
import { expectAccessibleNames } from "./test-utils";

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

  it("info/success close after 3.5 s, errors after 7 s", async () => {
    render(Toasts);
    toast("Info");
    toast("Done", "success");
    toast("Error", "error");
    await tick();
    expect(items()).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(3499);
    expect(items()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(texts()).toEqual(["Error"]);

    await vi.advanceTimersByTimeAsync(3499);
    expect(items()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(items()).toHaveLength(0);
  });

  it("the timer of a manually closed toast does not close another toast later", async () => {
    render(Toasts);
    toast("Old");
    await tick();
    await fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
    await vi.advanceTimersByTimeAsync(1000);
    toast("New");
    await tick();
    // Old's timer fires at 3.5 s; New must stay until 4.5 s
    await vi.advanceTimersByTimeAsync(2600);
    expect(texts()).toEqual(["New"]);
    await vi.advanceTimersByTimeAsync(900);
    expect(items()).toHaveLength(0);
  });

  it("goes to the top layer with popover='manual' and hides when no toasts remain", async () => {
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
    expect(hideSpy).toHaveBeenCalled();
    expect(el.hasAttribute("data-popover-open")).toBe(false);
  });

  it("toast text is selectable and error toasts have role='alert'", async () => {
    render(Toasts);
    toast("Info", "info");
    toast("Critical error", "error");
    await tick();
    const list = items();
    expect(list[0].getAttribute("role")).toBe("status");
    expect(list[1].getAttribute("role")).toBe("alert");
    expect(list[1].querySelector("p")?.className).toContain("select-text");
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
