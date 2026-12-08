import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { deferred, ipc, settle, type Args } from "./test-utils";

type Mod = typeof import("./transfers.svelte");
let m: Mod;
let toasts: typeof import("./toast.svelte").toasts;
let settings: typeof import("./settings.svelte").settings;
let io: ReturnType<typeof ipc>;
/** transferId → pending transfer in the backend */
let jobs: Map<string, ReturnType<typeof deferred<void>>>;

beforeEach(async () => {
  vi.resetModules();
  io = ipc();
  jobs = new Map();
  const job = (a: Args) => {
    const d = deferred<void>();
    jobs.set(a.transferId as string, d);
    return d.promise;
  };
  io.handlers.sftp_upload = job;
  io.handlers.sftp_download = job;
  io.handlers.transfer_discard = () => undefined;
  m = await import("./transfers.svelte");
  ({ settings } = await import("./settings.svelte"));
  ({ toasts } = await import("./toast.svelte"));
  await (await import("./i18n.svelte")).ready;
});
afterEach(() => {
  clearMocks();
  localStorage.clear();
});

const up = (name: string, connId = "c1") => ({ connId, direction: "upload" as const, from: `/local/${name}`, to: `/remote/${name}`, name });
const byName = (name: string) => m.transfers.find((t) => t.name === name)!;
const progress = (transferId: string, done: number, total: number, current = "") =>
  io.emit("transfer-progress", { transferId, done, total, current });

describe("queue", () => {
  it("upload and download start with the right command and arguments", async () => {
    m.enqueue(up("a.txt"));
    m.enqueue({ connId: "c2", direction: "download", from: "/remote/b", to: "/local/b", name: "b" });
    await settle();
    expect(io.of("sftp_upload")).toEqual([
      { connId: "c1", localPath: "/local/a.txt", remotePath: "/remote/a.txt", transferId: byName("a.txt").id, resume: false },
    ]);
    expect(io.of("sftp_download")).toEqual([
      { connId: "c2", remotePath: "/remote/b", localPath: "/local/b", transferId: byName("b").id, resume: false },
    ]);
    expect(byName("a.txt")).toMatchObject({ status: "running", done: 0, total: 0, error: null });
    expect(byName("a.txt").startedAt).toBeGreaterThan(0);
  });

  it("while the vault is locked queued ones don't start; they continue where they left off on unlock", async () => {
    for (const n of ["1", "2", "3"]) m.enqueue(up(n));
    await settle();
    m.holdTransfers(true);
    jobs.get(byName("1").id)!.resolve();
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["done", "running", "queued"]);
    expect(io.of("sftp_upload")).toHaveLength(2);
    m.holdTransfers(false);
    await settle();
    expect(byName("3").status).toBe("running");
  });

  it("at most 2 transfers run at once; a finished one makes room for the next", async () => {
    for (const n of ["1", "2", "3", "4"]) m.enqueue(up(n));
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["running", "running", "queued", "queued"]);
    expect(io.of("sftp_upload")).toHaveLength(2);
    jobs.get(byName("1").id)!.resolve();
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["done", "running", "running", "queued"]);
    jobs.get(byName("2").id)!.reject("network error");
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["done", "error", "running", "running"]);
  });

  it("ids are unique", () => {
    m.enqueue(up("a"));
    m.enqueue(up("a"));
    expect(new Set(m.transfers.map((t) => t.id)).size).toBe(2);
  });
});

