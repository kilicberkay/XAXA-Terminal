import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismiss, errorText, toasts, toast } from "./toast.svelte";

beforeEach(() => {
  vi.useFakeTimers();
  toasts.splice(0);
});
afterEach(() => vi.useRealTimers());

describe("toast", () => {
  it("bildirimi listeye ekler", () => {
    toast("merhaba", "error");
    expect(toasts.at(-1)).toMatchObject({ message: "merhaba", kind: "error" });
  });

  it("varsayılan tür info, kimlikler artan ve benzersiz", () => {
    toast("a");
    toast("b");
    expect(toasts.map((t) => t.kind)).toEqual(["info", "info"]);
    expect(toasts[1].id).toBeGreaterThan(toasts[0].id);
  });

  it("info/success 3,5 sn, error 7 sn sonra kendiliğinden kapanır", () => {
    toast("i", "info");
    toast("s", "success");
    toast("e", "error");
    vi.advanceTimersByTime(3499);
    expect(toasts).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(toasts.map((t) => t.message)).toEqual(["e"]);
    vi.advanceTimersByTime(3499);
    expect(toasts).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(toasts).toHaveLength(0);
  });

  it("özel süre kullanılır", () => {
    toast("kısa", "success", 2000);
    vi.advanceTimersByTime(1999);
    expect(toasts).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(toasts).toHaveLength(0);
  });

  it("dismiss yalnızca o bildirimi kapatır; bilinmeyen veya kapanmış kimlik etkisiz", () => {
    toast("a");
    toast("b");
    const [a, b] = toasts.map((t) => t.id);
    dismiss(a);
    expect(toasts.map((t) => t.id)).toEqual([b]);
    dismiss(a);
    dismiss(-1);
    expect(toasts.map((t) => t.id)).toEqual([b]);
    // elle kapatılanın zamanlayıcısı sonradan başka bildirimi silmez
    vi.advanceTimersByTime(3499);
    expect(toasts.map((t) => t.id)).toEqual([b]);
  });
});

describe("errorText", () => {
  it("string, Error ve diğer değerleri metne çevirir", () => {
    expect(errorText("Rust hatası")).toBe("Rust hatası");
    expect(errorText(new Error("bozuk"))).toBe("bozuk");
    expect(errorText(42)).toBe("42");
    expect(errorText(null)).toBe("null");
    expect(errorText(undefined)).toBe("undefined");
    expect(errorText({ a: 1 })).toBe("[object Object]");
  });
});
