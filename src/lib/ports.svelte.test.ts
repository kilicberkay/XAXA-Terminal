import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import {
  isValidPort,
  localhostUrl,
  openLocalPort,
  panePorts,
  PORTS_POLL_MS,
  projectPorts,
  resetPorts,
  setPortTermIds,
} from "./ports.svelte";

const settle = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  resetPorts();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetPorts();
});

describe("port validation and URL construction", () => {
  it("accepts only integer TCP ports in 1..=65535", () => {
    expect(isValidPort(1)).toBe(true);
    expect(isValidPort(3000)).toBe(true);
    expect(isValidPort(65535)).toBe(true);

    expect(isValidPort(0)).toBe(false);
    expect(isValidPort(-1)).toBe(false);
    expect(isValidPort(65536)).toBe(false);
    expect(isValidPort(3000.5)).toBe(false);
    expect(isValidPort(NaN)).toBe(false);
    expect(isValidPort(Infinity)).toBe(false);
  });

  it("strictly constructs http://localhost:<port> only", () => {
    expect(localhostUrl(3000)).toBe("http://localhost:3000");
    expect(localhostUrl(5173)).toBe("http://localhost:5173");
    expect(localhostUrl(0)).toBeNull();
    expect(localhostUrl(70000)).toBeNull();
  });

  it("openLocalPort invokes openExternalUrl only for valid ports", () => {
    const open = vi.spyOn(api, "openExternalUrl").mockResolvedValue(undefined);
    openLocalPort(3000);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("http://localhost:3000");

    open.mockClear();
    openLocalPort(0);
    openLocalPort(-80);
    openLocalPort(99999);
    expect(open).not.toHaveBeenCalled();
  });
});

describe("ports polling", () => {
  it("polls local_listening_ports when watched and exposes per-pane and per-project ports", async () => {
    const spy = vi.spyOn(api, "localListeningPorts").mockResolvedValue({
      t1: [5173, 3000, 3000, 0, 70000],
      t2: [8080],
    });
    const cleanup = $effect.root(() => {
      $effect(() => {
        void panePorts("t1");
      });
    });
    setPortTermIds(["t1", "t2"]);
    await settle();
    expect(spy).toHaveBeenCalledWith(["t1", "t2"]);
    expect(panePorts("t1")).toEqual([3000, 5173]);
    expect(panePorts("t2")).toEqual([8080]);
    expect(panePorts("t3")).toEqual([]);
    expect(
      projectPorts([
        { tab: {} as never, pane: { termId: "t1" } as never },
        { tab: {} as never, pane: { termId: "t2" } as never },
      ]),
    ).toEqual([3000, 5173, 8080]);
    cleanup();
  });

  it("skips interval poll when window does not have focus", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(api, "localListeningPorts").mockResolvedValue({ t1: [3000] });
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);

    setPortTermIds(["t1"]);
    const cleanup = $effect.root(() => {
      $effect(() => {
        void panePorts("t1");
      });
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(spy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(PORTS_POLL_MS * 2);
    expect(spy).toHaveBeenCalledTimes(1);

    hasFocus.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(PORTS_POLL_MS);
    expect(spy).toHaveBeenCalledTimes(2);
    cleanup();
  });
});
