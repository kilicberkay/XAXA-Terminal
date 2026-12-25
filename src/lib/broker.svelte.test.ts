import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockWindows } from "@tauri-apps/api/mocks";
import type { BrokerActivityEntry, BrokerApprovalPrompt, BrokerStatus } from "./api";
import {
  attachBrokerListeners,
  brokerState,
  clearBrokerUiOnLock,
  effectiveBrokerDefault,
  effectiveProfilePolicy,
  killAllBrokerConnections,
  readStoredDefaultPolicy,
  readStoredJitAsk,
  refreshBrokerStatus,
  respondBrokerApproval,
  revokeBrokerLease,
  setBrokerEnabled,
  setBrokerPolicy,
  syncBrokerOnUnlock,
} from "./broker.svelte";
import { deferred, ipc, settle } from "./test-utils";

function makeStatus(overrides: Partial<BrokerStatus> = {}): BrokerStatus {
  return {
    enabled: false,
    running: false,
    defaultPolicy: "off",
    jitAsk: false,
    endpoint: "/tmp/xaxa/broker.sock",
    activeConns: 0,
    leases: [],
    tunnels: [],
    recent: [],
    pendingApprovals: 0,
    ...overrides,
  };
}

function makeActivity(id: string, overrides: Partial<BrokerActivityEntry> = {}): BrokerActivityEntry {
  return {
    id,
    at: 1_700_000_000_000,
    client: "claude",
    target: "prod",
    tool: "exec",
    summary: "ls -la",
    ok: true,
    durationMs: 14,
    ...overrides,
  };
}

function makePrompt(requestId = "req-1", overrides: Partial<BrokerApprovalPrompt> = {}): BrokerApprovalPrompt {
  return {
    requestId,
    client: "claude",
    profileId: "p1",
    profileName: "web-1",
    host: "deploy@192.0.2.10:22",
    tool: "exec",
    detail: "systemctl restart nginx",
    risky: false,
    jit: false,
    readOnly: false,
    replacesFile: false,
    ...overrides,
  };
}

let io: ReturnType<typeof ipc>;
let unsub: (() => void) | null = null;

beforeEach(() => {
  localStorage.clear();
  clearBrokerUiOnLock();
  brokerState.status = null;
  brokerState.recent = [];
  brokerState.pendingPrompt = null;
  brokerState.activityOpen = false;
  io = ipc();
  mockWindows("main");
  unsub = null;
});

afterEach(() => {
  unsub?.();
  unsub = null;
  clearBrokerUiOnLock();
  brokerState.status = null;
  clearMocks();
  localStorage.clear();
});

describe("broker.svelte.ts — storage and effective policies", () => {
  it("readStoredDefaultPolicy accepts off/read-only/ask and rejects session or invalid values", () => {
    expect(readStoredDefaultPolicy()).toBe("off");
    localStorage.setItem("xaxa.brokerDefaultPolicy", "read-only");
    expect(readStoredDefaultPolicy()).toBe("read-only");
    localStorage.setItem("xaxa.brokerDefaultPolicy", "ask");
    expect(readStoredDefaultPolicy()).toBe("ask");
    localStorage.setItem("xaxa.brokerDefaultPolicy", "session");
    expect(readStoredDefaultPolicy()).toBe("off");
    localStorage.setItem("xaxa.brokerDefaultPolicy", "invalid");
    expect(readStoredDefaultPolicy()).toBe("off");
  });

  it("readStoredJitAsk reads only '1' as true", () => {
    expect(readStoredJitAsk()).toBe(false);
    localStorage.setItem("xaxa.brokerJitAsk", "true");
    expect(readStoredJitAsk()).toBe(false);
    localStorage.setItem("xaxa.brokerJitAsk", "1");
    expect(readStoredJitAsk()).toBe(true);
  });

  it("effectiveBrokerDefault prefers live status over localStorage, and effectiveProfilePolicy respects explicit off", () => {
    localStorage.setItem("xaxa.brokerDefaultPolicy", "read-only");
    expect(effectiveBrokerDefault()).toBe("read-only");
    expect(effectiveProfilePolicy(null)).toBe("read-only");
    expect(effectiveProfilePolicy(undefined)).toBe("read-only");
    expect(effectiveProfilePolicy("off")).toBe("off");

    brokerState.status = makeStatus({ defaultPolicy: "ask" });
    expect(effectiveBrokerDefault()).toBe("ask");
    expect(effectiveProfilePolicy(null)).toBe("ask");
    expect(effectiveProfilePolicy("session")).toBe("session");
  });
});

