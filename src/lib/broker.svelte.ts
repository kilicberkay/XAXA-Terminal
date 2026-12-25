/**
 * Reactive state for the XAXA Zero-Secret Agent Connection Broker (MCP + CLI).
 * Persists user preference (`xaxa.brokerEnabled`, `xaxa.brokerDefaultPolicy`, `xaxa.brokerJitAsk`)
 * so the broker automatically resumes with the user's policy whenever the vault is unlocked,
 * and resets auto-lock idle timers on active agent traffic.
 */
import type { UnlistenFn } from "@tauri-apps/api/event";
import { untrack } from "svelte";
import {
  api,
  onBrokerActivity,
  onBrokerApproval,
  onBrokerApprovalResolved,
  onBrokerStatusChanged,
  type AiAccessPolicy,
  type ApprovalDecision,
  type BrokerActivityEntry,
  type BrokerApprovalPrompt,
  type BrokerStatus,
} from "./api";
import { notifyBrokerApproval } from "./notify";

const BROKER_ENABLED_KEY = "xaxa.brokerEnabled";
const BROKER_DEFAULT_POLICY_KEY = "xaxa.brokerDefaultPolicy";
const BROKER_JIT_KEY = "xaxa.brokerJitAsk";
const MAX_RECENT_ACTIVITY = 60;

