// notify.ts: permission request deduplication and a denial not being cached for good
import { beforeEach, describe, expect, it, vi } from "vitest";
import { settle, stubMatchMedia } from "./test-utils";

const n = vi.hoisted(() => ({ granted: vi.fn(), request: vi.fn(), send: vi.fn() }));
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