describe("broker.svelte.ts — unlock sync, serialization, and operations", () => {
  it("setBrokerPolicy and setBrokerEnabled persist preferences and update reactive state", async () => {
    io.handlers.broker_set_policy = (a) =>
      makeStatus({ defaultPolicy: a.defaultPolicy as BrokerStatus["defaultPolicy"], jitAsk: Boolean(a.jitAsk) });
    io.handlers.broker_set_enabled = (a) =>
      makeStatus({ enabled: Boolean(a.enabled), running: Boolean(a.enabled), defaultPolicy: "read-only", jitAsk: true });

    await setBrokerPolicy("read-only", true);
    expect(localStorage.getItem("xaxa.brokerDefaultPolicy")).toBe("read-only");
    expect(localStorage.getItem("xaxa.brokerJitAsk")).toBe("1");
    expect(brokerState.status?.defaultPolicy).toBe("read-only");
    expect(brokerState.status?.jitAsk).toBe(true);

    await setBrokerPolicy("off", false);
    expect(localStorage.getItem("xaxa.brokerDefaultPolicy")).toBe("off");
    expect(localStorage.getItem("xaxa.brokerJitAsk")).toBeNull();

    await setBrokerEnabled(true);
    expect(localStorage.getItem("xaxa.brokerEnabled")).toBe("1");
    expect(brokerState.status?.running).toBe(true);

    await setBrokerEnabled(false);
    expect(localStorage.getItem("xaxa.brokerEnabled")).toBeNull();
    expect(brokerState.status?.running).toBe(false);
  });

  it("syncBrokerOnUnlock pushes stored policy and auto-starts only when wanted and not running", async () => {
    localStorage.setItem("xaxa.brokerDefaultPolicy", "read-only");
    localStorage.setItem("xaxa.brokerJitAsk", "1");
    localStorage.setItem("xaxa.brokerEnabled", "1");

    io.handlers.broker_set_policy = () => makeStatus({ defaultPolicy: "read-only", jitAsk: true, running: false });
    io.handlers.broker_set_enabled = () =>
      makeStatus({ defaultPolicy: "read-only", jitAsk: true, enabled: true, running: true });

    await syncBrokerOnUnlock();
    expect(io.calls.map((c) => [c.cmd, c.args])).toEqual([
      ["broker_set_policy", { defaultPolicy: "read-only", jitAsk: true }],
      ["broker_set_enabled", { enabled: true }],
    ]);
    expect(brokerState.status?.running).toBe(true);

    // When brokerEnabled is not stored, syncBrokerOnUnlock does not start broker
    io.calls.length = 0;
    localStorage.removeItem("xaxa.brokerEnabled");
    brokerState.status = null;
    await syncBrokerOnUnlock();
    expect(io.calls.map((c) => c.cmd)).toEqual(["broker_set_policy"]);
  });

  it("concurrent setBrokerEnabled(false) or clearBrokerUiOnLock prevents stale in-flight syncBrokerOnUnlock from re-enabling", async () => {
    localStorage.setItem("xaxa.brokerEnabled", "1");
    localStorage.setItem("xaxa.brokerDefaultPolicy", "read-only");
    const policyGate = deferred<BrokerStatus>();

    io.handlers.broker_set_policy = () => policyGate.promise;
    io.handlers.broker_set_enabled = (a) => makeStatus({ enabled: Boolean(a.enabled), running: Boolean(a.enabled) });

    // Start unlock sync, then user immediately disables broker before unlock finishes
    const syncP = syncBrokerOnUnlock();
    const disableP = setBrokerEnabled(false);

    policyGate.resolve(makeStatus({ defaultPolicy: "read-only", running: false }));
    await Promise.all([syncP, disableP]);

    // Sync must NOT have called broker_set_enabled(true); only user's false call runs
    expect(io.calls.filter((c) => c.cmd === "broker_set_enabled").map((c) => c.args)).toEqual([{ enabled: false }]);
    expect(brokerState.status?.running).toBe(false);

    // Now test clearBrokerUiOnLock cancelling an in-flight syncBrokerOnUnlock
    io.calls.length = 0;
    localStorage.setItem("xaxa.brokerEnabled", "1");
    const policyGate2 = deferred<BrokerStatus>();
    io.handlers.broker_set_policy = () => policyGate2.promise;

    const syncP2 = syncBrokerOnUnlock();
    clearBrokerUiOnLock();
    policyGate2.resolve(makeStatus({ defaultPolicy: "read-only", running: false }));
    await syncP2;

    expect(io.calls.filter((c) => c.cmd === "broker_set_enabled")).toEqual([]);
    expect(brokerState.status?.running).toBe(false);
  });

  it("respondBrokerApproval clears matching prompt, skips refresh on allow-once, and refreshes on lease if no status event arrived", async () => {
    io.handlers.broker_approve = () => true;
    io.handlers.broker_status = () => makeStatus({ running: true, leases: [{ profileId: "p1", profileName: "web-1", expiresAt: 999, readOnly: false }] });

    brokerState.pendingPrompt = makePrompt("req-other");
    await respondBrokerApproval("req-1", "allow-once");
    expect(brokerState.pendingPrompt?.requestId).toBe("req-other");
    expect(io.calls.map((c) => c.cmd)).toEqual(["broker_approve"]);

    io.calls.length = 0;
    brokerState.pendingPrompt = makePrompt("req-2");
    await respondBrokerApproval("req-2", "allow-lease15m");
    expect(brokerState.pendingPrompt).toBeNull();
    expect(io.calls.map((c) => c.cmd)).toEqual(["broker_approve", "broker_status"]);
    expect(brokerState.status?.leases).toHaveLength(1);
  });

  it("killAllBrokerConnections, revokeBrokerLease, and clearBrokerUiOnLock update state cleanly", async () => {
    brokerState.pendingPrompt = makePrompt("req-k");
    brokerState.activityOpen = true;
    io.handlers.broker_kill_all = () => makeStatus({ running: true, activeConns: 0, leases: [], tunnels: [] });
    io.handlers.broker_revoke_lease = () => makeStatus({ running: true, leases: [] });

    await killAllBrokerConnections();
    expect(brokerState.pendingPrompt).toBeNull();
    expect(io.calls.at(-1)?.cmd).toBe("broker_kill_all");

    await revokeBrokerLease("p1");
    expect(io.calls.at(-1)).toEqual({ cmd: "broker_revoke_lease", args: { profileId: "p1" } });

    brokerState.status = makeStatus({
      running: true,
      activeConns: 2,
      leases: [{ profileId: "p1", profileName: "web", expiresAt: 123, readOnly: false }],
      tunnels: [{ id: "t1", profileId: "p1", profileName: "web", localHost: "127.0.0.1", localPort: 5432, remoteHost: "127.0.0.1", remotePort: 5432 }],
      recent: [makeActivity("a1")],
      pendingApprovals: 1,
    });
    brokerState.recent = [makeActivity("a1")];
    brokerState.pendingPrompt = makePrompt("req-lock");
    brokerState.activityOpen = true;

    clearBrokerUiOnLock();
    expect(brokerState.pendingPrompt).toBeNull();
    expect(brokerState.activityOpen).toBe(false);
    expect(brokerState.recent).toEqual([]);
    expect(brokerState.status).toMatchObject({
      running: false,
      activeConns: 0,
      leases: [],
      tunnels: [],
      recent: [],
      pendingApprovals: 0,
    });
  });
});