describe("progress and result", () => {
  it("transfer-progress updates the running transfer; done = total when finished", async () => {
    const onDone = vi.fn();
    m.enqueue(up("a"), onDone);
    await settle();
    const t = byName("a");
    await progress(t.id, 10, 100, "/local/a/1");
    expect(t).toMatchObject({ done: 10, total: 100, current: "/local/a/1" });
    await progress("unknown", 1, 1);
    expect(onDone).not.toHaveBeenCalled();
    jobs.get(t.id)!.resolve();
    await settle();
    expect(t).toMatchObject({ status: "done", done: 100, total: 100 });
    expect(onDone).toHaveBeenCalledOnce();
    // a late event for a finished transfer is ignored
    await progress(t.id, 5, 100);
    expect(t.done).toBe(100);
  });

  it("done stays as is if the size is unknown (total 0)", async () => {
    m.enqueue(up("a"));
    await settle();
    jobs.get(byName("a").id)!.resolve();
    await settle();
    expect(byName("a")).toMatchObject({ status: "done", done: 0, total: 0 });
  });

  it("transfer-scan sets the file count and planned paths; the log keeps them with the timing", async () => {
    m.enqueue(up("dir"));
    await settle();
    const t = byName("dir");
    await io.emit("transfer-scan", { transferId: t.id, files: 7 });
    expect([t.files, t.paths]).toEqual([7, undefined]);
    await io.emit("transfer-scan", { transferId: t.id, files: 9, paths: ["/remote/dir/a"] });
    expect(t).toMatchObject({ files: 9, paths: ["/remote/dir/a"] });
    await progress(t.id, 100, 100);
    jobs.get(t.id)!.resolve();
    await settle();
    expect(t.finishedAt).toBeGreaterThanOrEqual(t.startedAt);
    expect(m.transferLog[0]).toMatchObject({
      name: "dir", status: "done", files: 9, paths: ["/remote/dir/a"], done: 100, total: 100,
      startedAt: t.startedAt, finishedAt: t.finishedAt, at: t.finishedAt,
    });
    // a late event for a finished transfer is ignored
    await io.emit("transfer-scan", { transferId: t.id, files: 1 });
    expect(t.files).toBe(9);
  });

  it("no progress is written to a queued transfer", async () => {
    for (const n of ["1", "2", "3"]) m.enqueue(up(n));
    await settle();
    await progress(byName("3").id, 50, 100);
    expect(byName("3")).toMatchObject({ status: "queued", done: 0, total: 0 });
  });

  it("error: status, text, toast; onDone is still called (to refresh the listing for the partial file)", async () => {
    const onDone = vi.fn();
    m.enqueue(up("a"), onDone);
    await settle();
    jobs.get(byName("a").id)!.reject("Disk full");
    await settle();
    expect(byName("a")).toMatchObject({ status: "error", error: "Disk full" });
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "a: Disk full" });
    expect(onDone).toHaveBeenCalledOnce();
  });
});

describe("cancel", () => {
  it("running transfer: transfer_cancel is sent, the backend error counts as cancel (no toast)", async () => {
    const onDone = vi.fn();
    m.enqueue(up("a"), onDone);
    await settle();
    const t = byName("a");
    const before = toasts.length;
    await m.cancelTransfer(t.id);
    expect(io.of("transfer_cancel")).toEqual([{ transferId: t.id }]);
    jobs.get(t.id)!.reject("Cancelled");
    await settle();
    expect(t).toMatchObject({ status: "cancelled", error: null });
    expect(toasts.length).toBe(before);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("if the cancel request fails it is reported and the next error is a normal error", async () => {
    io.handlers.transfer_cancel = () => Promise.reject("not found");
    m.enqueue(up("a"));
    await settle();
    const t = byName("a");
    await m.cancelTransfer(t.id);
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "Couldn't cancel: not found" });
    jobs.get(t.id)!.reject("connection lost");
    await settle();
    expect(t).toMatchObject({ status: "error", error: "connection lost" });
  });

  it("a queued transfer is cancelled before it ever starts; onDone is not called", async () => {
    const onDone = vi.fn();
    m.enqueue(up("1"));
    m.enqueue(up("2"));
    m.enqueue(up("3"), onDone);
    await settle();
    await m.cancelTransfer(byName("3").id);
    expect(byName("3").status).toBe("cancelled");
    expect(io.of("transfer_cancel")).toEqual([]);
    jobs.get(byName("1").id)!.resolve();
    await settle();
    expect(io.of("sftp_upload").map((a) => a.transferId)).not.toContain(byName("3").id);
    expect(onDone).not.toHaveBeenCalled();
  });

  it("no effect on a finished or unknown transfer", async () => {
    m.enqueue(up("a"));
    await settle();
    jobs.get(byName("a").id)!.resolve();
    await settle();
    await m.cancelTransfer(byName("a").id);
    await m.cancelTransfer("missing");
    expect(io.of("transfer_cancel")).toEqual([]);
    expect(byName("a").status).toBe("done");
  });
});

