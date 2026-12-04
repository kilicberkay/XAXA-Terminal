import { describe, expect, it } from "vitest";
import { toasts, toast } from "./toast.svelte";

describe("toast", () => {
  it("bildirimi listeye ekler", () => {
    toast("merhaba", "error");
    expect(toasts.at(-1)).toMatchObject({ message: "merhaba", kind: "error" });
  });
});
