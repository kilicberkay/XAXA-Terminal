// notify.ts: permission request deduplication, a denial not being cached for good, filters, bursts and tab watches
import { beforeEach, describe, expect, it, vi } from "vitest";
import { settle, stubMatchMedia } from "./test-utils";

const n = vi.hoisted(() => ({ granted: vi.fn(), request: vi.fn(), send: vi.fn() }));
const w = vi.hoisted(() => ({ attention: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({
  UserAttentionType: { Critical: 1, Informational: 2 },
  getCurrentWindow: () => ({ requestUserAttention: w.attention }),
}));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: n.granted,
  requestPermission: n.request,
  sendNotification: n.send,
}));

let m: typeof import("./notify");

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  stubMatchMedia();
  n.granted.mockReset().mockResolvedValue(false);
  n.request.mockReset().mockResolvedValue("denied");
  n.send.mockReset();
  w.attention.mockReset().mockResolvedValue(undefined);
  m = await import("./notify");
  const { app } = await import("./app.svelte");
  const { settings } = await import("./settings.svelte");
  app.vault = "unlocked";
  settings.notifyTransfer = true;
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
});

describe("notification permission", () => {
  it("concurrent notifications request permission once; a denial does not block permission granted later", async () => {
    m.notifyTransfer("a", "b");
    m.notifyTransfer("c", "d");
    await settle();
    expect(n.request).toHaveBeenCalledOnce();
    expect(n.send).not.toHaveBeenCalled();
    // The user granted permission in OS settings
    n.granted.mockResolvedValue(true);
    m.notifyTransfer("e", "f");
    await settle();
    expect(n.request).toHaveBeenCalledOnce();
    expect(n.send).toHaveBeenCalledWith({ title: "e", body: "f" });
  });
});