describe("broker.svelte.ts — separate recent array and Tauri listeners", () => {
  it("populates brokerState.recent from status, prepends/dedupes/caps at 60 without mutating status, and handles approval-resolved", async () => {
    const initialRecent = [makeActivity("init-1")];
    const initialStatus = makeStatus({ running: true, recent: initialRecent });
    io.handlers.broker_status = () => initialStatus;

    await refreshBrokerStatus();
    expect(brokerState.recent).toEqual(initialRecent);
    const statusRef = brokerState.status;

    const onTraffic = vi.fn();
    unsub = await attachBrokerListeners(onTraffic);

    // broker-approval-request sets pendingPrompt; asking is not user activity
    const prompt = makePrompt("req-42");
    await io.emit("broker-approval-request", prompt);
    expect(onTraffic).not.toHaveBeenCalled();
    expect(brokerState.pendingPrompt).toEqual(prompt);

    // Non-matching approval-resolved leaves prompt open
    await io.emit("broker-approval-resolved", { requestId: "req-other" });
    expect(brokerState.pendingPrompt?.requestId).toBe("req-42");

    // Matching approval-resolved dismisses prompt
    await io.emit("broker-approval-resolved", { requestId: "req-42" });
    expect(brokerState.pendingPrompt).toBeNull();

    // broker-activity updates brokerState.recent without cloning/replacing brokerState.status
    await io.emit("broker-activity", makeActivity("init-1", { summary: "updated" }));
    expect(onTraffic).toHaveBeenCalledTimes(1);
    expect(brokerState.status).toBe(statusRef);
    expect(brokerState.recent).toHaveLength(1);
    expect(brokerState.recent[0].summary).toBe("updated");

    // Cap at 60 items (newest first)
    for (let i = 0; i < 65; i++) {
      await io.emit("broker-activity", makeActivity(`ev-${i}`));
    }
    expect(brokerState.recent).toHaveLength(60);
    expect(brokerState.recent[0].id).toBe("ev-64");
    expect(brokerState.recent[59].id).toBe("ev-5");

    // broker-status-changed refreshes status
    io.calls.length = 0;
    await io.emit("broker-status-changed", null);
    await settle();
    expect(io.calls.map((c) => c.cmd)).toEqual(["broker_status"]);
  });

  it("guards stale refreshBrokerStatus across vault lock, restores pendingPrompt on approve error, serializes setBrokerPolicy, and honors handleApprovals: false", async () => {
    // 1. Stale refreshBrokerStatus resolving after clearBrokerUiOnLock must not resurrect running=true
    const statusGate = deferred<BrokerStatus>();
    io.handlers.broker_status = () => statusGate.promise;
    brokerState.status = makeStatus({ running: true });
    const pendingRefresh = refreshBrokerStatus();
    clearBrokerUiOnLock();
    statusGate.resolve(makeStatus({ running: true, activeConns: 3 }));
    await pendingRefresh;
    expect(brokerState.status?.running).toBe(false);
    expect(brokerState.status?.activeConns).toBe(0);

    // 2. setBrokerEnabled and setBrokerPolicy errors must not persist to localStorage
    io.handlers.broker_set_enabled = () => Promise.reject("locked");
    io.handlers.broker_set_policy = () => Promise.reject("policy-err");
    await expect(setBrokerEnabled(true)).rejects.toBe("locked");
    expect(localStorage.getItem("xaxa.brokerEnabled")).toBeNull();
    await expect(setBrokerPolicy("ask", true)).rejects.toBe("policy-err");
    expect(localStorage.getItem("xaxa.brokerDefaultPolicy")).toBeNull();
    expect(localStorage.getItem("xaxa.brokerJitAsk")).toBeNull();

    // 3. setBrokerPolicy calls serialize via brokerOpChain; a superseded call does not overwrite later state
    const p1Gate = deferred<BrokerStatus>();
    const p2Gate = deferred<BrokerStatus>();
    let policyCall = 0;
    io.handlers.broker_set_policy = () => (++policyCall === 1 ? p1Gate.promise : p2Gate.promise);
    const first = setBrokerPolicy("read-only", false);
    const second = setBrokerPolicy("ask", true);
    p1Gate.resolve(makeStatus({ defaultPolicy: "read-only", jitAsk: false }));
    p2Gate.resolve(makeStatus({ defaultPolicy: "ask", jitAsk: true }));
    await Promise.all([first, second]);
    expect(brokerState.status?.defaultPolicy).toBe("ask");
    expect(localStorage.getItem("xaxa.brokerDefaultPolicy")).toBe("ask");

    // 4. respondBrokerApproval restores pendingPrompt and rethrows on IPC rejection
    const prompt = makePrompt("req-fail");
    brokerState.pendingPrompt = prompt;
    io.handlers.broker_approve = () => Promise.reject("ipc-boom");
    await expect(respondBrokerApproval("req-fail", "allow-once")).rejects.toBe("ipc-boom");
    expect(brokerState.pendingPrompt).toEqual(prompt);

    // 5. attachBrokerListeners({ handleApprovals: false }) forwards traffic callback without opening approval prompts
    brokerState.pendingPrompt = null;
    const onTraffic = vi.fn();
    unsub = await attachBrokerListeners({ onActiveTraffic: onTraffic, handleApprovals: false });
    await io.emit("broker-approval-request", makePrompt("req-tab-win"));
    await io.emit("broker-activity", makeActivity("tab-win"));
    expect(onTraffic).toHaveBeenCalledTimes(1);
    expect(brokerState.pendingPrompt).toBeNull();
  });
});

