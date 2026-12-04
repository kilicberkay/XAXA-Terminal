import { fireEvent, render, screen } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import { expectAccessibleNames } from "../test-utils";
import PasswordInput from "./PasswordInput.svelte";

const field = () => screen.getByLabelText("Ana parola") as HTMLInputElement;

describe("PasswordInput", () => {
  it("varsayılan olarak gizli; göster/gizle düğmesi türü ve basılı durumunu değiştirir", async () => {
    render(PasswordInput, { id: "pw", label: "Ana parola" });
    expect(field().type).toBe("password");
    const toggle = screen.getByRole("button", { name: "Ana parola: göster" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe("pw");
    expect(toggle.textContent?.trim()).toBe("Göster");

    await fireEvent.click(toggle);
    expect(field().type).toBe("text");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle).toBe(screen.getByRole("button", { name: "Ana parola: gizle" }));
    expect(toggle.textContent?.trim()).toBe("Gizle");

    await fireEvent.click(toggle);
    expect(field().type).toBe("password");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("göster/gizle değeri değiştirmez", async () => {
    render(PasswordInput, { id: "pw", label: "Ana parola", value: "gizli-parola" });
    await fireEvent.click(screen.getByRole("button", { name: "Ana parola: göster" }));
    expect(field().value).toBe("gizli-parola");
  });

  it("hata alert olarak gösterilir, alan geçersiz işaretlenir ve hatayla açıklanır", () => {
    render(PasswordInput, { id: "pw", label: "Ana parola", error: "Parola yanlış", help: "Yardım", describedby: "ek" });
    expect(screen.getByRole("alert").textContent).toBe("Parola yanlış");
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(field().getAttribute("aria-describedby")).toBe("pw-err pw-help ek");
  });

  it("hatasızken geçersiz değil ve açıklama yok", () => {
    render(PasswordInput, { id: "pw", label: "Ana parola" });
    expect(field().getAttribute("aria-invalid")).toBe("false");
    expect(field().hasAttribute("aria-describedby")).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Caps Lock açıkken uyarı gösterir, alan uyarıyla açıklanır; odak kaybında kaybolur", async () => {
    render(PasswordInput, { id: "pw", label: "Ana parola" });
    await fireEvent.keyDown(field(), { key: "A", modifierCapsLock: true });
    expect(screen.getByText("Caps Lock açık")).toBeTruthy();
    expect(field().getAttribute("aria-describedby")).toBe("pw-caps");
    await fireEvent.blur(field());
    expect(screen.queryByText("Caps Lock açık")).toBeNull();
  });

  it("devre dışıyken alan ve düğme etkisiz", () => {
    render(PasswordInput, { id: "pw", label: "Ana parola", disabled: true });
    expect(field().disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Ana parola: göster" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("erişilebilir adlar", () => {
    const { container } = render(PasswordInput, { id: "pw", label: "Ana parola", error: "Hata" });
    expectAccessibleNames(container);
  });
});
