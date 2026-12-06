import { emit } from "@tauri-apps/api/event";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveForward } from "../lib/api";
import { app } from "../lib/app.svelte";
import { toasts } from "../lib/toast.svelte";
import ForwardsView from "./ForwardsView.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

const conns = [
  { connId: "c1", label: "web-01" },
  { connId: "c2", label: "db-01" },
];

const fwd = (id: string, over: Partial<ActiveForward["spec"]> = {}, connId = "c1"): ActiveForward => ({
  id,
  connId,
  spec: { kind: "local", bindHost: "127.0.0.1", bindPort: 8080, destHost: "db.internal", destPort: 5432, ...over },
});

const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const type = (name: string, value: string) => fireEvent.input(field(name), { target: { value } });
const submit = () => fireEvent.click(screen.getByRole("button", { name: "Tüneli başlat" }));
const alerts = () => screen.queryAllByRole("alert").map((a) => a.textContent?.trim());
const toastList = () => toasts.map((t) => [t.kind, t.message]);

async function setup(handlers: Record<string, Handler> = {}, connections = conns) {
  const m = mockApi({ forward_list: () => [], forward_start: () => "f-new", ...handlers });
  const r = render(ForwardsView, { connections });
  await flush();
  return { m, ...r };
}

describe("ForwardsView", () => {
  beforeEach(() => {
    toasts.length = 0;
  });
  afterEach(() => {
    // Önce bileşen kaldırılsın: unlisten taklit edilmiş olay altyapısını kullanır
    cleanup();
    clearMocks();
  });

  it("açık bağlantı yoksa form yerine bilgi gösterilir; etkin tüneller yine listelenir", async () => {
    const { m } = await setup({ forward_list: () => [fwd("f1")] }, []);
    expect(screen.getByText(/önce açık bir SSH bağlantısı gerekir/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Tüneli başlat" })).toBeNull();
    expect(m.called("forward_list")).toBe(true);
    expect(screen.getByRole("button", { name: "127.0.0.1:8080 tünelini durdur" })).toBeTruthy();
  });

  it("liste yanıtı gelene kadar boş durum yerine yükleniyor gösterilir", async () => {
    let release!: (v: ActiveForward[]) => void;
    mockApi({ forward_list: () => new Promise<ActiveForward[]>((r) => (release = r)) });
    render(ForwardsView, { connections: conns });
    await flush();
    expect(screen.getByText("Yükleniyor…")).toBeTruthy();
    release([]);
    await flush();
    expect(screen.queryByText("Yükleniyor…")).toBeNull();
  });

  it("tünel kapandıktan sonra önceki liste yanıtını kullanmaz", async () => {
    let resolveOld!: (list: ActiveForward[]) => void;
    const old = new Promise<ActiveForward[]>((resolve) => { resolveOld = resolve; });
    let first = true;
    const { m } = await setup({
      forward_list: () => {
        if (!first) return [];
        first = false;
        return old;
      },
    });
    await emit("forward-closed", { forwardId: "f1", error: null });
    await flush();
    expect(m.argsOf("forward_list")).toHaveLength(2);
    resolveOld([fwd("f1")]);
    await flush();
    expect(screen.queryByRole("button", { name: "127.0.0.1:8080 tünelini durdur" })).toBeNull();
  });

  it("desteklenen türler yerel (-L), uzak (-R) ve dinamik (-D); varsayılan yerel", async () => {
    await setup();
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios.map((r) => r.labels?.[0].textContent?.trim())).toEqual(["Yerel (-L)", "Uzak (-R)", "Dinamik SOCKS (-D)"]);
    expect((screen.getByRole("radio", { name: "Yerel (-L)" }) as HTMLInputElement).checked).toBe(true);
    expect(field("Hedef adres")).toBeTruthy();
    expect(field("Hedef port")).toBeTruthy();
  });

  it("boş formda gönderilince alan hataları gösterilir ve istek atılmaz", async () => {
    const { m } = await setup();
    expect(alerts()).toEqual([]);
    await submit();
    expect(alerts()).toEqual(["1–65535 arası bir port girin.", "Hedef adres gerekli.", "1–65535 arası bir port girin."]);
    expect(field("Yerel port").getAttribute("aria-invalid")).toBe("true");
    expect(field("Yerel port").getAttribute("aria-describedby")).toBe("fw-bport-err");
    expect(field("Hedef adres").getAttribute("aria-invalid")).toBe("true");
    expect(field("Hedef port").getAttribute("aria-invalid")).toBe("true");
    expect(field("Dinlenecek adres").getAttribute("aria-invalid")).toBe("false");
    expect(m.called("forward_start")).toBe(false);
  });

  it("boş dinleme adresi reddedilir", async () => {
    const { m } = await setup();
    await type("Dinlenecek adres", "   ");
    await type("Yerel port", "8080");
    await type("Hedef adres", "db");
    await type("Hedef port", "5432");
    await submit();
    expect(alerts()).toEqual(["Adres gerekli."]);
    expect(field("Dinlenecek adres").getAttribute("aria-invalid")).toBe("true");
    expect(m.called("forward_start")).toBe(false);
  });

  it.each(["0", "65536", "abc", "80a", "-1", "1.5", "123456"])("geçersiz port reddedilir: %s", async (port) => {
    const { m } = await setup();
    await type("Yerel port", port);
    await type("Hedef adres", "db");
    await type("Hedef port", port);
    await submit();
    expect(alerts()).toEqual(["1–65535 arası bir port girin.", "1–65535 arası bir port girin."]);
    expect(m.called("forward_start")).toBe(false);
  });

  it("hatalar düzeltilince anında kalkar", async () => {
    await setup();
    await submit();
    expect(alerts()).toHaveLength(3);
    await type("Yerel port", "1");
    await type("Hedef adres", "db");
    await type("Hedef port", "65535");
    expect(alerts()).toEqual([]);
  });

  it("yerel tünel: forward_start tam spec ile çağrılır (kırpılmış, sayısal port), başarı bildirilir", async () => {
    const { m } = await setup();
    await type("Dinlenecek adres", " 127.0.0.1 ");
    await type("Yerel port", " 8080 ");
    await type("Hedef adres", "  db.internal ");
    await type("Hedef port", "5432");
    await submit();
    await flush();
    expect(m.argsOf("forward_start")).toEqual([
      {
        connId: "c1",
        spec: { kind: "local", bindHost: "127.0.0.1", bindPort: 8080, destHost: "db.internal", destPort: 5432 },
      },
    ]);
    expect(toastList()).toEqual([["success", "Tünel başlatıldı: 127.0.0.1:8080"]]);
    // Yerel port temizlenir, liste yenilenir; hata gösterilmez
    expect(field("Yerel port").value).toBe("");
    expect(alerts()).toEqual([]);
    expect(m.argsOf("forward_list")).toHaveLength(2);
  });

  it("dinamik tünel: hedef alanları gizlenir, doğrulanmaz ve null gönderilir", async () => {
    const { m } = await setup();
    await type("Hedef adres", "eski-hedef");
    await fireEvent.click(screen.getByRole("radio", { name: "Dinamik SOCKS (-D)" }));
    expect(screen.queryByLabelText("Hedef adres")).toBeNull();
    expect(screen.queryByLabelText("Hedef port")).toBeNull();
    expect(screen.getByText(/SOCKS5 proxy açar/)).toBeTruthy();
    await type("Yerel port", "1080");
    await submit();
    await flush();
    expect(m.argsOf("forward_start")).toEqual([
      { connId: "c1", spec: { kind: "dynamic", bindHost: "127.0.0.1", bindPort: 1080, destHost: null, destPort: null } },
    ]);
    expect(toastList()).toEqual([["success", "Tünel başlatıldı: 127.0.0.1:1080"]]);
  });

  it("uzak (-R): sunucu portu bu bilgisayardaki hedefe; profile kaydet tüneli profile ekler", async () => {
    app.connections = { c1: { label: "web", profileId: "p1", status: "connected" } };
    app.profiles = [
      {
        id: "p1",
        name: "web",
        group: null,
        host: "web",
        port: 22,
        username: "u",
        auth: "password",
        keyPath: null,
        jumpProfileId: null,
        hasSecret: false,
      },
    ];
    const { m } = await setup({ profile_save: (x) => ({ ...(x.profile as object), hasSecret: false }), profiles_list: () => app.profiles });
    await fireEvent.click(screen.getByRole("radio", { name: "Uzak (-R)" }));
    await type("Sunucu portu", "9000");
    await type("Hedef (bu bilgisayardan)", "localhost");
    await type("Hedef port", "3000");
    const spec = { kind: "remote", bindHost: "127.0.0.1", bindPort: 9000, destHost: "localhost", destPort: 3000 };
    await fireEvent.click(screen.getByRole("button", { name: "“web” oturumuna kaydet" }));
    await flush();
    expect(m.argsOf("profile_save")[0].profile).toMatchObject({ id: "p1", tunnels: [spec] });
    await submit();
    await flush();
    expect(m.argsOf("forward_start")).toEqual([{ connId: "c1", spec }]);
    app.connections = {};
    app.profiles = [];
  });

  it("IPv6 dinleme adresi köşeli parantezle gösterilir", async () => {
    await setup();
    await type("Dinlenecek adres", "::1");
    await type("Yerel port", "9000");
    await fireEvent.click(screen.getByRole("radio", { name: "Dinamik SOCKS (-D)" }));
    await submit();
    await flush();
    expect(toastList()).toEqual([["success", "Tünel başlatıldı: [::1]:9000"]]);
  });

  it("seçilen bağlantı kullanılır", async () => {
    const { m } = await setup();
    await fireEvent.change(screen.getByLabelText("Bağlantı"), { target: { value: "c2" } });
    await fireEvent.click(screen.getByRole("radio", { name: "Dinamik SOCKS (-D)" }));
    await type("Yerel port", "1080");
    await submit();
    await flush();
    expect(m.argsOf("forward_start")[0].connId).toBe("c2");
  });

  it("seçili bağlantı kapanırsa ilk açık bağlantıya geçilir", async () => {
    const { m, rerender } = await setup();
    await fireEvent.change(screen.getByLabelText("Bağlantı"), { target: { value: "c2" } });
    await rerender({ connections: [conns[0]] });
    expect((screen.getByLabelText("Bağlantı") as HTMLSelectElement).value).toBe("c1");
    await fireEvent.click(screen.getByRole("radio", { name: "Dinamik SOCKS (-D)" }));
    await type("Yerel port", "1080");
    await submit();
    await flush();
    expect(m.argsOf("forward_start")[0].connId).toBe("c1");
  });

  it("loopback olmayan dinleme adresinde ağa açıklık uyarısı gösterilir", async () => {
    await setup();
    expect(screen.queryByText(/yerel döngü \(loopback\) adresi değil/)).toBeNull();
    await type("Dinlenecek adres", "0.0.0.0");
    const warn = screen.getByText(/yerel döngü \(loopback\) adresi değil/).closest("[role=alert]") as HTMLElement;
    expect(warn).toBeTruthy();
    expect(within(warn).getByText("0.0.0.0")).toBeTruthy();
    for (const h of ["localhost", "127.0.0.2", "::1", "[::1]"]) {
      await type("Dinlenecek adres", h);
      expect(screen.queryByText(/yerel döngü \(loopback\) adresi değil/)).toBeNull();
    }
  });

  it("başlatma hatası bildirilir, form korunur ve liste yenilenir", async () => {
    const { m } = await setup({
      forward_start: () => {
        throw "Adres kullanımda";
      },
    });
    await fireEvent.click(screen.getByRole("radio", { name: "Dinamik SOCKS (-D)" }));
    await type("Yerel port", "1080");
    await submit();
    await flush();
    expect(toastList()).toEqual([["error", "Adres kullanımda"]]);
    expect(field("Yerel port").value).toBe("1080");
    expect(m.argsOf("forward_list")).toHaveLength(2);
    expect((screen.getByRole("button", { name: "Tüneli başlat" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("istek sürerken düğme devre dışıdır ve ikinci gönderim yapılmaz", async () => {
    let resolve!: (v: string) => void;
    const { m } = await setup({ forward_start: () => new Promise<string>((r) => (resolve = r)) });
    await fireEvent.click(screen.getByRole("radio", { name: "Dinamik SOCKS (-D)" }));
    await type("Yerel port", "1080");
    await submit();
    await flush();
    const btn = screen.getByRole("button", { name: "Tüneli başlat" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    await fireEvent.submit(btn.form!);
    expect(m.argsOf("forward_start")).toHaveLength(1);
    resolve("f1");
    await flush();
    expect(btn.disabled).toBe(false);
  });

  it("etkin tüneller tablo olarak listelenir", async () => {
    await setup({
      forward_list: () => [
        fwd("f1"),
        fwd("f2", { kind: "dynamic", bindHost: "0.0.0.0", bindPort: 1080, destHost: null, destPort: null }, "c2"),
        fwd("f3", { bindHost: "::1", bindPort: 2222, destHost: "fe80::1", destPort: 22 }, "deadbeefcafe"),
      ],
    });
    expect(screen.getByRole("heading", { name: /Etkin tüneller/ }).textContent).toMatch(/3/);
    const rows = screen.getAllByRole("row").slice(1);
    const cells = rows.map((r) => within(r).getAllByRole("cell").map((c) => c.textContent?.replace(/\s+/g, " ").trim()));
    expect(cells).toEqual([
      ["-L Yerel", "127.0.0.1:8080", "→db.internal:5432", "web-01", "Durdur"],
      ["-D Dinamik", "0.0.0.0:1080 ağa açık", "→SOCKS5", "db-01", "Durdur"],
      ["-L Yerel", "[::1]:2222", "→[fe80::1]:22", "deadbeef (kapalı)", "Durdur"],
    ]);
    // -L ve -D rozetleri görsel olarak ayrılır, adresler seçilebilir
    const badges = rows.map((r) => r.querySelector(".badge")?.className ?? "");
    expect(badges[0]).toContain("bg-accent-soft");
    expect(badges[1]).toContain("bg-warn-soft");
    expect(rows[0].querySelector(".select-text")?.textContent).toBe("127.0.0.1:8080");
  });

  it("kopyala düğmesi yerel adresi panoya kopyalar ve bildirim gösterir", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await setup({ forward_list: () => [fwd("f1")] });
    await fireEvent.click(screen.getByRole("button", { name: "127.0.0.1:8080 kopyala" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("127.0.0.1:8080");
    expect(toastList()).toEqual([["success", "Kopyalandı: 127.0.0.1:8080"]]);
  });

  it("birden fazla etkin tünel varken Stop all düğmesi görünür ve hepsini durdurur", async () => {
    let list = [fwd("f1"), fwd("f2", { bindPort: 9090 })];
    const { m } = await setup({
      forward_list: () => list,
      forward_stop: (a) => {
        list = list.filter((f) => f.id !== a.forwardId);
      },
    });
    const stopAllBtn = screen.getByRole("button", { name: "Tümünü durdur" });
    await fireEvent.click(stopAllBtn);
    await flush();
    expect(m.argsOf("forward_stop")).toEqual([{ forwardId: "f1" }, { forwardId: "f2" }]);
    expect(screen.queryByRole("button", { name: "Tümünü durdur" })).toBeNull();
  });

  it("tek tünel varken Stop all düğmesi gösterilmez", async () => {
    await setup({ forward_list: () => [fwd("f1")] });
    expect(screen.queryByRole("button", { name: "Tümünü durdur" })).toBeNull();
  });

  it("tünel yokken boş durum gösterilir", async () => {
    await setup();
    expect(screen.getByText("Etkin tünel yok.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("liste alınamazsa hata gösterilir; Yenile ile tekrar denenir", async () => {
    let fail = true;
    const { m } = await setup({
      forward_list: () => {
        if (fail) throw "Kasa kilitli";
        return [fwd("f1")];
      },
    });
    expect(alerts()).toEqual(["Tüneller alınamadı: Kasa kilitli"]);
    fail = false;
    await fireEvent.click(screen.getByRole("button", { name: "Yenile" }));
    await flush();
    expect(alerts()).toEqual([]);
    expect(m.argsOf("forward_list")).toHaveLength(2);
    expect(screen.getAllByRole("row")).toHaveLength(2);
  });

  it("Durdur forward_stop'u tünel kimliğiyle çağırır ve listeyi yeniler", async () => {
    let list = [fwd("f1"), fwd("f2", { bindPort: 9090 })];
    const { m } = await setup({
      forward_list: () => list,
      forward_stop: (a) => {
        list = list.filter((f) => f.id !== a.forwardId);
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "127.0.0.1:9090 tünelini durdur" }));
    await flush();
    expect(m.argsOf("forward_stop")).toEqual([{ forwardId: "f2" }]);
    expect(m.argsOf("forward_list")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "127.0.0.1:9090 tünelini durdur" })).toBeNull();
    expect(screen.getByRole("button", { name: "127.0.0.1:8080 tünelini durdur" })).toBeTruthy();
  });

  it("durdurma hatası bildirilir ve liste yine yenilenir", async () => {
    const { m } = await setup({
      forward_list: () => [fwd("f1")],
      forward_stop: () => {
        throw "Tünel bulunamadı";
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "127.0.0.1:8080 tünelini durdur" }));
    await flush();
    expect(toastList()).toEqual([["error", "Tünel bulunamadı"]]);
    expect(m.argsOf("forward_list")).toHaveLength(2);
  });

  it("forward-closed olayı listeyi yeniler; hata varsa bildirir", async () => {
    let list = [fwd("f1")];
    const { m } = await setup({ forward_list: () => list });
    list = [];
    await emit("forward-closed", { forwardId: "f1", error: null });
    await flush();
    expect(m.argsOf("forward_list")).toHaveLength(2);
    expect(toastList()).toEqual([]);
    expect(screen.getByText("Etkin tünel yok.")).toBeTruthy();

    await emit("forward-closed", { forwardId: "f9", error: "Bağlantı koptu" });
    await flush();
    expect(m.argsOf("forward_list")).toHaveLength(3);
    expect(toastList()).toEqual([["error", "Tünel kapandı: Bağlantı koptu"]]);
  });

  it("kaldırıldıktan sonra forward-closed olayı dinlenmez", async () => {
    const { m, unmount } = await setup();
    unmount();
    await emit("forward-closed", { forwardId: "f1", error: "x" });
    await flush();
    expect(m.argsOf("forward_list")).toHaveLength(1);
    expect(toastList()).toEqual([]);
  });

  it("erişilebilirlik: form, hatalar ve liste durumlarında denetimlerin adı var", async () => {
    const { container } = await setup({ forward_list: () => [fwd("f1")] });
    expectAccessibleNames(container);
    await submit();
    expectAccessibleNames(container);
    await fireEvent.click(screen.getByRole("radio", { name: "Dinamik SOCKS (-D)" }));
    expectAccessibleNames(container);
  });
});
