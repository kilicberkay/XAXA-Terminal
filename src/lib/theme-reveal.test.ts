import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reveal } from "./theme-reveal";
import { REDUCED, deferred, settle, stubMatchMedia } from "./test-utils";

const root = document.documentElement;
let media: ReturnType<typeof stubMatchMedia>;

function button(left = 100, top = 50, size = 20): HTMLElement {
  const b = document.createElement("button");
  b.getBoundingClientRect = () => ({ left, top, width: size, height: size }) as DOMRect;
  return b;
}

/** Mock of document.startViewTransition; ready/finished are resolved by hand */
function mockTransition() {
  const ready = deferred<void>();
  const finished = deferred<void>();
  const start = vi.fn((cb: () => void) => {
    cb();
    return { ready: ready.promise, finished: finished.promise } as unknown as ViewTransition;
  });
  Object.assign(document, { startViewTransition: start });
  const animate = vi.fn();
  root.animate = animate;
  return { start, ready, finished, animate };
}

beforeEach(() => {
  media = stubMatchMedia();
  root.classList.remove("theme-reveal");
});
afterEach(() => {
  delete (document as { startViewTransition?: unknown }).startViewTransition;
  delete (root as { animate?: unknown }).animate;
  vi.unstubAllGlobals();
});

describe("fallback: the theme changes instantly", () => {
  it("without the View Transitions API (jsdom)", () => {
    expect(typeof document.startViewTransition).not.toBe("function");
    const apply = vi.fn();
    reveal(apply, button());
    expect(apply).toHaveBeenCalledOnce();
    expect(root.classList.contains("theme-reveal")).toBe(false);
  });

  it.each([
    ["no origin", () => undefined],
    ["null origin", () => null],
    ["origin is not an Element", () => ({}) as Element],
  ])("%s", (_, origin) => {
    const t = mockTransition();
    const apply = vi.fn();
    reveal(apply, origin());
    expect(apply).toHaveBeenCalledOnce();
    expect(t.start).not.toHaveBeenCalled();
  });

  it("with reduced motion", () => {
    media.set(REDUCED, true);
    const t = mockTransition();
    const apply = vi.fn();
    reveal(apply, button());
    expect(apply).toHaveBeenCalledOnce();
    expect(t.start).not.toHaveBeenCalled();
  });

  it("when the document is hidden", () => {
    const t = mockTransition();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const apply = vi.fn();
    reveal(apply, button());
    expect(apply).toHaveBeenCalledOnce();
    expect(t.start).not.toHaveBeenCalled();
    hidden.mockRestore();
  });

  it("if startViewTransition throws, the class is removed and the theme still applies", () => {
    Object.assign(document, {
      startViewTransition: () => {
        throw new Error("InvalidStateError");
      },
    });
    const apply = vi.fn();
    reveal(apply, button());
    expect(apply).toHaveBeenCalledOnce();
    expect(root.classList.contains("theme-reveal")).toBe(false);
  });
});

describe("wavy transition", () => {
  const parse = (clip: string) =>
    clip
      .replace(/^polygon\(|\)$/g, "")
      .split(", ")
      .map((p) => p.split(" ").map((v) => parseFloat(v)));

  it("starts from the button center, covers the whole screen and removes the class when done", async () => {
    const t = mockTransition();
    const apply = vi.fn();
    const [x, y] = [110, 60]; // 100+20/2, 50+20/2
    reveal(apply, button());
    expect(t.start).toHaveBeenCalledWith(apply);
    expect(apply).toHaveBeenCalledOnce();
    expect(root.classList.contains("theme-reveal")).toBe(true);

    t.ready.resolve();
    await settle();
    expect(t.animate).toHaveBeenCalledOnce();
    const [frames, opts] = t.animate.mock.calls[0] as [Keyframe[], KeyframeAnimationOptions];
    expect(opts).toEqual({ duration: 900, easing: "linear", pseudoElement: "::view-transition-new(root)" });
    expect(frames).toHaveLength(49);
    const polys = frames.map((f) => parse(f.clipPath as string));
    for (const poly of polys) {
      expect(poly).toHaveLength(144);
      for (const pt of poly) expect(pt.every(Number.isFinite)).toBe(true);
    }
    // first frame: radius 0 → all vertices at the center
    for (const [px, py] of polys[0]) {
      expect(px).toBeCloseTo(x, 1);
      expect(py).toBeCloseTo(y, 1);
    }
    // last frame: even the wave trough passes the farthest corner
    const cover = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    const minR = Math.min(...polys[48].map(([px, py]) => Math.hypot(px - x, py - y)));
    expect(minR).toBeGreaterThan(cover);
    // radius starts slow, speeds up, eases to a stop (monotonically increasing)
    const meanR = polys.map((p) => p.reduce((s, [px, py]) => s + Math.hypot(px - x, py - y), 0) / p.length);
    for (let i = 1; i < meanR.length; i++) expect(meanR[i]).toBeGreaterThanOrEqual(meanR[i - 1]);
    expect(meanR[1] - meanR[0]).toBeLessThan(meanR[25] - meanR[24]);
    expect(meanR[48] - meanR[47]).toBeLessThan(meanR[25] - meanR[24]);

    t.finished.resolve();
    await settle();
    expect(root.classList.contains("theme-reveal")).toBe(false);
  });

  it("if the transition is skipped (ready/finished rejected) the error is swallowed and the class removed", async () => {
    const t = mockTransition();
    reveal(vi.fn(), button());
    t.ready.reject(new Error("skipped"));
    t.finished.reject(new Error("skipped"));
    await settle();
    expect(t.animate).not.toHaveBeenCalled();
    expect(root.classList.contains("theme-reveal")).toBe(false);
  });

  it("in rapid successive transitions the previous finished event does not remove the new theme-reveal class", async () => {
    const r1 = deferred<void>();
    const f1 = deferred<void>();
    const r2 = deferred<void>();
    const f2 = deferred<void>();
    let call = 0;
    Object.assign(document, {
      startViewTransition: vi.fn((cb: () => void) => {
        cb();
        call++;
        return (call === 1 ? { ready: r1.promise, finished: f1.promise } : { ready: r2.promise, finished: f2.promise }) as unknown as ViewTransition;
      }),
    });
    root.animate = vi.fn();

    reveal(vi.fn(), button());
    reveal(vi.fn(), button());
    expect(root.classList.contains("theme-reveal")).toBe(true);

    f1.reject(new Error("aborted"));
    await settle();
    expect(root.classList.contains("theme-reveal")).toBe(true);

    f2.resolve();
    await settle();
    expect(root.classList.contains("theme-reveal")).toBe(false);
  });
});
