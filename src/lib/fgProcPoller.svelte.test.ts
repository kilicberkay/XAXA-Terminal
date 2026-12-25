import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockApi } from "../components/test-utils";
import { deferred } from "./test-utils";

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearMocks();
});

describe("fgProcPoller", () => {
  it("batches multiple registered panes into one localTermFgProc call, guards in-flight, and pauses when locked or hidden", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
    let hidden = false;
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (hidden ? "hidden" : "visible"));

    const { app } = await import("./app.svelte");
    const { FG_PROC_POLL_MS, registerFgProc, resetFgProcPoller } = await import("./fgProcPoller.svelte");
    app.vault = "unlocked";

    const gate = deferred<Record<string, string>>();
    let callNum = 0;
    const ipc = mockApi({
      local_term_fg_proc: () => {
        callNum++;
        if (callNum === 1) return { t1: "opencode", t2: "omp" };
        if (callNum === 2) return gate.promise;
        return { t1: "pi" };
      },
    });

    const cb1 = vi.fn();
    const cb2 = vi.fn();
    const u1 = registerFgProc("t1", cb1);
    const u2 = registerFgProc("t2", cb2);

    // First interval batches both t1 and t2 in a single IPC call
    await vi.advanceTimersByTimeAsync(FG_PROC_POLL_MS);
    expect(ipc.argsOf("local_term_fg_proc")).toEqual([{ termIds: ["t1", "t2"] }]);
    expect(cb1).toHaveBeenCalledWith("opencode");
    expect(cb2).toHaveBeenCalledWith("omp");

    // Second tick starts an in-flight call; third tick while still in-flight is skipped
    await vi.advanceTimersByTimeAsync(FG_PROC_POLL_MS);
    expect(ipc.argsOf("local_term_fg_proc")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(FG_PROC_POLL_MS);
    expect(ipc.argsOf("local_term_fg_proc")).toHaveLength(2);
    gate.resolve({ t1: "claude" });
    await vi.advanceTimersByTimeAsync(0);
    expect(cb1).toHaveBeenLastCalledWith("claude");
    expect(cb2).toHaveBeenLastCalledWith(null);

    // Locked vault skips polling
    app.vault = "locked";
    await vi.advanceTimersByTimeAsync(FG_PROC_POLL_MS);
    expect(ipc.argsOf("local_term_fg_proc")).toHaveLength(2);
    app.vault = "unlocked";

    // Hidden document stops interval timer completely; becoming visible restarts timer and polls immediately
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(FG_PROC_POLL_MS * 2);
    expect(ipc.argsOf("local_term_fg_proc")).toHaveLength(2);
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(ipc.argsOf("local_term_fg_proc")).toHaveLength(3);
    expect(cb1).toHaveBeenLastCalledWith("pi");

    // Unregistering all stops polling
    u1();
    u2();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(FG_PROC_POLL_MS * 2);
    expect(ipc.argsOf("local_term_fg_proc")).toHaveLength(3);
    resetFgProcPoller();
  });

  it("splits >64 registered panes into MAX_BATCH chunks, recovers from IPC failure, and guards stale unregister callbacks", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

    const { app } = await import("./app.svelte");
    const { FG_PROC_POLL_MS, registerFgProc, resetFgProcPoller } = await import("./fgProcPoller.svelte");
    app.vault = "unlocked";

    let failOnce = true;
    const ipc = mockApi({
      local_term_fg_proc: (a) => {
        if (failOnce) {
          failOnce = false;
          return Promise.reject("proc read failed");
        }
        const ids = a.termIds as string[];
        return Object.fromEntries(ids.map((id) => [id, "opencode"]));
      },
    });

    const unsubs: Array<() => void> = [];
    const cbs: Array<ReturnType<typeof vi.fn>> = [];
    for (let i = 0; i < 70; i++) {
      const cb = vi.fn();
      cbs.push(cb);
      unsubs.push(registerFgProc(`t-${i}`, cb));
    }

    // Re-register t-0 with a new callback; calling the OLD unregister must NOT remove the new listener
    const replacementCb = vi.fn();
    const unsubNew = registerFgProc("t-0", replacementCb);
    unsubs[0]();

    // First tick: first batch of 64 rejects, second batch of 6 succeeds, and inFlight resets cleanly
    await vi.advanceTimersByTimeAsync(FG_PROC_POLL_MS);
    const batches = ipc.argsOf("local_term_fg_proc").map((a) => (a.termIds as string[]).length);
    expect(batches).toEqual([64, 6]);
    expect(cbs[1]).not.toHaveBeenCalled(); // first batch failed -> no spurious null callback
    expect(cbs[69]).toHaveBeenCalledWith("opencode");

    // Second tick: recovers cleanly and invokes replacementCb (not old cbs[0])
    await vi.advanceTimersByTimeAsync(FG_PROC_POLL_MS);
    expect(replacementCb).toHaveBeenCalledWith("opencode");
    expect(cbs[0]).not.toHaveBeenCalled();

    unsubNew();
    for (const u of unsubs.slice(1)) u();
    resetFgProcPoller();
  });

  it("is a complete no-op on non-Linux platforms", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    const { app } = await import("./app.svelte");
    const { FG_PROC_POLL_MS, registerFgProc, resetFgProcPoller } = await import("./fgProcPoller.svelte");
    app.vault = "unlocked";
    const ipc = mockApi({ local_term_fg_proc: () => ({ t1: "opencode" }) });

    const cb = vi.fn();
    const unsub = registerFgProc("t1", cb);
    await vi.advanceTimersByTimeAsync(FG_PROC_POLL_MS * 2);
    expect(ipc.called("local_term_fg_proc")).toBe(false);
    expect(cb).not.toHaveBeenCalled();
    unsub();
    resetFgProcPoller();
  });
});
