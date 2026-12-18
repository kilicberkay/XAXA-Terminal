import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismiss, errorText, pauseToast, resumeToast, toasts, toast, UNDO_MS } from "./toast.svelte";

beforeEach(() => {
  vi.useFakeTimers();
  toasts.splice(0);
});
afterEach(() => vi.useRealTimers());

describe("toast", () => {
  it("adds the toast to the list", () => {
    toast("hello", "error");
    expect(toasts.at(-1)).toMatchObject({ message: "hello", kind: "error" });
  });

  it("keeps at most 5 toasts; the oldest drops", () => {
    for (let i = 1; i <= 7; i++) toast(`m${i}`);
    expect(toasts.map((t) => t.message)).toEqual(["m3", "m4", "m5", "m6", "m7"]);
  });

  it("default kind is info, ids are increasing and unique", () => {
    toast("a");
    toast("b");
    expect(toasts.map((t) => t.kind)).toEqual(["info", "info"]);
    expect(toasts[1].id).toBeGreaterThan(toasts[0].id);
  });

  it.each([["success", 3000], ["info", 4000], ["error", 8000]] as const)(
    "%s bildirimi %i ms sonra kapanır",
    (kind, ms) => {
      toast("mesaj", kind);
      vi.advanceTimersByTime(ms - 1);
      expect(toasts).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(toasts).toHaveLength(0);
    },
  );

  it("süresiz bildirim ve karar bekleyen işlem açık kalır", () => {
    toast("hata", "error", 0);
    toast("karar", "info", undefined, { label: "Seç", run: vi.fn() });
    for (const item of toasts) {
      pauseToast(item.id);
      resumeToast(item.id);
    }
    vi.advanceTimersByTime(600_000);
    expect(toasts.map((item) => item.message)).toEqual(["hata", "karar"]);
    for (const item of [...toasts]) dismiss(item.id);
    expect(toasts).toHaveLength(0);
  });

  it("geri alma için altı saniye bekler", () => {
    const expire = vi.fn();
    toast("silindi", "info", UNDO_MS, { label: "Geri al", run: vi.fn() }, expire);
    vi.advanceTimersByTime(5999);
    expect(expire).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(toasts).toHaveLength(0);
  });

  it("an explicit duration still closes an error toast", () => {
    toast("e", "error", 5000);
    vi.advanceTimersByTime(5000);
    expect(toasts).toHaveLength(0);
  });

  it("uses a custom duration", () => {
    toast("short", "success", 2000);
    vi.advanceTimersByTime(1999);
    expect(toasts).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(toasts).toHaveLength(0);
  });

  it("dismiss closes only that toast; an unknown or closed id has no effect", () => {
    toast("a");
    toast("b");
    const [a, b] = toasts.map((t) => t.id);
    dismiss(a);
    expect(toasts.map((t) => t.id)).toEqual([b]);
    dismiss(a);
    dismiss(-1);
    expect(toasts.map((t) => t.id)).toEqual([b]);
    // the timer of a manually closed toast does not remove another one later
    vi.advanceTimersByTime(3999);
    expect(toasts.map((t) => t.id)).toEqual([b]);
  });

  it("deduplicates the same active message and kind and resets the timer", () => {
    toast("Again", "info", 2000);
    vi.advanceTimersByTime(1500);
    toast("Again", "info", 2000);
    expect(toasts).toHaveLength(1);
    vi.advanceTimersByTime(1500);
    expect(toasts).toHaveLength(1);
    vi.advanceTimersByTime(500);
    expect(toasts).toHaveLength(0);
  });

  it("pauseToast and resumeToast pause the timer keeping the remaining time", () => {
    toast("Wait", "info", 2000);
    const id = toasts[0].id;
    vi.advanceTimersByTime(1200);
    pauseToast(id);
    vi.advanceTimersByTime(10_000);
    expect(toasts).toHaveLength(1);
    resumeToast(id);
    vi.advanceTimersByTime(799);
    expect(toasts).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(toasts).toHaveLength(0);
  });
});

describe("toast with an action or expiry callback", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    toasts.length = 0;
  });
  afterEach(() => vi.useRealTimers());

  it("yeni mesajlar kalıcı bildirimlerden önce süreli bildirimleri çıkarır", () => {
    toast("kalıcı", "info", 0);
    toast("karar", "info", undefined, { label: "Seç", run: vi.fn() });
    for (let i = 1; i <= 6; i++) toast("hata" + i, "error");
    expect(toasts.map((item) => item.message)).toEqual(["kalıcı", "karar", "hata4", "hata5", "hata6"]);
  });

  it("an error burst evicts plain toasts first; a toast with an action stays", () => {
    toast("Deleted", "info", 6000, { label: "Undo", run: () => {} });
    for (let i = 1; i <= 6; i++) toast(`e${i}`, "error");
    expect(toasts.map((t) => t.message)).toEqual(["Deleted", "e3", "e4", "e5", "e6"]);
  });

  it("onExpire runs on timeout, close and eviction, not when the action runs or the owner removes it", () => {
    const expired = vi.fn();
    toast("a", "info", 1000, undefined, expired);
    vi.advanceTimersByTime(1000);
    expect(expired).toHaveBeenCalledTimes(1);

    toast("b", "info", 1000, undefined, expired);
    dismiss(toasts.at(-1)!.id, true);
    expect(expired).toHaveBeenCalledTimes(2);

    toast("c", "info", 1000, undefined, expired);
    dismiss(toasts.at(-1)!.id);
    vi.advanceTimersByTime(5000);
    expect(expired).toHaveBeenCalledTimes(2);

    // Paused (hovered or focused): the callback waits too
    toast("d", "info", 1000, undefined, expired);
    const id = toasts.at(-1)!.id;
    pauseToast(id);
    vi.advanceTimersByTime(5000);
    expect(expired).toHaveBeenCalledTimes(2);
    resumeToast(id);
    vi.advanceTimersByTime(1000);
    expect(expired).toHaveBeenCalledTimes(3);
  });

  it("toasts with expiry callbacks are never merged", () => {
    const first = vi.fn();
    toast("Deleted", "info", 1000, undefined, first);
    toast("Deleted", "info", 1000, undefined, vi.fn());
    expect(toasts).toHaveLength(2);
    vi.advanceTimersByTime(1000);
    expect(first).toHaveBeenCalledTimes(1);
  });
});

describe("errorText", () => {
  it("turns strings, Errors and other values into text", () => {
    expect(errorText("Rust error")).toBe("Rust error");
    expect(errorText(new Error("broken"))).toBe("broken");
    expect(errorText(42)).toBe("42");
    expect(errorText(null)).toBe("null");
    expect(errorText(undefined)).toBe("undefined");
    expect(errorText({ a: 1 })).toBe("[object Object]");
  });
});