describe("broker.svelte.ts — lock, lost prompts, kill and idle timer", () => {
  it("clearBrokerUiOnLock inside an effect runs it once", () => {
    brokerState.status = makeStatus({ running: true });
    let runs = 0;
    const stop = $effect.root(() => {
      $effect(() => {
        runs++;
        clearBrokerUiOnLock();
      });
    });
    flushSync();
    stop();
    expect(runs).toBe(1);
    expect(brokerState.status?.running).toBe(false);
  });

  it("shows the prompt a status carries, but never one already answered or in a tab window", async () => {
    io.handlers.broker_status = () => makeStatus({ running: true, pendingPrompt: makePrompt("req-missed") });
    unsub = await attachBrokerListeners({ handleApprovals: false });
    await refreshBrokerStatus();
    expect(brokerState.pendingPrompt).toBeNull();
    unsub();

    unsub = await attachBrokerListeners();
    await refreshBrokerStatus();
    expect(brokerState.pendingPrompt?.requestId).toBe("req-missed");
    io.handlers.broker_approve = () => true;
    await respondBrokerApproval("req-missed", "allow-once");
    await refreshBrokerStatus();
    expect(brokerState.pendingPrompt).toBeNull();
  });

  it("asks for the status again when it changed while an answer was under way", async () => {
    unsub = await attachBrokerListeners();
    const old = deferred<BrokerStatus>();
    let calls = 0;
    io.handlers.broker_status = () => (++calls === 1 ? old.promise : makeStatus({ pendingApprovals: 2 }));
    await io.emit("broker-status-changed", null);
    await io.emit("broker-status-changed", null);
    old.resolve(makeStatus({ pendingApprovals: 1 }));
    await settle();
    expect(brokerState.status?.pendingApprovals).toBe(2);
  });

  it("kill all also forgets the wish to run; a failed one keeps the prompt", async () => {
    localStorage.setItem("xaxa.brokerEnabled", "1");
    brokerState.pendingPrompt = makePrompt("req-kill");
    io.handlers.broker_kill_all = () => Promise.reject("ipc-boom");
    await expect(killAllBrokerConnections()).rejects.toBe("ipc-boom");
    expect(brokerState.pendingPrompt?.requestId).toBe("req-kill");

    io.handlers.broker_kill_all = () => makeStatus();
    await killAllBrokerConnections();
    expect(brokerState.pendingPrompt).toBeNull();
    expect(localStorage.getItem("xaxa.brokerEnabled")).toBeNull();
  });

  it("only successful calls other than list_targets postpone auto-lock", async () => {
    const onTraffic = vi.fn();
    unsub = await attachBrokerListeners(onTraffic);
    await io.emit("broker-activity", makeActivity("denied", { ok: false }));
    await io.emit("broker-activity", makeActivity("poll", { tool: "list_targets" }));
    expect(onTraffic).not.toHaveBeenCalled();
    await io.emit("broker-activity", makeActivity("done"));
    expect(onTraffic).toHaveBeenCalledOnce();
  });
});
