import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnownHost } from "../../lib/api";
import { toasts } from "../../lib/toast.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "../test-utils";
import KnownHostsDialog from "./KnownHostsDialog.svelte";

const HOSTS: KnownHost[] = [
  { host: "web.example.com", algorithm: "ssh-ed25519", fingerprint: "SHA256:aaaa1111" },
  { host: "[db.example.com]:2222", algorithm: "ecdsa-sha2-nistp256", fingerprint: "SHA256:bbbb2222" },
  { host: "192.0.2.5", algorithm: "rsa-sha2-512", fingerprint: "SHA256:cccc3333" },
];

const writeText = vi.fn<(s: string) => Promise<void>>();
// Kapalı dialog erişilebilirlik ağacında yok; kapalılık denetimi için doğrudan seçilir
const mainDialog = () =>
  document.querySelector(`dialog[aria-label="Güvenilen sunucu anahtarları"]`) as HTMLDialogElement;
const rows = () => within(mainDialog()).queryAllByRole("row").slice(1); // başlık satırı hariç
const hostsInTable = () => rows().map((r) => within(r).getAllByRole("cell")[0].textContent);
const lastToast = () => toasts.at(-1);

beforeEach(() => {
  clearMocks();
  toasts.length = 0;
  writeText.mockReset().mockResolvedValue();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

afterEach(() => {
  Reflect.deleteProperty(navigator, "clipboard");
});

async function search(q: string): Promise<void> {
  await fireEvent.input(screen.getByRole("searchbox", { name: "Sunucu anahtarlarında ara" }), { target: { value: q } });
}

describe("KnownHostsDialog", () => {
  it("kapalıyken liste istenmez", async () => {
    const ipc = mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: false });
    await flush();
    expect(ipc.called("known_hosts_list")).toBe(false);
  });

  it("açılınca listeler: sunucu, algoritma, parmak izi", async () => {
    const ipc = mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    expect(ipc.argsOf("known_hosts_list")).toHaveLength(1);
    expect(hostsInTable()).toEqual(HOSTS.map((h) => h.host));
    const cells = within(rows()[1]).getAllByRole("cell").map((c) => c.textContent?.trim());
    expect(cells.slice(0, 3)).toEqual(["[db.example.com]:2222", "ecdsa-sha2-nistp256", "SHA256:bbbb2222"]);
  });

  it("yüklenirken durum mesajı gösterilir", async () => {
    let resolve!: (h: KnownHost[]) => void;
    mockApi({ known_hosts_list: () => new Promise<KnownHost[]>((r) => (resolve = r)) });
    render(KnownHostsDialog, { open: true });
    await flush();
    expect(within(mainDialog()).getByRole("status").textContent).toContain("Yükleniyor…");
    resolve(HOSTS);
    await flush();
    expect(within(mainDialog()).queryByRole("status")).toBeNull();
    expect(rows()).toHaveLength(3);
  });

  it("kayıt yoksa boş durum metni", async () => {
    mockApi({ known_hosts_list: () => [] });
    render(KnownHostsDialog, { open: true });
    await flush();
    expect(screen.getByText(/Henüz güvenilen sunucu anahtarı yok/)).toBeTruthy();
    expect(within(mainDialog()).queryByRole("table")).toBeNull();
  });

  it("liste alınamazsa hata bildirimi ve Tekrar dene düğmesi gösterilir", async () => {
    let fail = true;
    const ipc = mockApi({
      known_hosts_list: () => (fail ? Promise.reject("Kasa kilitli") : HOSTS),
    });
    render(KnownHostsDialog, { open: true });
    await flush();
    expect(lastToast()).toMatchObject({ kind: "error", message: "Sunucu anahtarları alınamadı: Kasa kilitli" });
    expect(within(mainDialog()).queryByRole("table")).toBeNull();
    const alert = within(mainDialog()).getByRole("alert");
    expect(alert.textContent).toContain("Sunucu anahtarları alınamadı: Kasa kilitli");
    expect(screen.queryByText(/Henüz güvenilen sunucu anahtarı yok/)).toBeNull();
    fail = false;
    await fireEvent.click(within(alert).getByRole("button", { name: "Tekrar dene" }));
    await flush();
    expect(ipc.argsOf("known_hosts_list")).toHaveLength(2);
    expect(rows()).toHaveLength(3);
  });

  it("sunucu sayısı rozeti toplam ve filtrelenen sayıyı gösterir", async () => {
    mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    expect(screen.getByTestId("kh-count").textContent?.trim()).toBe("3");
    await search("web");
    expect(screen.getByTestId("kh-count").textContent?.trim()).toBe("1 / 3");
    await search("");
    expect(screen.getByTestId("kh-count").textContent?.trim()).toBe("3");
  });

  it("arama sunucu, algoritma ve parmak izinde büyük/küçük harf duyarsız süzer", async () => {
    mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    await search("  DB.EXAMPLE ");
    expect(hostsInTable()).toEqual(["[db.example.com]:2222"]);
    await search("rsa");
    expect(hostsInTable()).toEqual(["192.0.2.5"]);
    await search("cccc");
    expect(hostsInTable()).toEqual(["192.0.2.5"]);
    await search("yok-böyle-bir-şey");
    expect(screen.getByText("Aramayla eşleşen kayıt yok.")).toBeTruthy();
    await search("");
    expect(rows()).toHaveLength(3);
  });

  it("kapatınca arama temizlenir", async () => {
    mockApi({ known_hosts_list: () => HOSTS });
    const { rerender } = render(KnownHostsDialog, { open: true });
    await flush();
    await search("web");
    // Başlıktaki × ve alttaki "Kapat" aynı adı taşır; alttakine basılır
    await fireEvent.click(within(mainDialog()).getAllByRole("button", { name: "Kapat" })[1]);
    await tick();
    expect(mainDialog().open).toBe(false);
    await rerender({ open: true });
    await flush();
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
    expect(rows()).toHaveLength(3);
  });

  it("parmak izi panoya kopyalanır ve bildirilir", async () => {
    mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "web.example.com parmak izini kopyala" }));
    await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("SHA256:aaaa1111");
    expect(lastToast()).toMatchObject({ kind: "success", message: "Parmak izi kopyalandı" });
  });

  it("kopyalama başarısızsa hata bildirilir", async () => {
    writeText.mockRejectedValue(new Error("izin yok"));
    mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "192.0.2.5 parmak izini kopyala" }));
    await flush();
    expect(lastToast()).toMatchObject({ kind: "error", message: "Kopyalanamadı: izin yok" });
  });

  it("kaldırma onay ister; Vazgeç hiçbir şey silmez", async () => {
    const ipc = mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "[db.example.com]:2222 anahtarını kaldır" }));
    await tick();
    const confirm = screen.getByRole("dialog", { name: "Anahtarı kaldır" }) as HTMLDialogElement;
    expect(confirm.open).toBe(true);
    expect(confirm.textContent).toContain("[db.example.com]:2222");
    expect(confirm.textContent).toContain("ecdsa-sha2-nistp256");
    expect(confirm.textContent).toContain("SHA256:bbbb2222");
    expect(ipc.called("known_hosts_remove")).toBe(false);
    await fireEvent.click(within(confirm).getByRole("button", { name: "Vazgeç" }));
    await tick();
    expect(confirm.open).toBe(false);
    expect(ipc.called("known_hosts_remove")).toBe(false);
    expect(mainDialog().open).toBe(true);
  });

  it("onaylayınca doğru sunucu/parmak iziyle kaldırır, bildirir ve listeyi yeniler", async () => {
    let list = HOSTS;
    const ipc = mockApi({
      known_hosts_list: () => list,
      known_hosts_remove: ({ host }) => {
        list = list.filter((h) => h.host !== host);
      },
    });
    render(KnownHostsDialog, { open: true });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "web.example.com anahtarını kaldır" }));
    await tick();
    const confirm = screen.getByRole("dialog", { name: "Anahtarı kaldır" }) as HTMLDialogElement;
    await fireEvent.click(within(confirm).getByRole("button", { name: "Kaldır" }));
    await flush();
    expect(ipc.argsOf("known_hosts_remove")).toEqual([{ host: "web.example.com", fingerprint: "SHA256:aaaa1111" }]);
    expect(lastToast()).toMatchObject({ kind: "success", message: "web.example.com anahtarı kaldırıldı" });
    expect(confirm.open).toBe(false);
    expect(ipc.argsOf("known_hosts_list")).toHaveLength(2);
    expect(hostsInTable()).toEqual(["[db.example.com]:2222", "192.0.2.5"]);
  });

  it("kaldırma başarısızsa onay açık kalır ve hata bildirilir", async () => {
    mockApi({ known_hosts_list: () => HOSTS, known_hosts_remove: () => Promise.reject("known_hosts yazılamadı") });
    render(KnownHostsDialog, { open: true });
    await flush();
    await fireEvent.click(screen.getByRole("button", { name: "192.0.2.5 anahtarını kaldır" }));
    await tick();
    const confirm = screen.getByRole("dialog", { name: "Anahtarı kaldır" }) as HTMLDialogElement;
    await fireEvent.click(within(confirm).getByRole("button", { name: "Kaldır" }));
    await flush();
    expect(lastToast()).toMatchObject({ kind: "error", message: "known_hosts yazılamadı" });
    expect(confirm.open).toBe(true);
    expect((within(confirm).getByRole("button", { name: "Kaldır" }) as HTMLButtonElement).disabled).toBe(false);
    expect(rows()).toHaveLength(3);
  });

  it("erişilebilir adlar", async () => {
    mockApi({ known_hosts_list: () => HOSTS });
    render(KnownHostsDialog, { open: true });
    await flush();
    expectAccessibleNames(document.body);
  });
});