describe("notification filters", () => {
  it("program notifications (OSC 9/777) are off by default, name their tab and are rate limited per tab", async () => {
    n.granted.mockResolvedValue(true);
    const { settings } = await import("./settings.svelte");
    m.notifyOsc("t1", "web-01", "", "ignored while off");
    await settle();
    expect(n.send).not.toHaveBeenCalled();
    settings.notifyOsc = true;
    m.notifyOsc("t1", "web-01", "Claude", "waiting for input");
    m.notifyOsc("t1", "web-01", "", "too soon");
    m.notifyOsc("t2", "db-01", "", "x".repeat(500));
    await settle();
    expect(n.send.mock.calls.map((c) => c[0].title)).toEqual(["web-01: Claude", "db-01"]);
    expect(n.send.mock.calls[0][0].body).toBe("waiting for input");
    expect(n.send.mock.calls[1][0].body).toHaveLength(300);
  });

  it("no notification while the vault is locked, and no permission prompt either", async () => {
    const { app } = await import("./app.svelte");
    app.vault = "locked";
    m.notifyTransfer("a", "b");
    await settle();
    expect(n.granted).not.toHaveBeenCalled();
    expect(n.send).not.toHaveBeenCalled();
  });

  it("no notification while the window is focused and visible", async () => {
    n.granted.mockResolvedValue(true);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    m.notifyTransfer("a", "b");
    await settle();
    expect(n.send).not.toHaveBeenCalled();
  });

  it("not sent while the setting is off", async () => {
    n.granted.mockResolvedValue(true);
    const { settings } = await import("./settings.svelte");
    settings.notifyTransfer = false;
    settings.notifyDisconnect = false;
    settings.notifyBell = false;
    m.notifyTransfer("a", "b");
    m.notifyDisconnect("a", "b");
    m.notifyBell("t1", "a", "b");
    await settle();
    expect(n.send).not.toHaveBeenCalled();
  });

  it("bell notifies once per 5 s per tab; tabs don't block each other", async () => {
    n.granted.mockResolvedValue(true);
    const { settings } = await import("./settings.svelte");
    settings.notifyBell = true;
    vi.useFakeTimers({ now: 100_000 });
    try {
      m.notifyBell("t1", "1", "");
      m.notifyBell("t1", "2", "");
      vi.advanceTimersByTime(3_000);
      m.notifyBell("t2", "3", "");
      vi.advanceTimersByTime(1_999);
      m.notifyBell("t1", "4", "");
      vi.advanceTimersByTime(3_001);
      m.notifyBell("t1", "5", "");
      vi.advanceTimersByTime(3_000);
      await settle();
      expect(n.send.mock.calls.map((c) => c[0].title)).toEqual(["1", "3", "5"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("disconnects, finished commands and bells less than 3 s apart go out as one notification per kind", async () => {
    n.granted.mockResolvedValue(true);
    const { settings } = await import("./settings.svelte");
    settings.notifyBell = true;
    vi.useFakeTimers({ now: 100_000 });
    try {
      m.notifyDisconnect("web-01", "web-01: connection lost");
      vi.advanceTimersByTime(2_000);
      m.notifyDisconnect("db-01", "db-01: connection lost");
      // The burst is extended by each event: nothing yet 3 s after the first one
      vi.advanceTimersByTime(2_000);
      await settle();
      expect(n.send).not.toHaveBeenCalled();
      for (const tab of ["a", "b", "c"]) m.notifyCommandDone(tab, tab, 0, "Command finished");
      m.notifyBell("a", "a", "Bell");
      vi.advanceTimersByTime(3_000);
      await settle();
      expect(n.send.mock.calls.map((c) => c[0])).toEqual([
        { title: "2 connections lost", body: "web-01, db-01" },
        { title: "Command finished in 3 tabs", body: "a, b, c" },
        { title: "a", body: "Bell" },
      ]);
      // A lone one keeps its own text, exit code included
      m.notifyCommandDone("d", "d", 2, "Command failed");
      vi.advanceTimersByTime(3_000);
      await settle();
      expect(n.send).toHaveBeenLastCalledWith({ title: "d", body: "Command failed (2)" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a burst that never pauses is still sent 15 s after its start", async () => {
    n.granted.mockResolvedValue(true);
    vi.useFakeTimers({ now: 100_000 });
    try {
      for (let i = 0; i < 10; i++) {
        m.notifyDisconnect(`h${i}`, "lost");
        vi.advanceTimersByTime(2_000);
      }
      await settle();
      expect(n.send).toHaveBeenCalledOnce();
      expect(n.send.mock.calls[0][0].title).toBe("8 connections lost");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keyword matches: a flood sends one notification; 30 s per tab and 5 s across tabs", async () => {
    n.granted.mockResolvedValue(true);
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    for (let i = 0; i < 1000; i++) m.notifyKeyword("t1", `flood ${i}`, "");
    m.notifyKeyword("t2", "other tab, too soon", "");
    now.mockReturnValue(105_000);
    m.notifyKeyword("t1", "same tab, too soon", "");
    m.notifyKeyword("t2", "other tab", "");
    now.mockReturnValue(129_999);
    m.notifyKeyword("t1", "same tab, still too soon", "");
    now.mockReturnValue(130_000);
    m.notifyKeyword("t1", "same tab again", "");
    await settle();
    expect(n.send.mock.calls.map((c) => c[0].title)).toEqual(["flood 0", "other tab", "same tab again"]);
    now.mockRestore();
  });

  it("keyword matches while the window is in the foreground don't start the cooldown", async () => {
    n.granted.mockResolvedValue(true);
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    m.notifyKeyword("t1", "focused", "");
    vi.mocked(document.hasFocus).mockReturnValue(false);
    now.mockReturnValue(101_000);
    m.notifyKeyword("t1", "background", "");
    await settle();
    expect(n.send.mock.calls.map((c) => c[0].title)).toEqual(["background"]);
    now.mockRestore();
  });

  it("silently not sent if the permission check fails", async () => {
    n.granted.mockRejectedValue(new Error("x"));
    m.notifyTransfer("a", "b");
    await settle();
    expect(n.send).not.toHaveBeenCalled();
  });
});

describe("terminal attention", () => {
  const tabOf = async (id: string, title = id) => {
    const { app } = await import("./app.svelte");
    app.tabs.push({ id, title, kind: "ssh" } as (typeof app.tabs)[number]);
    return app.tabs.at(-1)!;
  };

  it("bells: more than 5 in 2 s mute that tab until it is quiet for 10 s; other tabs still ring", () => {
    vi.useFakeTimers({ now: 100_000 });
    try {
      const rings = (n: number, tab = "t1") => Array.from({ length: n }, () => m.bellAudible(tab));
      expect(rings(5)).toEqual([true, true, true, true, true]);
      expect(rings(1)).toEqual([false]);
      expect(m.bellAudible("t2")).toBe(true);
      // Each bell while muted restarts the quiet wait
      vi.advanceTimersByTime(9_000);
      expect(rings(1)).toEqual([false]);
      vi.advanceTimersByTime(9_999);
      expect(rings(1)).toEqual([false]);
      vi.advanceTimersByTime(10_000);
      expect(rings(1)).toEqual([true]);
      // Spread-out bells never mute
      for (let i = 0; i < 20; i++) {
        vi.advanceTimersByTime(500);
        expect(m.bellAudible("t3")).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("taskbar flash only in the background, with the setting on and the vault unlocked", async () => {
    const { settings } = await import("./settings.svelte");
    const { app } = await import("./app.svelte");
    settings.bellFlash = true;
    m.flashOnBell();
    expect(w.attention).toHaveBeenCalledWith(2);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    m.flashOnBell();
    vi.mocked(document.hasFocus).mockReturnValue(false);
    settings.bellFlash = false;
    m.flashOnBell();
    settings.bellFlash = true;
    app.vault = "locked";
    m.flashOnBell();
    expect(w.attention).toHaveBeenCalledOnce();
  });

  it("activity: one notification and the tab dot on the first background output, then it disarms", async () => {
    n.granted.mockResolvedValue(true);
    const { app } = await import("./app.svelte");
    const tab = await tabOf("t1", "web-01");
    vi.useFakeTimers({ now: 100_000 });
    try {
      m.watchOutput(tab); // not armed: nothing
      m.toggleWatch("t1", "activity");
      expect(m.watching("t1", "activity")).toBe(true);
      // The user is looking at it: stays armed
      app.activeId = "t1";
      vi.mocked(document.hasFocus).mockReturnValue(true);
      m.watchOutput(tab);
      expect(m.watching("t1", "activity")).toBe(true);
      vi.mocked(document.hasFocus).mockReturnValue(false);
      app.activeId = "other";
      m.watchOutput(tab);
      m.watchOutput(tab);
      expect(tab.bell).toBe(true);
      expect(m.watching("t1", "activity")).toBe(false);
      vi.advanceTimersByTime(3_000);
      await settle();
      expect(n.send.mock.calls.map((c) => c[0])).toEqual([{ title: "web-01", body: "New activity" }]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("silence: fires 30 s after the last output, once per stretch of output, with one timer per tab", async () => {
    n.granted.mockResolvedValue(true);
    const tab = await tabOf("t1", "build");
    vi.useFakeTimers({ now: 100_000 });
    try {
      m.toggleWatch("t1", "silence");
      // No output yet: nothing to time
      vi.advanceTimersByTime(60_000);
      expect(vi.getTimerCount()).toBe(0);
      for (let i = 0; i < 100; i++) m.watchOutput(tab);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(20_000);
      m.watchOutput(tab);
      vi.advanceTimersByTime(29_999);
      await settle();
      expect(n.send).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      vi.advanceTimersByTime(3_000);
      await settle();
      expect(n.send.mock.calls.map((c) => c[0])).toEqual([{ title: "build", body: "No output for 30 s" }]);
      // Still armed, but waits for new output
      expect(m.watching("t1", "silence")).toBe(true);
      vi.advanceTimersByTime(120_000);
      await settle();
      expect(n.send).toHaveBeenCalledOnce();
      m.watchOutput(tab);
      m.toggleWatch("t1", "silence");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("command finished: the OSC 133 D mark with shell integration, else output going silent; one-shot", async () => {
    n.granted.mockResolvedValue(true);
    const plain = await tabOf("t1", "plain");
    const integrated = await tabOf("t2", "integrated");
    vi.useFakeTimers({ now: 100_000 });
    try {
      m.toggleWatch("t1", "command");
      m.toggleWatch("t2", "command");
      expect(m.watchCommandMark(integrated, "C", null)).toBe(false);
      m.watchOutput(plain);
      m.watchOutput(integrated);
      vi.advanceTimersByTime(33_000);
      await settle();
      expect(n.send.mock.calls.map((c) => c[0])).toEqual([{ title: "plain", body: "No output for 30 s" }]);
      expect(m.watching("t1", "command")).toBe(false);
      expect(m.watchCommandMark(integrated, "D", 2)).toBe(true);
      expect(m.watchCommandMark(integrated, "D", 0)).toBe(false);
      vi.advanceTimersByTime(3_000);
      await settle();
      expect(n.send).toHaveBeenLastCalledWith({ title: "integrated", body: "Command failed (exit 2)" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgetTab drops the tab's watch, timer and OSC 133 mark", async () => {
    n.granted.mockResolvedValue(true);
    const tab = await tabOf("t1", "plain");
    vi.useFakeTimers({ now: 100_000 });
    try {
      m.watchCommandMark(tab, "A", null);
      m.toggleWatch("t1", "silence");
      m.watchOutput(tab);
      expect(vi.getTimerCount()).toBe(1);
      m.forgetTab("t1");
      expect(vi.getTimerCount()).toBe(0);
      expect(m.watching("t1", "silence")).toBe(false);
      // No longer marked as integrated: "command finished" falls back to silence again
      m.toggleWatch("t1", "command");
      m.watchOutput(tab);
      vi.advanceTimersByTime(33_000);
      await settle();
      expect(n.send).toHaveBeenLastCalledWith({ title: "plain", body: "No output for 30 s" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a watched tab that was closed is dropped when its timer fires", async () => {
    n.granted.mockResolvedValue(true);
    const { app } = await import("./app.svelte");
    const tab = await tabOf("t1");
    vi.useFakeTimers({ now: 100_000 });
    try {
      m.toggleWatch("t1", "silence");
      m.watchOutput(tab);
      app.tabs = [];
      vi.advanceTimersByTime(60_000);
      await settle();
      expect(n.send).not.toHaveBeenCalled();
      expect(m.watching("t1", "silence")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("agent notifications", () => {
  type Ctx = { app: typeof import("./app.svelte").app; settings: typeof import("./settings.svelte").settings };
  let c: Ctx;
  beforeEach(async () => {
    n.granted.mockResolvedValue(true);
    c = { app: (await import("./app.svelte")).app, settings: (await import("./settings.svelte")).settings };
    c.settings.notifyBell = true;
    c.settings.notifyOsc = true;
  });
  const agentTab = (id: string, title: string, app: string | null = "claude") => {
    c.app.tabs.push({ id, title, kind: "local", panes: [{ id: `${id}-p`, agent: { app, state: "blocked", since: 0, source: "osc7501" } }] } as unknown as (typeof c.app.tabs)[number]);
    const tab = c.app.tabs.at(-1)!;
    return { tab, pane: tab.panes[0] };
  };

  it("only waiting notifies, by program and tab name (never the message), with the taskbar flashed", async () => {
    vi.useFakeTimers({ now: 100_000 });
    try {
      const { tab, pane } = agentTab("t1", "api-gateway");
      pane.agent!.msg = "rm -rf /srv/data?";
      m.notifyAgent(tab, pane, "working");
      m.notifyAgent(tab, pane, "done");
      m.notifyAgent(tab, pane, "blocked");
      vi.advanceTimersByTime(3_000);
      await settle();
      expect(n.send.mock.calls).toEqual([[{ title: "api-gateway", body: "claude is waiting for you · api-gateway" }]]);
      expect(w.attention).toHaveBeenCalledWith(2);
      const other = agentTab("t2", "db-01", null);
      m.notifyAgent(other.tab, other.pane, "blocked");
      vi.advanceTimersByTime(3_000);
      await settle();
      expect(n.send).toHaveBeenLastCalledWith({ title: "db-01", body: "An agent is waiting for you · db-01" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a muted tab does not notify", async () => {
    vi.useFakeTimers({ now: 100_000 });
    try {
      const { tab, pane } = agentTab("t1", "web-01");
      tab.muted = true;
      m.notifyAgent(tab, pane, "blocked");
      vi.advanceTimersByTime(3_000);
      await settle();
      expect(n.send).not.toHaveBeenCalled();
      expect(w.attention).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("nothing in the foreground, when turned off or while locked; at most once per 5 s per pane", async () => {
    vi.useFakeTimers({ now: 100_000 });
    try {
      const { tab, pane } = agentTab("t1", "web-01");
      vi.mocked(document.hasFocus).mockReturnValue(true);
      m.notifyAgent(tab, pane, "blocked");
      vi.mocked(document.hasFocus).mockReturnValue(false);
      c.settings.notifyAgent = false;
      m.notifyAgent(tab, pane, "blocked");
      c.settings.notifyAgent = true;
      c.app.vault = "locked";
      m.notifyAgent(tab, pane, "blocked");
      c.app.vault = "unlocked";
      vi.advanceTimersByTime(3_000);
      await settle();
      expect(n.send).not.toHaveBeenCalled();
      expect(w.attention).not.toHaveBeenCalled();
      m.notifyAgent(tab, pane, "blocked");
      vi.advanceTimersByTime(4_000);
      m.notifyAgent(tab, pane, "blocked");
      vi.advanceTimersByTime(1_000);
      m.notifyAgent(tab, pane, "blocked");
      vi.advanceTimersByTime(3_000);
      await settle();
      expect(n.send).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a bell or OSC 9/777 within 5 s of an agent notification (either order) does not notify again", async () => {
    vi.useFakeTimers({ now: 100_000 });
    try {
      const a = agentTab("t1", "web-01");
      m.notifyAgent(a.tab, a.pane, "blocked");
      m.notifyBell("t1", "web-01", "Activity");
      m.notifyOsc("t1", "web-01", "Claude", "needs input");
      vi.advanceTimersByTime(3_000);
      await settle();
      expect(n.send.mock.calls.map((x) => x[0].body)).toEqual(["claude is waiting for you · web-01"]);
      const b = agentTab("t2", "db-01");
      m.notifyOsc("t2", "db-01", "Claude", "needs input");
      m.notifyAgent(b.tab, b.pane, "blocked");
      vi.advanceTimersByTime(5_000);
      m.notifyBell("t2", "db-01", "Activity");
      vi.advanceTimersByTime(3_000);
      await settle();
      expect(n.send.mock.calls.map((x) => x[0].body)).toEqual(["claude is waiting for you · web-01", "needs input", "Activity"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
