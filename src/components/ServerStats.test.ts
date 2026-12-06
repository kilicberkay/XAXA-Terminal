import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { SvelteMap } from "svelte/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerStats as Stats } from "../lib/api";
import ServerStats from "./ServerStats.svelte";
import { clearMocks, expectAccessibleNames, mockApi } from "./test-utils";

const GB = 1024 ** 3;

const sample = (over: Partial<Stats> = {}): Stats => ({
  hostname: "web-01",
  cpu: 42.4,
  cores: 4,
  load1: 0.53,
  memTotal: 16 * GB,
  memUsed: 4 * GB,
  netRx: 512,
  netTx: 1536,
  uptime: 3 * 86400 + 2 * 3600 + 5 * 60,
  users: [
    { name: "alice", sessions: 1 },
    { name: "bob", sessions: 2 },
    { name: "carol", sessions: 1 },
    { name: "dave", sessions: 1 },
  ],
  disks: [
    { mount: "/", total: 100 * GB, used: 90 * GB },
    { mount: "/home", total: 200 * GB, used: 50 * GB },
  ],
  ...over,
});

const group = () => screen.queryByRole("group", { name: "Sunucu durumu" });
const meter = (name: string) => screen.getByRole("meter", { name });
/** Etiketin (ör. "RAM") yanındaki değer */
const tile = (label: string) => screen.getByText(label, { exact: true }).parentElement as HTMLElement;
const step = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe("ServerStats", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    clearMocks();
  });

  it("veri gelene kadar hiçbir şey çizilmez", async () => {
    let resolve!: (s: Stats) => void;
    mockApi({ ssh_stats: () => new Promise<Stats>((r) => (resolve = r)) });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(group()).toBeNull();
    resolve(sample());
    await step();
    expect(group()).not.toBeNull();
  });

  it("kutucuklar biçimlendirilmiş değerlerle çizilir", async () => {
    const m = mockApi({ ssh_stats: () => sample() });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(m.argsOf("ssh_stats")).toEqual([{ connId: "c1" }]);

    expect(screen.getByText("web-01")).toBeTruthy();
    expect(screen.getByText("web-01").parentElement?.getAttribute("title")).toBe("web-01 · 4 çekirdek");

    const cpu = meter("İşlemci kullanımı");
    expect(cpu.textContent).toBe("%42");
    expect(cpu.getAttribute("aria-valuenow")).toBe("42");
    expect(tile("CPU").getAttribute("title")).toBe("İşlemci: %42,4 · 4 çekirdek · yük (1 dk): 0,53");

    const mem = meter("Bellek kullanımı");
    expect(mem.getAttribute("aria-valuenow")).toBe("25");
    expect(mem.getAttribute("aria-valuetext")).toBe("%25, 4,00 / 16,00 GiB");
    expect(tile("RAM").textContent).toContain("4,00 / 16,00 GiB");

    expect(tile("Gönderilen").textContent).toContain("1,5 KiB/s");
    expect(tile("Gönderilen").getAttribute("title")).toBe("Gönderilen: 1.536 bayt/sn");
    expect(tile("Alınan").textContent).toContain("512 B/s");

    expect(tile("Açık").textContent).toContain("3 gün");
    expect(tile("Açık").getAttribute("title")).toBe("Çalışma süresi: 3 gün 2 sa 5 dk");

    const users = tile("Oturum");
    expect(users.textContent?.replace(/\s+/g, " ").trim()).toBe("Oturum alice·bob ×2·carol +1");
    expect(users.getAttribute("title")).toBe("Oturumlar: alice (1), bob (2), carol (1), dave (1)");

    const root = meter("/ disk kullanımı");
    expect(root.getAttribute("aria-valuenow")).toBe("90");
    expect(root.getAttribute("aria-valuetext")).toBe("%90, 90,00 / 100,00 GiB");
    const home = meter("/home disk kullanımı");
    expect(home.getAttribute("aria-valuenow")).toBe("25");
    // %90 ve üstü tehlike rengiyle
    expect(screen.getByText("%90").className).toContain("text-danger");
    expect(screen.getByText("%25").className).not.toMatch(/text-(danger|warning)/);
  });

  it("büyük ağ hızları tam sayı, kısa çalışma süreleri saat/dakika olarak gösterilir", async () => {
    mockApi({ ssh_stats: () => sample({ netTx: 150 * 1024, netRx: 2.25 * 1024 ** 2, uptime: 2 * 3600 + 5 * 60 }) });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(tile("Gönderilen").textContent).toContain("150 KiB/s");
    expect(tile("Alınan").textContent).toContain("2,3 MiB/s");
    expect(tile("Açık").textContent).toContain("2 sa 5 dk");
  });

  it("ilk örnekte ölçülemeyen değerler (CPU, ağ) tire ile gösterilir; boş alanlar gizlenir", async () => {
    mockApi({
      ssh_stats: () => sample({ hostname: "", cpu: null, netRx: null, netTx: null, uptime: 300, users: [], disks: [] }),
    });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(group()).not.toBeNull();
    expect(screen.queryByRole("meter", { name: "İşlemci kullanımı" })).toBeNull();
    expect(tile("CPU").textContent).toContain("—");
    expect(tile("CPU").getAttribute("title")).toContain("İşlemci: ölçülüyor");
    expect(tile("Gönderilen").textContent).toContain("—");
    expect(tile("Alınan").getAttribute("title")).toBe("Alınan: ölçülüyor");
    expect(tile("Açık").textContent).toContain("5 dk");
    expect(screen.queryByText("Oturum")).toBeNull();
    expect(screen.queryByRole("meter", { name: /disk kullanımı/ })).toBeNull();
    expect(screen.getAllByRole("meter")).toHaveLength(1);
  });

  it("5 sn'de bir yoklar ve her yanıtta günceller", async () => {
    let n = 0;
    const m = mockApi({ ssh_stats: () => sample({ cpu: [10, 20, 30][n++] ?? 30 }) });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    expect(meter("İşlemci kullanımı").textContent).toBe("%10");

    await step(4999);
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    await step(1);
    expect(m.argsOf("ssh_stats")).toHaveLength(2);
    expect(meter("İşlemci kullanımı").textContent).toBe("%20");

    await step(5000);
    expect(m.argsOf("ssh_stats")).toHaveLength(3);
    expect(meter("İşlemci kullanımı").textContent).toBe("%30");
  });

  it("bileşen kaldırılınca yoklama durur", async () => {
    const m = mockApi({ ssh_stats: () => sample() });
    const { unmount } = render(ServerStats, { connId: "c1", active: true });
    await step();
    await step(5000);
    expect(m.argsOf("ssh_stats")).toHaveLength(2);
    unmount();
    await step(60_000);
    expect(m.argsOf("ssh_stats")).toHaveLength(2);
  });

  it("istek sürerken kaldırılırsa yanıt geldikten sonra da yeni istek atılmaz", async () => {
    let resolve!: (s: Stats) => void;
    const m = mockApi({ ssh_stats: () => new Promise<Stats>((r) => (resolve = r)) });
    const { unmount } = render(ServerStats, { connId: "c1", active: true });
    await step();
    unmount();
    resolve(sample());
    await step(60_000);
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
  });

  it("etkin değilken yoklamaz; etkinleşince başlar, pasifleşince durur", async () => {
    const m = mockApi({ ssh_stats: () => sample() });
    // Üst bileşendeki gibi yalnızca `active` değişsin (rerender tüm prop nesnesini yeniler)
    const p = new SvelteMap([["active", false]]);
    render(ServerStats, {
      connId: "c1",
      get active() {
        return p.get("active")!;
      },
    });
    await step(20_000);
    expect(m.called("ssh_stats")).toBe(false);

    p.set("active", true);
    await step();
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    expect(group()).not.toBeNull();

    p.set("active", false);
    await step(20_000);
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    // Son veri görünür kalır
    expect(group()).not.toBeNull();

    p.set("active", true);
    await step();
    expect(m.argsOf("ssh_stats")).toHaveLength(2);
  });

  it("pencere gizlenince yoklama durur, görünür olunca sürer", async () => {
    const m = mockApi({ ssh_stats: () => sample() });
    let state: DocumentVisibilityState = "visible";
    const spy = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state);
    try {
      render(ServerStats, { connId: "c1", active: true });
      await step();
      expect(m.argsOf("ssh_stats")).toHaveLength(1);

      state = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      await step(20_000);
      expect(m.argsOf("ssh_stats")).toHaveLength(1);

      state = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      await step();
      expect(m.argsOf("ssh_stats")).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("üç geçici zaman aşımından sonra aynı bağlantıda toparlanır", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let attempts = 0;
    const m = mockApi({
      ssh_stats: () => {
        if (++attempts <= 3) throw "err.stats.timeout";
        return sample();
      },
    });
    try {
      render(ServerStats, { connId: "c1", active: true });
      await step(35_000);
      expect(m.argsOf("ssh_stats")).toHaveLength(4);
      expect(group()).not.toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it("desteklenmeyen sunucuda ilk yanıttan sonra yoklama bırakılır", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const m = mockApi({
      ssh_stats: () => {
        throw "err.stats.unsupported";
      },
    });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(group()).toBeNull();
    await step(30_000);
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    warn.mockRestore();
  });

  it("sonraki bir istek başarısızsa son veri kalır ve yoklama sürer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let n = 0;
    const m = mockApi({
      ssh_stats: () => {
        if (n++ === 1) throw "zaman aşımı";
        return sample();
      },
    });
    try {
      render(ServerStats, { connId: "c1", active: true });
      await step();
      await step(5000);
      expect(m.argsOf("ssh_stats")).toHaveLength(2);
      expect(group()).not.toBeNull();
      expect(warn).toHaveBeenCalled();
      await step(5000);
      expect(m.argsOf("ssh_stats")).toHaveLength(3);
    } finally {
      warn.mockRestore();
    }
  });

  it("bağlantı değişince eski veri silinir ve yeni bağlantı yoklanır", async () => {
    let resolve2!: (s: Stats) => void;
    const m = mockApi({
      ssh_stats: (a) => (a.connId === "c1" ? sample() : new Promise<Stats>((r) => (resolve2 = r))),
    });
    const { rerender } = render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(screen.getByText("web-01")).toBeTruthy();

    await rerender({ connId: "c2" });
    await step();
    expect(group()).toBeNull();
    expect(m.argsOf("ssh_stats").at(-1)).toEqual({ connId: "c2" });

    resolve2(sample({ hostname: "db-01" }));
    await step();
    expect(screen.getByText("db-01")).toBeTruthy();
    await step(5000);
    expect(m.argsOf("ssh_stats").slice(-1)).toEqual([{ connId: "c2" }]);
    expect(m.argsOf("ssh_stats").filter((a) => a.connId === "c1")).toHaveLength(1);
  });

  it("desteklenmeyen sunucudan sonra bağlantı değişirse yeniden dener", async () => {
    const m = mockApi({
      ssh_stats: (a) => {
        if (a.connId === "c1") throw "desteklenmiyor";
        return sample();
      },
    });
    const { rerender } = render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(group()).toBeNull();
    await rerender({ connId: "c2" });
    await step();
    expect(m.argsOf("ssh_stats")).toEqual([{ connId: "c1" }, { connId: "c2" }]);
    expect(group()).not.toBeNull();
  });

  it("erişilebilirlik: etkileşimli denetimlerin adı var", async () => {
    mockApi({ ssh_stats: () => sample() });
    const { container } = render(ServerStats, { connId: "c1", active: true });
    await step();
    expectAccessibleNames(container);
    for (const m of screen.getAllByRole("meter")) expect(m.getAttribute("aria-label")).toBeTruthy();
  });

  it("CPU ve RAM yüksek kullanım eşiklerinde renklenir (warning/danger)", async () => {
    mockApi({ ssh_stats: () => sample({ cpu: 92.5, memUsed: 13.5 * GB, memTotal: 16 * GB }) });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(meter("İşlemci kullanımı").className).toContain("text-danger");
    expect(tile("RAM").querySelector("span[dir='ltr']")?.className).toContain("text-warning");
  });

  it("tıklayınca ayrıntı açılır penceresini gösterir, tüm oturum/diskleri listeler ve elle yeniler", async () => {
    const m = mockApi({ ssh_stats: () => sample() });
    const { container } = render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(screen.queryByRole("region", { name: "Sunucu ayrıntıları" })).toBeNull();

    await fireEvent.click(group()!);
    const pop = screen.getByRole("region", { name: "Sunucu ayrıntıları" });
    expect(within(pop).getByText("web-01")).toBeTruthy();
    expect(within(pop).getByText(/0,53/)).toBeTruthy();
    expect(within(pop).getByText("dave")).toBeTruthy();
    expect(within(pop).getByText("/home")).toBeTruthy();
    expectAccessibleNames(container);

    await fireEvent.click(within(pop).getByRole("button", { name: "Yenile" }));
    await step();
    expect(m.argsOf("ssh_stats")).toHaveLength(2);

    // Odak açılır penceredeyken Esc odağı açma düğmesine geri verir
    within(pop).getByRole("button", { name: "Yenile" }).focus();
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Sunucu ayrıntıları" })).toBeNull();
    expect(document.activeElement?.getAttribute("aria-expanded")).toBe("false");
  });
});
