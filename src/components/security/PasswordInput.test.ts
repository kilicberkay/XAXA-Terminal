import { fireEvent, render, screen } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import { expectAccessibleNames } from "../test-utils";
import PasswordInput from "./PasswordInput.svelte";

const field = () => screen.getByLabelText("Master password") as HTMLInputElement;

describe("PasswordInput", () => {
  it("hidden by default; the show/hide button toggles the type and pressed state", async () => {
    render(PasswordInput, { id: "pw", label: "Master password" });
    expect(field().type).toBe("password");
    const toggle = screen.getByRole("button", { name: "Master password: show" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe("pw");
    expect(toggle.textContent?.trim()).toBe("Show");

    await fireEvent.click(toggle);
    expect(field().type).toBe("text");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle).toBe(screen.getByRole("button", { name: "Master password: hide" }));
    expect(toggle.textContent?.trim()).toBe("Hide");

    await fireEvent.click(toggle);
    expect(field().type).toBe("password");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("show/hide does not change the value", async () => {
    render(PasswordInput, { id: "pw", label: "Master password", value: "test-password" });
    await fireEvent.click(screen.getByRole("button", { name: "Master password: show" }));
    expect(field().value).toBe("test-password");
  });

  it("error is shown as an alert; the field is marked invalid and described by the error", () => {
    render(PasswordInput, { id: "pw", label: "Master password", error: "Wrong password", help: "Help", describedby: "extra" });
    expect(screen.getByRole("alert").textContent).toBe("Wrong password");
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(field().getAttribute("aria-describedby")).toBe("pw-err pw-help extra");
  });

  it("without an error it is not invalid and has no description", () => {
    render(PasswordInput, { id: "pw", label: "Master password" });
    expect(field().getAttribute("aria-invalid")).toBe("false");
    expect(field().hasAttribute("aria-describedby")).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a warning while Caps Lock is on and describes the field with it; it disappears on blur", async () => {
    render(PasswordInput, { id: "pw", label: "Master password" });
    await fireEvent.keyDown(field(), { key: "A", modifierCapsLock: true });
    expect(screen.getByText("Caps Lock is on")).toBeTruthy();
    expect(field().getAttribute("aria-describedby")).toBe("pw-caps");
    await fireEvent.blur(field());
    expect(screen.queryByText("Caps Lock is on")).toBeNull();
  });

  it("field and button are inactive when disabled", () => {
    render(PasswordInput, { id: "pw", label: "Master password", disabled: true });
    expect(field().disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Master password: show" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("accessible names", () => {
    const { container } = render(PasswordInput, { id: "pw", label: "Master password", error: "Error" });
    expectAccessibleNames(container);
  });
});
