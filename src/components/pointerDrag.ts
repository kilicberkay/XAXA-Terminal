const END_EVENTS = ["pointerup", "pointercancel", "lostpointercapture"] as const;

/**
 * Captures the pointer on the event's element: onMove runs on every move, onEnd once on release, cancel or lost capture
 * (with that event: only a "pointerup" is a drop)
 */
export function capturePointer(e: PointerEvent, onMove: (ev: PointerEvent) => void, onEnd?: (ev: Event) => void): void {
  const el = e.currentTarget as HTMLElement;
  el.setPointerCapture?.(e.pointerId);
  const stop = (ev: Event) => {
    el.removeEventListener("pointermove", onMove);
    for (const type of END_EVENTS) el.removeEventListener(type, stop);
    onEnd?.(ev);
  };
  el.addEventListener("pointermove", onMove);
  for (const type of END_EVENTS) el.addEventListener(type, stop);
}
