// Deterministic seeded stateful model-based chaos tests for transfers, tabs, and multi-window orchestration.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { Profile, ProfileColor } from "./api";
import type { MovedTab, Tab, TabKind } from "./app.svelte";
import type { Transfer, TransferDirection } from "./transfers.svelte";
import { classify, failedItems } from "./transferErrors";
import { deferred, disposeApp, ipc, loadApp, settle, type AppCtx, type Args } from "./test-utils";

const notification = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: () => Promise.resolve(true),
  requestPermission: () => Promise.resolve("granted"),
  sendNotification: notification.send,
}));

const sentEvents = vi.hoisted(
  () => [] as { target: string; event: string; payload: Record<string, unknown> }[],
);
vi.mock("@tauri-apps/api/event", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/event")>()),
  emitTo: async (target: string, event: string, payload: Record<string, unknown>) => {
    sentEvents.push({ target, event, payload });
  },
}));

/** Deterministic Mulberry32 PRNG */
function createRng(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (max: number): number => Math.floor(next() * max),
    range: (min: number, max: number): number => min + Math.floor(next() * (max - min + 1)),
    bool: (prob = 0.5): boolean => next() < prob,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)],
  };
}

function fmtCtx(seed: number, step: number, trace: readonly string[]): string {
  return `[seed=0x${seed.toString(16)} step=${step} recent=${trace.slice(-12).join(" -> ")}]`;
}

/** Fast per-step invariant assertion: throws immediately with exact seed/step/trace on violation */
function invariant(cond: boolean, message: string): asserts cond {
  if (!cond) expect.fail(message);
}

function invariantEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) expect.fail(`${label}: expected ${String(expected)}, got ${String(actual)}`);
}

// ============================================================================
// 1. Transfer Queue Stateful Chaos (transfers.svelte.ts)
// ============================================================================

const TRANSFER_SEEDS = [
  ["0x1001", 0x1001],
  ["0x2002", 0x2002],
  ["0x3003", 0x3003],
  ["0x4004", 0x4004],
  ["0x5005", 0x5005],
  ["0x6006", 0x6006],
  ["0x7007", 0x7007],
  ["0x8008", 0x8008],
] as const;

const BATCH_STRESS_SEEDS = [
  ["0x9009", 0x9009],
  ["0xa00a", 0xa00a],
  ["0xb00b", 0xb00b],
  ["0xc00c", 0xc00c],
] as const;

const TRANSFER_STEPS = 200;

const PERMANENT_ERRORS = [
  "err.fs.denied",
  "err.fs.notFound",
  "err.sftp.readOnly",
  'err.ftp.denied|{"code":550,"reply":"denied"}',
  'err.ftp.cannotResume|{"code":554,"reply":"REST unsupported"}',
] as const;

const TRANSIENT_ERRORS = [
  'err.ftp.busy|{"code":421,"reply":"Too many users"}',
  'err.ftp.connectionLost|{"error":"reset"}',
  "err.sftp.timeout",
  'err.fs.locked|{"error":"in use"}',
  'err.sftp.noSpace|{"code":4,"reply":"no space"}',
] as const;

const PARTIAL_ERROR =
  'err.sftp.skipped|{"count":2,"names":"a.txt, b.txt","items":"[{\\"rel\\":\\"sub/a.txt\\",\\"error\\":\\"err.fs.denied\\"},{\\"rel\\":\\"b.txt\\",\\"error\\":\\"err.sftp.timeout\\"}]"}';

const destKeyOf = (t: Transfer): string =>
  t.direction === "download"
    ? `local:${t.to}`
    : `${t.direction === "remote" ? t.dstConnId : t.connId}:${t.to}`;

const usesConn = (t: Transfer, connId: string): boolean => t.connId === connId || t.dstConnId === connId;
const connsOf = (t: Transfer): string[] =>
  t.dstConnId && t.dstConnId !== t.connId ? [t.connId, t.dstConnId] : [t.connId];
const isActiveJob = (t: Transfer): boolean =>
  t.status === "running" || t.status === "queued" || t.retryAt !== null;

