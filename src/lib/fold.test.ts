import { describe, expect, it } from "vitest";
import { fold } from "./fold";

describe("fold", () => {
  it.each([
    ["LINUX", "linux"],
    ["İstanbul", "istanbul"],
    ["ISPARTA", "isparta"],
    ["ılık", "ilik"],
    ["Şirket Çalışma Öğle Üzüm", "sirket calisma ogle uzum"],
    ["Café", "cafe"],
  ])("%s → %s", (input, out) => {
    expect(fold(input)).toBe(out);
    expect(fold(out)).toBe(out);
  });
});
