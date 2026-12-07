// Limits checked on both sides: the backend enforces them, the frontend validates forms with the same values.
import { describe, expect, it } from "vitest";
import { MIN_PASSWORD } from "./password";
import { NAME_MAX } from "./snippets";

const vault = Object.values(
  import.meta.glob<string>("../../src-tauri/src/vault.rs", { eager: true, query: "?raw", import: "default" }),
)[0];

const rustNumber = (re: RegExp): number => {
  const m = vault.match(re);
  expect(m, String(re)).not.toBeNull();
  return Number(m![1].replace(/_/g, ""));
};

describe("Rust and TypeScript limits match", () => {
  it("minimum vault password length", () => {
    expect(rustNumber(/const MIN_PASSWORD_CHARS: usize = ([\d_]+);/)).toBe(MIN_PASSWORD);
  });

  it("maximum snippet name length", () => {
    expect(rustNumber(/chars\(&s\.name\) > ([\d_]+)/)).toBe(NAME_MAX);
  });
});