describe("Transfer Queue Stateful Chaos (transfers.svelte.ts)", () => {
  afterEach(() => {
    clearMocks();
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function runTransferChaos(seed: number, steps: number, batchStress = false) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    vi.resetModules();
    localStorage.clear();
    notification.send.mockReset();

    const rng = createRng(seed);
    const io = ipc();
    const jobs = new Map<string, ReturnType<typeof deferred<void>>>();
    const pendingRebinds: Array<{ oldC: string; newC: string; d: ReturnType<typeof deferred<void>> }> = [];

    const startJob = (a: Args) => {
      const id = a.transferId as string;
      const d = deferred<void>();
      jobs.set(id, d);
      return d.promise;
    };

    io.handlers.sftp_upload = startJob;
    io.handlers.sftp_download = startJob;
    io.handlers.sftp_remote_copy = startJob;
    io.handlers.ftp_upload = startJob;
    io.handlers.ftp_download = startJob;
    io.handlers.s3_upload = startJob;
    io.handlers.s3_download = startJob;
    io.handlers.webdav_upload = startJob;
    io.handlers.webdav_download = startJob;
    io.handlers.transfer_cancel = () => undefined;
    io.handlers.transfer_pause = () => undefined;
    io.handlers.transfer_discard = () => undefined;
    io.handlers.ftp_transfer_cancel = () => undefined;
    io.handlers.ftp_transfer_pause = () => undefined;
    io.handlers.transfer_rebind_conn = (a: Args) => {
      // Randomly defer backend rebind to exercise in-flight rebind + disconnect/drop races
      if (rng.bool(0.35)) {
        const d = deferred<void>();
        pendingRebinds.push({ oldC: String(a.oldConnId), newC: String(a.newConnId), d });
        return d.promise;
      }
      return undefined;
    };
    io.handlers.transfer_set_limits = () => undefined;

    const m = await import("./transfers.svelte");
    const { settings } = await import("./settings.svelte");
    await (await import("./i18n.svelte")).ready;

    settings.transferParallel = rng.range(1, 3);
    const conns: string[] = ["c1", "c2", "c3", "c4"];
    const deadConns = new Set<string>();
    let connSeq = 4;
    let fileSeq = 0;
    let isHeld = false;
    const trace: string[] = [];

    // Shadow batch model: tracks completed jobs belonging to the CURRENT (non-idle) batch per scope
    // (undefined = global, string = connId). Once a scope becomes idle, completed jobs from before
    // that idle point MUST NEVER leak back into transferSummary().pct.
    const modelBatchDone = new Map<string | undefined, Set<string>>();
    const ensureBatch = (scope: string | undefined): Set<string> => {
      let s = modelBatchDone.get(scope);
      if (!s) {
        s = new Set();
        modelBatchDone.set(scope, s);
      }
      return s;
    };
    const clearIdleBatches = () => {
      for (const scope of [undefined, ...conns]) {
        const busy = m.transfers.some((t) => (scope === undefined || usesConn(t, scope)) && isActiveJob(t));
        if (!busy) modelBatchDone.set(scope, new Set());
      }
    };

    const knownDoneIds = new Set<string>();
    const syncCompletedToBatch = () => {
      for (const t of m.transfers) {
        if (t.status === "done" && !knownDoneIds.has(t.id)) {
          knownDoneIds.add(t.id);
          // Only jobs completed via run() (not retryFailedItems marking parent done) enter batchDone
          if (t.retried === undefined) {
            ensureBatch(undefined).add(t.id);
            for (const c of connsOf(t)) ensureBatch(c).add(t.id);
          }
        }
      }
      const liveIds = new Set(m.transfers.map((t) => t.id));
      for (const id of [...knownDoneIds]) {
        if (!liveIds.has(id)) knownDoneIds.delete(id);
      }
      for (const set of modelBatchDone.values()) {
        for (const id of [...set]) {
          if (!liveIds.has(id)) set.delete(id);
        }
      }
    };

    const VALID_STATUSES = new Set(["queued", "running", "paused", "done", "error", "cancelled"]);
    const assertInvariants = (step: number) => {
      syncCompletedToBatch();

      // 1. Unique transfer IDs
      const idSet = new Set<string>();
      for (const t of m.transfers) {
        if (idSet.has(t.id)) expect.fail(`duplicate transfer ID ${t.id} ${fmtCtx(seed, step, trace)}`);
        idSet.add(t.id);
      }

      // 2. Per-transfer structural invariants
      const runningDestKeys = new Set<string>();
      for (const t of m.transfers) {
        invariant(VALID_STATUSES.has(t.status), `invalid status ${t.status} ${fmtCtx(seed, step, trace)}`);
        invariant(t.done >= 0, `negative done ${t.done} on ${t.id} ${fmtCtx(seed, step, trace)}`);
        invariant(t.total >= 0, `negative total ${t.total} on ${t.id} ${fmtCtx(seed, step, trace)}`);
        if (t.total > 0) {
          invariant(t.done <= t.total, `done > total (${t.done} > ${t.total}) on ${t.id} ${fmtCtx(seed, step, trace)}`);
        }
        invariant(Number.isFinite(t.rate) && t.rate >= 0, `invalid rate ${t.rate} on ${t.id} ${fmtCtx(seed, step, trace)}`);
        if (t.status !== "running") {
          invariantEqual(t.rate, 0, `non-running transfer has non-zero rate ${fmtCtx(seed, step, trace)}`);
        }
        if (t.status !== "error") {
          invariantEqual(t.retryAt, null, `non-error transfer has retryAt ${fmtCtx(seed, step, trace)}`);
        }
        if (m.isAutoPaused(t.id)) {
          invariantEqual(t.status, "paused", `isAutoPaused true for non-paused transfer ${fmtCtx(seed, step, trace)}`);
        }
        if (t.status === "running") {
          const dk = destKeyOf(t);
          invariant(!runningDestKeys.has(dk), `two running transfers write same destKey ${dk} ${fmtCtx(seed, step, trace)}`);
          runningDestKeys.add(dk);
        }
      }

      // 3. Transfer log cap
      invariant(m.transferLog.length <= 100, `transferLog exceeded 100 entries (${m.transferLog.length}) ${fmtCtx(seed, step, trace)}`);

      // 4. Summary invariants (global + every known connection)
      const scopes: Array<string | undefined> = [undefined, ...conns];
      for (const scope of scopes) {
        const s = m.transferSummary(scope);
        const scoped = scope === undefined ? m.transfers : m.transfers.filter((t) => usesConn(t, scope));

        let expActive = 0;
        let expQueued = 0;
        let expPaused = 0;
        let expDone = 0;
        let expFailed = 0;
        let expPartial = 0;
        for (const t of scoped) {
          if (t.status === "running") expActive++;
          else if (t.status === "queued") expQueued++;
          else if (t.status === "paused") expPaused++;
          else if (t.status === "done") expDone++;
          else if (t.status === "error") {
            if (t.retryAt !== null) expQueued++;
            else if (classify(t.error ?? "").kind === "partial") expPartial++;
            else expFailed++;
          }
        }

        if (
          s.active !== expActive ||
          s.queued !== expQueued ||
          s.paused !== expPaused ||
          s.done !== expDone ||
          s.failed !== expFailed ||
          s.partial !== expPartial
        ) {
          const ctx = fmtCtx(seed, step, trace);
          expect.fail(
            `summary(${scope}) counts mismatch got=${JSON.stringify(s)} exp={active:${expActive},queued:${expQueued},paused:${expPaused},done:${expDone},failed:${expFailed},partial:${expPartial}} ${ctx}`,
          );
        }

        invariant(Number.isFinite(s.pct) && s.pct >= 0 && s.pct <= 100, `summary(${scope}).pct out of range (${s.pct}) ${fmtCtx(seed, step, trace)}`);
        invariant(Number.isFinite(s.rate) && s.rate >= 0, `summary(${scope}).rate invalid (${s.rate}) ${fmtCtx(seed, step, trace)}`);
        invariant(s.eta === null || (Number.isFinite(s.eta) && s.eta >= 0), `summary(${scope}).eta invalid (${s.eta}) ${fmtCtx(seed, step, trace)}`);

        const busy = expActive > 0 || expQueued > 0;
        if (!busy) {
          invariantEqual(s.active, 0, `idle summary(${scope}).active ${fmtCtx(seed, step, trace)}`);
          invariantEqual(s.queued, 0, `idle summary(${scope}).queued ${fmtCtx(seed, step, trace)}`);
          invariantEqual(s.pct, 0, `idle summary(${scope}).pct ${fmtCtx(seed, step, trace)}`);
          invariantEqual(s.rate, 0, `idle summary(${scope}).rate ${fmtCtx(seed, step, trace)}`);
          invariantEqual(s.eta, null, `idle summary(${scope}).eta ${fmtCtx(seed, step, trace)}`);
        } else {
          const batchSet = modelBatchDone.get(scope);
          let expDoneBytes = 0;
          let expTotalBytes = 0;
          for (const t of scoped) {
            const active = isActiveJob(t);
            if (t.total > 0 && (active || (t.status === "done" && batchSet?.has(t.id)))) {
              expDoneBytes += t.done;
              expTotalBytes += t.total;
            }
          }
          const expPct = expTotalBytes > 0 ? Math.min(100, (expDoneBytes / expTotalBytes) * 100) : 0;
          invariant(
            Math.abs(s.pct - expPct) < 1e-9,
            `summary(${scope}).pct mismatch got=${s.pct} exp=${expPct} (stale batch leak?) ${fmtCtx(seed, step, trace)}`,
          );
        }
      }

      clearIdleBatches();
    };

    const pickLiveConn = (): string => {
      const alive = conns.filter((c) => !deadConns.has(c));
      if (alive.length === 0) {
        const fresh = `c${++connSeq}`;
        conns.push(fresh);
        return fresh;
      }
      return rng.pick(alive);
    };

    for (let step = 0; step < steps; step++) {
      const running = m.transfers.filter((t) => t.status === "running");
      const queued = m.transfers.filter((t) => t.status === "queued");
      const paused = m.transfers.filter((t) => t.status === "paused");
      const errored = m.transfers.filter((t) => t.status === "error");
      const cancelled = m.transfers.filter((t) => t.status === "cancelled");

      // Occasionally flush a deferred backend rebind
      if (pendingRebinds.length > 0 && rng.bool(0.3)) {
        const { oldC, newC, d } = pendingRebinds.shift()!;
        trace.push(`rebindDone(${oldC}->${newC})`);
        d.resolve();
        await settle(8);
        assertInvariants(step);
      }

      const roll = rng.int(100);

      if (roll < (batchStress ? 22 : 24)) {
        const connId = pickLiveConn();
        const dirRoll = rng.int(3);
        const direction: TransferDirection = dirRoll === 0 ? "upload" : dirRoll === 1 ? "download" : "remote";
        const protocol =
          direction === "remote" ? "sftp" : rng.pick(["sftp", "sftp", "ftp", "s3", "webdav"] as const);
        const dstConnId = direction === "remote" ? pickLiveConn() : undefined;
        const fileName = rng.bool(0.2) ? `shared-${rng.int(3)}.bin` : `f${++fileSeq}.bin`;
        const total = rng.bool(0.8) ? rng.range(100, 10_000) : 0;
        const heldFlag = rng.bool(0.12);
        trace.push(
          `enqueue(${direction},${protocol},${connId}${dstConnId ? `->${dstConnId}` : ""},tot=${total},held=${heldFlag})`,
        );
        m.enqueue(
          {
            connId,
            dstConnId,
            direction,
            protocol,
            from: direction === "upload" ? `/local/${fileName}` : `/remote/${fileName}`,
            to: direction === "download" ? `/local/${fileName}` : `/remote/${fileName}`,
            name: fileName,
            total,
          },
          undefined,
          heldFlag,
        );
        await settle(8);
      } else if (roll < (batchStress ? 40 : 38) && m.transfers.length > 0) {
        const target = running.length > 0 && rng.bool(0.85) ? rng.pick(running) : rng.pick(m.transfers);
        vi.advanceTimersByTime(rng.range(50, 1_500));
        const newTotal = target.total > 0 ? target.total : rng.range(200, 5_000);
        const newDone = rng.bool(0.15)
          ? 0
          : Math.min(newTotal, target.done + rng.range(0, Math.max(1, Math.floor(newTotal / 2))));
        trace.push(`progress(${target.name},${newDone}/${newTotal})`);
        await io.emit("transfer-progress", {
          transferId: target.id,
          done: newDone,
          total: newTotal,
          current: target.from,
        });
        await settle(6);
      } else if (roll < (batchStress ? 62 : 52) && running.length > 0) {
        const target = rng.pick(running);
        const job = jobs.get(target.id);
        if (job) {
          jobs.delete(target.id);
          trace.push(`complete(${target.name})`);
          job.resolve();
          await settle(8);
        }
      } else if (roll < 64 && running.length > 0) {
        const target = rng.pick(running);
        const job = jobs.get(target.id);
        if (job) {
          jobs.delete(target.id);
          const errRoll = rng.int(10);
          const err =
            errRoll < 4
              ? rng.pick(TRANSIENT_ERRORS)
              : errRoll < 8
                ? rng.pick(PERMANENT_ERRORS)
                : errRoll === 8
                  ? PARTIAL_ERROR
                  : "err.transfer.paused";
          trace.push(`fail(${target.name},${err.slice(0, 18)})`);
          job.reject(err);
          await settle(8);
        }
      } else if (roll < 71 && m.transfers.length > 0) {
        if (rng.bool(0.2)) {
          const c = pickLiveConn();
          trace.push(`pauseAll(${c})`);
          m.pauseAll(c);
          for (const t of m.transfers.filter((x) => usesConn(x, c) && x.status === "running" && m.canPauseTransfer(x))) {
            const job = jobs.get(t.id);
            if (job && rng.bool(0.75)) {
              jobs.delete(t.id);
              job.reject("err.transfer.paused");
            }
          }
        } else {
          const pool = [...running, ...queued, ...errored];
          const target = pool.length > 0 ? rng.pick(pool) : rng.pick(m.transfers);
          const wasNonPausable = !m.canPauseTransfer(target);
          const prevStatus = target.status;
          trace.push(`pause(${target.name},${prevStatus})`);
          await m.pauseTransfer(target.id);
          if (wasNonPausable && prevStatus !== "paused") {
            expect(target.status, `non-pausable protocol paused ${fmtCtx(seed, step, trace)}`).toBe(prevStatus);
          } else if (prevStatus === "running") {
            const job = jobs.get(target.id);
            if (job && rng.bool(0.7)) {
              jobs.delete(target.id);
              job.reject("err.transfer.paused");
            }
          }
        }
        await settle(8);
      } else if (roll < 78 && (paused.length > 0 || errored.length > 0 || cancelled.length > 0)) {
        const partials = errored.filter((t) => failedItems(t.error).length > 0);
        const sub = rng.int(5);
        if (sub === 0 && partials.length > 0) {
          const target = rng.pick(partials);
          const items = failedItems(target.error);
          const pickOne = rng.bool() ? [items[0].rel] : undefined;
          trace.push(`retryItems(${target.name},${pickOne ? "one" : "all"})`);
          m.retryFailedItems(target.id, pickOne);
        } else if (sub === 1 && (paused.length > 0 || errored.length > 0)) {
          const target = rng.pick([...paused, ...errored]);
          trace.push(`resume(${target.name})`);
          m.resumeTransfer(target.id);
        } else if (sub === 2 && (paused.length > 0 || errored.length > 0 || cancelled.length > 0)) {
          const target = rng.pick([...paused, ...errored, ...cancelled]);
          trace.push(`restart(${target.name})`);
          m.restartTransfer(target.id);
        } else if (sub === 3) {
          const c = pickLiveConn();
          trace.push(`retryFailed(${c})`);
          m.retryFailed(c);
        } else {
          const c = pickLiveConn();
          trace.push(`resumeAll(${c})`);
          m.resumeAll(c);
        }
        await settle(8);
      } else if (roll < 84 && m.transfers.length > 0) {
        const target = rng.pick(m.transfers);
        const wasRunning = target.status === "running";
        trace.push(`cancel(${target.name},${target.status})`);
        await m.cancelTransfer(target.id);
        if (wasRunning) {
          const job = jobs.get(target.id);
          if (job && rng.bool(0.8)) {
            jobs.delete(target.id);
            job.reject(rng.bool(0.25) ? "err.transfer.paused" : "err.sftp.cancelled");
          }
        }
        await settle(8);
      } else if (roll < 88) {
        const c = pickLiveConn();
        deadConns.add(c);
        trace.push(`pauseConn(${c})`);
        m.pauseConnTransfers(c);
        for (const t of m.transfers.filter((x) => usesConn(x, c) && x.status === "running")) {
          const job = jobs.get(t.id);
          if (job && rng.bool(0.75)) {
            jobs.delete(t.id);
            job.reject(m.canPauseTransfer(t) ? "err.transfer.paused" : "err.sftp.cancelled");
          }
        }
        await settle(8);
      } else if (roll < 92) {
        const oldC = deadConns.size > 0 ? rng.pick([...deadConns]) : rng.pick(conns);
        const newC = `c${++connSeq}`;
        const prevSrcIds = new Set(m.transfers.filter((t) => t.connId === oldC).map((t) => t.id));
        const prevDstIds = new Set(m.transfers.filter((t) => t.dstConnId === oldC).map((t) => t.id));
        const prevLogSrcCount = m.transferLog.filter((e) => e.connId === oldC).length;
        const prevLogDstCount = m.transferLog.filter((e) => e.dstConnId === oldC).length;

        trace.push(`rebind(${oldC}->${newC})`);
        const oldBatch = modelBatchDone.get(oldC);
        if (oldBatch) modelBatchDone.set(newC, oldBatch);
        modelBatchDone.delete(oldC);
        deadConns.delete(oldC);
        const idx = conns.indexOf(oldC);
        if (idx >= 0) conns.splice(idx, 1, newC);
        else conns.push(newC);

        m.rebindConnTransfers(oldC, newC);

        const ctx = fmtCtx(seed, step, trace);
        expect(m.transfers.some((t) => usesConn(t, oldC)), `transfer still references ${oldC} after rebind ${ctx}`).toBe(
          false,
        );
        expect(
          m.transferLog.some((e) => e.connId === oldC || e.dstConnId === oldC),
          `transferLog still references ${oldC} after rebind ${ctx}`,
        ).toBe(false);
        for (const id of prevSrcIds) {
          expect(m.transfers.find((t) => t.id === id)?.connId, `connId not migrated ${ctx}`).toBe(newC);
        }
        for (const id of prevDstIds) {
          expect(m.transfers.find((t) => t.id === id)?.dstConnId, `dstConnId not migrated ${ctx}`).toBe(newC);
        }
        expect(
          m.transferLog.filter((e) => e.connId === newC).length,
          `transferLog connId migration count ${ctx}`,
        ).toBeGreaterThanOrEqual(prevLogSrcCount);
        expect(
          m.transferLog.filter((e) => e.dstConnId === newC).length,
          `transferLog dstConnId migration count ${ctx}`,
        ).toBeGreaterThanOrEqual(prevLogDstCount);

        await settle(10);
      } else if (roll < 95) {
        const c = rng.pick(conns);
        const runningOnC = m.transfers.filter((t) => usesConn(t, c) && t.status === "running").map((t) => t.id);
        trace.push(`dropConn(${c})`);
        await m.dropConnTransfers(c);
        deadConns.delete(c);
        modelBatchDone.delete(c);

        const ctx = fmtCtx(seed, step, trace);
        expect(m.transfers.some((t) => usesConn(t, c)), `dropConnTransfers(${c}) left transfers ${ctx}`).toBe(false);
        expect(m.transferSummary(c), `dropConnTransfers(${c}) summary not empty ${ctx}`).toEqual({
          active: 0,
          queued: 0,
          paused: 0,
          failed: 0,
          partial: 0,
          done: 0,
          pct: 0,
          rate: 0,
          eta: null,
        });

        for (const id of runningOnC) {
          const job = jobs.get(id);
          if (job) {
            jobs.delete(id);
            job.reject("closed");
          }
        }
        await settle(8);
        expect(m.transfers.some((t) => usesConn(t, c)), `dropped conn ${c} reappeared after settle ${ctx}`).toBe(false);
      } else if (roll < 97) {
        const c = rng.pick(conns);
        const sub = rng.int(4);
        if (sub === 0) {
          trace.push(`clearFinished(${c})`);
          const activeBefore = m.transfers
            .filter((t) => usesConn(t, c) && (t.status === "running" || t.status === "queued" || t.status === "paused"))
            .map((t) => t.id);
          m.clearFinished(c);
          const ctx = fmtCtx(seed, step, trace);
          expect(
            m.transfers.some(
              (t) => usesConn(t, c) && (t.status === "done" || t.status === "error" || t.status === "cancelled"),
            ),
            `clearFinished(${c}) left ended transfers ${ctx}`,
          ).toBe(false);
          for (const id of activeBefore) {
            expect(m.transfers.some((t) => t.id === id), `clearFinished(${c}) removed active/paused ${ctx}`).toBe(true);
          }
        } else if (sub === 1) {
          const which = rng.pick(["done", "failed", "finished"] as const);
          trace.push(`clearTransfers(${c},${which})`);
          m.clearTransfers(c, which);
        } else if (sub === 2 && queued.length > 0) {
          const q = rng.pick(queued);
          const delta = rng.bool() ? 1 : -1;
          trace.push(`move(${q.name},${delta})`);
          m.moveTransfer(q.id, delta);
        } else if (m.transfers.length > 0) {
          const pickIds = [rng.pick(m.transfers).id];
          trace.push(`remove(${pickIds.length})`);
          m.removeTransfers(pickIds);
        }
        await settle(6);
      } else {
        const sub = rng.int(3);
        if (sub === 0) {
          const ms = rng.pick([500, 2_000, 8_000, 30_000]);
          trace.push(`tick(${ms})`);
          vi.advanceTimersByTime(ms);
          await settle(10);
        } else if (sub === 1) {
          isHeld = !isHeld;
          trace.push(`hold(${isHeld})`);
          m.holdTransfers(isHeld);
          await settle(8);
        } else {
          const nextP = rng.range(1, 4);
          trace.push(`parallel(${nextP})`);
          settings.transferParallel = nextP;
          await settle(8);
        }
      }

      assertInvariants(step);
    }

    // Drain any deferred rebinds and running jobs cleanly, then verify idle invariants
    while (pendingRebinds.length > 0) {
      pendingRebinds.shift()!.d.resolve();
      await settle(8);
    }
    if (isHeld) m.holdTransfers(false);
    for (const c of [...deadConns]) {
      await m.dropConnTransfers(c);
      deadConns.delete(c);
    }
    for (let guard = 0; guard < 100; guard++) {
      const stillRunning = m.transfers.filter((t) => t.status === "running");
      if (stillRunning.length === 0) break;
      for (const t of stillRunning) {
        const job = jobs.get(t.id);
        if (job) {
          jobs.delete(t.id);
          job.resolve();
        }
      }
      await settle(8);
    }
    for (const t of [...m.transfers]) {
      if (isActiveJob(t)) await m.cancelTransfer(t.id);
    }
    await settle(10);
    assertInvariants(steps);
    const finalSummary = m.transferSummary();
    expect(finalSummary.active).toBe(0);
    expect(finalSummary.queued).toBe(0);
    expect(finalSummary.pct).toBe(0);
    expect(finalSummary.rate).toBe(0);
    expect(finalSummary.eta).toBeNull();
  }

  it.each(TRANSFER_SEEDS)(
    "preserves all transfer queue invariants across 200 randomized steps (seed %s)",
    async (_label, seed) => {
      await runTransferChaos(seed, TRANSFER_STEPS, false);
    },
  );

  it.each(BATCH_STRESS_SEEDS)(
    "preserves idle-batch progress isolation under completion/rebind/drop churn (seed %s)",
    async (_label, seed) => {
      await runTransferChaos(seed, 100, true);
    },
  );
});

// ============================================================================
// 2. Tabs & Multi-Window Stateful Chaos (app.svelte.ts & tabWindows.svelte.ts)
// ============================================================================

const TAB_SEEDS = [
  ["0xa101", 0xa101],
  ["0xb202", 0xb202],
  ["0xc303", 0xc303],
  ["0xd404", 0xd404],
  ["0xe505", 0xe505],
  ["0xf606", 0xf606],
  ["0x1707", 0x1707],
  ["0x2808", 0x2808],
] as const;

const TAB_STEPS = 200;

interface PeerWindow {
  label: string;
  tabs: Array<{ id: string; moved: MovedTab }>;
  waiting: number;
  work: number;
}

interface ClosedModelEntry {
  kind: TabKind;
  renamed: boolean;
  title: string;
  color: ProfileColor | null;
}

function makeProfile(id: string, protocol: Profile["protocol"] = "ssh"): Profile {
  return {
    id,
    name: `${protocol ?? "ssh"}-${id}`,
    group: null,
    host: `${id}.example`,
    port: protocol === "vnc" ? 5900 : protocol === "rdp" ? 3389 : 22,
    username: "ops",
    auth: "password",
    keyPath: null,
    jumpProfileId: null,
    hasSecret: true,
    protocol,
  };
}

describe("Tabs & Multi-Window Stateful Chaos (app.svelte.ts & tabWindows.svelte.ts)", () => {
  let a: AppCtx | undefined;
  let unlink: (() => void) | undefined;

  beforeEach(() => {
    localStorage.clear();
    sentEvents.length = 0;
  });

  afterEach(async () => {
    unlink?.();
    unlink = undefined;
    if (a) {
      await disposeApp(a);
      a = undefined;
    }
    clearMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function runTabWindowChaos(seed: number, steps: number) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const rng = createRng(seed);
    a = await loadApp();
    const tw = await import("./tabWindows.svelte");
    unlink = tw.linkWindows();
    await settle(10);

    let termSeq = 0;
    let connSeq = 0;
    let winSeq = 0;
    let peerTabSeq = 0;
    let renameSeq = 0;
    let attachGen = 0;

    const sshProfiles = [makeProfile("ssh1", "ssh"), makeProfile("ssh2", "ssh")];
    const vncProfile = makeProfile("vnc1", "vnc");
    const rdpProfile = makeProfile("rdp1", "rdp");
    a.app.profiles = [...sshProfiles, vncProfile, rdpProfile];

    a.io.handlers.ssh_connect = () => ({ status: "connected", connId: `ssh-c${++connSeq}` });
    a.io.handlers.ssh_disconnect = () => undefined;
    a.io.handlers.vnc_connect = () => ({
      status: "connected",
      connId: `vnc-c${++connSeq}`,
      width: 1280,
      height: 720,
      name: "VNC Desktop",
    });
    a.io.handlers.vnc_disconnect = () => undefined;
    a.io.handlers.vnc_attach = () => undefined;
    a.io.handlers.rdp_connect = () => ({
      status: "connected",
      connId: `rdp-c${++connSeq}`,
      width: 1920,
      height: 1080,
      name: "RDP Desktop",
    });
    a.io.handlers.rdp_disconnect = () => undefined;
    a.io.handlers.rdp_attach = () => undefined;
    a.io.handlers.term_close = () => undefined;
    a.io.handlers.term_attach = () => ++attachGen;
    a.io.handlers.tab_window_open = () => `tab-${++winSeq}`;
    a.io.handlers.tab_window_close = () => undefined;
    a.io.handlers.tab_window_focus = () => undefined;
    a.io.handlers.app_show = () => undefined;

    const peerWindows = new Map<string, PeerWindow>();
    const everSeenTabIds = new Set<string>();
    const closedStack: ClosedModelEntry[] = [];
    const trace: string[] = [];

    const registerPaneActions = (paneId: string, label: string, textPromise?: () => Promise<string>) => {
      a!.paneActions.set(paneId, {
        clear() {},
        reset() {},
        jumpCommand: () => false,
        copyLastOutput() {},
        hasCommands: () => false,
        text: textPromise ?? (async () => `$ ${label}`),
        reattach: async () => {},
      });
    };

    const attachLiveTermsToTab = (tab: Tab) => {
      for (const p of tab.panes) {
        if (!p.termId) {
          const tid = `term-${++termSeq}`;
          a!.setPaneTerm(p, tid);
          registerPaneActions(p.id, tid);
        } else if (!a!.paneActions.has(p.id)) {
          registerPaneActions(p.id, p.termId);
        }
      }
    };

    const recordClosedModel = (tab: Tab) => {
      if (tab.kind === "forwards") return;
      closedStack.push({
        kind: tab.kind,
        renamed: !!tab.renamed,
        title: tab.renamed ? tab.title : (tab.autoTitle ?? tab.title),
        color: tab.color ?? null,
      });
      if (closedStack.length > 10) closedStack.shift();
    };

    const emitPeerState = async (win: PeerWindow) => {
      await a!.io.emit("tab-window-state", {
        label: win.label,
        live: win.tabs.length > 0,
        work: win.work,
        waiting: win.waiting,
        projects: [],
      });
    };

    const closePeer = async (label: string, crash: boolean) => {
      peerWindows.delete(label);
      if (crash) await a!.io.emit("tab-window-destroyed", label);
      else await a!.io.emit("tab-window-state", { label, closed: true });
    };

    const assertInvariants = (step: number) => {
      const { tabs, order, activeId } = a!.app;

      // 1. No duplicate tab IDs & exact bijection between app.tabs and app.order
      const tabMap = new Map<string, Tab>();
      for (const t of tabs) {
        if (tabMap.has(t.id)) expect.fail(`duplicate ID ${t.id} in app.tabs ${fmtCtx(seed, step, trace)}`);
        tabMap.set(t.id, t);
      }
      const orderSet = new Set(order);
      invariantEqual(orderSet.size, order.length, `duplicate IDs in app.order ${fmtCtx(seed, step, trace)}`);
      invariantEqual(order.length, tabs.length, `app.order.length !== app.tabs.length ${fmtCtx(seed, step, trace)}`);
      for (const id of tabMap.keys()) {
        invariant(orderSet.has(id), `tab ${id} missing from app.order ${fmtCtx(seed, step, trace)}`);
      }

      // 2. Active tab invariant
      if (tabs.length === 0) {
        invariantEqual(activeId, null, `activeId must be null when tabs empty ${fmtCtx(seed, step, trace)}`);
        invariantEqual(a!.activeTab(), undefined, `activeTab() must be undefined when tabs empty ${fmtCtx(seed, step, trace)}`);
      } else {
        invariant(activeId !== null, `activeId must not be null when tabs non-empty ${fmtCtx(seed, step, trace)}`);
        invariant(tabMap.has(activeId), `activeId ${activeId} not in app.tabs ${fmtCtx(seed, step, trace)}`);
        invariantEqual(a!.activeTab()?.id, activeId, `activeTab().id mismatch ${fmtCtx(seed, step, trace)}`);
      }

      // 3. No duplicate pane IDs, valid focusedPane/zoomed, non-empty titles, singleton forwards
      const paneIds = new Set<string>();
      const ownedTerms = new Map<string, string>();
      let forwardsCount = 0;
      for (const t of tabs) {
        everSeenTabIds.add(t.id);
        invariant(t.title.length > 0, `empty title on tab ${t.id} ${fmtCtx(seed, step, trace)}`);
        if (t.kind === "forwards") forwardsCount++;
        if (a!.hasTerminal(t.kind)) {
          invariant(t.panes.length >= 1, `terminal tab ${t.id} has 0 panes ${fmtCtx(seed, step, trace)}`);
          invariant(
            t.panes.some((p) => p.id === t.focusedPane),
            `focusedPane ${t.focusedPane} missing on tab ${t.id} ${fmtCtx(seed, step, trace)}`,
          );
        }
        if (t.zoomed) {
          invariant(
            t.panes.some((p) => p.id === t.zoomed),
            `zoomed pane ${t.zoomed} missing on tab ${t.id} ${fmtCtx(seed, step, trace)}`,
          );
        }
        for (const p of t.panes) {
          invariant(!paneIds.has(p.id), `duplicate pane ID ${p.id} ${fmtCtx(seed, step, trace)}`);
          paneIds.add(p.id);
          if (p.termId) {
            invariant(
              !ownedTerms.has(p.termId),
              `duplicate live termId ${p.termId} in main (already in ${ownedTerms.get(p.termId)}) ${fmtCtx(seed, step, trace)}`,
            );
            ownedTerms.set(p.termId, `main:${t.id}`);
          }
        }
      }
      invariant(forwardsCount <= 1, `duplicate forwards tabs (${forwardsCount}) ${fmtCtx(seed, step, trace)}`);

      // 4. Cross-window ownership: no duplicate tab IDs within peer windows and no live termId shared across windows
      for (const win of peerWindows.values()) {
        const peerIds = new Set<string>();
        for (const entry of win.tabs) {
          invariant(!peerIds.has(entry.id), `duplicate tab ID ${entry.id} in ${win.label} ${fmtCtx(seed, step, trace)}`);
          peerIds.add(entry.id);
          for (const p of entry.moved.tab.panes) {
            if (p.termId) {
              invariant(
                !ownedTerms.has(p.termId),
                `termId ${p.termId} owned by both ${ownedTerms.get(p.termId)} and ${win.label}:${entry.id} ${fmtCtx(seed, step, trace)}`,
              );
              ownedTerms.set(p.termId, `${win.label}:${entry.id}`);
            }
          }
        }
      }

      // 5. Strict pinned prefix invariant on app.order
      let seenUnpinned = false;
      for (let i = 0; i < order.length; i++) {
        const pinned = Boolean(tabMap.get(order[i])!.pinned);
        if (!pinned) seenUnpinned = true;
        else if (seenUnpinned) {
          expect.fail(`pin prefix violated at index ${i} ${fmtCtx(seed, step, trace)}`);
        }
      }

      // 6. Reopen closed stack invariants
      const closedCount = a!.closedTabCount();
      invariant(closedCount >= 0 && closedCount <= 10, `closedTabCount out of [0,10]: ${closedCount} ${fmtCtx(seed, step, trace)}`);
      invariantEqual(closedCount, closedStack.length, `closedTabCount shadow mismatch ${fmtCtx(seed, step, trace)}`);

      // 7. Multi-window registry invariants
      invariantEqual(a!.otherWindows.size, peerWindows.size, `otherWindows.size mismatch ${fmtCtx(seed, step, trace)}`);
      let expWaiting = 0;
      for (const win of peerWindows.values()) {
        invariant(a!.otherWindows.has(win.label), `missing ${win.label} in otherWindows ${fmtCtx(seed, step, trace)}`);
        expWaiting += win.waiting;
      }
      invariantEqual(a!.otherWaiting(), expWaiting, `otherWaiting() mismatch ${fmtCtx(seed, step, trace)}`);

      // 8. No lingering leavingTabs after settled step
      invariantEqual(a!.leavingTabs.size, 0, `stale leavingTabs ${fmtCtx(seed, step, trace)}`);
    };

    for (let step = 0; step < steps; step++) {
      const tabs = a.app.tabs;
      const roll = rng.int(100);

      if (roll < 25) {
        const kindRoll = rng.int(10);
        if (kindRoll < 4) {
          trace.push("openLocal");
          a.openLocal(null);
          attachLiveTermsToTab(a.app.tabs.at(-1)!);
        } else if (kindRoll < 6) {
          const p = rng.pick(sshProfiles);
          trace.push(`openSsh(${p.id})`);
          await a.openProfile(p, "ssh");
          await settle(8);
          const created = a.app.tabs.at(-1);
          if (created) attachLiveTermsToTab(created);
        } else if (kindRoll === 6) {
          trace.push("openVnc");
          await a.openProfile(vncProfile, "ssh");
          await settle(8);
        } else if (kindRoll === 7) {
          trace.push("openRdp");
          await a.openProfile(rdpProfile, "ssh");
          await settle(8);
        } else if (kindRoll === 8) {
          if (rng.bool()) {
            trace.push("openForwards");
            a.openForwards();
          } else {
            trace.push("openSerial");
            a.openSerial("/dev/ttyUSB0", 115200);
            attachLiveTermsToTab(a.app.tabs.at(-1)!);
          }
        } else if (tabs.length > 0) {
          const src = rng.pick(tabs);
          trace.push(`duplicate(${src.kind})`);
          const before = tabs.length;
          a.duplicateTab(src);
          await settle(8);
          if (src.kind === "serial") {
            expect(a.app.tabs.length, `serial tab must not duplicate ${fmtCtx(seed, step, trace)}`).toBe(before);
          } else if (a.app.tabs.length > before) {
            attachLiveTermsToTab(a.app.tabs.at(-1)!);
          }
        }
      } else if (roll < 35 && tabs.length > 0) {
        const t = rng.pick(tabs);
        const wasPinned = !!t.pinned;
        trace.push(`pin(${t.id},${!wasPinned})`);
        a.toggleTabPin(t.id);
        expect(!!t.pinned, `toggleTabPin did not flip ${fmtCtx(seed, step, trace)}`).toBe(!wasPinned);
      } else if (roll < 43 && tabs.length > 0) {
        const t = rng.pick(tabs);
        if (rng.bool(0.75)) {
          const name = `  Tab-${++renameSeq}  `;
          trace.push(`rename(${t.id})`);
          a.renameTab(t.id, name);
          expect(t.renamed).toBe(true);
          expect(t.title).toBe(name.trim());
        } else {
          trace.push(`clearRename(${t.id})`);
          a.renameTab(t.id, "   ");
          expect(t.renamed).toBe(false);
        }
      } else if (roll < 52 && tabs.length > 0) {
        if (rng.bool(0.5)) {
          const t = rng.pick(tabs);
          trace.push(`select(${t.id})`);
          a.app.activeId = t.id;
        } else {
          const dir = rng.bool() ? 1 : -1;
          trace.push(`cycle(${dir})`);
          a.cycleTab(dir);
        }
      } else if (roll < 62 && tabs.length > 1) {
        if (rng.bool(0.7)) {
          const from = rng.int(a.app.order.length);
          const to = rng.int(a.app.order.length);
          const fromTab = a.app.tabs.find((t) => t.id === a!.app.order[from])!;
          const pinnedBefore = a.app.tabs.filter((t) => t.pinned).length;
          trace.push(`moveTab(${from}->${to})`);
          a.moveTab(from, to);
          const newIdx = a.app.order.indexOf(fromTab.id);
          const ctx = fmtCtx(seed, step, trace);
          if (fromTab.pinned) {
            expect(newIdx, `pinned tab moved outside pinned prefix ${ctx}`).toBeLessThan(pinnedBefore);
          } else {
            expect(newIdx, `unpinned tab moved into pinned prefix ${ctx}`).toBeGreaterThanOrEqual(pinnedBefore);
          }
        } else {
          const dir = rng.bool() ? 1 : -1;
          trace.push(`moveActive(${dir})`);
          a.moveActiveTab(dir);
        }
      } else if (roll < 70 && tabs.length > 0) {
        // Split, close pane, or movePaneToTab (live local pane transfer between tabs)
        const localTabs = tabs.filter((t) => t.kind === "local");
        const splittable = tabs.filter(
          (t) => t.kind === "local" || (t.kind === "ssh" && a!.tabStatus(t) === "connected"),
        );
        if (localTabs.length > 0 && rng.bool(0.3)) {
          const fromTab = rng.pick(localTabs);
          const movablePanes = fromTab.panes.filter((p) => a!.movablePane(fromTab, p));
          if (movablePanes.length > 0) {
            const pane = rng.pick(movablePanes);
            const otherLocals = localTabs.filter((x) => x !== fromTab && x.panes.length < 4);
            const toTab = otherLocals.length > 0 && rng.bool(0.6) ? rng.pick(otherLocals) : null;
            trace.push(`movePane(${fromTab.id}->${toTab ? toTab.id : "new"})`);
            const dest = await a.movePaneToTab(pane, fromTab, toTab);
            if (dest) {
              for (const p of dest.panes) registerPaneActions(p.id, p.termId ?? p.id);
            }
            await settle(6);
          }
        } else if (splittable.length > 0) {
          const t = rng.pick(splittable);
          if (t.panes.length < 4 && rng.bool(0.65)) {
            trace.push(`splitPane(${t.id})`);
            const p = a.splitPane(t, rng.bool() ? "row" : "col");
            if (p) attachLiveTermsToTab(t);
          } else if (t.panes.length > 1) {
            const p = rng.pick(t.panes);
            trace.push(`closePane(${t.id},${p.id})`);
            a.closePane(t, p.id);
          }
        }
      } else if (roll < 82 && tabs.length > 0) {
        const closeKind = rng.int(10);
        if (closeKind < 6) {
          const t = rng.pick(tabs);
          const remember = rng.bool(0.85);
          trace.push(`closeTab(${t.id},rem=${remember})`);
          if (remember) recordClosedModel(t);
          a.closeTab(t.id, remember);
        } else if (closeKind === 6) {
          const keep = rng.pick(tabs);
          const isPinned = (id: string) => !!tabs.find((x) => x.id === id)?.pinned;
          const toClose = a.app.order.filter((id) => id !== keep.id && !isPinned(id));
          const kept = a.app.order.filter((id) => !toClose.includes(id));
          trace.push(`closeOthers(${keep.id})`);
          for (const id of toClose) recordClosedModel(tabs.find((x) => x.id === id)!);
          const others = a.app.tabs.filter((x) => x.id !== keep.id);
          await a.requestCloseUnpinned(others);
          expect(a.app.order, `close-others left wrong tabs ${fmtCtx(seed, step, trace)}`).toEqual(kept);
        } else if (closeKind === 7) {
          const anchor = rng.pick(tabs);
          const idx = a.app.order.indexOf(anchor.id);
          const isPinned = (id: string) => !!tabs.find((x) => x.id === id)?.pinned;
          const afterIds = a.app.order.slice(idx + 1).filter((id) => !isPinned(id));
          const pinnedBefore = a.app.order.slice(0, idx + 1).filter(isPinned);
          const pinnedAfter = a.app.order.slice(idx + 1).filter(isPinned);
          trace.push(`closeAfter(${anchor.id})`);
          for (const id of afterIds) recordClosedModel(tabs.find((x) => x.id === id)!);
          const trailing = new Set(a.app.order.slice(idx + 1));
          await a.requestCloseUnpinned(a.app.tabs.filter((x) => trailing.has(x.id)));
          const ctx = fmtCtx(seed, step, trace);
          for (const pid of pinnedBefore) {
            expect(a.app.order.includes(pid), `close-after closed pinned tab before anchor ${ctx}`).toBe(true);
          }
          // Pinned tabs after the anchor stay open
          expect(a.app.order.slice(idx + 1), `close-after left trailing tabs ${ctx}`).toEqual(pinnedAfter);
        } else {
          const snapshotOrder = [...a.app.order];
          trace.push("closeAll");
          for (const id of snapshotOrder) recordClosedModel(tabs.find((x) => x.id === id)!);
          a.closeAllTabs();
          expect(a.app.tabs, `closeAllTabs left tabs ${fmtCtx(seed, step, trace)}`).toEqual([]);
          expect(a.app.activeId, `closeAllTabs activeId not null ${fmtCtx(seed, step, trace)}`).toBeNull();
        }
        await settle(6);
      } else if (roll < 89) {
        const expected = closedStack.pop();
        const beforeIds = new Set(a.app.tabs.map((t) => t.id));
        const beforeSeen = new Set(everSeenTabIds);
        trace.push(`reopen(${expected ? expected.kind : "empty"})`);
        a.reopenClosedTab();
        await settle(8);
        const ctx = fmtCtx(seed, step, trace);
        if (!expected) {
          expect(a.app.tabs.length, `reopen on empty stack changed tabs ${ctx}`).toBe(beforeIds.size);
        } else {
          expect(a.app.tabs.length, `reopen did not add tab ${ctx}`).toBe(beforeIds.size + 1);
          const reopened = a.app.tabs.at(-1)!;
          expect(beforeIds.has(reopened.id), `reopen resurrected active ID ${ctx}`).toBe(false);
          expect(beforeSeen.has(reopened.id), `reopen resurrected historical ID ${ctx}`).toBe(false);
          expect(reopened.kind, `reopen kind mismatch ${ctx}`).toBe(expected.kind);
          expect(!!reopened.renamed, `reopen renamed mismatch ${ctx}`).toBe(expected.renamed);
          if (expected.renamed) expect(reopened.title, `reopen title mismatch ${ctx}`).toBe(expected.title);
          attachLiveTermsToTab(reopened);
        }
      } else if (roll < 95 && tabs.length > 0) {
        const t = rng.pick(tabs);
        const blocker = a.moveBlocker(t);
        const useExisting = peerWindows.size > 0 && rng.bool(0.45);
        const targetLabel = useExisting ? rng.pick([...peerWindows.keys()]) : undefined;
        const sentBefore = sentEvents.length;
        trace.push(`detach(${t.id},${t.kind},pin=${!!t.pinned},${targetLabel ?? "new"},blk=${blocker ?? "none"})`);

        if (blocker) {
          await tw.moveTabToWindow(t, targetLabel);
          expect(a.app.tabs.includes(t), `blocked move removed tab ${fmtCtx(seed, step, trace)}`).toBe(true);
        } else {
          // Occasionally defer scrollback collection to exercise closeTab race while tab is in leavingTabs
          const raceCloseDuringMove = t.panes.length > 0 && rng.bool(0.2);
          let releaseScrollback: ((s: string) => void) | undefined;
          if (raceCloseDuringMove) {
            registerPaneActions(
              t.panes[0].id,
              t.panes[0].termId ?? t.panes[0].id,
              () => new Promise<string>((r) => (releaseScrollback = r)),
            );
          }

          const moving = tw.moveTabToWindow(t, targetLabel);
          await settle(6);

          let dest = targetLabel;
          if (!dest) {
            expect(a.io.of("tab_window_open").length).toBeGreaterThan(0);
            dest = `tab-${winSeq}`;
            await a.io.emit("tab-window-ready", dest);
            await settle(6);
          }

          const moveEvent = sentEvents.slice(sentBefore).find((e) => e.event === "tab-move" && e.target === dest);
          expect(moveEvent, `missing tab-move event ${fmtCtx(seed, step, trace)}`).toBeDefined();
          const moved = moveEvent!.payload.moved as MovedTab;

          if (rng.bool(0.85)) {
            const movedIdxBefore = sentEvents.length;
            await a.io.emit("tab-move-claim", { to: "main", from: dest, id: t.id });
            if (raceCloseDuringMove) {
              await settle(6);
              // Attempting to close a tab already handed over must be ignored (does not push to closedTabs)
              a.closeTab(t.id);
              expect(a.app.tabs.includes(t), `leavingTab was closed prematurely ${fmtCtx(seed, step, trace)}`).toBe(
                true,
              );
              releaseScrollback?.("$ raced");
            }
            await moving;
            await settle(6);

            const movedReply = sentEvents
              .slice(movedIdxBefore)
              .find((e) => e.event === "tab-moved" && e.target === dest);
            expect(
              movedReply?.payload.scrollback,
              `missing scrollback on accepted move ${fmtCtx(seed, step, trace)}`,
            ).not.toBeNull();
            expect(a.app.tabs.includes(t), `moved tab still in main ${fmtCtx(seed, step, trace)}`).toBe(false);

            let win = peerWindows.get(dest);
            if (!win) {
              win = { label: dest, tabs: [], waiting: rng.int(3), work: rng.int(2) };
              peerWindows.set(dest, win);
            }
            win.tabs.push({ id: `pt-${++peerTabSeq}`, moved });
            await emitPeerState(win);
            await settle(6);
          } else {
            if (raceCloseDuringMove) registerPaneActions(t.panes[0].id, t.panes[0].termId ?? t.panes[0].id);
            await vi.advanceTimersByTimeAsync(30_000);
            await moving;
            expect(a.app.tabs.includes(t), `timed-out move lost tab ${fmtCtx(seed, step, trace)}`).toBe(true);
            await a.io.emit("tab-move-claim", { to: "main", from: dest, id: t.id });
            await settle(6);
            expect(a.app.tabs.includes(t), `late claim removed tab ${fmtCtx(seed, step, trace)}`).toBe(true);
          }
        }
      } else if (peerWindows.size > 0) {
        const win = rng.pick([...peerWindows.values()]);
        if (win.tabs.length > 0 && rng.bool(0.65)) {
          const entryIdx = rng.int(win.tabs.length);
          const entry = win.tabs[entryIdx];
          const accept = rng.bool(0.8);
          const beforeSeen = new Set(everSeenTabIds);
          const beforeCount = a.app.tabs.length;
          const sentBefore = sentEvents.length;
          trace.push(`peerToMain(${win.label},${entry.id},pin=${!!entry.moved.tab.pinned},ok=${accept})`);

          await a.io.emit("tab-move", {
            to: "main",
            from: win.label,
            id: entry.id,
            moved: entry.moved,
          });
          await settle(8);

          const claim = sentEvents
            .slice(sentBefore)
            .find((e) => e.event === "tab-move-claim" && e.target === win.label && e.payload.id === entry.id);
          expect(claim, `main did not emit tab-move-claim ${fmtCtx(seed, step, trace)}`).toBeDefined();

          if (accept) {
            win.tabs.splice(entryIdx, 1);
            await a.io.emit("tab-moved", {
              to: "main",
              from: win.label,
              id: entry.id,
              scrollback: {},
            });
            await settle(8);
            const adopted = a.app.tabs.at(-1)!;
            const ctx = fmtCtx(seed, step, trace);
            expect(a.app.tabs.length, `adopted tab missing ${ctx}`).toBe(beforeCount + 1);
            expect(beforeSeen.has(adopted.id), `adoptTab reused historical tab ID ${ctx}`).toBe(false);
            expect(!!adopted.pinned, `adoptTab lost pinned flag ${ctx}`).toBe(!!entry.moved.tab.pinned);
            for (const p of adopted.panes) registerPaneActions(p.id, p.termId ?? p.id);

            if (win.tabs.length === 0) {
              await closePeer(win.label, false);
            } else {
              await emitPeerState(win);
            }
          } else {
            await a.io.emit("tab-moved", {
              to: "main",
              from: win.label,
              id: entry.id,
              scrollback: null,
            });
            await settle(8);
            expect(a.app.tabs.length, `refused adoption leaked tab ${fmtCtx(seed, step, trace)}`).toBe(beforeCount);
          }
          await settle(6);
        } else {
          const crash = rng.bool(0.4);
          trace.push(`closeWin(${win.label},crash=${crash})`);
          await closePeer(win.label, crash);
          await settle(6);
        }
      }

      assertInvariants(step);
    }

    for (const label of [...peerWindows.keys()]) {
      await closePeer(label, false);
    }
    await settle(6);
    assertInvariants(steps);
  }

  it.each(TAB_SEEDS)(
    "preserves all tab, pin, reopen, and multi-window invariants across 200 randomized steps (seed %s)",
    async (_label, seed) => {
      await runTabWindowChaos(seed, TAB_STEPS);
    },
  );
});
