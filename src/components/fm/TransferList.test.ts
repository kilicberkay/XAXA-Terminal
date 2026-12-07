import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { emit } from "@tauri-apps/api/event";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { transfers, type Transfer } from "../../lib/transfers.svelte";
import { clearMocks, expectAccessibleNames, mockApi } from "../test-utils";
import TransferList from "./TransferList.svelte";

const NOW = 1_700_000_000_000;

function add(t: Partial<Transfer> & Pick<Transfer, "id" | "name" | "status">): void {
  transfers.push({
    connId: "c1",
    direction: "upload",
    from: `/yerel/${t.name}`,
    to: `/uzak/${t.name}`,
    done: 0,
    total: 0,
    current: "",
    error: null,
    startedAt: NOW,
    resumedDone: 0,
    resume: false,
    ...t,
  });
}

const cancelBtn = (name: string) => screen.queryByRole("button", { name: `${name} aktarımını iptal et` });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW + 4000);
});

afterEach(() => {
  vi.useRealTimers();
  transfers.splice(0);
  cleanup();
  clearMocks();
});

describe("TransferList", () => {
  it("klasör taranırken bulunan dosya sayısını gösterir", async () => {
    mockApi();
    add({ id: "k", name: "klasör", status: "running" });
    render(TransferList, { connId: "c1" });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByText("Aktarılıyor")).toBeTruthy();
    await emit("transfer-scan", { transferId: "k", files: 42 });
    await tick();
    expect(screen.getByText("Taranıyor… 42 dosya")).toBeTruthy();
  });

  it("aktarım yokken hiçbir şey çizilmez", () => {
    add({ id: "x", name: "baska.bin", status: "running", connId: "c2" });
    const { container } = render(TransferList, { connId: "c1" });
    expect(container.querySelector("section")).toBeNull();
  });

  it("yalnızca bu bağlantının aktarımlarını durumlarıyla gösterir", () => {
    add({ id: "1", name: "çalışan.bin", status: "running", done: 4 * 1024 * 1024, total: 8 * 1024 * 1024 });
    add({ id: "2", name: "sırada.txt", status: "queued", direction: "download" });
    add({ id: "3", name: "bitti.txt", status: "done", total: 10, done: 10 });
    add({ id: "4", name: "hatalı.txt", status: "error", error: "izin yok" });
    add({ id: "5", name: "iptal.txt", status: "cancelled" });
    add({ id: "6", name: "baska.bin", status: "running", connId: "c2" });
    render(TransferList, { connId: "c1" });

    const region = screen.getByRole("region", { name: "Aktarımlar" });
    expect(region.querySelectorAll("li")).toHaveLength(5);
    expect(screen.queryByText("baska.bin")).toBeNull();
    expect(screen.getByText("2 etkin")).toBeTruthy();
    // 4 MiB / 4 sn = 1 MiB/s; kalan 4 MiB → 4sn (sayılar ve birimler tr biçiminde)
    expect(screen.getByText("4,0 MiB / 8,0 MiB · 1,0 MiB/s · 4sn")).toBeTruthy();
    expect(screen.getByText("Sırada")).toBeTruthy();
    expect(screen.getByText("Tamamlandı")).toBeTruthy();
    expect(screen.getByText("Hata")).toBeTruthy();
    expect(screen.getByText("izin yok")).toBeTruthy();
    expect(screen.getByText("İptal edildi")).toBeTruthy();
    expect(screen.getByText("çalışan.bin").getAttribute("title")).toBe("/yerel/çalışan.bin → /uzak/çalışan.bin");
    expectAccessibleNames(document.body);
  });

  it("ilerleme çubuğu yalnızca etkin aktarımlarda, yüzde değeriyle", () => {
    add({ id: "1", name: "a", status: "running", done: 25, total: 100 });
    add({ id: "2", name: "b", status: "queued" });
    add({ id: "3", name: "c", status: "done" });
    render(TransferList, { connId: "c1" });
    const bars = screen.getAllByRole("progressbar");
    expect(bars.map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-valuenow")])).toEqual([
      ["a ilerleme", "25"],
      ["b ilerleme", "0"],
    ]);
  });

  it("klasör aktarımında geçerli dosya adı gösterilir", () => {
    add({ id: "1", name: "proje", status: "running", current: "proje/src/main.rs", total: 10, done: 1 });
    render(TransferList, { connId: "c1" });
    expect(screen.getByText("proje/src/main.rs")).toBeTruthy();
  });

  it("iptal düğmesi yalnızca etkin aktarımlarda; çalışan aktarımda transfer_cancel çağrılır", async () => {
    const ipc = mockApi();
    add({ id: "t-run", name: "a", status: "running", total: 10, done: 1 });
    add({ id: "t-done", name: "b", status: "done" });
    render(TransferList, { connId: "c1" });
    expect(cancelBtn("b")).toBeNull();
    await fireEvent.click(cancelBtn("a")!);
    await vi.waitFor(() => expect(ipc.argsOf("transfer_cancel")).toEqual([{ transferId: "t-run" }]));
  });

  it("sıradaki aktarım arka uca gitmeden iptal edilir", async () => {
    const ipc = mockApi();
    add({ id: "t-q", name: "a", status: "queued" });
    render(TransferList, { connId: "c1" });
    await fireEvent.click(cancelBtn("a")!);
    await tick();
    expect(screen.getByText("İptal edildi")).toBeTruthy();
    expect(cancelBtn("a")).toBeNull();
    expect(ipc.called("transfer_cancel")).toBe(false);
  });

  it("'Bitenleri temizle' yalnızca bitmiş aktarımları kaldırır; hepsi etkinse devre dışı", async () => {
    add({ id: "1", name: "a", status: "running" });
    add({ id: "2", name: "b", status: "done" });
    add({ id: "3", name: "c", status: "error", error: "x" });
    add({ id: "4", name: "d", status: "done", connId: "c2" });
    render(TransferList, { connId: "c1" });
    const clear = screen.getByRole("button", { name: "Bitenleri temizle" }) as HTMLButtonElement;
    expect(clear.disabled).toBe(false);
    await fireEvent.click(clear);
    expect(screen.queryByText("b")).toBeNull();
    expect(screen.queryByText("c")).toBeNull();
    expect(screen.getByText("a")).toBeTruthy();
    expect(clear.disabled).toBe(true);
    expect(transfers.map((t) => t.id)).toEqual(["1", "4"]);
  });

  it("sıra denetimleri: duraklat, sürdür, yeniden dene, taşı ve tümünü duraklat/sürdür", async () => {
    const ipc = mockApi();
    add({ id: "r", name: "a", status: "running", total: 10, done: 1 });
    add({ id: "q1", name: "b", status: "queued" });
    add({ id: "q2", name: "c", status: "queued" });
    add({ id: "p", name: "d", status: "paused", total: 10, done: 4, resume: true });
    add({ id: "e", name: "f", status: "error", error: "koptu" });
    render(TransferList, { connId: "c1" });
    const btn = (name: string) => screen.queryByRole("button", { name });

    expect(screen.getByText("Duraklatıldı")).toBeTruthy();
    expect(btn("a aktarımını sırada yukarı taşı")).toBeNull();
    expect(btn("d aktarımını duraklat")).toBeNull();
    expect(btn("f aktarımını iptal et")).toBeNull();
    expectAccessibleNames(document.body);

    await fireEvent.click(btn("c aktarımını sırada yukarı taşı")!);
    expect(transfers.map((t) => t.id)).toEqual(["r", "q2", "q1", "p", "e"]);

    await fireEvent.click(btn("a aktarımını duraklat")!);
    await vi.waitFor(() => expect(ipc.argsOf("transfer_pause")).toEqual([{ transferId: "r" }]));

    await fireEvent.click(btn("Tümünü duraklat")!);
    expect(transfers.find((t) => t.id === "q1")!.status).toBe("paused");

    await fireEvent.click(btn("d aktarımını sürdür")!);
    await fireEvent.click(btn("f aktarımını yeniden dene")!);
    expect(transfers.find((t) => t.id === "e")).toMatchObject({ resume: true, error: null });
    expect(transfers.find((t) => t.id === "p")!.resume).toBe(true);

    await fireEvent.click(btn("Tümünü sürdür")!);
    expect(transfers.find((t) => t.id === "q1")!.status).not.toBe("paused");
  });

  it("daralt/genişlet düğmesi listeyi gizler ve durumunu bildirir", async () => {
    add({ id: "1", name: "a", status: "running" });
    render(TransferList, { connId: "c1" });
    const toggle = screen.getByRole("button", { name: "Aktarımları gizle" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.click(toggle);
    expect(screen.queryByText("a")).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("Aktarımları göster");
    expect(screen.getByText("1 etkin")).toBeTruthy();
  });

  it("duraklat-sürdür sonrası hız ve ETA yalnızca resumedDone üstündeki baytlardan hesaplanır", () => {
    // 10 MiB toplam; 6 MiB önceden aktarılmış (resumedDone), son 4 saniyede +2 MiB = 512 KiB/s; kalan 2 MiB -> 4sn
    add({
      id: "1",
      name: "resume.bin",
      status: "running",
      done: 8 * 1024 * 1024,
      resumedDone: 6 * 1024 * 1024,
      total: 10 * 1024 * 1024,
    });
    render(TransferList, { connId: "c1" });
    expect(screen.getByText("8,0 MiB / 10 MiB · 512 KiB/s · 4sn")).toBeTruthy();
  });

  it("ETA insan okunur ve dile göre biçimlendirilir (tr: 3d 15sn, 1 sa 2d)", () => {
    // 4 saniyede 400 B -> 100 B/s. Kalan 19500 B -> 195s = 3m 15s
    add({ id: "1", name: "min.bin", status: "running", done: 400, total: 19_900 });
    // 4 saniyede 400 B -> 100 B/s. Kalan 372000 B -> 3720s = 1h 2m
    add({ id: "2", name: "hr.bin", status: "running", done: 400, total: 372_400 });
    render(TransferList, { connId: "c1" });
    expect(screen.getByText(/3d 15sn/)).toBeTruthy();
    expect(screen.getByText(/1 sa 2d/)).toBeTruthy();
  });

  it("hatalı aktarım varsa 'Retry failed' düğmesi görünür ve tüm hatalıları yeniden dener", async () => {
    mockApi();
    add({ id: "e1", name: "a.bin", status: "error", error: "err1" });
    add({ id: "e2", name: "b.bin", status: "error", error: "err2" });
    render(TransferList, { connId: "c1" });
    const btn = screen.getByRole("button", { name: "Başarısızları yeniden dene" });
    await fireEvent.click(btn);
    expect(transfers.every((x) => x.status !== "error")).toBe(true);
  });

  it("daraltılmış başlıkta etkin aktarımlar için genel ilerleme çubuğu gösterilir", async () => {
    add({ id: "1", name: "a.bin", status: "running", done: 50, total: 100 });
    add({ id: "2", name: "b.bin", status: "queued", done: 0, total: 100 });
    render(TransferList, { connId: "c1" });
    await fireEvent.click(screen.getByRole("button", { name: "Aktarımları gizle" }));
    const bar = screen.getByRole("progressbar", { name: "Genel aktarım ilerlemesi" });
    expect(bar.getAttribute("aria-valuenow")).toBe("25");
  });
});
