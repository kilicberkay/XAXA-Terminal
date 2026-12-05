import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectRequest, ConnectResult } from "../lib/api";
import { app, connectSsh, prompt, type Prompt } from "../lib/app.svelte";
import ConnectDialogs from "./ConnectDialogs.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

// settings.svelte.ts modül yüklenirken matchMedia kullanır; jsdom'da yok
vi.hoisted(() => {
  window.matchMedia ??= ((q: string) =>
    ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

const base: ConnectRequest = {
  host: "srv.example.com",
  port: 22,
  username: "root",
  auth: "password",
  keyPath: null,
  profileId: "p1",
  secret: null,
  saveSecret: false,
  jumpProfileId: null,
  jumpSecret: null,
};
const hostKey = { host: "srv.example.com", port: 2222, algorithm: "ssh-ed25519", fingerprint: "SHA256:NEWfp+abc/123" };

/** ssh_connect / ssh_auth_respond yanıtlarını sırayla döndürür */
function backend(results: ConnectResult[]) {
  const queue = [...results];
  return mockApi({ ssh_connect: () => queue.shift(), ssh_auth_respond: () => queue.shift() });
}

/** Doğrudan bir istem açar; yanıt resolve ile yakalanır */
async function ask(p: Prompt) {
  const resolve = vi.fn();
  prompt.current = { ...p, resolve };
  await tick();
  return resolve;
}

const btn = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const dialog = () => document.querySelector("dialog");

beforeEach(() => {
  app.vault = "unlocked";
  app.profiles = [];
  prompt.current = null;
});
afterEach(() => clearMocks());

describe("ConnectDialogs — sunucu anahtarı", () => {
  it("istem yokken hiçbir şey çizilmez", () => {
    render(ConnectDialogs);
    expect(dialog()).toBeNull();
  });

  it("bilinmeyen anahtar: sunucu, algoritma ve parmak izi gösterilir; Güven → known_hosts'a eklenir ve bağlanılır", async () => {
    const api = backend([{ status: "hostKeyUnknown", ...hostKey }, { status: "connected", connId: "c1" }]);
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    expect(screen.getByRole("dialog", { name: "Bilinmeyen sunucu anahtarı" })).toBeTruthy();
    expect(screen.getByText("srv.example.com:2222")).toBeTruthy();
    expect(screen.getByText("ssh-ed25519")).toBeTruthy();
    expect(screen.getByText("SHA256:NEWfp+abc/123")).toBeTruthy();
    await fireEvent.click(btn("Güven ve bağlan"));
    expect(await result).toBe("c1");
    expect(api.argsOf("ssh_trust_host_key")).toEqual([
      { host: "srv.example.com", port: 2222, fingerprint: "SHA256:NEWfp+abc/123", replace: false },
    ]);
    expect(api.argsOf("ssh_connect")).toHaveLength(2);
    await tick();
    expect(dialog()).toBeNull();
  });

  it.each([
    ["İptal", () => fireEvent.click(btn("İptal"))],
    ["Kapat", () => fireEvent.click(btn("Kapat"))],
    ["Esc", () => fireEvent.keyDown(document.body, { key: "Escape" })],
  ])("bilinmeyen anahtar: %s → bağlantı iptal, anahtar eklenmez", async (_, act) => {
    const api = backend([{ status: "hostKeyUnknown", ...hostKey }]);
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    await act();
    expect(await result).toBeNull();
    expect(api.called("ssh_trust_host_key")).toBe(false);
    expect(prompt.current).toBeNull();
  });

  it("değişen anahtar: kayıtlı ve yeni parmak izi gösterilir; onay kutusu işaretlenmeden değiştirilemez", async () => {
    const api = backend([
      { status: "hostKeyChanged", previousFingerprint: "SHA256:OLDfp", ...hostKey },
      { status: "connected", connId: "c2" },
    ]);
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    expect(screen.getByRole("dialog", { name: "UYARI: Sunucu anahtarı değişti" })).toBeTruthy();
    expect(screen.getByText("srv.example.com:2222")).toBeTruthy();
    expect(screen.getByText("Kayıtlı parmak izi").nextElementSibling?.textContent).toBe("SHA256:OLDfp");
    expect(screen.getByText("Yeni parmak izi (ssh-ed25519)").nextElementSibling?.textContent).toBe(
      "SHA256:NEWfp+abc/123",
    );
    const replace = btn("Anahtarı değiştir ve bağlan");
    expect(replace.disabled).toBe(true);
    await fireEvent.click(screen.getByRole("checkbox", { name: /Anahtar değişikliğinin beklendiğini doğruladım/ }));
    expect(replace.disabled).toBe(false);
    await fireEvent.click(replace);
    expect(await result).toBe("c2");
    expect(api.argsOf("ssh_trust_host_key")).toEqual([
      { host: "srv.example.com", port: 2222, fingerprint: "SHA256:NEWfp+abc/123", replace: true },
    ]);
  });

  it("değişen anahtar: İptal → false ile yanıtlanır", async () => {
    const resolve = await ask({ type: "hostKeyChanged", info: hostKey, previous: "SHA256:OLDfp" });
    render(ConnectDialogs);
    await fireEvent.click(btn("İptal"));
    expect(resolve).toHaveBeenCalledExactlyOnceWith(false);
    expect(prompt.current).toBeNull();
  });

  it("değişen anahtar: onay işareti sonraki isteğe taşınmaz", async () => {
    render(ConnectDialogs);
    await ask({ type: "hostKeyChanged", info: hostKey, previous: "SHA256:OLDfp" });
    await fireEvent.click(screen.getByRole("checkbox"));
    await fireEvent.click(btn("İptal"));
    await ask({ type: "hostKeyChanged", info: hostKey, previous: "SHA256:OLDfp" });
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect(btn("Anahtarı değiştir ve bağlan").disabled).toBe(true);
  });

  it("bilinmeyen anahtar: İptal autofocus taşır (Güven taşımaz) ve parmak izi kopyalanabilir", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(ConnectDialogs);
    await ask({ type: "hostKeyUnknown", info: hostKey });
    expect(btn("İptal").hasAttribute("autofocus")).toBe(true);
    expect(btn("Güven ve bağlan").hasAttribute("autofocus")).toBe(false);
    await fireEvent.click(btn("Parmak izini kopyala"));
    await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("SHA256:NEWfp+abc/123");
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("değişen anahtar: parmak izi kopyalanabilir", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(ConnectDialogs);
    await ask({ type: "hostKeyChanged", info: hostKey, previous: "SHA256:OLDfp" });
    await fireEvent.click(btn("Parmak izini kopyala"));
    await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("SHA256:NEWfp+abc/123");
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("erişilebilirlik: anahtar diyalogları", async () => {
    render(ConnectDialogs);
    await ask({ type: "hostKeyUnknown", info: hostKey });
    expectAccessibleNames(document.body);
    prompt.current = null;
    await ask({ type: "hostKeyChanged", info: hostKey, previous: "SHA256:OLDfp" });
    expectAccessibleNames(document.body);
  });
});

describe("ConnectDialogs — parola istemi", () => {
  const secretPrompt = (o: Partial<Extract<Prompt, { type: "secret" }>> = {}): Prompt => ({
    type: "secret",
    kind: "password",
    hop: "target",
    target: "root@srv",
    error: null,
    canSave: true,
    ...o,
  });

  it("parola: başlık/etiket 'Parola'; boşken Bağlan kapalı; gönderimde {secret, save} döner", async () => {
    render(ConnectDialogs);
    const resolve = await ask(secretPrompt());
    expect(screen.getByRole("dialog", { name: "Parola" })).toBeTruthy();
    expect(screen.getByText(/için parolayı girin\./)).toBeTruthy();
    const input = screen.getByLabelText("Parola", { selector: "input" }) as HTMLInputElement;
    expect(input.type).toBe("password");
    // PasswordInput Göster/Gizle düğmesi
    await fireEvent.click(btn("Parola: göster"));
    expect(input.type).toBe("text");
    await fireEvent.click(btn("Parola: gizle"));
    expect(input.type).toBe("password");
    expect(btn("Bağlan").disabled).toBe(true);
    await fireEvent.input(input, { target: { value: "hunter2" } });
    expect(btn("Bağlan").disabled).toBe(false);
    await fireEvent.click(btn("Bağlan"));
    expect(resolve).toHaveBeenCalledExactlyOnceWith({ secret: "hunter2", save: false });
  });

  it("Kasaya kaydet işaretliyse save: true döner", async () => {
    render(ConnectDialogs);
    const resolve = await ask(secretPrompt());
    await fireEvent.input(screen.getByLabelText("Parola", { selector: "input" }), { target: { value: "pw" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Kasaya kaydet" }));
    await fireEvent.submit(document.getElementById("secret-form")!);
    expect(resolve).toHaveBeenCalledExactlyOnceWith({ secret: "pw", save: true });
  });

  it("boş parolayla form gönderimi yanıtlamaz", async () => {
    render(ConnectDialogs);
    const resolve = await ask(secretPrompt());
    await fireEvent.submit(document.getElementById("secret-form")!);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("passphrase: başlık/etiket 'Anahtar parolası'; kaydedilemiyorsa kutu yok", async () => {
    render(ConnectDialogs);
    await ask(secretPrompt({ kind: "passphrase", canSave: false }));
    expect(screen.getByRole("dialog", { name: "Anahtar parolası" })).toBeTruthy();
    expect(screen.getByText(/için özel anahtarın parolasını girin\./)).toBeTruthy();
    expect((screen.getByLabelText("Anahtar parolası", { selector: "input" }) as HTMLInputElement).type).toBe("password");
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("hatalı parola: hata uyarısı gösterilir ve alana bağlanır", async () => {
    render(ConnectDialogs);
    await ask(secretPrompt({ error: "Parola yanlış" }));
    expect(screen.getByRole("alert").textContent).toContain("Parola yanlış");
    const input = screen.getByLabelText("Parola", { selector: "input" });
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe("secret-err");
  });

  it("atlama sunucusu: başlıkta hedef belirtilir", async () => {
    render(ConnectDialogs);
    await ask(secretPrompt({ hop: "jump", target: "ops@bastion" }));
    expect(screen.getByRole("dialog", { name: "Atlama sunucusu: ops@bastion" })).toBeTruthy();
    expect(screen.getByText("Hedef sunucuya bu atlama sunucusu üzerinden bağlanılıyor.")).toBeTruthy();
  });

  it("İptal null döner ve yazılan parola sonraki isteğe taşınmaz", async () => {
    render(ConnectDialogs);
    const resolve = await ask(secretPrompt());
    await fireEvent.input(screen.getByLabelText("Parola", { selector: "input" }), { target: { value: "pw" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Kasaya kaydet" }));
    await fireEvent.click(btn("İptal"));
    expect(resolve).toHaveBeenCalledExactlyOnceWith(null);
    await ask(secretPrompt());
    expect((screen.getByLabelText("Parola", { selector: "input" }) as HTMLInputElement).value).toBe("");
    expect((screen.getByRole("checkbox", { name: "Kasaya kaydet" }) as HTMLInputElement).checked).toBe(false);
  });

  it("kasa kilitlenince istem gizlenir ve yazılan parola silinir; açılınca yeniden gösterilir", async () => {
    render(ConnectDialogs);
    const resolve = await ask(secretPrompt());
    await fireEvent.input(screen.getByLabelText("Parola", { selector: "input" }), { target: { value: "pw" } });
    app.vault = "locked";
    await tick();
    expect(dialog()).toBeNull();
    app.vault = "unlocked";
    await tick();
    expect((screen.getByLabelText("Parola", { selector: "input" }) as HTMLInputElement).value).toBe("");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("uçtan uca: girilen parola ve kaydet seçimi ssh_connect isteğine gider", async () => {
    const api = backend([
      { status: "needSecret", kind: "password", hop: "target" },
      { status: "connected", connId: "c3" },
    ]);
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    await fireEvent.input(screen.getByLabelText("Parola", { selector: "input" }), { target: { value: "pw" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Kasaya kaydet" }));
    await fireEvent.click(btn("Bağlan"));
    expect(await result).toBe("c3");
    expect(api.argsOf("ssh_connect")[1].req).toMatchObject({ secret: "pw", saveSecret: true, jumpSecret: null });
  });

  it("erişilebilirlik: parola istemi (hata ve kaydet kutusu ile)", async () => {
    render(ConnectDialogs);
    await ask(secretPrompt({ error: "Parola yanlış" }));
    expectAccessibleNames(document.body);
  });
});

describe("ConnectDialogs — Doğrulama (keyboard-interactive)", () => {
  const XSS = `<img src=x onerror="window.__xss=1">`;
  const interactive = {
    status: "needInteractive",
    pendingId: "pend-42",
    hop: "target",
    name: `Ad ${XSS}`,
    instructions: `Talimat ${XSS}\nikinci satır`,
    prompts: [
      { text: "Verification code: ", echo: false },
      { text: "Kullanıcı:", echo: true },
      { text: "   ", echo: false },
    ],
  } as const satisfies ConnectResult;

  async function open() {
    const api = backend([structuredClone(interactive) as ConnectResult, { status: "connected", connId: "c4" }]);
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    return { api, result };
  }

  it("istem başına bir alan; echo=false parola, echo=true metin; boş istem metni için yedek etiket", async () => {
    await open();
    expect(screen.getByRole("dialog", { name: "Doğrulama" })).toBeTruthy();
    const inputs = [...document.querySelectorAll("#interactive-form input")] as HTMLInputElement[];
    expect(inputs).toHaveLength(3);
    const code = screen.getByLabelText("Verification code:") as HTMLInputElement;
    const user = screen.getByLabelText("Kullanıcı:") as HTMLInputElement;
    const third = screen.getByLabelText("Yanıt 3") as HTMLInputElement;
    expect(inputs).toEqual([code, user, third]);
    expect([code.type, user.type, third.type]).toEqual(["password", "text", "password"]);
    expect(code.autocomplete).toBe("one-time-code");
    expect(user.autocomplete).toBe("off");
  });

  it("ad ve talimatlar HTML olarak değil düz metin olarak gösterilir", async () => {
    await open();
    expect(document.querySelector("img")).toBeNull();
    expect((window as { __xss?: number }).__xss).toBeUndefined();
    expect(screen.getByText(`Ad ${XSS}`)).toBeTruthy();
    // Satır sonu korunur (whitespace-pre-line); normalizer kapalı: metin birebir
    expect(screen.getByText(`Talimat ${XSS}\nikinci satır`, { normalizer: (t) => t })).toBeTruthy();
  });

  it("gönderim (Enter/Doğrula) yanıtları sırayla ssh_auth_respond'a iletir", async () => {
    const { api, result } = await open();
    await fireEvent.input(screen.getByLabelText("Verification code:"), { target: { value: "123456" } });
    await fireEvent.input(screen.getByLabelText("Kullanıcı:"), { target: { value: "berk" } });
    // Alanlar ve Doğrula düğmesi aynı forma bağlı: tarayıcıda Enter bu formu gönderir
    const form = document.getElementById("interactive-form") as HTMLFormElement;
    expect((screen.getByLabelText("Verification code:") as HTMLInputElement).form).toBe(form);
    expect(btn("Doğrula").form).toBe(form);
    expect(btn("Doğrula").type).toBe("submit");
    await fireEvent.submit(form);
    expect(await result).toBe("c4");
    expect(api.argsOf("ssh_auth_respond")).toEqual([{ pendingId: "pend-42", responses: ["123456", "berk", ""] }]);
    expect(api.called("ssh_auth_cancel")).toBe(false);
  });

  it("Doğrula düğmesi formu gönderir", async () => {
    const { api, result } = await open();
    await fireEvent.input(screen.getByLabelText("Verification code:"), { target: { value: "1" } });
    await fireEvent.click(btn("Doğrula"));
    expect(await result).toBe("c4");
    expect(api.argsOf("ssh_auth_respond")[0].responses).toEqual(["1", "", ""]);
  });

  it.each([
    ["İptal", () => fireEvent.click(btn("İptal"))],
    ["Esc", () => fireEvent.keyDown(document.body, { key: "Escape" })],
  ])("%s → ssh_auth_cancel bekleyen kimlikle çağrılır, bağlantı iptal", async (_, act) => {
    const { api, result } = await open();
    await act();
    expect(await result).toBeNull();
    expect(api.argsOf("ssh_auth_cancel")).toEqual([{ pendingId: "pend-42" }]);
    expect(api.called("ssh_auth_respond")).toBe(false);
  });

  it("art arda sorularda alanlar yenilenir (önceki yanıt taşınmaz)", async () => {
    const api = backend([
      { ...structuredClone(interactive), prompts: [{ text: "Parola:", echo: false }] } as ConnectResult,
      { ...structuredClone(interactive), pendingId: "pend-43", prompts: [{ text: "Kod:", echo: false }] } as ConnectResult,
      { status: "connected", connId: "c5" },
    ]);
    render(ConnectDialogs);
    const result = connectSsh(base, "root@srv");
    await flush();
    await fireEvent.input(screen.getByLabelText("Parola:"), { target: { value: "pw" } });
    await fireEvent.submit(document.getElementById("interactive-form")!);
    await flush();
    expect((screen.getByLabelText("Kod:") as HTMLInputElement).value).toBe("");
    await fireEvent.input(screen.getByLabelText("Kod:"), { target: { value: "999" } });
    await fireEvent.submit(document.getElementById("interactive-form")!);
    expect(await result).toBe("c5");
    expect(api.argsOf("ssh_auth_respond")).toEqual([
      { pendingId: "pend-42", responses: ["pw"] },
      { pendingId: "pend-43", responses: ["999"] },
    ]);
  });

  it("atlama sunucusu için başlıkta sunucu belirtilir", async () => {
    render(ConnectDialogs);
    await ask({ type: "interactive", hop: "jump", target: "ops@bastion", name: "", instructions: "", prompts: [] });
    expect(screen.getByRole("dialog", { name: "Doğrulama — atlama sunucusu: ops@bastion" })).toBeTruthy();
  });

  it("erişilebilirlik: doğrulama diyaloğu", async () => {
    await open();
    expectAccessibleNames(document.body);
  });
});
