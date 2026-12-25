import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

// jsdom has no matchMedia; settings.svelte calls it when the module loads
vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

// The agent navigation itself lives in app.svelte (and has its own tests)
const focusNextAgent = vi.hoisted(() => vi.fn(() => true));
const jumpToPane = vi.hoisted(() => vi.fn());
const showProjects = vi.hoisted(() => vi.fn());
const focusOtherWaitingWindow = vi.hoisted(() => vi.fn(() => true));
vi.mock("../lib/app.svelte", async (orig) => ({
  ...(await orig<typeof import("../lib/app.svelte")>()),
  focusNextAgent,
  focusOtherWaitingWindow,
  jumpToPane,
  showProjects,
}));

import { version } from "../../package.json";
import { app, otherWindows, type Pane, type Tab } from "../lib/app.svelte";
import { settings, termFontSize, ui, zoomFont } from "../lib/settings.svelte";
import { transfers, type Transfer } from "../lib/transfers.svelte";
import { drawer } from "../lib/drawer.svelte";
import { REPO_URL } from "../lib/updates.svelte";
import StatusBar from "./StatusBar.svelte";

const job = (o: Partial<Transfer> & Pick<Transfer, "status">): Transfer => ({
  id: `t-${Math.random()}`,
  connId: "c1",
  direction: "upload",
  from: "/l/a",
  to: "/r/a",
  name: "a",
  done: 0,
  total: 0,
  current: "",
  error: null,
  startedAt: 0,
  resumedDone: 0,
  resume: false,
  rate: 0,
  attempt: 0,
  retryAt: null,
  ...o,
});

const pane = (o: Partial<Pane>): Pane => ({
  id: `pane-${Math.random()}`,
  key: 0,
  termId: null,
  exited: false,
  exitCode: null,
  joined: false,
  cwd: null,
  logging: false,
  searchSeq: 0,
  ...o,
});

const tab = (id: string, panes: Pane[]): Tab => ({
  id,
  kind: "local",
  title: id,
  shell: null,
  req: null,
  connId: null,
  connecting: false,
  panes,
  layout: { cols: Math.max(1, panes.length), rows: 1 },
  focusedPane: panes[0]?.id ?? "",
  sidePanel: true,
  follow: true,
  offerSave: false,
  reconnect: null,
});

let ipc: ReturnType<typeof mockApi>;

beforeEach(() => {
  ipc = mockApi();
  // The update confirmation card is not this component's concern
  settings.checkUpdates = false;
  Object.assign(app, {
    vault: "unlocked",
    connections: {},
    tabs: [],
    order: [],
    activeId: null,
    multiExec: false,
    settingsOpen: false,
  });
});

afterEach(() => {
  clearMocks();
  transfers.splice(0);
  drawer.open = null;
});