function readWanted(): boolean {
  try {
    return localStorage.getItem(BROKER_ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeWanted(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(BROKER_ENABLED_KEY, "1");
    else localStorage.removeItem(BROKER_ENABLED_KEY);
  } catch {
    // ignore
  }
}

export function readStoredDefaultPolicy(): AiAccessPolicy {
  try {
    const v = localStorage.getItem(BROKER_DEFAULT_POLICY_KEY);
    if (v === "read-only" || v === "ask" || v === "off") return v;
  } catch {
    // ignore
  }
  return "off";
}

export function readStoredJitAsk(): boolean {
  try {
    return localStorage.getItem(BROKER_JIT_KEY) === "1";
  } catch {
    return false;
  }
}

function writeStoredPolicy(defaultPolicy: AiAccessPolicy, jitAsk: boolean): void {
  try {
    localStorage.setItem(BROKER_DEFAULT_POLICY_KEY, defaultPolicy);
    if (jitAsk) localStorage.setItem(BROKER_JIT_KEY, "1");
    else localStorage.removeItem(BROKER_JIT_KEY);
  } catch {
    // ignore
  }
}

class BrokerStore {
  status = $state.raw<BrokerStatus | null>(null);
  recent = $state.raw<BrokerActivityEntry[]>([]);
  pendingPrompt = $state.raw<BrokerApprovalPrompt | null>(null);
  activityOpen = $state(false);
}

export const brokerState = new BrokerStore();

let statusInFlight: Promise<BrokerStatus | null> | null = null;
let statusEventSeq = 0;
let brokerOpGen = 0;
let brokerOpChain: Promise<unknown> = Promise.resolve();
let activeListenerCount = 0;
let expectedSelfStatusEvents = 0;
let suppressStatusUntil = 0;
/** Only the main window asks; the others would show the same question again */
let showsApprovals = false;
/** Answered or withdrawn requests: a late status must not bring them back */
const closedPrompts = new Set<string>();

function showPrompt(prompt: BrokerApprovalPrompt): void {
  brokerState.pendingPrompt = prompt;
  notifyBrokerApproval(prompt.profileName);
}

function markSelfStatusMutation(): void {
  if (activeListenerCount > 0) {
    expectedSelfStatusEvents++;
    suppressStatusUntil = Date.now() + 250;
  }
}

function applyStatus(st: BrokerStatus): void {
  brokerState.status = st;
  brokerState.recent = st.recent;
  const waiting = st.pendingPrompt;
  if (showsApprovals && waiting && !brokerState.pendingPrompt && !closedPrompts.has(waiting.requestId)) showPrompt(waiting);
}

export function effectiveBrokerDefault(): AiAccessPolicy {
  return brokerState.status?.defaultPolicy ?? readStoredDefaultPolicy();
}

export function effectiveProfilePolicy(profileAccess: AiAccessPolicy | null | undefined): AiAccessPolicy {
  return profileAccess ?? effectiveBrokerDefault();
}

export function refreshBrokerStatus(): Promise<BrokerStatus | null> {
  if (statusInFlight) return statusInFlight;
  const g = brokerOpGen;
  const req = api
    .brokerStatus()
    .then((st) => {
      if (g === brokerOpGen) applyStatus(st);
      return st;
    })
    .catch(() => null)
    .finally(() => {
      if (statusInFlight === req) statusInFlight = null;
    });
  statusInFlight = req;
  return req;
}

/** Called after vault unlock (main window): restores policy and auto-resumes broker if enabled. */
export function syncBrokerOnUnlock(): Promise<void> {
  const g = ++brokerOpGen;
  const task = brokerOpChain
    .catch(() => {})
    .then(async () => {
      if (g !== brokerOpGen) return;
      const defaultPolicy = readStoredDefaultPolicy();
      const jitAsk = readStoredJitAsk();
      try {
        markSelfStatusMutation();
        const st = await api.brokerSetPolicy(defaultPolicy, jitAsk);
        if (g !== brokerOpGen) return;
        applyStatus(st);
      } catch {
        // ignore if locked
      }
      if (g !== brokerOpGen) return;
      const st = brokerState.status ?? (await refreshBrokerStatus());
      if (g !== brokerOpGen) return;
      if (readWanted() && st && !st.running) {
        try {
          markSelfStatusMutation();
          const next = await api.brokerSetEnabled(true);
          if (g === brokerOpGen) applyStatus(next);
        } catch {
          // ignore if vault locked again concurrently
        }
      }
    });
  brokerOpChain = task;
  return task;
}

export function setBrokerEnabled(enabled: boolean): Promise<BrokerStatus> {
  const g = ++brokerOpGen;
  const task = brokerOpChain
    .catch(() => {})
    .then(async () => {
      markSelfStatusMutation();
      const st = await api.brokerSetEnabled(enabled);
      writeWanted(enabled);
      if (g === brokerOpGen) applyStatus(st);
      return st;
    });
  brokerOpChain = task;
  return task;
}

export function setBrokerPolicy(defaultPolicy: AiAccessPolicy, jitAsk: boolean): Promise<BrokerStatus> {
  const g = ++brokerOpGen;
  const task = brokerOpChain
    .catch(() => {})
    .then(async () => {
      markSelfStatusMutation();
      const st = await api.brokerSetPolicy(defaultPolicy, jitAsk);
      if (g === brokerOpGen) {
        applyStatus(st);
        writeStoredPolicy(defaultPolicy, jitAsk);
      }
      return st;
    });
  brokerOpChain = task;
  return task;
}

export async function respondBrokerApproval(requestId: string, decision: ApprovalDecision): Promise<void> {
  const prev = brokerState.pendingPrompt?.requestId === requestId ? brokerState.pendingPrompt : null;
  const genBefore = brokerOpGen;
  if (prev) {
    closedPrompts.add(requestId);
    brokerState.pendingPrompt = null;
  }
  const seqBefore = statusEventSeq;
  try {
    await api.brokerApprove(requestId, decision);
  } catch (err) {
    closedPrompts.delete(requestId);
    if (prev && brokerOpGen === genBefore && brokerState.pendingPrompt === null) {
      brokerState.pendingPrompt = prev;
    }
    throw err;
  }
  // Backend emits `broker-status-changed` on policy/lease mutations; only refresh if no event arrived for a lease grant.
  if ((decision === "allow-lease15m" || decision === "allow-lease30m") && statusEventSeq === seqBefore) {
    await refreshBrokerStatus();
  }
}

export async function killAllBrokerConnections(): Promise<void> {
  // An unlock that is still starting the bridge must not go on after this
  brokerOpGen++;
  const prompt = brokerState.pendingPrompt;
  markSelfStatusMutation();
  const st = await api.brokerKillAll();
  writeWanted(false);
  if (prompt) {
    closedPrompts.add(prompt.requestId);
    if (brokerState.pendingPrompt?.requestId === prompt.requestId) brokerState.pendingPrompt = null;
  }
  applyStatus(st);
}

export async function revokeBrokerLease(profileId: string): Promise<void> {
  const st = await api.brokerRevokeLease(profileId);
  applyStatus(st);
}

export function clearBrokerUiOnLock(): void {
  brokerOpGen++;
  expectedSelfStatusEvents = 0;
  suppressStatusUntil = 0;
  brokerState.pendingPrompt = null;
  brokerState.activityOpen = false;
  brokerState.recent = [];
  // Called from an effect: reading the status it writes would run that effect again without end
  const status = untrack(() => brokerState.status);
  if (status) {
    brokerState.status = {
      ...status,
      running: false,
      activeConns: 0,
      leases: [],
      tunnels: [],
      recent: [],
      pendingApprovals: 0,
      pendingPrompt: null,
    };
  }
}

export interface AttachBrokerListenersOptions {
  onActiveTraffic?: () => void;
  handleApprovals?: boolean;
}

export async function attachBrokerListeners(
  onActiveTrafficOrOpts?: (() => void) | AttachBrokerListenersOptions,
  maybeOpts?: AttachBrokerListenersOptions,
): Promise<UnlistenFn> {
  const opts: AttachBrokerListenersOptions =
    typeof onActiveTrafficOrOpts === "function"
      ? { ...maybeOpts, onActiveTraffic: onActiveTrafficOrOpts }
      : { ...onActiveTrafficOrOpts, ...maybeOpts };
  const onActiveTraffic = opts.onActiveTraffic;
  const handleApprovals = opts.handleApprovals ?? true;

  const jobs: Array<Promise<UnlistenFn>> = [];
  if (handleApprovals) {
    jobs.push(
      onBrokerApproval(showPrompt),
      onBrokerApprovalResolved(({ requestId }) => {
        closedPrompts.add(requestId);
        if (brokerState.pendingPrompt?.requestId === requestId) {
          brokerState.pendingPrompt = null;
        }
      }),
    );
  }
  jobs.push(
    onBrokerActivity((entry) => {
      // Denied calls and polling must not keep the vault open
      if (entry.ok && entry.tool !== "list_targets") onActiveTraffic?.();
      brokerState.recent = [entry, ...brokerState.recent.filter((e) => e.id !== entry.id)].slice(
        0,
        MAX_RECENT_ACTIVITY,
      );
    }),
    onBrokerStatusChanged(() => {
      statusEventSeq++;
      if (expectedSelfStatusEvents > 0 && Date.now() < suppressStatusUntil) {
        expectedSelfStatusEvents--;
        return;
      }
      expectedSelfStatusEvents = 0;
      // The answer under way may be older than this change
      if (statusInFlight) void statusInFlight.then(refreshBrokerStatus);
      else void refreshBrokerStatus();
    }),
  );

  const unsubs = await Promise.all(jobs);
  let active = true;
  activeListenerCount++;
  if (handleApprovals) showsApprovals = true;
  return () => {
    if (!active) return;
    active = false;
    activeListenerCount = Math.max(0, activeListenerCount - 1);
    if (handleApprovals) showsApprovals = false;
    for (const fn of unsubs) fn();
  };
}
