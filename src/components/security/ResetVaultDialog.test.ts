import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../lib/app.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "../test-utils";
import ResetVaultDialog from "./ResetVaultDialog.svelte";

// settings.svelte.ts yüklenirken matchMedia ister; jsdom'da yok. vi.hoisted içe aktarmalardan önce çalışır.
vi.hoisted(() => {
  window.matchMedia ??= (media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
});

const word = () => screen.getByLabelText(/Onaylamak için/) as HTMLInputElement;
const resetBtn = () => screen.getByRole("button", { name: "Kasayı sıfırla" }) as HTMLButtonElement;
const dialog = () => document.querySelector("dialog") as HTMLDialogElement;

async function type(v: string): Promise<void> {
  await fireEvent.input(word(), { target: { value: v } });
}

beforeEach(() => {
  clearMocks();
  app.vault = "locked";
});

describe("ResetVaultDialog", () => {
  it("onay sözcüğü yazılmadan sıfırlama düğmesi etkisiz ve vaultReset çağrılmaz", async () => {
    const ipc = mockApi();
    render(ResetVaultDialog, { open: true });
    expect(screen.getByRole("dialog", { name: "Kasayı sıfırla" })).toBeTruthy();
    expect(screen.getByText(/uygulamadan kaldırılır/)).toBeTruthy();
    expect(resetBtn().disabled).toBe(true);
    await type("SIFIRL");
    expect(resetBtn().disabled).toBe(true);
    // Enter ile form gönderimi de korunur
    await fireEvent.submit(word().form as HTMLFormElement);
    await flush();
    expect(ipc.called("vault_reset")).toBe(false);
    expect(app.vault).toBe("locked");
  });

  it.each(["SIFIRLA", "sıfırla", "  sıfırla  "])("'%s' yazınca sıfırlar, kurulum kipine geçer ve kapanır", async (v) => {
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

  it("'sifirla' (noktalı i olmadan Türkçe büyütmede SİFİRLA) kabul edilmez", async () => {
    mockApi();
    render(ResetVaultDialog, { open: true });
    await type("sifirla");
    expect(resetBtn().disabled).toBe(true);
  });

  it("Vazgeç hiçbir şey yapmadan kapatır; yeniden açılınca alan boştur", async () => {
    const ipc = mockApi();
    const { rerender } = render(ResetVaultDialog, { open: true });
    await type("SIFIRLA");
    await fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));
    await tick();
    expect(dialog().open).toBe(false);
    expect(ipc.called("vault_reset")).toBe(false);
    expect(app.vault).toBe("locked");
    await rerender({ open: true });
    expect(word().value).toBe("");
  });

  it("hata olursa açık kalır, hatayı alanla ilişkili gösterir", async () => {
    mockApi({ vault_reset: () => Promise.reject("Kasa dosyası silinemedi") });
    render(ResetVaultDialog, { open: true });
    await type("SIFIRLA");
    await fireEvent.click(resetBtn());
    await flush();
    expect(dialog().open).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("Kasa dosyası silinemedi");
    expect(word().getAttribute("aria-invalid")).toBe("true");
    expect(word().getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
    expect(app.vault).toBe("locked");
    expect(resetBtn().disabled).toBe(false);
  });

  it("istek sürerken düğme etkisiz (çift gönderim yok)", async () => {
    let done!: () => void;
    const ipc = mockApi({ vault_reset: () => new Promise<void>((r) => (done = r)) });
    render(ResetVaultDialog, { open: true });
    await type("SIFIRLA");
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

  it("erişilebilir adlar", async () => {
    mockApi();
    render(ResetVaultDialog, { open: true });
    expectAccessibleNames(document.body);
  });
});