describe("StatusBar", () => {
  it("measures every local terminal across tabs and lists per-terminal CPU/RAM in a menu", async () => {
    vi.useFakeTimers();
    try {
      let n = 0;
      const m = mockApi({
        local_stats: () => {
          const step = n++;
          if (step === 0) {
            return {
              totalTicks: 100,
              terminals: [
                { termId: "x", cpuTicks: 10, rss: 4 * 1024 ** 2, processes: 1 },
                { termId: "y", cpuTicks: 20, rss: 2 * 1024 ** 2, processes: 1 },
                { termId: "z", cpuTicks: 30, rss: 10 * 1024 ** 2, processes: 2 },
              ],
            };
          }
          return {
            totalTicks: 200,
            terminals: [
              { termId: "x", cpuTicks: 35, rss: 4 * 1024 ** 2, processes: 1 },
              { termId: "y", cpuTicks: 20, rss: 2 * 1024 ** 2, processes: 1 },
              { termId: "z", cpuTicks: 80, rss: 26 * 1024 ** 2, processes: 3 },
            ],
          };
        },
      });
      app.tabs = [
        tab("t1", [
          pane({ termId: "x", name: "light" }),
          pane({ termId: "y", name: "idle" }),
          pane({ termId: "gone", exited: true }),
          pane({ termId: "remote", source: { kind: "ssh", connId: "s", profileId: "p", title: "ssh" } }),
        ]),
        tab("t2", [pane({ termId: "z", name: "heavy" })]),
      ];
      app.activeId = "t1";
      render(StatusBar);
      await vi.advanceTimersByTimeAsync(0);
      expect(m.argsOf("local_stats")).toEqual([{ termIds: ["x", "y", "z"] }]);
      const trigger = () => screen.getByTitle(/Local terminals in this window/);
      expect(trigger().textContent?.replace(/\s+/g, " ")).toContain("CPU — · RAM 16 MiB");
      await vi.advanceTimersByTimeAsync(5000);
      expect(trigger().textContent?.replace(/\s+/g, " ")).toContain("3 · CPU 75% · RAM 32 MiB");

      // Switching tabs keeps measuring all terminals and does not reset the samples
      app.activeId = "t2";
      await vi.advanceTimersByTimeAsync(0);
      expect(trigger().textContent).toContain("CPU 75%");
      expect(m.argsOf("local_stats")).toHaveLength(2);

      await fireEvent.click(trigger());
      const menu = screen.getByRole("menu");
      expect(within(menu).getByText("3 terminals · 5 processes")).toBeTruthy();
      expect(within(menu).getByText("CPU 75% · 32 MiB")).toBeTruthy();
      expect(menu.querySelector("[data-menu-heading]")?.getAttribute("role")).toBe("presentation");
      expect(within(menu).queryByRole("menuitem", { name: /3 terminals/ })).toBeNull();
      const heavy = within(menu).getByRole("menuitem", { name: /heavy.*CPU 50% · 26 MiB · 3 processes/ });
      expect(within(menu).getByRole("menuitem", { name: /light.*CPU 25% · 4\.0 MiB · 1 process/ })).toBeTruthy();
      expect(within(menu).getByRole("menuitem", { name: /idle.*CPU 0% · 2\.0 MiB · 1 process/ })).toBeTruthy();
      await fireEvent.click(heavy);
      expect(jumpToPane).toHaveBeenLastCalledWith(app.tabs[1], app.tabs[1].panes[0]);

      app.vault = "locked";
      await vi.advanceTimersByTimeAsync(12_000);
      expect(m.argsOf("local_stats")).toHaveLength(2);
      expect(trigger).toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("local usage sampling", () => {
    const stats = (totalTicks: number, terms: Record<string, number>) => ({
      totalTicks,
      terminals: Object.entries(terms).map(([termId, cpuTicks]) => ({ termId, cpuTicks, rss: 1024 ** 2, processes: 1 })),
    });
    const text = () => screen.getByTitle(/Local terminals in this window/).textContent;
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("tabs that come together make one more sample; other tabs none; never two calls at once", async () => {
      let running = 0;
      let most = 0;
      const m = mockApi({
        local_stats: async (a) => {
          most = Math.max(most, ++running);
          await new Promise((r) => setTimeout(r, 1000));
          running--;
          return stats(100, Object.fromEntries((a.termIds as string[]).map((id) => [id, 1])));
        },
      });
      app.tabs = [tab("t1", [pane({ termId: "a" })])];
      render(StatusBar);
      await vi.advanceTimersByTimeAsync(1100);
      for (let i = 0; i < 5; i++) {
        app.tabs = [...app.tabs, tab(`n${i}`, [pane({ termId: `b${i}` })])];
        await vi.advanceTimersByTimeAsync(40);
      }
      await vi.advanceTimersByTimeAsync(1400);
      expect(m.argsOf("local_stats").map((x) => (x.termIds as string[]).length)).toEqual([1, 6]);
      app.tabs = [...app.tabs, { ...tab("s", [pane({ termId: "remote" })]), kind: "ssh" } as Tab];
      await vi.advanceTimersByTimeAsync(2000);
      expect(m.argsOf("local_stats")).toHaveLength(2);
      expect(most).toBe(1);
    });

    it("a sample soon after the last keeps the CPU value instead of measuring noise", async () => {
      const answers = [stats(0, { a: 0 }), stats(1000, { a: 100 }), stats(1010, { a: 109, b: 5 }), stats(2010, { a: 209, b: 55 })];
      mockApi({ local_stats: () => answers.shift() });
      app.tabs = [tab("t1", [pane({ termId: "a" })])];
      render(StatusBar);
      await vi.advanceTimersByTimeAsync(5000);
      expect(text()).toContain("CPU 10%");
      app.tabs = [...app.tabs, tab("t2", [pane({ termId: "b" })])];
      await vi.advanceTimersByTimeAsync(400);
      expect(text()).toContain("2 ·");
      expect(text()).toContain("CPU 10%");
      await vi.advanceTimersByTimeAsync(5000);
      expect(text()).toMatch(/CPU 15([.,]\d)?%/);
    });

    it("the open menu shows current numbers in the order it opened with, and closes with a second click on its button", async () => {
      const answers = [stats(0, { a: 0, b: 0 }), stats(100, { a: 50, b: 10 }), stats(200, { a: 60, b: 90 })];
      mockApi({ local_stats: () => answers.shift() ?? answers.at(-1) });
      app.tabs = [tab("t1", [pane({ termId: "a", name: "one" }), pane({ termId: "b", name: "two" })])];
      render(StatusBar);
      await vi.advanceTimersByTimeAsync(5000);
      const button = screen.getByTitle(/Local terminals in this window/);
      await fireEvent.click(button);
      const rows = () => screen.getAllByRole("menuitem").map((r) => r.textContent?.replace(/\s+/g, " ").trim());
      expect(rows()).toEqual([expect.stringMatching(/one.*CPU 50%/), expect.stringMatching(/two.*CPU 10%/)]);
      await vi.advanceTimersByTimeAsync(5000);
      expect(rows()).toEqual([expect.stringMatching(/one.*CPU 10%/), expect.stringMatching(/two.*CPU 80%/)]);
      await fireEvent.pointerDown(button);
      await fireEvent.click(button);
      expect(screen.queryByRole("menu")).toBeNull();
      await fireEvent.pointerDown(button);
      await fireEvent.click(button);
      expect(screen.getByRole("menu")).toBeTruthy();
    });

    it("a terminal without an answer keeps its place, its last numbers for three samples and its baseline", async () => {
      const miss = (n: number) => stats(n, { a: n / 10 });
      const answers = [stats(0, { a: 0, w: 0 }), stats(1000, { a: 100, w: 100 }), miss(2000), miss(3000), miss(4000), miss(5000), stats(6000, { a: 600, w: 1100 })];
      mockApi({ local_stats: () => answers.shift() });
      app.tabs = [tab("t1", [pane({ termId: "a", name: "one" }), pane({ termId: "w", name: "two" })])];
      render(StatusBar);
      const shown: string[] = [];
      for (let i = 0; i < 7; i++) {
        await vi.advanceTimersByTimeAsync(i ? 5000 : 0);
        shown.push(/\d+ · CPU .*? · RAM .*/.exec(text()!.replace(/\s+/g, " "))![0].trim());
      }
      // After the third miss two's last value is too old; its return is measured over all five intervals (1000 of 5000)
      expect(shown).toEqual([
        "2 · CPU — · RAM 2.0 MiB",
        ...Array(4).fill("2 · CPU 20% · RAM 2.0 MiB"),
        "2 · CPU 10% · RAM 2.0 MiB",
        "2 · CPU 30% · RAM 2.0 MiB",
      ]);
    });

    it("a terminal that never answered is counted without made-up numbers", async () => {
      mockApi({ local_stats: () => stats(100, {}) });
      app.tabs = [tab("t1", [pane({ termId: "w", name: "two" })])];
      render(StatusBar);
      await vi.advanceTimersByTimeAsync(0);
      expect(text()!.replace(/\s+/g, " ")).toContain("1 · CPU — · RAM —");
      await fireEvent.click(screen.getByTitle(/Local terminals in this window/));
      expect(screen.getByRole("menuitem").textContent!.trim()).toMatch(/two.*CPU — · —$/);
    });

    it.each(["is_minimized", "is_visible"])("nothing is measured while the window is away (%s), and at once when it is back", async (cmd) => {
      let away = false;
      const m = mockApi({
        local_stats: () => stats(100, { a: 1 }),
        "plugin:window|is_minimized": () => cmd === "is_minimized" && away,
        "plugin:window|is_visible": () => !(cmd === "is_visible" && away),
      });
      const calls = () => m.argsOf("local_stats").length;
      app.tabs = [tab("t1", [pane({ termId: "a" })])];
      render(StatusBar);
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls()).toBe(2);
      away = true;
      window.dispatchEvent(new Event("blur"));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls()).toBe(2);
      away = false;
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls()).toBe(3);
      // Back without any event (shown without the focus): noticed within 5 s
      away = true;
      window.dispatchEvent(new Event("blur"));
      await vi.advanceTimersByTimeAsync(20_000);
      away = false;
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls()).toBe(4);
    });

    it("nothing is measured while the bar is too narrow for the button", async () => {
      let width = 500;
      let cb = (): void => {};
      vi.stubGlobal("ResizeObserver", class {
        constructor(c: () => void) { cb = c; }
        observe(el: Element) { Object.defineProperty(el, "clientWidth", { configurable: true, get: () => width }); cb(); }
        disconnect() {}
      });
      try {
        const m = mockApi({ local_stats: () => stats(100, { a: 1 }) });
        app.tabs = [tab("t1", [pane({ termId: "a" })])];
        render(StatusBar);
        await vi.advanceTimersByTimeAsync(0);
        const before = m.argsOf("local_stats").length;
        await vi.advanceTimersByTimeAsync(20_000);
        expect(m.argsOf("local_stats")).toHaveLength(before);
        width = 900;
        cb();
        await vi.advanceTimersByTimeAsync(5500);
        expect(m.argsOf("local_stats").length).toBeGreaterThan(before);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it("keeps polling after a temporarily unavailable sample", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const m = mockApi({
        local_stats: () => {
          calls++;
          return calls === 1 ? null : { totalTicks: 100, terminals: [{ termId: "x", cpuTicks: 5, rss: 1024, processes: 1 }] };
        },
      });
      app.tabs = [tab("t1", [pane({ termId: "x" })])];
      render(StatusBar);
      await vi.advanceTimersByTimeAsync(0);
      expect(screen.queryByTitle(/Local terminals in this window/)).toBeNull();
      await vi.advanceTimersByTimeAsync(5000);
      expect(m.argsOf("local_stats")).toHaveLength(2);
      expect(screen.getByTitle(/Local terminals in this window/).textContent).toContain("CPU —");
    } finally {
      vi.useRealTimers();
    }
  });

  it("the speed limit toggle shows only with a saved limit and pauses it without losing the values", async () => {
    const { speedLimit } = await import("../lib/transfers.svelte");
    settings.limitDownKBps = 0;
    settings.limitUpKBps = 0;
    render(StatusBar);
    expect(screen.queryByRole("button", { name: "Speed limit" })).toBeNull();
    settings.limitUpKBps = 50;
    await tick();
    const btn = screen.getByRole("button", { name: "Speed limit" });
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(btn.title).toBe("Speed limit on — click to transfer at full speed until the app restarts");
    await fireEvent.click(btn);
    expect(speedLimit.paused).toBe(true);
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(btn.title).toBe("Speed limit paused until the app restarts — click to apply it again");
    expect(settings.limitUpKBps).toBe(50);
    await fireEvent.click(btn);
    expect(speedLimit.paused).toBe(false);
    settings.limitUpKBps = 0;
  });

  it("counts only connected SSH sessions and updates live", async () => {
    render(StatusBar);
    expect(screen.getByTitle("Open connections").textContent?.trim()).toBe("0 connections");
    app.connections = {
      a: { label: "a", profileId: null, status: "connected" },
      b: { label: "b", profileId: null, status: "connected" },
      c: { label: "c", profileId: null, status: "closed" },
    };
    await tick();
    expect(screen.getByTitle("Open connections").textContent?.trim()).toBe("2 connections");
    app.connections.a.status = "closed";
    await tick();
    expect(screen.getByTitle("Open connections").textContent?.trim()).toBe("1 connection");
  });

  it("counts live FTP, Serial, and Telnet sessions alongside SSH", async () => {
    render(StatusBar);
    app.connections = {
      ssh1: { label: "a", profileId: null, status: "connected" },
      ftp1: { label: "ftp", profileId: null, status: "connected" },
    };
    app.tabs = [
      { ...tab("t-ftp", []), kind: "ftp", connId: "ftp1" },
      { ...tab("t-ser", [pane({ termId: "s1" })]), kind: "serial", serial: { port: "COM3", baud: 115200, dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" } },
      { ...tab("t-tel", [pane({ termId: "t1" })]), kind: "telnet", telnet: { host: "router", port: 23 } },
      { ...tab("t-tel-closed", [pane({ exited: true })]), kind: "telnet", telnet: { host: "old", port: 23 } },
    ];
    await tick();
    expect(screen.getByTitle("Open connections").textContent?.trim()).toBe("4 connections");
  });

  it("agent counters show only non-zero states; waiting, error and done jump to the next agent", async () => {
    const agent = (state: "blocked" | "working" | "error" | "done") => ({ app: "claude", state, since: 0, source: "osc7501" as const });
    render(StatusBar);
    expect(document.querySelector("[data-agent-state]")).toBeNull();
    app.tabs = [
      tab("t1", [pane({ agent: agent("blocked") }), pane({ agent: agent("working") }), pane({})]),
      tab("t2", [pane({ agent: agent("blocked") }), pane({ agent: agent("working") }), pane({})]),
    ];
    await tick();
    const waiting = screen.getByRole("button", { name: "2 waiting · Go to the next waiting agent" });
    expect(waiting.querySelector(":scope > [aria-hidden]")!.textContent).toBe("2 waiting");
    expect(screen.getByText("2 working", { selector: "[aria-hidden]" })).not.toBeNull();
    // Done and error at zero show nothing
    expect(screen.queryByRole("button", { name: /error/ })).toBeNull();
    expect(document.querySelector('[data-agent-state="done"]')).toBeNull();
    app.tabs[0].panes[2].agent = agent("done");
    await tick();
    await fireEvent.click(screen.getByRole("button", { name: "1 done · Go to the next finished agent" }));
    expect(focusNextAgent).toHaveBeenLastCalledWith("done");
    // Only the working dot moves
    expect(document.querySelectorAll(".spin")).toHaveLength(1);
    expect(document.querySelector(".halo")).toBeNull();
    await fireEvent.click(waiting);
    expect(focusNextAgent).toHaveBeenLastCalledWith("blocked");

    app.tabs[1].panes[2].agent = agent("error");
    await tick();
    await fireEvent.click(screen.getByRole("button", { name: "1 error · Go to the next agent with an error" }));
    expect(focusNextAgent).toHaveBeenLastCalledWith("error");
    expectAccessibleNames(document.querySelector("footer")!);
  });

  it("working lists every agent by state with its tab and time; a choice opens its pane, the last item Projects", async () => {
    vi.spyOn(Date, "now").mockReturnValue(300_000);
    const agent = (state: "blocked" | "working" | "error" | "done", app: string | null, since: number) => ({ app, state, since, source: "osc7501" as const });
    const done = pane({ agent: agent("done", "codex", 240_000) });
    app.tabs = [
      tab("api", [pane({ agent: agent("working", "claude-code", 0) }), done]),
      tab("web", [pane({ agent: agent("blocked", "claude-code", 290_000) }), pane({})]),
    ];
    app.order = ["api", "web"];
    render(StatusBar);
    const button = screen.getByRole("button", { name: "1 working · All agents" });
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect(items.map((i) => i.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "Claude Code · web Waiting · 10s",
      "Claude Code · api Working · 5m",
      "Codex · api Done · 1m",
      "Show projects",
    ]);
    await fireEvent.click(items[2]);
    expect(jumpToPane).toHaveBeenLastCalledWith(app.tabs[0], done);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);
    await fireEvent.click(button);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Show projects" }));
    expect(showProjects).toHaveBeenCalledOnce();
    vi.mocked(Date.now).mockRestore();
  });

  it("recent agent notifications: newest first, a gone pane cannot be opened, Clear empties the list", async () => {
    const { agentNotices } = await import("../lib/notify");
    vi.spyOn(Date, "now").mockReturnValue(600_000);
    const live = pane({});
    app.tabs = [tab("api", [live])];
    agentNotices.set(1, { tabId: "gone", paneId: "x", app: "Codex", tab: "old", state: "error", at: 0 });
    agentNotices.set(2, { tabId: "api", paneId: live.id, app: "Claude Code", tab: "api", state: "done", at: 540_000 });
    render(StatusBar);
    const button = screen.getByRole("button", { name: "Recent agent notifications (2)" });
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    await fireEvent.click(button);
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect(items.map((i) => [i.textContent?.replace(/\s+/g, " ").trim(), (i as HTMLButtonElement).disabled])).toEqual([
      ["Claude Code · api Done · 1m", false],
      ["Codex · old Error · 10m", true],
      ["Clear notifications", false],
    ]);
    await fireEvent.click(items[0]);
    expect(jumpToPane).toHaveBeenLastCalledWith(app.tabs[0], live);
    await fireEvent.click(button);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Clear notifications" }));
    expect(agentNotices.size).toBe(0);
    await tick();
    expect(screen.queryByRole("button", { name: /Recent agent notifications/ })).toBeNull();
    vi.mocked(Date.now).mockRestore();
  });

  it("agent list popover is openable when only waiting, done, or error agents exist and shows project names", async () => {
    vi.spyOn(Date, "now").mockReturnValue(300_000);
    const agent = (state: "blocked" | "error" | "done", app: string | null, since: number) => ({ app, state, since, source: "osc7501" as const });
    const p1 = pane({ localCwd: "/home/user/xaxa-terminal", agent: agent("blocked", "claude-code", 240_000) });
    const p2 = pane({ localCwd: "/home/user/backend", agent: agent("done", "codex", 180_000) });
    const t1 = tab("zsh", [p1]);
    t1.kind = "local";
    const t2 = tab("bash", [p2]);
    t2.kind = "local";
    app.tabs = [t1, t2];
    app.order = ["zsh", "bash"];
    render(StatusBar);
    const trigger = screen.getByRole("button", { name: "All agents" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    await fireEvent.click(trigger);
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect(items.map((i) => i.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "Claude Code · xaxa-terminal Waiting · 1m",
      "Codex · backend Done · 2m",
      "Show projects",
    ]);
    await fireEvent.click(items[0]);
    expect(jumpToPane).toHaveBeenLastCalledWith(t1, p1);
    vi.mocked(Date.now).mockRestore();
  });

  it("notification history dynamically finds a pane that moved to another tab", async () => {
    const { agentNotices } = await import("../lib/notify");
    vi.spyOn(Date, "now").mockReturnValue(600_000);
    const moved = pane({});
    const newTab = tab("new-tab", [moved]);
    app.tabs = [newTab];
    // History entry still holds the old tabId from before the pane moved
    agentNotices.set(1, { tabId: "old-tab", paneId: moved.id, app: "Claude Code", tab: "xaxa-terminal", state: "done", at: 540_000 });
    render(StatusBar);
    await fireEvent.click(screen.getByRole("button", { name: "Recent agent notifications (1)" }));
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect((items[0] as HTMLButtonElement).disabled).toBe(false);
    await fireEvent.click(items[0]);
    expect(jumpToPane).toHaveBeenLastCalledWith(newTab, moved);
    agentNotices.clear();
    vi.mocked(Date.now).mockRestore();
  });

  it("with motion turned off in settings the working dot is still", async () => {
    settings.animateStatus = false;
    try {
      app.tabs = [tab("t1", [pane({ agent: { app: "claude", state: "working", since: 0, source: "osc7501" } })])];
      render(StatusBar);
      expect(document.querySelector('[data-agent-state="working"]')).not.toBeNull();
      expect(document.querySelector(".spin")).toBeNull();
    } finally {
      settings.animateStatus = true;
    }
  });

  it("the waiting counter includes agents waiting in tab windows, like the sidebar badge", async () => {
    otherWindows.set("tab-1", { live: true, work: 0, waiting: 2, working: 1, error: 1, done: 2 });
    try {
      app.tabs = [tab("t1", [pane({ agent: { app: "claude", state: "blocked", since: 0, source: "osc7501" } })])];
      render(StatusBar);
      await fireEvent.click(screen.getByRole("button", { name: "3 waiting · Go to the next waiting agent" }));
      expect(focusNextAgent).toHaveBeenLastCalledWith("blocked");
      expect(screen.getByRole("button", { name: "1 working · All agents" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "1 error · Go to the next agent with an error" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "2 done · Go to the next finished agent" })).toBeTruthy();
      // The list names the agents counted in other windows and brings their window forward
      await fireEvent.click(screen.getByRole("button", { name: "1 working · All agents" }));
      await fireEvent.click(screen.getByRole("menuitem", { name: "+6 in other windows" }));
      expect(focusOtherWaitingWindow).toHaveBeenLastCalledWith("blocked");
      expect(document.querySelector('[data-drawer-toggle="agents"]')).toBeNull();
      expect(document.querySelector('[data-drawer-toggle="history"] svg')).toBeTruthy();
      app.tabs = [];
      await tick();
      screen.getByRole("button", { name: "2 waiting · Go to the next waiting agent" });
    } finally {
      otherWindows.clear();
    }
  });

  it("shows no notice while multi-exec is off", () => {
    render(StatusBar);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("multi-exec scope buttons name what they do", async () => {
    app.tabs = [tab("t1", [pane({ termId: "x", joined: true })])];
    app.multiExec = true;
    render(StatusBar);
    const off = screen.getByRole("button", { name: "Turn off multi-exec" });
    expect(off.textContent?.trim()).toBe("Turn off");
    expect(screen.getByRole("button", { name: "Multi-exec: join all terminals" }).textContent?.trim()).toBe("All");
    expect(screen.getByRole("button", { name: "Multi-exec: leave all terminals" }).textContent?.trim()).toBe("None");
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  it("shows the number of open terminals in multi-exec while it is on; Turn off turns it off", async () => {
    app.tabs = [
      tab("t1", [pane({ termId: "x", joined: true }), pane({ termId: "y", joined: false })]),
      tab("t2", [pane({ termId: "z", joined: true }), pane({ termId: null, joined: true })]),
    ];
    app.multiExec = true;
    render(StatusBar);
    const status = screen.getByRole("status");
    expect(status.textContent).toMatch(/Multi-exec on: 2 terminals\s+in 2 tabs/);
    app.tabs[0].panes[1].joined = true;
    await tick();
    expect(status.textContent).toMatch(/Multi-exec on: 3 terminals\s+in 2 tabs/);
    // A joined pane hidden by maximize is shown as not receiving instead of dropping silently
    app.tabs[0].zoomed = app.tabs[0].panes[0].id;
    await tick();
    expect(status.textContent).toMatch(/Multi-exec on: 2 terminals\s+in 2 tabs\s*1 hidden, not receiving/);
    await fireEvent.click(screen.getByRole("button", { name: "Turn off multi-exec" }));
    expect(app.multiExec).toBe(false);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows the focused session and its recording; a zoom badge resets the terminal zoom", async () => {
    const p = pane({ termId: "x", logging: true });
    app.tabs = [{ ...tab("t1", [p]), req: { host: "192.0.2.10", port: 22, username: "deploy" } as Tab["req"] }];
    app.activeId = "t1";
    settings.fontSize = 13;
    zoomFont(0);
    render(StatusBar);
    const info = document.querySelector("[data-session-info]")!;
    // A terminal tab shows its target in its own toolbar: the footer keeps only the recording state
    expect(info.textContent).not.toContain("deploy@192.0.2.10:22");
    expect(info.textContent).toContain("Rec");
    app.tabs[0].panes[0].logging = false;
    await tick();
    expect(document.querySelector("[data-session-info]")).toBeNull();
    // A file manager tab has no such toolbar: the footer shows where it is connected
    app.tabs[0].kind = "sftp";
    await tick();
    expect(document.querySelector("[data-session-info]")!.textContent).toContain("deploy@192.0.2.10:22");
    expect(screen.queryByRole("button", { name: /Reset terminal zoom/ })).toBeNull();
    zoomFont(1);
    zoomFont(1);
    await tick();
    const badge = screen.getByRole("button", { name: /Reset terminal zoom/ });
    expect(badge.textContent?.trim()).toMatch(/^115\s?%$/);
    await fireEvent.click(badge);
    expect(termFontSize()).toBe(13);
    expect(screen.queryByRole("button", { name: /Reset terminal zoom/ })).toBeNull();
  });

  it("Lock vault locks the vault and clears profiles from memory", async () => {
    app.profiles = [
      {
        id: "p",
        name: "p",
        group: null,
        host: "h",
        port: 22,
        username: "u",
        auth: "password",
        keyPath: null,
        jumpProfileId: null,
        hasSecret: false,
      },
    ];
    render(StatusBar);
    const btn = screen.getByRole("button", { name: "Lock vault" });
    expect(btn.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+L Meta+Shift+L");
    await fireEvent.click(btn);
    await flush();
    expect(ipc.called("vault_lock")).toBe(true);
    expect(app.vault).toBe("locked");
    expect(app.profiles).toEqual([]);
  });

  it("sends no lock request when the vault is not unlocked", async () => {
    app.vault = "locked";
    render(StatusBar);
    await fireEvent.click(screen.getByRole("button", { name: "Lock vault" }));
    await flush();
    expect(ipc.called("vault_lock")).toBe(false);
  });

  it("the theme button toggles dark/light theme and updates its label", async () => {
    settings.theme = "light";
    await waitFor(() => expect(ui.dark).toBe(false));
    render(StatusBar);
    await fireEvent.click(screen.getByRole("button", { name: "Switch to dark theme" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Switch to light theme" })).toBeTruthy());
    expect(settings.theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "Switch to light theme" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Switch to dark theme" })).toBeTruthy());
    expect(settings.theme).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("the Settings button opens the settings dialog", async () => {
    render(StatusBar);
    await fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(app.settingsOpen).toBe(true);
  });

  it("transfer summary: hidden when idle, progress while active, failures in red (partial ones in amber)", async () => {
    const { container } = render(StatusBar);
    const summary = () => container.querySelector("[title^='Transfers']");
    expect(summary()).toBeNull();

    transfers.push(
      job({ status: "running", done: 300_000, total: 1_000_000, rate: 10_240 }),
      job({ status: "queued", done: 120_000, total: 1_000_000 }),
      job({ status: "done", done: 5, total: 5 }),
    );
    await tick();
    expect(summary()?.querySelector("[aria-hidden=true]")?.textContent).toBe("⇅ 2 · 21%");
    expect(summary()?.getAttribute("title")).toBe("Transfers · In progress: 2 · 21% done · 10 KiB/s · 3m left");
    expect(summary()?.querySelector(".sr-only")?.textContent).toBe(summary()?.getAttribute("title"));

    transfers.push(job({ status: "error", error: "err.sftp.skipped|{\"count\":1}" }));
    await tick();
    expect(summary()?.querySelector(".text-warning")?.textContent).toBe("1");
    transfers.pop();
    transfers.push(job({ status: "error", error: "boom" }));
    await tick();
    expect(summary()?.querySelector(".text-warning")).toBeNull();
    expect(summary()?.querySelector(".text-danger")?.textContent).toBe("1");
    expect(summary()?.getAttribute("title")).toMatch(/· Failed or incomplete: 1$/);

    // Only failures left: no progress part
    transfers.splice(0, 3);
    await tick();
    expect(summary()?.textContent).not.toContain("⇅");
    expect(summary()?.getAttribute("title")).toBe("Transfers · Failed or incomplete: 1");

    // Counts use the number format of the language
    for (let i = 0; i < 1234; i++) transfers.push(job({ status: "queued" }));
    // A long queue is counted a few times a second, not with every change
    await waitFor(() => expect(summary()?.querySelector("[aria-hidden=true]")?.textContent).toMatch(/^⇅ 1,234 · /));

    transfers.splice(0);
    await tick();
    expect(summary()).toBeNull();
  });

  it("shows the app version", () => {
    render(StatusBar);
    expect(screen.getByText(`v${version}`)).toBeTruthy();
  });

  it("the GitHub button is icon-only with the name GitHub and opens the repo", async () => {
    render(StatusBar);
    const btn = screen.getByRole("button", { name: "GitHub" });
    expect(btn.textContent?.trim()).toBe("");
    await fireEvent.click(btn);
    expect(ipc.argsOf("open_external_url")).toEqual([{ url: REPO_URL }]);
  });

  it("the bug button opens the prefilled bug report form", async () => {
    render(StatusBar);
    await fireEvent.click(screen.getByRole("button", { name: "Report a bug" }));
    const [{ url }] = ipc.argsOf("open_external_url") as [{ url: string }];
    expect(url.startsWith(`${REPO_URL}/issues/new?template=bug_report.yml&version=${version}&os=`)).toBe(true);
  });

  it("the version opens the release notes of the running version", async () => {
    render(StatusBar);
    await fireEvent.click(screen.getByRole("button", { name: `v${version}` }));
    expect(ipc.argsOf("open_external_url")).toEqual([{ url: `${REPO_URL}/releases/tag/v${version}` }]);
  });

  it("the Snippets, History and connections toggles open their drawer view and flip aria-expanded", async () => {
    render(StatusBar);
    const snippets = screen.getByRole("button", { name: "Snippets" });
    const history = screen.getByRole("button", { name: "History" });
    const conns = screen.getByRole("button", { name: /connections/ });
    for (const b of [snippets, history, conns]) {
      expect(b.getAttribute("aria-expanded")).toBe("false");
      expect(b.getAttribute("aria-controls")).toBe("app-drawer");
    }
    await fireEvent.click(snippets);
    expect(drawer.open).toBe("snippets");
    expect(snippets.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.click(history);
    expect(drawer.open).toBe("history");
    expect(snippets.getAttribute("aria-expanded")).toBe("false");
    expect(history.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.click(history);
    expect(drawer.open).toBeNull();
    await fireEvent.click(conns);
    expect(drawer.open).toBe("connections");
  });

  it("the Clipboard history toggle sits next to History, names its shortcut and opens its drawer view", async () => {
    render(StatusBar);
    const history = screen.getByRole("button", { name: "History" });
    const clip = screen.getByRole("button", { name: "Clipboard history" });
    expect(history.nextElementSibling).toBe(clip);
    expect(clip.getAttribute("title")).toBe("Clipboard history (Ctrl+Alt+Shift+V)");
    expect(clip.getAttribute("aria-keyshortcuts")).toBe("Control+Alt+Shift+V Meta+Alt+Shift+V");
    expect(clip.getAttribute("aria-controls")).toBe("app-drawer");
    await fireEvent.click(clip);
    expect(drawer.open).toBe("clipboard");
    expect(clip.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.click(clip);
    expect(drawer.open).toBeNull();
  });

  it("the transfer summary is a button that opens the transfer list", async () => {
    transfers.push(job({ status: "running", total: 100, done: 50 }));
    render(StatusBar);
    await tick();
    await fireEvent.click(screen.getByRole("button", { name: /Transfers/ }));
    expect(drawer.open).toBe("transfers");
  });

  it("all controls have accessible names (multi-exec off and on)", () => {
    const { container, unmount } = render(StatusBar);
    expectAccessibleNames(container);
    unmount();
    app.multiExec = true;
    expectAccessibleNames(render(StatusBar).container);
  });

  it("a lock button without a shortcut announces none", () => {
    settings.shortcuts = { lock: "" };
    try {
      render(StatusBar);
      expect(screen.getByRole("button", { name: "Lock vault" }).hasAttribute("aria-keyshortcuts")).toBe(false);
    } finally {
      settings.shortcuts = {};
    }
  });

  it("shows the AI Agent Broker badge with lease+tunnel count only while running and opens the activity modal on click", async () => {
    const { brokerState, clearBrokerUiOnLock } = await import("../lib/broker.svelte");
    try {
      brokerState.status = null;
      brokerState.activityOpen = false;
      render(StatusBar);
      expect(screen.queryByRole("button", { name: /AI Agent Broker/ })).toBeNull();

      brokerState.status = {
        enabled: true,
        running: true,
        defaultPolicy: "read-only",
        jitAsk: false,
        endpoint: "/tmp/xaxa/broker.sock",
        activeConns: 1,
        leases: [{ profileId: "p1", profileName: "api", expiresAt: Date.now() + 60_000, readOnly: false }],
        tunnels: [
          {
            id: "tun-1",
            profileId: "p1",
            profileName: "api",
            localHost: "127.0.0.1",
            localPort: 15432,
            remoteHost: "127.0.0.1",
            remotePort: 5432,
          },
        ],
        recent: [],
        pendingApprovals: 0,
      };
      await tick();

      const badge = screen.getByRole("button", { name: "AI Agent Broker active — view activity or kill connections (2)" });
      expect(badge.getAttribute("aria-haspopup")).toBe("dialog");
      expect(badge.getAttribute("aria-expanded")).toBe("false");
      await fireEvent.click(badge);
      expect(brokerState.activityOpen).toBe(true);
      await tick();
      expect(badge.getAttribute("aria-expanded")).toBe("true");
    } finally {
      clearBrokerUiOnLock();
      brokerState.status = null;
    }
  });
});
