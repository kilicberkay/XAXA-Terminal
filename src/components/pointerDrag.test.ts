import { describe, expect, it, vi } from "vitest";
import { capturePointer } from "./pointerDrag";

function start(el: HTMLElement, onMove: (ev: PointerEvent) => void, onEnd: (ev: Event) => void): void {
  el.addEventListener("pointerdown", (e) => capturePointer(e as PointerEvent, onMove, onEnd), { once: true });
  el.dispatchEvent(new Event("pointerdown"));
}

describe("capturePointer", () => {
  it.each(["pointerup", "pointercancel", "lostpointercapture"])("captures the pointer, follows moves and stops once on %s", (end) => {
    const el = document.createElement("div");
    el.setPointerCapture = vi.fn();
    const onMove = vi.fn();
    const onEnd = vi.fn();
    start(el, onMove, onEnd);
    expect(el.setPointerCapture).toHaveBeenCalledOnce();

    el.dispatchEvent(new Event("pointermove"));
    expect(onMove).toHaveBeenCalledOnce();
    el.dispatchEvent(new Event(end));
    expect(onEnd).toHaveBeenCalledOnce();
    expect(onEnd.mock.calls[0][0].type).toBe(end);

    // Listeners are gone: later events do nothing
    el.dispatchEvent(new Event("pointermove"));
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) el.dispatchEvent(new Event(type));
    expect(onMove).toHaveBeenCalledOnce();
    expect(onEnd).toHaveBeenCalledOnce();
  });
});