describe("clearing", () => {
  it("only that connection's finished/failed/cancelled transfers are removed", async () => {
    for (const n of ["ok", "err", "run", "q"]) m.enqueue(up(n));
    m.enqueue(up("other", "c2"), undefined, true);
    await settle();
    jobs.get(byName("ok").id)!.resolve();
    jobs.get(byName("err").id)!.reject("x");
    await settle(); // run and q started, other is held
    await m.cancelTransfer(byName("other").id);
    m.enqueue(up("q2"));
    m.clearFinished("c1");
    expect(m.transfers.map((t) => t.name)).toEqual(["run", "q", "other", "q2"]);
    m.clearFinished("c2");
    expect(m.transfers.map((t) => t.name)).toEqual(["run", "q", "q2"]);
  });
});

describe("parallelism and speed limit (settings)", () => {
  it("the parallel count applies per connection: a busy server does not hold back another one", async () => {
    settings.transferParallel = 1;
    io.handlers.sftp_remote_copy = (a: Args) => {
      const d = deferred<void>();
      jobs.set(a.transferId as string, d);
      return d.promise;
    };
    m.enqueue(up("a1", "c1"));
    m.enqueue(up("a2", "c1"));
    m.enqueue(up("b1", "c2"));
    // A server-to-server copy needs a free slot on both of its connections
    m.enqueue({ connId: "c3", dstConnId: "c2", direction: "remote", from: "/x", to: "/y", name: "copy" });
    m.enqueue(up("c1", "c3"));
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["running", "queued", "running", "queued", "running"]);
    jobs.get(byName("b1").id)!.resolve();
    jobs.get(byName("c1").id)!.resolve();
    await settle();
    expect(byName("copy").status).toBe("running");
    expect(byName("a2").status).toBe("queued");
  });

  it("the parallel count comes from the setting and waiting ones start at once when it grows", async () => {
    settings.transferParallel = 1;
    for (const n of ["1", "2", "3"]) m.enqueue(up(n));
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["running", "queued", "queued"]);
    settings.transferParallel = 3;
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["running", "running", "running"]);
  });

  it("a changed speed limit is sent in bytes/s; the unlimited default is not sent on startup", async () => {
    await settle();
    expect(io.of("transfer_set_limits")).toEqual([]);
    settings.limitDownKBps = 100;
    settings.limitUpKBps = 2;
    await settle();
    expect(io.of("transfer_set_limits").at(-1)).toEqual({ downloadBps: 102400, uploadBps: 2048 });
  });

  it("a saved limit is applied on startup", async () => {
    localStorage.setItem("xaxa.settings", JSON.stringify({ limitUpKBps: 10 }));
    vi.resetModules();
    io = ipc();
    await import("./transfers.svelte");
    await settle();
    expect(io.of("transfer_set_limits")).toEqual([{ downloadBps: 0, uploadBps: 10240 }]);
  });
});

