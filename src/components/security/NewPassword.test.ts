import { fireEvent, render, screen } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import { expectAccessibleNames } from "../test-utils";
import NewPassword from "./NewPassword.svelte";

const pw = () => screen.getByLabelText("Master password") as HTMLInputElement;
const confirm = () => screen.getByLabelText("Repeat password") as HTMLInputElement;
const strength = () => document.getElementById("n-strength")?.textContent?.replace(/\s+/g, " ").trim();

async function type(el: HTMLInputElement, v: string): Promise<void> {
  await fireEvent.input(el, { target: { value: v } });
}

describe("NewPassword", () => {
  it("explains the rule when empty; the password field is described by the strength text", () => {
    render(NewPassword, { id: "n" });
    expect(strength()).toBe("At least 10 characters. Use a long phrase or a mix of characters.");
    expect(pw().getAttribute("aria-describedby")).toBe("n-strength");
    expect(pw().autocomplete).toBe("new-password");
    expect(confirm().autocomplete).toBe("new-password");
  });

  it.each([
    ["short", "Strength: Too short"],
    ["abcdefghij", "Strength: Weak — use a longer password or add uppercase letters, digits and symbols."],
    ["abcdefghijkl", "Strength: Fair — use a longer password or add uppercase letters, digits and symbols."],
    ["Abcdefgh1jkl", "Strength: Good"],
    ["Very-Strong-Passphrase-2026!", "Strength: Strong"],
  ])("strength meter: %s → %s", async (value, text) => {
    render(NewPassword, { id: "n" });
    await type(pw(), value);
    expect(strength()).toBe(text);
  });

  it("no errors shown before a submit attempt", async () => {
    render(NewPassword, { id: "n" });
    await type(pw(), "short");
    await type(confirm(), "different");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("after an attempt, short password and mismatch errors show on their fields", async () => {
    render(NewPassword, { id: "n", tried: true, value: "short", confirm: "different" });
    const alerts = screen.getAllByRole("alert").map((a) => a.textContent);
    expect(alerts).toEqual(["Must be at least 10 characters", "Passwords do not match"]);
    expect(pw().getAttribute("aria-invalid")).toBe("true");
    expect(confirm().getAttribute("aria-invalid")).toBe("true");
    expect(pw().getAttribute("aria-describedby")).toBe("n-pw-err n-strength");
  });

  it("no error after an attempt when valid; the error disappears once fixed", async () => {
    render(NewPassword, { id: "n", tried: true, value: "Abcdefgh1jkl", confirm: "Abcdefgh1jk" });
    expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["Passwords do not match"]);
    await type(confirm(), "Abcdefgh1jkl");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("label can be customized and the field disabled", () => {
    render(NewPassword, { id: "n", label: "New master password", disabled: true });
    expect((screen.getByLabelText("New master password") as HTMLInputElement).disabled).toBe(true);
    expect(confirm().disabled).toBe(true);
  });

  it("accessible names", () => {
    const { container } = render(NewPassword, { id: "n", tried: true, value: "x", confirm: "y" });
    expectAccessibleNames(container);
  });
});
