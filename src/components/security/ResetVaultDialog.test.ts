import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../lib/app.svelte";
import { loadLocale } from "../../lib/i18n.svelte";
import { settings } from "../../lib/settings.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "../test-utils";
import ResetVaultDialog from "./ResetVaultDialog.svelte";

// settings.svelte.ts needs matchMedia at load; jsdom lacks it. vi.hoisted runs before imports.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

const word = () => screen.getByLabelText(/to confirm/) as HTMLInputElement;
const resetBtn = () => screen.getByRole("button", { name: "Reset vault" }) as HTMLButtonElement;
const dialog = () => document.querySelector("dialog") as HTMLDialogElement;

async function type(v: string): Promise<void> {
  await fireEvent.input(word(), { target: { value: v } });
}

beforeEach(() => {
  clearMocks();
  app.vault = "locked";
});

describe("ResetVaultDialog", () => {
  it("reset button is inactive and vaultReset is not called until the confirmation word is typed", async () => {
    const ipc = mockApi();
    render(ResetVaultDialog, { open: true });
    expect(screen.getByRole("dialog", { name: "Reset vault" })).toBeTruthy();
    expect(screen.getByText(/removed from the app/)).toBeTruthy();
    expect(resetBtn().disabled).toBe(true);
    await type("RESE");
    expect(resetBtn().disabled).toBe(true);
    // Submitting the form with Enter is guarded too
    await fireEvent.submit(word().form as HTMLFormElement);
    await flush();
    expect(ipc.called("vault_reset")).toBe(false);
    expect(app.vault).toBe("locked");
  });

  it.each(["RESET", "reset", "  reset  "])("typing '%s' resets, switches to setup mode and closes", async (v) => {
    const ipc = mockApi();
    render(ResetVaultDialog, { open: true });
    await type(v);
    expect(resetBtn().disabled).toBe(false);
    await fireEvent.click(resetBtn());
    await flush();
    expect(ipc.argsOf("vault_reset")).toHaveLength(1);
    expect(app.vault).toBe("setup");
    expect(dialog().open).toBe(false);
  });

  // The confirmation word is localized; Turkish upper-casing (dotted/dotless i) is checked with the tr locale
  describe("Turkish locale", () => {
    const trWord = () => screen.getByRole("textbox") as HTMLInputElement;
    const trResetBtn = () => screen.getByRole("button", { name: "Kasayı sıfırla" }) as HTMLButtonElement;
    beforeEach(async () => {
      settings.language = "tr";
      await loadLocale("tr");
    });
    afterEach(() => {
      settings.language = "system";
    });

    it.each(["SIFIRLA", "sıfırla", "  sıfırla  "])("typing '%s' resets", async (v) => {
      const ipc = mockApi();
      render(ResetVaultDialog, { open: true });
      await fireEvent.input(trWord(), { target: { value: v } });
      expect(trResetBtn().disabled).toBe(false);
      await fireEvent.click(trResetBtn());
      await flush();
      expect(ipc.argsOf("vault_reset")).toHaveLength(1);
    });

    it("'sifirla' (dotted i, upper-cases to SİFİRLA in Turkish) is rejected", async () => {
      mockApi();
      render(ResetVaultDialog, { open: true });
      await fireEvent.input(trWord(), { target: { value: "sifirla" } });
      expect(trResetBtn().disabled).toBe(true);
    });
  });

  it("Cancel closes without doing anything; the field is empty when reopened", async () => {
    const ipc = mockApi();
    const { rerender } = render(ResetVaultDialog, { open: true });
    await type("RESET");
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await tick();
    expect(dialog().open).toBe(false);
    expect(ipc.called("vault_reset")).toBe(false);
    expect(app.vault).toBe("locked");
    await rerender({ open: true });
    expect(word().value).toBe("");
  });

  it("on error stays open and shows the error linked to the field", async () => {
    mockApi({ vault_reset: () => Promise.reject("Could not delete the vault file") });
    render(ResetVaultDialog, { open: true });
    await type("RESET");
    await fireEvent.click(resetBtn());
    await flush();
    expect(dialog().open).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("Could not delete the vault file");
    expect(word().getAttribute("aria-invalid")).toBe("true");
    expect(word().getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
    expect(app.vault).toBe("locked");
    expect(resetBtn().disabled).toBe(false);
  });

  it("button is inactive while the request runs (no double submit)", async () => {
    let done!: () => void;
    const ipc = mockApi({ vault_reset: () => new Promise<void>((r) => (done = r)) });
    render(ResetVaultDialog, { open: true });
    await type("RESET");
    await fireEvent.click(resetBtn());
    await flush();
    expect(resetBtn().disabled).toBe(true);
    await fireEvent.submit(word().form as HTMLFormElement);
    await flush();
    expect(ipc.argsOf("vault_reset")).toHaveLength(1);
    done();
    await flush();
    expect(dialog().open).toBe(false);
  });

  it("accessible names", async () => {
    mockApi();
    render(ResetVaultDialog, { open: true });
    expectAccessibleNames(document.body);
  });
});