describe("pause, resume, retry", () => {
  it("a running transfer is paused (no toast, onDone waits); on resume it restarts with resume=true", async () => {
    const onDone = vi.fn();
    m.enqueue(up("a"), onDone);
    await settle();
    const t = byName("a");
    const before = toasts.length;
    await m.pauseTransfer(t.id);
    expect(io.of("transfer_pause")).toEqual([{ transferId: t.id }]);
    jobs.get(t.id)!.reject("err.transfer.paused");
    await settle();
    expect(t).toMatchObject({ status: "paused", error: null, resume: true });
    expect(toasts.length).toBe(before);
    expect(onDone).not.toHaveBeenCalled();

    m.resumeTransfer(t.id);
    await settle();
    expect(t.status).toBe("running");
    expect(io.of("sftp_upload").at(-1)).toMatchObject({ transferId: t.id, resume: true });
    jobs.get(t.id)!.resolve();
    await settle();
    expect(t.status).toBe("done");
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("an 'err.transfer.paused' error counts as a pause even without a request", async () => {
    m.enqueue(up("a"));
    await settle();
    jobs.get(byName("a").id)!.reject("err.transfer.paused");
    await settle();
    expect(byName("a").status).toBe("paused");
  });

  it("a failed transfer is retried with resume=true; a paused waiting one never starts", async () => {
    settings.transferParallel = 1;
    const refresh = vi.fn();
    m.enqueue(up("a"), refresh);
    m.enqueue(up("b"));
    await settle();
    await m.pauseTransfer(byName("b").id);
    expect(byName("b").status).toBe("paused");
    jobs.get(byName("a").id)!.reject("connection lost");
    await settle();
    expect(byName("a").status).toBe("error");
    expect(io.of("sftp_upload")).toHaveLength(1);
    m.resumeTransfer(byName("a").id);
    await settle();
    expect(byName("a")).toMatchObject({ status: "running", error: null });
    expect(io.of("sftp_upload").at(-1)).toMatchObject({ transferId: byName("a").id, resume: true });
    jobs.get(byName("a").id)!.resolve();
    await settle();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("pause / resume all only on that connection; a paused transfer can be cancelled", async () => {
    settings.transferParallel = 1;
    m.enqueue(up("a"));
    m.enqueue(up("b"));
    m.enqueue(up("x", "c2"));
    await settle();
    m.pauseAll("c1");
    await settle();
    jobs.get(byName("a").id)!.reject("err.transfer.paused");
    await settle();
    expect(["a", "b"].map((n) => byName(n).status)).toEqual(["paused", "paused"]);
    expect(byName("x").status).toBe("running");
    await m.cancelTransfer(byName("b").id);
    expect(byName("b").status).toBe("cancelled");
    // A paused transfer's partial file is deleted on cancel
    expect(io.of("transfer_discard")).toEqual([{ transferId: byName("b").id }]);
    m.resumeAll("c1");
    // x running on c2 does not take c1's slot
    expect(byName("a").status).toBe("running");
    expect(byName("b").status).toBe("cancelled");
  });
});

describe("order", () => {
  it("a waiting transfer moves up/down among the same connection's waiting ones", async () => {
    settings.transferParallel = 1;
    for (const n of ["run", "a", "b"]) m.enqueue(up(n));
    m.enqueue(up("x", "c2"));
    m.enqueue(up("c"));
    await settle();
    m.moveTransfer(byName("c").id, -1);
    expect(m.transfers.map((t) => t.name)).toEqual(["run", "a", "c", "x", "b"]);
    m.moveTransfer(byName("a").id, -1); // nothing waiting before it (run is running)
    m.moveTransfer(byName("run").id, 1); // a running one does not move
    expect(m.transfers.map((t) => t.name)).toEqual(["run", "a", "c", "x", "b"]);
    m.moveTransfer(byName("a").id, 1);
    expect(m.transfers.map((t) => t.name)).toEqual(["run", "c", "a", "x", "b"]);
  });

  it("clearing deletes a failed transfer's kept partial file, not asked for finished ones", async () => {
    m.enqueue(up("ok"));
    m.enqueue(up("bad"));
    await settle();
    jobs.get(byName("ok").id)!.resolve();
    jobs.get(byName("bad").id)!.reject("err.sftp.error");
    await settle();
    const bad = byName("bad").id;
    m.clearFinished("c1");
    await settle();
    expect(m.transfers).toEqual([]);
    expect(io.of("transfer_discard")).toEqual([{ transferId: bad }]);
  });

  it("clearing does not remove paused ones", async () => {
    m.enqueue(up("a"));
    await settle();
    jobs.get(byName("a").id)!.reject("err.transfer.paused");
    await settle();
    m.clearFinished("c1");
    expect(m.transfers.map((t) => t.name)).toEqual(["a"]);
  });
});

describe("resilience and connection close", () => {
  it("pausing then cancelling at once (err.transfer.paused) deletes the partial file", async () => {
    m.enqueue(up("a"));
    await settle();
    const t = byName("a");
    await m.pauseTransfer(t.id);
    await m.cancelTransfer(t.id);
    jobs.get(t.id)!.reject("err.transfer.paused");
    await settle();
    expect(t.status).toBe("cancelled");
    expect(io.of("transfer_discard")).toEqual([{ transferId: t.id }]);
  });

  it("a failed transfer_set_limits does not poison the cache", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let fail = true;
    io.handlers.transfer_set_limits = () => (fail ? Promise.reject("error") : undefined);
    settings.limitDownKBps = 50;
    await settle();
    expect(io.of("transfer_set_limits")).toHaveLength(1);
    fail = false;
    settings.limitDownKBps = 0;
    await settle();
    // the cache stayed 0/0, so going back to 0 needs no call; switching to 50 again sends it again
    settings.limitDownKBps = 50;
    await settle();
    expect(io.of("transfer_set_limits")).toHaveLength(2);
    errSpy.mockRestore();
  });

  it("if the transfer-progress listener fails on the first attempt, it is set up again on the next transfer", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (...a: unknown[]) => Promise<unknown> } })
      .__TAURI_INTERNALS__;
    const real = internals.invoke;
    let fail = true;
    internals.invoke = (cmd, ...rest) => {
      if (cmd === "plugin:event|listen" && fail) {
        fail = false;
        return Promise.reject("listen failed");
      }
      return real(cmd, ...rest);
    };
    m.enqueue(up("a"));
    await settle();
    jobs.get(byName("a").id)!.resolve();
    await settle();
    m.enqueue(up("b"));
    await settle();
    const b = byName("b");
    await progress(b.id, 40, 100);
    expect(b).toMatchObject({ done: 40, total: 100 });
    errSpy.mockRestore();
  });

  it("dropConnTransfers clears all of that connection's transfers (including running, by cancelling) and onFinish callbacks", async () => {
    settings.transferParallel = 1;
    const onDoneRun = vi.fn();
    const onDoneQueued = vi.fn();
    m.enqueue(up("run", "c1"), onDoneRun);
    m.enqueue(up("q", "c1"), onDoneQueued);
    m.enqueue(up("other", "c2"));
    await settle();
    const runId = byName("run").id;
    m.dropConnTransfers("c1");
    expect(m.transfers.map((t) => t.name)).toEqual(["other"]);
    expect(io.of("transfer_cancel")).toEqual([{ transferId: runId }]);
    jobs.get(runId)!.reject("closed");
    await settle();
    expect(m.transfers.map((t) => t.name)).toEqual(["other"]);
    expect(onDoneRun).not.toHaveBeenCalled();
    expect(onDoneQueued).not.toHaveBeenCalled();
  });

  it("pause then resume records the starting byte in resumedDone", async () => {
    m.enqueue(up("a"));
    await settle();
    const t = byName("a");
    expect(t.resumedDone).toBe(0);
    await progress(t.id, 500, 1000);
    await m.pauseTransfer(t.id);
    jobs.get(t.id)!.reject("err.transfer.paused");
    await settle();
    expect(t.status).toBe("paused");
    expect(t.done).toBe(500);

    m.resumeTransfer(t.id);
    await settle();
    expect(t.status).toBe("running");
    expect(t.resumedDone).toBe(500);
  });

  it("retryFailed requeues only that connection's failed transfers", async () => {
    settings.transferParallel = 2;
    m.enqueue(up("a", "c1"));
    m.enqueue(up("b", "c1"));
    m.enqueue(up("other", "c2"));
    await settle();
    jobs.get(byName("a").id)!.reject("error1");
    jobs.get(byName("b").id)!.reject("error2");
    await settle();
    jobs.get(byName("other").id)!.reject("error3");
    await settle();
    expect(byName("a").status).toBe("error");
    expect(byName("b").status).toBe("error");
    expect(byName("other").status).toBe("error");

    m.retryFailed("c1");
    await settle();
    expect(byName("a").status).toBe("running");
    expect(byName("b").status).toBe("running");
    expect(byName("other").status).toBe("error");
  });

  it("after a reconnect, transfers paused by the disconnect resume on the new connection; ones the user paused stay paused", async () => {
    settings.transferParallel = 1;
    io.handlers.transfer_pause = () => undefined;
    let rebound = false;
    io.handlers.transfer_rebind_conn = () => {
      rebound = true;
    };
    m.enqueue(up("run", "c1"));
    m.enqueue(up("queued", "c1"));
    m.enqueue(up("mine", "c1"));
    await settle();
    await m.pauseTransfer(byName("mine").id);
    m.pauseConnTransfers("c1");
    jobs.get(byName("run").id)!.reject("err.transfer.paused");
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["paused", "paused", "paused"]);

    io.handlers.sftp_upload = (a: Args) => {
      // .part state must already be on the new connection when a resumed upload starts
      expect(rebound).toBe(true);
      const d = deferred<void>();
      jobs.set(a.transferId as string, d);
      return d.promise;
    };
    m.rebindConnTransfers("c1", "c2");
    await settle();
    expect(m.transfers.map((t) => [t.name, t.connId, t.status])).toEqual([
      ["run", "c2", "running"],
      ["queued", "c2", "queued"],
      ["mine", "c2", "paused"],
    ]);
    expect(io.of("sftp_upload").at(-1)).toMatchObject({ connId: "c2", transferId: byName("run").id, resume: true });
  });

  it("a transfer that failed just before its connection's close event resumes after the reconnect", async () => {
    io.handlers.transfer_rebind_conn = () => undefined;
    m.enqueue(up("a"));
    await settle();
    jobs.get(byName("a").id)!.reject("err.ssh.closed");
    await settle();
    expect(byName("a").status).toBe("error");
    m.pauseConnTransfers("c1");
    expect(byName("a")).toMatchObject({ status: "paused", error: null, resume: true });
    m.rebindConnTransfers("c1", "c2");
    await settle();
    expect(byName("a").status).toBe("running");
    expect(io.of("sftp_upload").at(-1)).toMatchObject({ connId: "c2", resume: true });
  });

  it("an older failure is not resumed by a later disconnect", async () => {
    vi.useFakeTimers();
    try {
      m.enqueue(up("a"));
      await settle();
      jobs.get(byName("a").id)!.reject("err.sftp.denied");
      await settle();
      vi.advanceTimersByTime(60_000);
      m.pauseConnTransfers("c1");
      expect(byName("a").status).toBe("error");
    } finally {
      vi.useRealTimers();
    }
  });

  it("manual reconnect: a transfer whose pause completes after the rebind resumes on the new connection", async () => {
    io.handlers.transfer_pause = () => undefined;
    io.handlers.transfer_rebind_conn = () => undefined;
    m.enqueue(up("a"));
    await settle();
    const first = jobs.get(byName("a").id)!;
    m.pauseConnTransfers("c1");
    m.rebindConnTransfers("c1", "c2");
    await settle();
    expect(byName("a").status).toBe("running"); // the old run is still stopping
    first.reject("err.transfer.paused");
    await settle();
    expect(byName("a")).toMatchObject({ connId: "c2", status: "running" });
    expect(io.of("sftp_upload").at(-1)).toMatchObject({ connId: "c2", resume: true });
  });

  it("nothing resumes when the new connection drops while the backend rebind is in flight", async () => {
    const rebind = deferred<void>();
    io.handlers.transfer_rebind_conn = () => rebind.promise;
    m.holdTransfers(true); // stays queued, so the disconnect pauses it
    m.enqueue(up("a"));
    m.pauseConnTransfers("c1");
    m.holdTransfers(false);
    await settle();
    m.rebindConnTransfers("c1", "c2");
    m.pauseConnTransfers("c2");
    rebind.resolve();
    await settle();
    expect(byName("a")).toMatchObject({ connId: "c2", status: "paused" });
    expect(io.of("sftp_upload")).toEqual([]);
  });

  describe("remote → remote copy", () => {
    const remote = (name: string, dst = "d1") => ({ connId: "c1", dstConnId: dst, direction: "remote" as const, from: `/a/${name}`, to: `/b/${name}`, name });

    it("sftp_remote_copy is called with the target connection; a second copy to the same target file stays queued", async () => {
      io.handlers.sftp_remote_copy = (a: Args) => {
        const d = deferred<void>();
        jobs.set(a.transferId as string, d);
        return d.promise;
      };
      m.enqueue(remote("x"));
      m.enqueue({ ...remote("x"), connId: "c9" });
      // An upload to the same path on the target connection is the same file too
      m.enqueue({ ...up("x", "d1"), to: "/b/x", name: "y" });
      await settle();
      expect(io.of("sftp_remote_copy")).toHaveLength(1);
      expect(io.of("sftp_remote_copy")[0]).toMatchObject({ srcConnId: "c1", dstConnId: "d1", srcPath: "/a/x", dstPath: "/b/x" });
      expect(m.transfers.map((t) => t.status)).toEqual(["running", "queued", "queued"]);
    });

    it("after both connections drop, the copy resumes only once both are back", async () => {
      io.handlers.transfer_rebind_conn = () => undefined;
      io.handlers.sftp_remote_copy = () => new Promise(() => {});
      m.holdTransfers(true); // stays queued, so the disconnect pauses it
      m.enqueue(remote("x"));
      m.pauseConnTransfers("c1");
      m.pauseConnTransfers("d1");
      m.holdTransfers(false);
      m.rebindConnTransfers("c1", "c2");
      await settle();
      expect(byName("x")).toMatchObject({ connId: "c2", dstConnId: "d1", status: "paused" });
      m.rebindConnTransfers("d1", "d2");
      await settle();
      expect(byName("x").status).toBe("running");
      expect(io.of("sftp_remote_copy").at(-1)).toMatchObject({ srcConnId: "c2", dstConnId: "d2" });
    });

    it("without a target connection it does not fall back to a download, it fails", async () => {
      m.enqueue({ ...remote("x"), dstConnId: undefined });
      await settle();
      expect(io.of("sftp_download")).toEqual([]);
      expect(byName("x").status).toBe("error");
    });

    it("bulk actions match the target connection too", async () => {
      io.handlers.sftp_remote_copy = () => Promise.reject("error");
      m.enqueue(remote("x"));
      await settle();
      expect(byName("x").status).toBe("error");
      m.clearFinished("d1");
      expect(m.transfers).toEqual([]);
    });
  });
});

