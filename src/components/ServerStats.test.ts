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

const group = () => screen.queryByRole("group", { name: "Server status" });
const meter = (name: string) => screen.getByRole("meter", { name });
/** The value next to a label (e.g. "RAM") */
const tile = (label: string) => screen.getByText(label, { exact: true }).parentElement as HTMLElement;
const step = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

// rerender refreshes all props. On a tab switch only `active` should change.
function renderTab(active: boolean) {
  const props = new SvelteMap([["active", active]]);
  render(ServerStats, {
    connId: "c1",
    get active() {
      return props.get("active")!;
    },
  });
  return (value: boolean) => props.set("active", value);
}

describe("ServerStats", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    clearMocks();
  });

  it("renders nothing until data arrives", async () => {
    let resolve!: (s: Stats) => void;
    mockApi({ ssh_stats: () => new Promise<Stats>((r) => (resolve = r)) });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(group()).toBeNull();
    resolve(sample());
    await step();
    expect(group()).not.toBeNull();
  });

  it("renders tiles with formatted values", async () => {
    const m = mockApi({ ssh_stats: () => sample() });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(m.argsOf("ssh_stats")).toEqual([{ connId: "c1", ports: false }]);

    expect(screen.getByText("web-01")).toBeTruthy();
    expect(screen.getByText("web-01").parentElement?.getAttribute("title")).toBe("web-01 · 4 cores");

    const cpu = meter("CPU usage");
    expect(cpu.textContent).toBe("42%");
    expect(cpu.getAttribute("aria-valuenow")).toBe("42");
    expect(tile("CPU").getAttribute("title")).toBe("CPU: 42.4% · 4 cores · load (1 min): 0.53");

    const mem = meter("Memory usage");
    expect(mem.getAttribute("aria-valuenow")).toBe("25");
    expect(mem.getAttribute("aria-valuetext")).toBe("25%, 4.00 / 16.00 GiB");
    expect(tile("RAM").textContent).toContain("4.00 / 16.00 GiB");

    expect(tile("Sent").textContent).toContain("1.5 KiB/s");
    expect(tile("Sent").getAttribute("title")).toBe("Sent: 1,536 bytes/s");
    expect(tile("Received").textContent).toContain("512 B/s");

    expect(tile("Up").textContent).toContain("3 days");
    expect(tile("Up").getAttribute("title")).toBe("Uptime: 3 days 2 h 5 min");

    const users = tile("Sessions");
    expect(users.textContent?.replace(/\s+/g, " ").trim()).toBe("Sessions alice·bob ×2·carol +1");
    expect(users.getAttribute("title")).toBe("Sessions: alice (1), bob (2), carol (1), dave (1)");

    const root = meter("/ disk usage");
    expect(root.getAttribute("aria-valuenow")).toBe("90");
    expect(root.getAttribute("aria-valuetext")).toBe("90%, 90.00 / 100.00 GiB");
    const home = meter("/home disk usage");
    expect(home.getAttribute("aria-valuenow")).toBe("25");
    // 90% and above uses the danger color
    expect(screen.getByText("90%").className).toContain("text-danger");
    expect(screen.getByText("25%").className).not.toMatch(/text-(danger|warning)/);
  });

  it("shows large network rates as integers and short uptimes as hours/minutes", async () => {
    mockApi({ ssh_stats: () => sample({ netTx: 150 * 1024, netRx: 2.25 * 1024 ** 2, uptime: 2 * 3600 + 5 * 60 }) });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(tile("Sent").textContent).toContain("150 KiB/s");
    expect(tile("Received").textContent).toContain("2.3 MiB/s");
    expect(tile("Up").textContent).toContain("2 h 5 min");
  });

  it("shows a dash for values not measurable on the first sample (CPU, network); hides empty fields", async () => {
    mockApi({
      ssh_stats: () => sample({ hostname: "", cpu: null, netRx: null, netTx: null, uptime: 300, users: [], disks: [] }),
    });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(group()).not.toBeNull();
    expect(screen.queryByRole("meter", { name: "CPU usage" })).toBeNull();
    expect(tile("CPU").textContent).toContain("—");
    expect(tile("CPU").getAttribute("title")).toContain("CPU: measuring");
    expect(tile("Sent").textContent).toContain("—");
    expect(tile("Received").getAttribute("title")).toBe("Received: measuring");
    expect(tile("Up").textContent).toContain("5 min");
    expect(screen.queryByText("Sessions")).toBeNull();
    expect(screen.queryByRole("meter", { name: /disk usage/ })).toBeNull();
    expect(screen.getAllByRole("meter")).toHaveLength(1);
  });

  it("polls every 5 s and updates on each response", async () => {
    let n = 0;
    const m = mockApi({ ssh_stats: () => sample({ cpu: [10, 20, 30][n++] ?? 30 }) });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    expect(meter("CPU usage").textContent).toBe("10%");

    await step(4999);
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    await step(1);
    expect(m.argsOf("ssh_stats")).toHaveLength(2);
    expect(meter("CPU usage").textContent).toBe("20%");

    await step(5000);
    expect(m.argsOf("ssh_stats")).toHaveLength(3);
    expect(meter("CPU usage").textContent).toBe("30%");
  });

  it("stretches the interval to 20x a slow reply (max 60 s) and returns to 5 s when replies are fast", async () => {
    const delays = [1500, 4000];
    let n = 0;
    const m = mockApi({
      ssh_stats: () => {
        const ms = delays[n++];
        return ms ? new Promise<Stats>((r) => setTimeout(() => r(sample()), ms)) : sample();
      },
    });
    render(ServerStats, { connId: "c1", active: true });
    await step(1500);
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    expect(screen.getByTitle("SSH stats request time").textContent).toContain("1,500 ms");
    // 1.5 s reply → next poll after 30 s
    await step(29_999);
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    await step(1);
    expect(m.argsOf("ssh_stats")).toHaveLength(2);
    // 4 s reply → 80 s, capped at 60 s
    await step(4000 + 59_999);
    expect(m.argsOf("ssh_stats")).toHaveLength(2);
    await step(1);
    expect(m.argsOf("ssh_stats")).toHaveLength(3);
    // Fast reply → back to 5 s
    await step(5000);
    expect(m.argsOf("ssh_stats")).toHaveLength(4);
  });

  it("when the tab is activated again, uses the pending request and the measured latency", async () => {
    const m = mockApi({
      ssh_stats: () => new Promise<Stats>((resolve) => setTimeout(() => resolve(sample()), 1000)),
    });
    const setActive = renderTab(true);
    await step(200);
    setActive(false);
    await step(600);
    setActive(true);
    await step(200);
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    expect(group()).not.toBeNull();
    await step(19_999);
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    await step(1);
    expect(m.argsOf("ssh_stats")).toHaveLength(2);
  });

  it("stops polling when unmounted", async () => {
    const m = mockApi({ ssh_stats: () => sample() });
    const { unmount } = render(ServerStats, { connId: "c1", active: true });
    await step();
    await step(5000);
    expect(m.argsOf("ssh_stats")).toHaveLength(2);
    unmount();
    await step(60_000);
    expect(m.argsOf("ssh_stats")).toHaveLength(2);
  });

  it("sends no new request after the response if unmounted while a request is in flight", async () => {
    let resolve!: (s: Stats) => void;
    const m = mockApi({ ssh_stats: () => new Promise<Stats>((r) => (resolve = r)) });
    const { unmount } = render(ServerStats, { connId: "c1", active: true });
    await step();
    unmount();
    resolve(sample());
    await step(60_000);
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
  });

  it("does not poll while inactive; starts when activated, stops when deactivated", async () => {
    const m = mockApi({ ssh_stats: () => sample() });
    const setActive = renderTab(false);
    await step(20_000);
    expect(m.called("ssh_stats")).toBe(false);

    setActive(true);
    await step();
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    expect(group()).not.toBeNull();

    setActive(false);
    await step(20_000);
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    // The last data stays visible
    expect(group()).not.toBeNull();

    setActive(true);
    await step();
    expect(m.argsOf("ssh_stats")).toHaveLength(2);
  });

  it("stops polling while the window is hidden and resumes when visible", async () => {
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

  it("stops polling while the window is minimized and measures at once when it is back", async () => {
    let minimized = false;
    const m = mockApi({ ssh_stats: () => sample(), "plugin:window|is_minimized": () => minimized });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    minimized = true;
    window.dispatchEvent(new Event("blur"));
    await step(20_000);
    expect(m.argsOf("ssh_stats")).toHaveLength(1);
    minimized = false;
    window.dispatchEvent(new Event("focus"));
    await step();
    expect(m.argsOf("ssh_stats")).toHaveLength(2);
  });

  it("recovers on the same connection after three transient timeouts", async () => {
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

  it("stops polling after the first response on an unsupported server", async () => {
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

  it("keeps the last data and keeps polling if a later request fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let n = 0;
    const m = mockApi({
      ssh_stats: () => {
        if (n++ === 1) throw "timeout";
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

  it("clears old data and polls the new connection when the connection changes", async () => {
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
    expect(m.argsOf("ssh_stats").at(-1)).toEqual({ connId: "c2", ports: false });

    resolve2(sample({ hostname: "db-01" }));
    await step();
    expect(screen.getByText("db-01")).toBeTruthy();
    await step(5000);
    expect(m.argsOf("ssh_stats").slice(-1)).toEqual([{ connId: "c2", ports: false }]);
    expect(m.argsOf("ssh_stats").filter((a) => a.connId === "c1")).toHaveLength(1);
  });

  it("retries when the connection changes after an unsupported server", async () => {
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
    expect(m.argsOf("ssh_stats")).toEqual([
      { connId: "c1", ports: false },
      { connId: "c2", ports: false },
    ]);
    expect(group()).not.toBeNull();
  });

  it("accessibility: interactive controls have names", async () => {
    mockApi({ ssh_stats: () => sample() });
    const { container } = render(ServerStats, { connId: "c1", active: true });
    await step();
    expectAccessibleNames(container);
    for (const m of screen.getAllByRole("meter")) expect(m.getAttribute("aria-label")).toBeTruthy();
  });

  it("colors CPU and RAM at high usage thresholds (warning/danger)", async () => {
    mockApi({ ssh_stats: () => sample({ cpu: 92.5, memUsed: 13.5 * GB, memTotal: 16 * GB }) });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(meter("CPU usage").className).toContain("text-danger");
    expect(tile("RAM").querySelector("span[dir='ltr']")?.className).toContain("text-warning");
  });

  it("click shows the details popover listing all sessions/disks, with manual refresh", async () => {
    const m = mockApi({ ssh_stats: () => sample() });
    const { container } = render(ServerStats, { connId: "c1", active: true });
    await step();
    expect(screen.queryByRole("region", { name: "Server details" })).toBeNull();

    await fireEvent.click(group()!);
    const pop = screen.getByRole("region", { name: "Server details" });
    expect(within(pop).getByText("web-01")).toBeTruthy();
    expect(within(pop).getByText(/0\.53/)).toBeTruthy();
    expect(within(pop).getByText("dave")).toBeTruthy();
    expect(within(pop).getByText("/home")).toBeTruthy();
    expectAccessibleNames(container);

    await fireEvent.click(within(pop).getByRole("button", { name: "Refresh" }));
    await step();
    // The ports are asked for only while the panel shows them
    expect(m.argsOf("ssh_stats").map((a) => a.ports)).toEqual([false, true, true]);

    // With focus in the popover, Esc returns focus to the toggle button
    within(pop).getByRole("button", { name: "Refresh" }).focus();
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Server details" })).toBeNull();
    expect(document.activeElement?.getAttribute("aria-expanded")).toBe("false");
  });

  it("details tabs use roving tabindex and arrow/Home/End navigation, mirrored in RTL", async () => {
    mockApi({
      ssh_stats: () => sample(),
      ssh_list_containers: () => [],
      ssh_list_services: () => [],
    });
    const { unmount } = render(ServerStats, { connId: "c1", active: true });
    await step();
    await fireEvent.click(group()!);
    const pop = screen.getByRole("region", { name: "Server details" });
    const tabs = within(pop).getAllByRole("tab");
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    const overviewPanel = within(pop).getByRole("tabpanel", { name: "Overview" });
    expect(tabs[0].getAttribute("aria-controls")).toBe(overviewPanel.id);
    expect(overviewPanel.id).toBeTruthy();
    expect(overviewPanel.getAttribute("aria-labelledby")).toBe(tabs[0].id);

    tabs[0].focus();
    await fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    await step();
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(tabs[1].tabIndex).toBe(0);
    expect(tabs[0].tabIndex).toBe(-1);
    expect(within(pop).getByRole("tabpanel", { name: "Containers" })).toBeTruthy();
    await fireEvent.keyDown(tabs[1], { key: "End" });
    await step();
    expect(document.activeElement).toBe(tabs[2]);
    expect(tabs[2].getAttribute("aria-selected")).toBe("true");
    await fireEvent.keyDown(tabs[2], { key: "ArrowRight" });
    await step();
    expect(document.activeElement).toBe(tabs[0]);
    await fireEvent.keyDown(tabs[0], { key: "Home" });
    await step();
    expect(document.activeElement).toBe(tabs[0]);
    await fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    await step();
    await fireEvent.keyDown(tabs[1], { key: "Enter" });
    expect(within(pop).getByRole("tabpanel", { name: "Containers" }).contains(document.activeElement)).toBe(true);
    unmount();
    clearMocks();

    // Arabic RTL: ArrowLeft moves forward, ArrowRight moves back
    const { settings } = await import("../lib/settings.svelte");
    const { loadLocale, isRtl, t } = await import("../lib/i18n.svelte");
    const prev = settings.language;
    settings.language = "ar";
    await loadLocale("ar");
    mockApi({ ssh_stats: () => sample(), ssh_list_containers: () => [], ssh_list_services: () => [] });
    try {
      expect(isRtl()).toBe(true);
      render(ServerStats, { connId: "c1", active: true });
      await step();
      await fireEvent.click(screen.getByRole("group", { name: t("stats.group") }));
      const rtlTabs = within(screen.getByRole("region", { name: t("stats.details") })).getAllByRole("tab");
      rtlTabs[0].focus();
      await fireEvent.keyDown(rtlTabs[0], { key: "ArrowLeft" });
      await step();
      expect(document.activeElement).toBe(rtlTabs[1]);
      expect(rtlTabs[1].getAttribute("aria-selected")).toBe("true");
      await fireEvent.keyDown(rtlTabs[1], { key: "ArrowRight" });
      await step();
      expect(document.activeElement).toBe(rtlTabs[0]);
    } finally {
      settings.language = prev;
    }
    await step();
  });

  it("an open popover in a background tab leaves Escape to the active tab", async () => {
    mockApi({ ssh_stats: () => sample() });
    // A reactive getter changes only `active`, as the tab switch in the parent does
    const setActive = renderTab(true);
    await step();
    await fireEvent.click(group()!);
    setActive(false);
    await step();
    expect(screen.getByRole("region", { name: "Server details" })).toBeTruthy();
    const esc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
    window.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(false);
  });

  it("Esc during IME composition leaves the details popover open", async () => {
    mockApi({ ssh_stats: () => sample() });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    await fireEvent.click(group()!);
    expect(screen.getByRole("region", { name: "Server details" })).toBeTruthy();
    const ime = new KeyboardEvent("keydown", { key: "Escape", isComposing: true, cancelable: true, bubbles: true });
    window.dispatchEvent(ime);
    expect(ime.defaultPrevented).toBe(false);
    expect(screen.getByRole("region", { name: "Server details" })).toBeTruthy();
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Server details" })).toBeNull();
  });

  it("lists listening TCP ports and starts a local -L tunnel on click (handles errors without marking forwarded)", async () => {
    let fail = false;
    let open: unknown[] = [];
    const m = mockApi({
      forward_list: () => open,
      ssh_stats: () =>
        sample({
          ports: [
            { port: 5432, bind: "127.0.0.1", process: "postgres" },
            { port: 6379, bind: "0.0.0.0", process: null },
            { port: 9100, bind: "10.0.0.5", process: null },
          ],
        }),
      forward_start: (args) => {
        if (fail) throw "err.forward.listen";
        open = [...open, { ...args, id: "fwd-1" }];
        return "fwd-1";
      },
    });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    await fireEvent.click(group()!);
    const pop = screen.getByRole("region", { name: "Server details" });
    expect(within(pop).getByText(":5432")).toBeTruthy();
    expect(within(pop).getByText("postgres (127.0.0.1)")).toBeTruthy();

    const btns = within(pop).getAllByRole("button", { name: /-L/ });
    await fireEvent.click(btns[0]);
    await step();
    expect(m.argsOf("forward_start")).toEqual([
      {
        connId: "c1",
        spec: { kind: "local", bindHost: "127.0.0.1", bindPort: 5432, destHost: "127.0.0.1", destPort: 5432 },
      },
    ]);
    // Button is now disabled and shows the forwarded address
    expect((within(pop).getByRole("button", { name: /127\.0\.0\.1:5432/ }) as HTMLButtonElement).disabled).toBe(true);

    // A service listening on one address only is reached there, not on loopback
    await fireEvent.click(btns[2]);
    await step();
    expect(m.argsOf("forward_start").at(-1)).toMatchObject({ spec: { destHost: "10.0.0.5", destPort: 9100 } });

    // A tunnel stopped elsewhere is offered again
    open = [];
    await step(5000);
    expect((btns[0] as HTMLButtonElement).disabled).toBe(false);

    // Failed forward keeps button enabled for retry
    fail = true;
    await fireEvent.click(btns[1]);
    await step();
    expect((btns[1] as HTMLButtonElement).disabled).toBe(false);
  });

  it("falls back to port + 8000 when a privileged port can't be bound locally, then to a free one", async () => {
    let open: unknown[] = [];
    const m = mockApi({
      forward_list: () => open,
      ssh_stats: () => sample({ ports: [{ port: 80, bind: "0.0.0.0", process: "nginx" }] }),
      forward_start: (args) => {
        const { bindPort } = (args as { spec: { bindPort: number } }).spec;
        if (bindPort === 80) throw `err.forward.permission|${JSON.stringify({ port: "80" })}`;
        if (bindPort === 8080) throw `err.forward.inUse|${JSON.stringify({ addr: "127.0.0.1:8080" })}`;
        open = [{ ...args, id: "fwd-1" }];
        return "fwd-1";
      },
    });
    render(ServerStats, { connId: "c1", active: true });
    await step();
    await fireEvent.click(group()!);
    const pop = screen.getByRole("region", { name: "Server details" });
    await fireEvent.click(within(pop).getByRole("button", { name: /-L/ }));
    await step();
    const specs = m.argsOf("forward_start").map((a) => (a as { spec: { bindPort: number; destPort: number } }).spec);
    expect(specs).toMatchObject([
      { bindPort: 80, destPort: 80 },
      { bindPort: 8080, destPort: 80 },
      { bindPort: 10080, destPort: 80 },
    ]);
    expect(within(pop).getByRole("button", { name: /127\.0\.0\.1:10080/ })).toBeTruthy();
  });

  it("loads Docker/Podman containers on demand and runs Shell/Logs commands in the terminal", async () => {
    const run = vi.fn();
    const m = mockApi({
      ssh_stats: () => sample(),
      ssh_list_containers: () => [
        { id: "c1", name: "nginx", image: "nginx:alpine", state: "running", status: "Up 2 hours", ports: "80/tcp", runtime: "docker" },
        { id: "c2", name: "redis", image: "redis:7", state: "exited", status: "Exited (0)", ports: "", runtime: "podman" },
      ],
    });
    render(ServerStats, { connId: "c1", active: true, onRunCommand: run });
    await step();
    expect(m.called("ssh_list_containers")).toBe(false);

    await fireEvent.click(group()!);
    const pop = screen.getByRole("region", { name: "Server details" });
    await fireEvent.click(within(pop).getByRole("tab", { name: "Containers" }));
    await step();

    expect(m.argsOf("ssh_list_containers")).toEqual([{ connId: "c1" }]);
    expect(within(pop).getByText("nginx")).toBeTruthy();
    expect(within(pop).getByText("redis")).toBeTruthy();

    const shellBtns = within(pop).getAllByRole("button", { name: "Shell" });
    expect((shellBtns[0] as HTMLButtonElement).disabled).toBe(false);
    expect((shellBtns[1] as HTMLButtonElement).disabled).toBe(true); // exited container

    await fireEvent.click(shellBtns[0]);
    expect(run).toHaveBeenCalledWith("docker exec -it nginx sh");

    // Reopen and click Logs on podman container
    await fireEvent.click(group()!);
    const pop2 = screen.getByRole("region", { name: "Server details" });
    const logBtns = within(pop2).getAllByRole("button", { name: "Logs" });
    await fireEvent.click(logBtns[1]);
    expect(run).toHaveBeenCalledWith("podman logs -f --tail 100 redis");
  });

  it("loads systemd services on demand and runs journalctl Logs command", async () => {
    const run = vi.fn();
    const m = mockApi({
      ssh_stats: () => sample(),
      ssh_list_services: () => [
        { unit: "sshd.service", load: "loaded", active: "active", sub: "running", description: "OpenSSH Daemon" },
      ],
    });
    render(ServerStats, { connId: "c1", active: true, onRunCommand: run });
    await step();

    await fireEvent.click(group()!);
    const pop = screen.getByRole("region", { name: "Server details" });
    await fireEvent.click(within(pop).getByRole("tab", { name: "Services" }));
    await step();

    expect(m.argsOf("ssh_list_services")).toEqual([{ connId: "c1" }]);
    expect(within(pop).getByText("sshd.service")).toBeTruthy();
    expect(within(pop).getByText("OpenSSH Daemon")).toBeTruthy();

    await fireEvent.click(within(pop).getByRole("button", { name: "Logs" }));
    expect(run).toHaveBeenCalledWith("journalctl -u sshd.service -f -n 100");
  });
});