describe("case-insensitive local targets", () => {
  it("two downloads to Windows paths differing only in case do not run at once", async () => {
    settings.transferParallel = 2;
    const down = (to: string) => ({ connId: "c1", direction: "download" as const, from: `/r${to}`, to, name: to });
    m.enqueue(down("C:\\x\\Config.yml"));
    m.enqueue(down("C:\\x\\config.yml"));
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["running", "queued"]);
  });
});

describe("FTP", () => {
  const ftpUp = (name: string, connId = "f1") => ({ ...up(name, connId), ftp: true });
  beforeEach(() => {
    const job = (a: Args) => {
      const d = deferred<void>();
      jobs.set(a.transferId as string, d);
      return d.promise;
    };
    io.handlers.ftp_upload = job;
    io.handlers.ftp_download = job;
    io.handlers.ftp_transfer_cancel = () => undefined;
    io.handlers.ftp_transfer_pause = () => undefined;
  });

  it("starts with ftp commands per the policy; up to transferParallel run per connection", async () => {
    m.enqueue({ ...ftpUp("dir"), policy: "newer" });
    m.enqueue({ connId: "f1", direction: "download", from: "/remote/b", to: "/local/b", name: "b", ftp: true });
    m.enqueue(ftpUp("c"));
    m.enqueue(ftpUp("d", "f2"));
    await settle();
    // The backend pools transfer connections, so FTP follows the same per-connection limit as SFTP (2 by default)
    expect(m.transfers.map((t) => t.status)).toEqual(["running", "running", "queued", "running"]);
    expect(io.of("ftp_upload")[0]).toEqual({
      connId: "f1", localPath: "/local/dir", remotePath: "/remote/dir", transferId: byName("dir").id, policy: "newer", resume: false,
    });
    expect(io.of("ftp_download")).toEqual([
      { connId: "f1", remotePath: "/remote/b", localPath: "/local/b", transferId: byName("b").id, policy: "overwrite", resume: false, parallel: 2 },
    ]);
    expect(io.of("sftp_upload")).toEqual([]);
    await progress(byName("dir").id, 5, 10);
    expect(byName("dir")).toMatchObject({ done: 5, total: 10 });
    jobs.get(byName("dir").id)!.resolve();
    await settle();
    expect(byName("c").status).toBe("running");
  });

  it("cancel sends ftp_transfer_cancel, pause sends ftp_transfer_pause; paused and failed ones resume from their part", async () => {
    m.enqueue(ftpUp("a"));
    m.enqueue(ftpUp("b"));
    await settle();
    const [a, b] = [byName("a"), byName("b")];
    await m.cancelTransfer(a.id);
    expect(io.of("ftp_transfer_cancel")).toEqual([{ transferId: a.id }]);
    expect(io.of("transfer_cancel")).toEqual([]);
    jobs.get(a.id)!.reject("err.sftp.cancelled");
    await settle();
    expect(a.status).toBe("cancelled");
    expect(b.status).toBe("running");
    await m.pauseTransfer(b.id);
    expect(io.of("ftp_transfer_pause")).toEqual([{ transferId: b.id }]);
    expect(io.of("ftp_transfer_cancel")).toHaveLength(1);
    expect(io.of("transfer_pause")).toEqual([]);
    jobs.get(b.id)!.reject("err.transfer.paused");
    await settle();
    expect(b.status).toBe("paused");
    m.resumeTransfer(b.id);
    await settle();
    expect(io.of("ftp_upload").filter((x) => x.transferId === b.id).map((x) => x.resume)).toEqual([false, true]);

    // A cut-off transfer is retried from its part too
    jobs.get(b.id)!.reject("err.ftp.connectionLost");
    await settle();
    expect(b.status).toBe("error");
    m.resumeTransfer(b.id);
    await settle();
    expect(io.of("ftp_upload").filter((x) => x.transferId === b.id).at(-1)).toMatchObject({ resume: true });
    expect(io.of("transfer_discard")).toEqual([]);
  });

  it("a resumed FTP transfer counts speed/ETA from the offset its first progress event reports", async () => {
    m.enqueue(ftpUp("a"));
    await settle();
    const t = byName("a");
    const pauseAndResume = async () => {
      await m.pauseTransfer(t.id);
      jobs.get(t.id)!.reject("err.transfer.paused");
      await settle();
      m.resumeTransfer(t.id);
      await settle();
    };
    await progress(t.id, 500, 1000);
    await pauseAndResume();
    expect(t).toMatchObject({ status: "running", done: 500, resumedDone: 500 });
    // The server could not resume: the backend starts over at 0
    await progress(t.id, 0, 1000);
    await progress(t.id, 300, 1000);
    expect(t).toMatchObject({ done: 300, resumedDone: 0 });
    // Resumed at 300 this time; later events do not move the start
    await pauseAndResume();
    await progress(t.id, 300, 1000);
    await progress(t.id, 600, 1000);
    expect(t).toMatchObject({ done: 600, resumedDone: 300 });
  });
});
