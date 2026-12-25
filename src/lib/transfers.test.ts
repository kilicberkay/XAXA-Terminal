import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import type { Profile } from "./api";
import { deferred, ipc, settle, type Args } from "./test-utils";

const notification = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: () => Promise.resolve(true),
  requestPermission: () => Promise.resolve("granted"),
  sendNotification: notification.send,
}));

import type { Transfer } from "./transfers.svelte";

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
  // Each test loads the module anew: a retry timer left in the old one would start its transfer in a later test
  void m.cancelTransfers(m.transfers.filter((t) => t.retryAt !== null));
  window.dispatchEvent(new Event("pagehide")); // a log write still waiting must not reach the next test
  clearMocks();
  localStorage.clear();
});

const up = (name: string, connId = "c1") => ({ connId, direction: "upload" as const, from: `/local/${name}`, to: `/remote/${name}`, name });
const byName = (name: string) => m.transfers.find((t) => t.name === name)!;
const progress = (transferId: string, done: number, total: number, current = "") => {
  io.emit("transfer-progress", { transferId, done, total, current });
  m.showProgress(); // events close together are drawn together, up to 100 ms later
};

describe("queue", () => {
  it("a batch queued at once is scheduled once, in order", async () => {
    settings.transferParallel = 1;
    let lookups = 0;
    const { app } = await import("./app.svelte");
    // A class instance: $state would copy a plain object's getter
    app.profiles = [new (class { get id() { return `p${++lookups}`; } })() as Profile];
    for (let i = 0; i < 200; i++) m.enqueue(up(`f${i}`));
    await settle();
    // Each pass over the queue looks up the connection's limit once
    expect(lookups).toBeLessThan(5);
    expect(io.of("sftp_upload").map((x) => x.remotePath)).toEqual(["/remote/f0"]);
  });

  it("a progress event does not walk the whole queue again", async () => {
    const t = m.enqueue(up("a"));
    await settle();
    let reads = 0;
    // A class instance: $state would copy a plain object's getter
    m.transfers.push(new (class { id = "x"; connId = "c1"; total = 100; done = 0; retryAt = null; get status() { reads++; return "queued" as const; } })() as Transfer);
    progress(t.id, 0, 100);
    expect(m.transferSummary()).toMatchObject({ active: 1, queued: 1, pct: 0 });
    const first = reads;
    progress(t.id, 50, 100);
    expect(m.transferSummary().pct).toBe(25);
    expect(reads).toBe(first);
  });

  it("progress events of parallel transfers are drawn together ten times a second, the last one at the latest when it ends", async () => {
    vi.useFakeTimers();
    try {
      settings.transferParallel = 2;
      m.enqueue(up("a"));
      m.enqueue(up("b"));
      await vi.advanceTimersByTimeAsync(0);
      const send = (name: string, done: number) => io.emit("transfer-progress", { transferId: byName(name).id, done, total: 100, current: "" });
      const done = () => [byName("a").done, byName("b").done];
      send("a", 10);
      send("b", 20);
      expect(done()).toEqual([10, 0]);
      await vi.advanceTimersByTimeAsync(100);
      expect(done()).toEqual([10, 20]);
      send("a", 30);
      send("a", 40);
      jobs.get(byName("a").id)!.reject("err.fs.denied");
      await vi.advanceTimersByTimeAsync(0);
      expect(byName("a")).toMatchObject({ status: "error", done: 40 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("resuming a paused queue walks it once, not once for each transfer", async () => {
    settings.transferParallel = 2;
    let lookups = 0;
    const { app } = await import("./app.svelte");
    app.profiles = [new (class { get id() { return `p${++lookups}`; } })() as Profile];
    for (let i = 0; i < 100; i++) m.enqueue(up(`f${i}`), undefined, true);
    await settle();
    lookups = 0;
    m.resumeAll("c1");
    expect(lookups).toBeLessThan(5);
    expect(m.transfers.map((t) => t.status).slice(0, 4)).toEqual(["running", "running", "queued", "queued"]);
    m.cancelTransfers([...m.transfers]);
    expect(m.transferLog.map((e) => e.name).slice(0, 2)).toEqual(["f99", "f98"]);
    expect(m.transferLog).toHaveLength(98);
  });

  it("small files get more slots than big ones, unless a limit was set or it is FTP", async () => {
    settings.transferParallel = 2;
    io.handlers.ftp_upload = io.handlers.s3_upload = () => new Promise(() => {});
    const running = (conn: string) => m.transfers.filter((t) => t.connId === conn && t.status === "running").map((t) => t.name);
    const { app } = await import("./app.svelte");
    app.connections.c3 = { profileId: "p3" } as (typeof app.connections)[string];
    app.profiles = [{ id: "p3", maxTransfers: 3 } as Profile];
    for (const [conn, protocol] of [["c1", undefined], ["c2", "ftp"], ["c3", "s3"]] as const) {
      for (let i = 0; i < 3; i++) m.enqueue({ ...up(`${conn}-big${i}`, conn), protocol, total: 5_000_000 });
      for (let i = 0; i < 9; i++) m.enqueue({ ...up(`${conn}-s${i}`, conn), protocol, total: 1000 });
    }
    await settle();
    expect(running("c1")).toEqual(["c1-big0", "c1-big1", "c1-s0", "c1-s1", "c1-s2", "c1-s3", "c1-s4", "c1-s5"]);
    expect(running("c2")).toHaveLength(2);
    expect(running("c3")).toHaveLength(3);
    // A big one does not start in a small one's place
    jobs.get(byName("c1-s0").id)!.resolve();
    await settle();
    expect(running("c1")).toEqual(["c1-big0", "c1-big1", "c1-s1", "c1-s2", "c1-s3", "c1-s4", "c1-s5", "c1-s6"]);
    delete app.connections.c3;
    app.profiles = [];
    settings.transferParallel = 1;
    m.enqueue({ ...up("one", "c4"), total: 10 });
    m.enqueue({ ...up("two", "c4"), total: 10 });
    await settle();
    expect(running("c4")).toEqual(["one"]);
  });

  it("moveTransferTop puts it before all that wait in this queue and keeps its place in its other one", async () => {
    settings.transferParallel = 1;
    m.enqueue(up("run"));
    m.enqueue(up("run2", "c2"));
    await settle();
    m.enqueue(up("a"));
    m.enqueue(up("b"));
    m.enqueue(up("c"));
    const names = () => m.transfers.map((t) => t.name);
    m.moveTransferTop(byName("c").id, "c1");
    expect(names()).toEqual(["run", "run2", "c", "a", "b"]);
    m.moveTransferTop(byName("c").id, "c1");
    m.moveTransferTop(byName("run").id, "c1");
    expect(names()).toEqual(["run", "run2", "c", "a", "b"]);
    m.enqueue(up("x2", "c2"));
    m.enqueue({ ...up("copy"), direction: "remote", dstConnId: "c2" });
    m.moveTransferTop(byName("copy").id, "c1");
    expect(names()).toEqual(["run", "run2", "x2", "copy", "c", "a", "b"]);
  });

  it("a waiting transfer starts whatever happened to the queue in between", async () => {
    settings.transferParallel = 1;
    for (const n of ["a", "b", "c", "d"]) m.enqueue(up(n));
    m.enqueue(up("x", "c2"));
    await settle();
    m.moveTransfer(byName("d").id, -1);
    m.moveTransfer(byName("d").id, -1);
    await m.pauseTransfer(byName("b").id);
    const started = () => io.of("sftp_upload").map((x) => (x.remotePath as string).at(-1));
    jobs.get(byName("a").id)!.resolve();
    await settle();
    expect(started()).toEqual(["a", "x", "d"]);
    m.removeTransfers([byName("a").id]);
    jobs.get(byName("d").id)!.resolve();
    await settle();
    expect(started()).toEqual(["a", "x", "d", "c"]);
    m.resumeTransfer(byName("b").id);
    jobs.get(byName("c").id)!.resolve();
    await settle();
    expect(started()).toEqual(["a", "x", "d", "c", "b"]);
  });

  it("saving the log keeps what another window logged meanwhile", async () => {
    const finish = async (name: string) => {
      const t = m.enqueue(up(name));
      await settle();
      jobs.get(t.id)!.resolve();
      await settle();
    };
    await finish("mine1");
    window.dispatchEvent(new Event("pagehide"));
    await finish("mine2");
    const stored = JSON.parse(localStorage.getItem("xaxa.transferLog")!);
    localStorage.setItem("xaxa.transferLog", JSON.stringify([{ ...stored[0], name: "theirs" }, ...stored]));
    window.dispatchEvent(new StorageEvent("storage", { key: "xaxa.transferLog" }));
    expect(m.transferLog.map((e) => e.name)).toEqual(["mine2", "theirs", "mine1"]);
    window.dispatchEvent(new Event("pagehide"));
    expect(JSON.parse(localStorage.getItem("xaxa.transferLog")!).map((e: { name: string }) => e.name)).toEqual(["mine2", "theirs", "mine1"]);
  });

  it("the log of many small transfers is written once, and at the latest when the page closes", async () => {
    const set = vi.spyOn(Storage.prototype, "setItem");
    try {
      for (let i = 0; i < 20; i++) m.enqueue(up(`f${i}`));
      for (let i = 0; i < 20; i++) {
        await settle();
        jobs.get(byName(`f${i}`).id)!.resolve();
      }
      await settle();
      window.dispatchEvent(new Event("pagehide"));
      expect(set.mock.calls.filter(([k]) => k === "xaxa.transferLog").length).toBeLessThanOrEqual(2);
      expect(JSON.parse(localStorage.getItem("xaxa.transferLog")!)).toHaveLength(20);
    } finally {
      set.mockRestore();
    }
  });

  it("a remote copy that is paused or will be retried on the target connection blocks the mirror delete", () => {
    const job = m.enqueue({ ...up("a"), direction: "remote", dstConnId: "c2" }, undefined, true);
    expect(m.mirrorBlocked("c2")).toBe(true);
    job.status = "error";
    job.retryAt = Date.now() + 500;
    expect(m.mirrorBlocked("c2")).toBe(true);
    job.retryAt = null;
    expect(m.mirrorBlocked("c2")).toBe(false);
  });

  it("a restored transfer without an id does not use a part of another session", async () => {
    await m.restoreTransfer({ profile: "p1", protocol: "ftp", direction: "download", from: "/r/b", to: "/l/b" }, "new");
    expect(byName("b")).toMatchObject({ status: "paused", resume: false });
  });

  it("a restored upload continues the part it left on the server", async () => {
    await m.restoreTransfer({ id: "old-id", profile: "p1", protocol: "ftp", direction: "upload", from: "/l/b", to: "/r/b" }, "new");
    expect(byName("b")).toMatchObject({ id: "old-id", status: "paused", resume: true });
    expect(io.of("transfer_adopt")).toEqual([{ transferId: "old-id", connId: "new" }]);
  });

  it("while a part is checked its bytes count as there, not as transferred now", async () => {
    vi.useFakeTimers();
    try {
      const t = m.enqueue(up("a"));
      await vi.advanceTimersByTimeAsync(0);
      const send = (done: number, checking?: boolean) => io.emit("transfer-progress", { transferId: t.id, done, total: 1_000_000, current: "a", checking });
      send(900_000, true);
      expect(t).toMatchObject({ checking: true, done: 900_000, rate: 0 });
      await vi.advanceTimersByTimeAsync(1_000);
      send(900_000);
      await vi.advanceTimersByTimeAsync(1_000);
      send(910_000);
      expect(t).toMatchObject({ checking: false, resumedDone: 900_000 });
      expect(t.rate).toBeCloseTo(10_000, -1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stores the queue without connection ids and opens it paused on the new connection", async () => {
    m.enqueue(up("a"), undefined, true);
    m.enqueue({ ...up("b"), direction: "download", from: "/remote/b", to: "/local/b" }, undefined, true);
    m.enqueue(up("guest", "temp"), undefined, true);
    const raw = JSON.stringify(m.pendingTransfers((id) => id === "c1" ? "profile" : undefined));
    expect(raw).not.toContain('"c1"');
    expect(raw).not.toContain("guest");
    m.transfers.splice(0);
    for (const item of m.readPending(raw)) await m.restoreTransfer(item, "new");
    expect(m.transfers).toMatchObject([
      { connId: "new", name: "a", status: "paused", resume: true },
      { connId: "new", name: "b", status: "paused", resume: true },
    ]);
    expect(m.readPending(raw.replace("/local/a", "/x/../unsafe"))).toHaveLength(1);
    expect(m.readPending("broken")).toEqual([]);
    await settle();
    expect(io.of("sftp_upload")).toEqual([]);
  });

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
    await io.emit("transfer-scan", { transferId: t.id, files: 9, paths: ["/remote/dir/a"], skipped: 3 });
    // A plan made again after a pause counts the files that are already done as skipped
    await io.emit("transfer-scan", { transferId: t.id, files: 9, paths: ["/remote/dir/a"], skipped: 8 });
    expect(t).toMatchObject({ files: 9, paths: ["/remote/dir/a"], skippedByPolicy: 3 });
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

  it("a profile's maxTransfers caps its own connection; other connections keep the setting", async () => {
    const { app } = await import("./app.svelte");
    const base = { name: "srv", group: null, host: "192.0.2.10", port: 22, username: "u", auth: "password" as const, keyPath: null, jumpProfileId: null, hasSecret: false };
    app.profiles = [{ ...base, id: "p1", maxTransfers: 1 }, { ...base, id: "p2" }];
    app.connections = { c1: { label: "a", profileId: "p1", status: "connected" }, c2: { label: "b", profileId: "p2", status: "connected" } };
    settings.transferParallel = 2;
    for (const n of ["1", "2"]) m.enqueue(up(n));
    for (const n of ["3", "4"]) m.enqueue(up(n, "c2"));
    await settle();
    expect(m.transfers.map((t) => t.status)).toEqual(["running", "queued", "running", "running"]);
    // A cap above the setting is allowed too
    app.profiles[0].maxTransfers = 4;
    jobs.get(byName("3").id)!.resolve();
    await settle();
    expect(byName("2").status).toBe("running");
  });

  it("a changed speed limit is sent in bytes/s; the unlimited default is not sent on startup", async () => {
    await settle();
    expect(io.of("transfer_set_limits")).toEqual([]);
    settings.limitDownKBps = 100;
    settings.limitUpKBps = 2;
    await settle();
    expect(io.of("transfer_set_limits").at(-1)).toEqual({ downloadBps: 102400, uploadBps: 2048 });
  });

  it("the status bar toggle pauses the limits (sends unlimited) and restores them without touching the settings", async () => {
    settings.limitDownKBps = 100;
    settings.limitUpKBps = 2;
    await settle();
    m.speedLimit.paused = true;
    await settle();
    expect(io.of("transfer_set_limits").at(-1)).toEqual({ downloadBps: 0, uploadBps: 0 });
    expect([settings.limitDownKBps, settings.limitUpKBps]).toEqual([100, 2]);
    m.speedLimit.paused = false;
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

  it("S3/WebDAV transfers cannot be paused: no backend call, they keep running or waiting", async () => {
    io.handlers.s3_upload = () => new Promise(() => {});
    settings.transferParallel = 1;
    m.enqueue({ ...up("a"), protocol: "s3" });
    m.enqueue({ ...up("b"), protocol: "webdav" });
    await settle();
    expect(m.canPauseTransfer(byName("a"))).toBe(false);
    await m.pauseTransfer(byName("a").id);
    await m.pauseTransfer(byName("b").id);
    m.pauseAll("c1");
    await settle();
    expect(io.of("transfer_pause")).toEqual([]);
    expect(m.transfers.map((t) => t.status)).toEqual(["running", "queued"]);
    expect(m.canPauseTransfer({ ...byName("a"), protocol: "ftp" })).toBe(true);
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

  it("a server-to-server copy moves in the queue of the connection whose list asks", () => {
    m.holdTransfers(true);
    m.enqueue(up("a1", "c1"));
    m.enqueue({ connId: "c2", dstConnId: "c1", direction: "remote", from: "/x/copy", to: "/y/copy", name: "copy" });
    m.enqueue(up("b1", "c2"));
    m.enqueue(up("a2", "c1"));
    expect(m.transfers.map((t) => t.name)).toEqual(["a1", "copy", "b1", "a2"]);

    // Target list c1: a1, copy, a2. Moving the copy up swaps it with a1, not with source c2's entries.
    m.moveTransfer(byName("copy").id, -1, "c1");
    expect(m.transfers.map((t) => t.name)).toEqual(["copy", "a1", "b1", "a2"]);
    // Source list c2: copy, b1. Moving it down there only passes b1; its place in c1's queue stays first.
    m.moveTransfer(byName("copy").id, 1, "c2");
    expect(m.transfers.map((t) => t.name)).toEqual(["b1", "copy", "a1", "a2"]);
    // Without a connection id the source queue stays the default.
    m.moveTransfer(byName("copy").id, -1);
    expect(m.transfers.map((t) => t.name)).toEqual(["copy", "b1", "a1", "a2"]);
  });

  it("moving a copy in one queue does not shift it in the other connection's queue", () => {
    m.holdTransfers(true);
    m.enqueue(up("a", "c1"));
    m.enqueue({ connId: "c2", dstConnId: "c1", direction: "remote", from: "/x/copy", to: "/y/copy", name: "x" });
    m.enqueue(up("b", "c2"));
    m.enqueue(up("d", "c1"));
    const queue = (connId: string) =>
      m.transfers.filter((t) => t.status === "queued" && (t.connId === connId || t.dstConnId === connId)).map((t) => t.name);
    expect([queue("c1"), queue("c2")]).toEqual([["a", "x", "d"], ["x", "b"]]);

    m.moveTransfer(byName("x").id, 1, "c1");
    expect(m.transfers.map((t) => t.name)).toEqual(["a", "d", "x", "b"]);
    expect([queue("c1"), queue("c2")]).toEqual([["a", "d", "x"], ["x", "b"]]);

    // Up across entries of another connection: only the c1 neighbor passes behind x; c2's [x, b] stays.
    m.moveTransfer(byName("x").id, -1, "c1");
    expect(m.transfers.map((t) => t.name)).toEqual(["a", "x", "d", "b"]);
    expect([queue("c1"), queue("c2")]).toEqual([["a", "x", "d"], ["x", "b"]]);
  });

  it("moving a copy up past another connection's queued item keeps its source queue", () => {
    m.holdTransfers(true);
    m.enqueue(up("a", "c1"));
    m.enqueue(up("b", "c2"));
    m.enqueue({ connId: "c2", dstConnId: "c1", direction: "remote", from: "/x/copy", to: "/y/copy", name: "x" });
    m.enqueue(up("d", "c1"));
    const queue = (connId: string) =>
      m.transfers.filter((t) => t.status === "queued" && (t.connId === connId || t.dstConnId === connId)).map((t) => t.name);
    expect([queue("c1"), queue("c2")]).toEqual([["a", "x", "d"], ["b", "x"]]);

    m.moveTransfer(byName("x").id, -1, "c1");
    expect(m.transfers.map((t) => t.name)).toEqual(["b", "x", "a", "d"]);
    expect([queue("c1"), queue("c2")]).toEqual([["x", "a", "d"], ["b", "x"]]);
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

  it("a limit taken back before the first call answers is sent too", async () => {
    const first = deferred<void>();
    io.handlers.transfer_set_limits = () => first.promise;
    settings.limitDownKBps = 5;
    await settle();
    settings.limitDownKBps = 0;
    await settle();
    expect(io.of("transfer_set_limits").map((x) => x.downloadBps)).toEqual([5120, 0]);
    first.resolve();
  });

  it("the paused limits are shared with the other windows and not kept over a restart", async () => {
    settings.limitDownKBps = 100;
    m.speedLimit.paused = true;
    await settle();
    expect(localStorage.getItem("xaxa.speedLimitPaused")).toBe("1");
    dispatchEvent(new StorageEvent("storage", { key: "xaxa.speedLimitPaused", newValue: null }));
    await settle();
    expect(m.speedLimit.paused).toBe(false);
    expect(io.of("transfer_set_limits").at(-1)).toMatchObject({ downloadBps: 102400 });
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
    const events: unknown[] = [];
    internals.invoke = (cmd, ...rest) => {
      if (cmd === "plugin:event|listen") events.push((rest[0] as Args).event);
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
    expect(events.filter((event) => event === "transfer-scan")).toHaveLength(1);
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

  it("dropConnTransfers logs a failure that was waiting for its automatic retry", async () => {
    m.enqueue(up("a", "c1"));
    await settle();
    jobs.get(byName("a").id)!.reject('err.ftp.busy|{"code":450,"reply":"busy"}');
    await settle();
    expect(byName("a").retryAt).not.toBeNull();
    expect(m.transferLog).toEqual([]);
    await m.dropConnTransfers("c1");
    expect(m.transfers).toEqual([]);
    expect(m.transferLog.map((e) => [e.name, e.status])).toEqual([["a", "error"]]);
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
    expect(["run", "queued", "mine"].map((n) => m.isAutoPaused(byName(n)))).toEqual([true, true, false]);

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
    expect(m.transfers.some((t) => m.isAutoPaused(t))).toBe(false);
  });

  it("a disconnect stops a running S3/WebDAV transfer (they ignore a pause) and restarts it after the reconnect", async () => {
    io.handlers.transfer_cancel = () => undefined;
    io.handlers.transfer_rebind_conn = () => undefined;
    let fail: (e: string) => void = () => {};
    io.handlers.webdav_upload = () => new Promise((_, reject) => (fail = reject));
    m.enqueue({ ...up("a"), protocol: "webdav" });
    await settle();
    m.pauseConnTransfers("c1");
    expect(io.of("transfer_pause")).toEqual([]);
    expect(io.of("transfer_cancel")).toEqual([{ transferId: byName("a").id }]);
    fail("err.sftp.cancelled");
    await settle();
    expect(byName("a").status).toBe("paused");
    expect(m.isAutoPaused(byName("a"))).toBe(true);
    m.rebindConnTransfers("c1", "c2");
    await settle();
    expect(io.of("webdav_upload").at(-1)).toMatchObject({ connId: "c2" });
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

  it.each(["cancel", "pause", "disconnect"])("a %s does not hide that the original file was moved aside", async (stop) => {
    io.handlers.ftp_upload = io.handlers.sftp_upload;
    io.handlers.ftp_transfer_cancel = () => undefined;
    io.handlers.ftp_transfer_pause = () => undefined;
    m.enqueue({ ...up("a"), protocol: "ftp" });
    await settle();
    const { id } = byName("a");
    if (stop === "cancel") await m.cancelTransfer(id);
    else if (stop === "pause") await m.pauseTransfer(id);
    const error = 'err.ftp.originalMoved|{"path":"/remote/.a.bak","error":"err.ftp.notFound"}';
    jobs.get(id)!.reject(error);
    await settle();
    m.pauseConnTransfers("c1");
    expect(byName("a")).toMatchObject({ status: "error", error });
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

    it("moves the history of the remote copy to the new target when the target reconnects", async () => {
      io.handlers.sftp_remote_copy = () => undefined;
      m.enqueue(remote("x"));
      await settle();
      m.rebindConnTransfers("d1", "d2");
      expect(m.transferLog[0]).toMatchObject({ connId: "c1", dstConnId: "d2" });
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
  const ftpUp = (name: string, connId = "f1") => ({ ...up(name, connId), protocol: "ftp" as const });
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
    m.enqueue({ connId: "f1", direction: "download", from: "/remote/b", to: "/local/b", name: "b", protocol: "ftp" });
    m.enqueue(ftpUp("c"));
    m.enqueue(ftpUp("d", "f2"));
    await settle();
    // The backend pools transfer connections, so FTP follows the same per-connection limit as SFTP (2 by default)
    expect(m.transfers.map((t) => t.status)).toEqual(["running", "running", "queued", "running"]);
    expect(io.of("ftp_upload")[0]).toEqual({
      connId: "f1", localPath: "/local/dir", remotePath: "/remote/dir", transferId: byName("dir").id, policy: "newer", resume: false, parallel: 2,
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

  it("a folder download uses at most the profile's maxTransfers sessions", async () => {
    const { app } = await import("./app.svelte");
    const base = { name: "srv", group: null, host: "192.0.2.10", port: 21, username: "u", auth: "password" as const, keyPath: null, jumpProfileId: null, hasSecret: false };
    app.profiles = [{ ...base, id: "p1", protocol: "ftp", maxTransfers: 1 }];
    app.connections = { f1: { label: "a", profileId: "p1", status: "connected" } };
    settings.transferParallel = 4;
    m.enqueue({ connId: "f1", direction: "download", from: "/remote/dir", to: "/local/dir", name: "dir", protocol: "ftp" });
    await settle();
    expect(io.of("ftp_download")[0]).toMatchObject({ parallel: 1 });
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

  it("protocol 'ftp' without the ftp flag still pauses and cancels with ftp commands", async () => {
    m.enqueue({ ...up("a", "f1"), protocol: "ftp" });
    m.enqueue({ ...up("b", "f1"), protocol: "ftp" });
    await settle();
    const [a, b] = [byName("a"), byName("b")];
    expect(io.of("ftp_upload")).toHaveLength(2);
    await m.pauseTransfer(a.id);
    await m.cancelTransfer(b.id);
    expect(io.of("ftp_transfer_pause")).toEqual([{ transferId: a.id }]);
    expect(io.of("ftp_transfer_cancel")).toEqual([{ transferId: b.id }]);
    expect(io.of("transfer_pause")).toEqual([]);
    expect(io.of("transfer_cancel")).toEqual([]);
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

  it("a dropped FTP transfer session is retried after 2 s from its kept part, without an error toast", async () => {
    vi.useFakeTimers();
    try {
      m.enqueue(ftpUp("a"));
      await settle();
      const t = byName("a");
      jobs.get(t.id)!.reject('err.ftp.connectionLost|{"error":"reset"}');
      await settle();
      expect(t).toMatchObject({ status: "error", attempt: 0, retryAt: Date.now() + 2_000 });
      expect(toasts.filter((x) => x.kind === "error")).toEqual([]);
      vi.advanceTimersByTime(2_000);
      await settle();
      expect(t).toMatchObject({ status: "running", attempt: 1 });
      expect(io.of("ftp_upload")).toHaveLength(2);
      expect(io.of("ftp_upload")[1]).toMatchObject({ transferId: t.id, resume: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("failures", () => {
  const busy = 'err.ftp.busy|{"code":421,"reply":"Too many users"}';
  const transferToasts = () => toasts.filter((x) => x.kind === "error").map((x) => x.message);

  it("the raw backend error is stored (and logged); the toast shows the translated kind", async () => {
    m.enqueue(up("a"));
    await settle();
    jobs.get(byName("a").id)!.reject("err.fs.denied");
    await settle();
    expect(byName("a")).toMatchObject({ status: "error", error: "err.fs.denied", retryAt: null, attempt: 0 });
    expect(m.transferLog[0]).toMatchObject({ status: "error", error: "err.fs.denied" });
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "a: Permission denied" });
  });

  it("a transient error is retried automatically after 2 s, 8 s and 30 s, resuming; only the final failure is reported", async () => {
    vi.useFakeTimers();
    try {
      m.enqueue(up("a"));
      await settle();
      const t = byName("a");
      for (const [i, delay] of [2_000, 8_000, 30_000].entries()) {
        jobs.get(t.id)!.reject(busy);
        await settle();
        expect(t).toMatchObject({ status: "error", error: busy, attempt: i, retryAt: Date.now() + delay });
        expect(transferToasts()).toEqual([]);
        expect(m.transferLog).toEqual([]);
        vi.advanceTimersByTime(delay - 1);
        await settle();
        expect(t.status).toBe("error");
        vi.advanceTimersByTime(1);
        await settle();
        expect(t).toMatchObject({ status: "running", attempt: i + 1, retryAt: null, error: null });
        expect(io.of("sftp_upload").at(-1)).toMatchObject({ transferId: t.id, resume: true });
      }
      jobs.get(t.id)!.reject(busy);
      await settle();
      expect(t).toMatchObject({ status: "error", attempt: 3, retryAt: null });
      expect(transferToasts()).toEqual(["a: Server busy"]);
      expect(m.transferLog).toHaveLength(1);
      vi.advanceTimersByTime(60_000);
      await settle();
      expect(io.of("sftp_upload")).toHaveLength(4);
      // A manual retry starts the automatic budget over
      m.resumeTransfer(t.id);
      await settle();
      expect(t).toMatchObject({ status: "running", attempt: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("space is retried once after 30 s, locked twice; permanent errors never", async () => {
    vi.useFakeTimers();
    try {
      for (const n of ["space", "locked", "denied"]) m.enqueue(up(n, n));
      await settle();
      jobs.get(byName("space").id)!.reject('err.sftp.noSpace|{"code":4,"reply":"no space"}');
      jobs.get(byName("locked").id)!.reject('err.fs.locked|{"error":"in use"}');
      jobs.get(byName("denied").id)!.reject('err.ftp.denied|{"code":550,"reply":"denied"}');
      await settle();
      expect(m.transfers.map((t) => t.retryAt && t.retryAt - Date.now())).toEqual([30_000, 2_000, null]);
      vi.advanceTimersByTime(2_000);
      await settle();
      jobs.get(byName("locked").id)!.reject('err.fs.locked|{"error":"in use"}');
      await settle();
      expect(byName("locked").retryAt! - Date.now()).toBe(8_000);
      vi.advanceTimersByTime(28_000);
      await settle();
      jobs.get(byName("space").id)!.reject('err.sftp.noSpace|{"code":4,"reply":"no space"}');
      jobs.get(byName("locked").id)!.reject('err.fs.locked|{"error":"in use"}');
      await settle();
      expect(m.transfers.map((t) => [t.status, t.attempt, t.retryAt])).toEqual([["error", 1, null], ["error", 2, null], ["error", 0, null]]);
      const calls = (id: string) => io.of("sftp_upload").filter((a) => a.transferId === id).length;
      expect(["space", "locked", "denied"].map((n) => calls(byName(n).id))).toEqual([2, 3, 1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a drop after new progress starts the tries over; drops at the same place use them up", async () => {
    vi.useFakeTimers();
    try {
      const t = m.enqueue(up("big"));
      await settle();
      const drop = async (done: number) => {
        progress(t.id, Math.min(done - 1, t.done), 1_000);
        progress(t.id, done, 1_000);
        jobs.get(t.id)!.reject("err.sftp.timeout");
        await settle();
      };
      for (const done of [100, 200, 300, 400, 500]) {
        await drop(done);
        expect(t).toMatchObject({ attempt: 0, retryAt: Date.now() + 2_000 });
        await vi.advanceTimersByTimeAsync(2_000);
        expect(t.status).toBe("running");
      }
      for (const delay of [8_000, 30_000]) {
        await drop(500);
        expect(t.retryAt).toBe(Date.now() + delay);
        await vi.advanceTimersByTimeAsync(delay);
      }
      await drop(500);
      expect(t).toMatchObject({ status: "error", retryAt: null });
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a transfer that fails again and again", () => {
    /** Fails run after run; run(i) gives where it begins, where it ends and the file size. Returns the number of runs */
    const failing = async (run: (i: number) => [start: number, end: number, total?: number] | null, t = m.enqueue(up("big"))) => {
      await settle();
      for (let i = 0; i < 2_000; i++) {
        const r = run(i);
        if (!r) return i;
        const [start, end, total = 1_000_000_000] = r;
        progress(t.id, start, total);
        progress(t.id, end, total);
        jobs.get(t.id)!.reject("err.sftp.timeout");
        await settle();
        if (t.retryAt === null) return i + 1;
        await vi.advanceTimersByTimeAsync(t.retryAt - Date.now());
      }
      return Infinity;
    };
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("gives up after 4 runs when each one starts from zero and ends near the end", async () => {
      const ends = [0.98, 0.991, 0.985, 0.995, 0.982, 0.993];
      expect(await failing((i) => [0, ends[i % ends.length] * 1e9])).toBe(4);
      expect(byName("big")).toMatchObject({ status: "error", retryAt: null });
      // The same when only the end of the run was reported
      expect(await failing((i) => [ends[i % ends.length] * 1e9, ends[i % ends.length] * 1e9], m.enqueue(up("one")))).toBe(4);
    });

    it("gives up when runs from zero end a little further each time", async () => {
      expect(await failing((i) => [0, 980_000_000 + i * 10_000])).toBe(4);
      expect(await failing((i) => [0, 100_000_000 + i * 5_000_000], m.enqueue(up("low")))).toBe(4);
      expect(await failing((i) => [0, Math.min(1e9, 1_000_000 * 1.1 ** i)], m.enqueue(up("steep")))).toBeLessThan(100);
    });

    it("gets a large file through a line that drops 200 times while each run goes on from the kept part", async () => {
      expect(await failing((i) => (i < 200 ? [i * 2_000_000, (i + 1) * 2_000_000] : null))).toBe(200);
      const t = byName("big");
      jobs.get(t.id)!.resolve();
      await settle();
      expect(t.status).toBe("done");
    });

    it("a changed source counts from its own bytes, one that grows before every run ends too", async () => {
      // The new version starts from zero, then goes on from its kept part far below the old count
      const runs = (i: number): [number, number, number] | null =>
        i < 1 ? [0, 900_000_000, 1e9] : i < 40 ? [(i - 1) * 2e7, i * 2e7, 2e9] : null;
      expect(await failing(runs)).toBe(40);
      expect(await failing((i) => [0, 980_000_000 + i * 1e8, 1e9 + i * 1e8], m.enqueue(up("log")))).toBe(4);
    });

    it("a manual retry starts the count over", async () => {
      const t = m.enqueue(up("big"));
      expect(await failing(() => [0, 9e8], t)).toBe(4);
      m.restartTransfer(t.id);
      expect(await failing((i) => (i < 30 ? [i * 2e7, (i + 1) * 2e7] : null), t)).toBe(30);
    });
  });

  it("cancel, pause, remove and a disconnect each stop a pending automatic retry", async () => {
    vi.useFakeTimers();
    try {
      io.handlers.transfer_pause = () => undefined;
      for (const n of ["c", "p", "r", "d"]) m.enqueue(up(n, n));
      await settle();
      for (const n of ["c", "p", "r", "d"]) jobs.get(byName(n).id)!.reject(busy);
      await settle();
      await m.cancelTransfer(byName("c").id);
      await m.pauseTransfer(byName("p").id);
      m.removeTransfers([byName("r").id]);
      m.pauseConnTransfers("d");
      expect(byName("c")).toMatchObject({ status: "cancelled", retryAt: null });
      expect(byName("p")).toMatchObject({ status: "paused", retryAt: null, resume: true, error: null });
      expect(m.transfers.some((t) => t.name === "r")).toBe(false);
      expect(byName("d")).toMatchObject({ status: "paused", retryAt: null, resume: true });
      expect(m.transferLog.map((e) => [e.name, e.status])).toEqual([["r", "error"], ["c", "cancelled"]]);
      vi.advanceTimersByTime(60_000);
      await settle();
      expect(io.of("sftp_upload")).toHaveLength(4);
      expect(transferToasts()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("failures less than 3 s apart share one toast and one OS notification; a later one gets its own", async () => {
    vi.useFakeTimers();
    try {
      (await import("./app.svelte")).app.vault = "unlocked";
      settings.notifyTransfer = true;
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      notification.send.mockReset();
      for (const n of ["a", "b", "c", "d"]) m.enqueue(up(n, n));
      await settle();
      jobs.get(byName("a").id)!.reject("err.fs.denied");
      await settle();
      expect(transferToasts()).toEqual(["a: Permission denied"]);
      vi.advanceTimersByTime(2_500);
      jobs.get(byName("b").id)!.reject("boom");
      await settle();
      // Each failure extends the window: c is 5 s after a but 2.5 s after b
      vi.advanceTimersByTime(2_500);
      await settle(200);
      expect(notification.send).not.toHaveBeenCalled();
      jobs.get(byName("c").id)!.reject("err.fs.notFound");
      await settle();
      expect(transferToasts()).toEqual(["3 transfers failed"]);
      vi.advanceTimersByTime(2_999);
      await settle(200);
      expect(notification.send).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      await settle(200);
      expect(notification.send).toHaveBeenCalledOnce();
      expect(notification.send).toHaveBeenCalledWith({ title: "3 transfers failed", body: "Open the transfer list for details." });
      jobs.get(byName("d").id)!.reject("boom");
      await settle();
      expect(transferToasts()).toEqual(["3 transfers failed", "d: boom"]);
      vi.advanceTimersByTime(3_000);
      await settle(200);
      expect(notification.send).toHaveBeenLastCalledWith({ title: "d", body: "boom" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("successes share one OS notification sent when the queue goes idle", async () => {
    (await import("./app.svelte")).app.vault = "unlocked";
    settings.notifyTransfer = true;
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    notification.send.mockReset();
    for (const n of ["a", "b", "c"]) m.enqueue(up(n, n));
    await settle();
    jobs.get(byName("a").id)!.resolve();
    jobs.get(byName("b").id)!.resolve();
    await settle(200);
    expect(notification.send).not.toHaveBeenCalled();
    jobs.get(byName("c").id)!.resolve();
    await settle(200);
    expect(notification.send).toHaveBeenCalledOnce();
    expect(notification.send).toHaveBeenCalledWith({ title: "3 transfers completed", body: "File transfer finished" });
    m.enqueue(up("d"));
    await settle();
    jobs.get(byName("d").id)!.resolve();
    await settle(200);
    expect(notification.send).toHaveBeenCalledTimes(2);
    expect(notification.send).toHaveBeenLastCalledWith({ title: "d", body: "File transfer finished" });
  });
});

describe("activity history", () => {
  it("one entry per batch with a count; a lone transfer keeps its own name", async () => {
    (await import("./app.svelte")).app.vault = "unlocked";
    const { history } = await import("./history.svelte");
    history.loaded = true;
    history.events.splice(0);
    const events = () =>
      history.events.filter((e) => e.type.startsWith("transfer.")).map(({ type, label, target, count }) => ({ type, label, target, count }));
    for (const n of ["a", "b", "c"]) m.enqueue(up(n));
    await settle();
    jobs.get(byName("a").id)!.resolve();
    jobs.get(byName("b").id)!.resolve();
    await settle();
    expect(events()).toEqual([]);
    jobs.get(byName("c").id)!.resolve();
    await settle();
    expect(events()).toEqual([{ type: "transfer.done", label: "c", target: "↑", count: 3 }]);
    m.enqueue(up("d"));
    m.enqueue(up("e"));
    await settle();
    jobs.get(byName("d").id)!.resolve();
    jobs.get(byName("e").id)!.reject("boom");
    await settle();
    expect(events().slice(1)).toEqual([
      { type: "transfer.done", label: "d", target: "↑", count: undefined },
      { type: "transfer.fail", label: "e", target: "↑", count: undefined },
    ]);
  });
});

describe("partial folder transfers", () => {
  const items = [
    { rel: "a/b.php", error: "err.fs.denied" },
    { rel: "c.txt", error: 'err.sftp.noSpace|{"code":4,"reply":"full"}' },
    { rel: "d.txt", error: "err.fs.denied" },
  ];
  const skipped = JSON.stringify({ count: 3, names: "b.php, c.txt, d.txt", items: JSON.stringify(items) });

  async function failFolder(t: Parameters<Mod["enqueue"]>[0]) {
    m.enqueue({ ...t, policy: "skip" }, vi.fn());
    await settle();
    jobs.get(byName(t.name).id)!.reject(`err.sftp.skipped|${skipped}`);
    await settle();
    return byName(t.name);
  }

  it("retrying chosen items queues single-file uploads under the POSIX roots; the parent keeps the rest", async () => {
    const parent = await failFolder({ connId: "c1", direction: "upload", from: "/local/dir", to: "/remote/dir", name: "dir" });
    expect(toasts.at(-1)!.message).toBe("dir: Some items failed");
    m.retryFailedItems(parent.id, ["a/b.php", "missing"]);
    await settle();
    expect(byName("a/b.php")).toMatchObject({ connId: "c1", direction: "upload", policy: "skip", from: "/local/dir/a/b.php", to: "/remote/dir/a/b.php", resume: false });
    expect(io.of("sftp_upload").at(-1)).toMatchObject({ localPath: "/local/dir/a/b.php", remotePath: "/remote/dir/a/b.php" });
    const { failedItems, classify } = await import("./transferErrors");
    expect(failedItems(parent.error).map((i) => i.rel)).toEqual(["c.txt", "d.txt"]);
    expect(JSON.parse(parent.error!.slice(parent.error!.indexOf("|") + 1))).toMatchObject({ count: 2, names: "c.txt, d.txt" });
    expect(classify(parent.error!).kind).toBe("partial");
    m.retryFailedItems(parent.id);
    expect(m.transfers.map((t) => t.name)).toEqual(["dir", "a/b.php", "c.txt", "d.txt"]);
    expect(parent).toMatchObject({ status: "done", error: null, retried: 3 });
  });

  it("a parent with failures beyond the listed items stays with the remaining count", async () => {
    const parent = await failFolder({ connId: "c1", direction: "upload", from: "/local/dir", to: "/remote/dir", name: "dir" });
    // 800 failed, only the first 3 are listed (backend cap / entries failedItems drops)
    parent.error = `err.sftp.skipped|${JSON.stringify({ count: 800, names: "b.php, c.txt, d.txt", items: JSON.stringify(items) })}`;
    m.retryFailedItems(parent.id);
    expect(m.transfers.map((t) => t.name)).toEqual(["dir", "a/b.php", "c.txt", "d.txt"]);
    const { failedItems, classify } = await import("./transferErrors");
    expect(classify(parent.error).kind).toBe("partial");
    expect(failedItems(parent.error)).toEqual([]);
    expect(JSON.parse(parent.error.slice(parent.error.indexOf("|") + 1))).toMatchObject({ count: 797, names: "" });
  });

  it("entries skipped for an unsafe name or special entry are never retried", async () => {
    m.enqueue({ ...up("dir"), policy: "skip" });
    await settle();
    const list = [
      { rel: "README", error: 'err.fs.unsafeName|{"name":"README"}' },
      { rel: "x", error: "err.fs.notUtf8" },
      { rel: "node_modules/.bin/next", error: "err.fs.special" },
      items[0],
    ];
    jobs.get(byName("dir").id)!.reject(`err.sftp.skipped|${JSON.stringify({ count: 4, names: "README, x, next", items: JSON.stringify(list) })}`);
    await settle();
    const parent = byName("dir");
    m.retryFailedItems(parent.id, ["README", "x", "node_modules/.bin/next"]);
    m.retryFailedItems(parent.id);
    expect(m.transfers.map((t) => t.name)).toEqual(["dir", "a/b.php"]);
    const { failedItems } = await import("./transferErrors");
    expect(failedItems(parent.error).map((i) => i.rel)).toEqual(["README", "x", "node_modules/.bin/next"]);
  });

  it("retryFailed retries only a partial job's failed items; other failures resume", async () => {
    settings.transferParallel = 5;
    const parent = await failFolder({ connId: "c1", direction: "upload", from: "/local/dir", to: "/remote/dir", name: "dir" });
    m.enqueue(up("plain"));
    await settle();
    jobs.get(byName("plain").id)!.reject("err.fs.denied");
    await settle();
    const uploads = io.of("sftp_upload").length;
    m.retryFailed("c1");
    await settle();
    expect(parent).toMatchObject({ status: "done", error: null, retried: 3 });
    expect(m.transfers.map((t) => t.name)).toEqual(["dir", "plain", "a/b.php", "c.txt", "d.txt"]);
    const started = io.of("sftp_upload").slice(uploads).map((a) => a.localPath);
    expect(started).not.toContain("/local/dir");
    expect(started).toContain("/local/plain");
    expect(byName("plain")).toMatchObject({ status: "running", resume: true });
  });

  it("a Windows local target gets backslash paths", async () => {
    const parent = await failFolder({ connId: "c1", direction: "download", from: "/srv/dir", to: "C:\\Users\\x\\dir", name: "dir" });
    m.retryFailedItems(parent.id, ["a/b.php"]);
    expect(byName("a/b.php")).toMatchObject({ direction: "download", from: "/srv/dir/a/b.php", to: "C:\\Users\\x\\dir\\a\\b.php" });
  });
});

describe("queue management", () => {
  it("restartTransfer runs a failed transfer again from zero", async () => {
    m.enqueue(up("a"));
    await settle();
    const t = byName("a");
    await progress(t.id, 40, 100);
    jobs.get(t.id)!.reject('err.ftp.cannotResume|{"code":554,"reply":"REST not supported"}');
    await settle();
    m.restartTransfer(t.id);
    await settle();
    expect(t).toMatchObject({ status: "running", done: 0, resume: false });
    expect(io.of("sftp_upload").at(-1)).toMatchObject({ transferId: t.id, resume: false });
  });

  it("restarting a cancelled transfer still calls its completion callback", async () => {
    const onDone = vi.fn();
    m.enqueue(up("1"));
    m.enqueue(up("2"));
    m.enqueue(up("a"), onDone);
    await settle();
    const t = byName("a");
    await m.cancelTransfer(t.id);
    expect(t.status).toBe("cancelled");
    m.restartTransfer(t.id);
    jobs.get(byName("1").id)!.resolve();
    await settle();
    expect(t.status).toBe("running");
    jobs.get(t.id)!.resolve();
    await settle();
    expect(t.status).toBe("done");
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("after going idle, the overall progress does not include finished jobs of the previous connection", async () => {
    vi.useFakeTimers();
    try {
      const old = m.enqueue({ ...up("old"), total: 900 });
      await settle();
      jobs.get(old.id)!.resolve();
      await settle();
      vi.advanceTimersByTime(100);
      const next = m.enqueue({ ...up("next", "c2"), total: 100 });
      await settle();
      await progress(next.id, 20, 100);
      expect(m.transferSummary().pct).toBe(20);
    } finally {
      vi.useRealTimers();
    }
  });

  it("transferSummary pct ignores paused jobs and unknown sizes and doesn't drop when a big job finishes", async () => {
    settings.transferParallel = 2;
    m.enqueue(up("big"));
    m.enqueue(up("small"));
    m.enqueue(up("q"));
    m.enqueue(up("held"), undefined, true);
    m.enqueue(up("old", "c2"));
    await settle();
    // A job done before the current batch doesn't count
    jobs.get(byName("old").id)!.resolve();
    await progress(byName("old").id, 5_000, 5_000);
    await settle();
    byName("held").total = 1_000_000;
    await progress(byName("big").id, 900, 1_000);
    await progress(byName("small").id, 0, 100);
    // The queued job's size is still unknown (0) and the paused one is left out
    expect(m.transferSummary("c1").pct).toBeCloseTo((900 / 1_100) * 100);
    jobs.get(byName("big").id)!.resolve();
    await settle();
    expect(m.transferSummary("c1").pct).toBeCloseTo((1_000 / 1_100) * 100);
    jobs.get(byName("small").id)!.resolve();
    jobs.get(byName("q").id)!.resolve();
    await settle();
    // Idle: no progress to show
    expect(m.transferSummary("c1").pct).toBe(0);
  });

  it("a queued job's size given at enqueue counts toward pct before it starts; progress events replace it", async () => {
    settings.transferParallel = 1;
    m.enqueue({ ...up("a"), total: 100 });
    m.enqueue({ ...up("b"), total: 900 });
    await settle();
    expect(byName("b")).toMatchObject({ status: "queued", done: 0, total: 900 });
    await progress(byName("a").id, 100, 100);
    expect(m.transferSummary("c1").pct).toBeCloseTo(10);
    await progress(byName("a").id, 60, 120);
    expect(byName("a").total).toBe(120);
  });

  it("a full log drops its oldest completed entries first, so failures are kept", async () => {
    const entry = (name: string, status: "done" | "error") =>
      ({ connId: "c1", direction: "upload", name, from: "/l", to: "/r", status, error: status === "error" ? "x" : null,
        startedAt: 0, done: 0, resumedDone: 0, total: 0, at: 0 }) as const;
    const finish = async (name: string) => {
      m.enqueue(up(name));
      await settle();
      jobs.get(byName(name).id)!.resolve();
      await settle();
    };
    m.transferLog.push(...Array.from({ length: 99 }, (_, i) => entry(`ok${i}`, "done")), entry("oldFail", "error"));
    await finish("new");
    expect(m.transferLog).toHaveLength(100);
    expect(m.transferLog[0].name).toBe("new");
    expect(m.transferLog.at(-1)!.name).toBe("oldFail");
    expect(m.transferLog.some((e) => e.name === "ok98")).toBe(false);
    // Only failures left: the oldest one goes, never the entry just added
    m.transferLog.splice(0, 100, ...Array.from({ length: 100 }, (_, i) => entry(`f${i}`, "error")));
    await finish("new2");
    expect(m.transferLog).toHaveLength(100);
    expect([m.transferLog[0].name, m.transferLog.at(-1)!.name]).toEqual(["new2", "f98"]);
  });

  it("removeTransfers skips active ones; clearTransfers picks done or failed", async () => {
    for (const n of ["ok", "bad", "run"]) m.enqueue(up(n, n));
    await settle();
    jobs.get(byName("ok").id)!.resolve();
    jobs.get(byName("bad").id)!.reject("x");
    await settle();
    m.removeTransfers(m.transfers.map((t) => t.id).filter((id) => id !== byName("bad").id));
    expect(m.transfers.map((t) => t.name)).toEqual(["bad", "run"]);
    m.clearTransfers("bad", "done");
    expect(m.transfers.map((t) => t.name)).toEqual(["bad", "run"]);
    m.clearTransfers("bad", "failed");
    expect(m.transfers.map((t) => t.name)).toEqual(["run"]);
  });

  it("transferSummary counts per state and derives the rate and ETA from running transfers", async () => {
    vi.useFakeTimers();
    try {
      for (const n of ["run", "q"]) m.enqueue(up(n));
      m.enqueue(up("held"), undefined, true);
      m.enqueue(up("ok", "c2"));
      m.enqueue(up("bad", "c2"));
      m.enqueue({ ...up("part", "c3"), skippedByPolicy: 2 });
      await settle();
      jobs.get(byName("ok").id)!.resolve();
      jobs.get(byName("bad").id)!.reject("err.fs.denied");
      jobs.get(byName("part").id)!.reject('err.sftp.skipped|{"count":1,"names":"x","items":"[]"}');
      await settle();
      const run = byName("run");
      await progress(run.id, 0, 10_000);
      vi.advanceTimersByTime(1_000);
      await progress(run.id, 1_000, 10_000);
      // The real speed from the first second on, although the average runs over about five
      expect(run.rate).toBeCloseTo(1_000);
      expect(byName("part").skippedByPolicy).toBe(2);
      expect(m.transferSummary()).toEqual({ active: 2, queued: 0, paused: 1, failed: 1, partial: 1, done: 1, pct: 10, rate: run.rate, eta: 9_000 / run.rate });
      expect(m.transferSummary("c1")).toMatchObject({ active: 2, failed: 0, done: 0 });
      jobs.get(run.id)!.resolve();
      await settle();
      expect(run.rate).toBe(0);
      expect(m.transferSummary("c1")).toMatchObject({ rate: 0, eta: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("the speed of a transfer that gets no data falls to zero; time elapsed adds up over a pause", async () => {
    vi.useFakeTimers();
    try {
      const t = m.enqueue(up("slow"));
      await vi.advanceTimersByTimeAsync(1);
      await progress(t.id, 0, 10_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await progress(t.id, 1_000, 10_000);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(t.rate).toBeLessThan(500);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(t).toMatchObject({ rate: 0, stalled: true });
      await progress(t.id, 2_000, 10_000);
      expect(t.stalled).toBe(false);
      expect(t.rate).toBeGreaterThan(0);

      io.handlers.transfer_pause = () => undefined;
      void m.pauseTransfer(t.id);
      jobs.get(t.id)!.reject("err.transfer.paused");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.status).toBe("paused");
      expect(t.elapsed).toBeGreaterThanOrEqual(19_000);
      expect(t.elapsed).toBeLessThan(20_000);
      m.resumeTransfer(t.id);
      await vi.advanceTimersByTimeAsync(5_000);
      jobs.get(t.id)!.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(t.elapsed).toBeGreaterThanOrEqual(24_000);
      expect(t.elapsed).toBeLessThan(25_100);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an ended transfer is announced to the panes; clearing leaves one that waits for its automatic retry", async () => {
    const ended: unknown[] = [];
    const listen = (e: Event) => ended.push((e as CustomEvent).detail);
    window.addEventListener(m.TRANSFER_END, listen);
    try {
      m.enqueue(up("a"));
      const b = m.enqueue(up("b"));
      await settle();
      m.transfers[0].connId = "c2"; // a reconnect moved it
      jobs.get(m.transfers[0].id)!.resolve();
      jobs.get(b.id)!.reject("err.ftp.busy");
      await settle();
      expect(ended[0]).toEqual({ connId: "c2", to: "/remote/a" });
      expect(b.retryAt).not.toBeNull();
      m.clearTransfers("c1", "finished");
      expect(m.transfers.map((t) => t.name)).toEqual(["a", "b"]);
    } finally {
      window.removeEventListener(m.TRANSFER_END, listen);
    }
  });

  it("a long queue is counted at most every 250 ms, and its last change always is", async () => {
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 600; i++) m.enqueue(up(`f${i}`), undefined, true);
      vi.advanceTimersByTime(1_000);
      expect(m.transferSummary().paused).toBe(600);
      m.transfers[0].status = "done";
      expect(m.transferSummary().paused).toBe(600);
      m.transfers[1].status = "done";
      vi.advanceTimersByTime(250);
      expect(m.transferSummary()).toMatchObject({ paused: 598, done: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("transferSummary returns eta=null when total is unknown and clamps oversized transfers", async () => {
    vi.useFakeTimers();
    try {
      const a = m.enqueue(up("stream"));
      await settle();
      await progress(a.id, 0, 0);
      vi.advanceTimersByTime(1_000);
      await progress(a.id, 2_000, 0);
      expect(a.rate).toBeGreaterThan(0);
      expect(m.transferSummary("c1")).toMatchObject({ pct: 0, eta: null });

      m.enqueue({ ...up("queued"), total: 10_000 });
      await progress(a.id, 15_000, 1_000);
      const sum = m.transferSummary("c1");
      expect(sum.pct).toBeCloseTo((1_000 / 11_000) * 100);
      expect(sum.eta).toBeCloseTo(10_000 / a.rate);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a WebDAV upload that finds its target taken can overwrite it; only a lost answer makes the retry check for its own file", async () => {
    vi.useFakeTimers();
    try {
      const calls: { ok: () => void; fail: (e: string) => void }[] = [];
      io.handlers.webdav_upload = () => new Promise<void>((ok, fail) => calls.push({ ok, fail }));
      const sent = () => io.of("webdav_upload").map((x) => [x.etag, x.retry]);
      const t = m.enqueue({ ...up("w"), protocol: "webdav", etag: "" });
      const next = m.enqueue({ ...up("w"), protocol: "webdav", etag: "" });
      await vi.advanceTimersByTimeAsync(10);
      await progress(t.id, 100, 100);
      calls[0].fail("err.http.connection|{}");
      await vi.advanceTimersByTimeAsync(10);
      // The second job for the same file may run now; it finds another file there
      calls[1].fail("err.fs.exists");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(sent()).toEqual([["", false], ["", false], ["", true]]);
      expect(m.canOverwrite(next)).toBe(true);
      expect(m.canOverwrite(t)).toBe(false);
      calls[2].ok();
      await vi.advanceTimersByTimeAsync(10);
      expect(t.status).toBe("done");
      // The stored file has a new ETag: the job that waits for it does not check the old one
      expect(next.etag).toBeUndefined();

      const taken = m.enqueue({ ...up("x"), protocol: "webdav", etag: "e1" });
      await vi.advanceTimersByTimeAsync(10);
      calls[3].fail("err.fs.exists");
      await vi.advanceTimersByTimeAsync(10);
      m.overwriteTransfer(taken.id);
      await vi.advanceTimersByTimeAsync(10);
      expect(sent().at(-1)).toEqual([undefined, false]);
      calls[4].ok();
      await vi.advanceTimersByTimeAsync(10);
      expect(taken.status).toBe("done");

      // Cut off before everything was sent: the server cannot have stored it
      const cut = m.enqueue({ ...up("y"), protocol: "webdav", etag: "" });
      await vi.advanceTimersByTimeAsync(10);
      await progress(cut.id, 40, 100);
      calls[5].fail("err.http.connection|{}");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(sent().at(-1)).toEqual(["", false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a cancelled or failed WebDAV upload says so when a part of the file is left on the server", async () => {
    vi.useFakeTimers();
    try {
      let left = true;
      let fail: (e: string) => void = () => {};
      io.handlers.webdav_upload = () => new Promise<void>((_, reject) => (fail = reject));
      io.handlers.webdav_upload_left = () => left;
      io.handlers.transfer_cancel = () => fail("err.sftp.cancelled");
      const notes = () => toasts.filter((x) => x.message.includes("incomplete")).map((x) => x.message.split(":")[0]);
      const start = async (name: string) => {
        const t = m.enqueue({ ...up(name), protocol: "webdav", etag: "" });
        await vi.advanceTimersByTimeAsync(10);
        return t;
      };
      const a = await start("a");
      await m.cancelTransfer(a.id);
      await vi.advanceTimersByTimeAsync(10);
      expect(io.of("webdav_upload_left")).toEqual([{ connId: "c1", remotePath: a.to, transferId: a.id }]);
      expect(notes()).toEqual(["a"]);

      // Only once the retries are over, or when the user ends them
      await start("b");
      fail("err.http.connection|{}");
      await vi.advanceTimersByTimeAsync(10);
      expect(io.of("webdav_upload_left")).toHaveLength(1);
      await m.cancelTransfer(byName("b").id);
      await vi.advanceTimersByTimeAsync(10);
      expect(notes()).toEqual(["a", "b"]);
      await start("c");
      fail("err.ftp.denied|{}");
      await vi.advanceTimersByTimeAsync(10);
      expect(notes()).toEqual(["a", "b", "c"]);

      left = false;
      const d = await start("d");
      await m.cancelTransfer(d.id);
      await vi.advanceTimersByTimeAsync(10);
      expect(io.of("webdav_upload_left")).toHaveLength(4);
      expect(notes()).toEqual(["a", "b", "c"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the file a WebDAV server keeps when it could not get its final name, and tries again", async () => {
    vi.useFakeTimers();
    try {
      const kept = 'err.webdav.moveKept|{"name":".xaxa-1.part","cause":"HTTP 500"}';
      let tries = 0;
      io.handlers.webdav_upload = () => (tries++, Promise.reject(kept));
      io.handlers.webdav_upload_left = () => Promise.reject(kept);
      const named = () => toasts.filter((x) => x.message.includes(".xaxa-1.part"));
      const t = m.enqueue({ ...up("a"), protocol: "webdav", etag: '"1"' });
      await vi.advanceTimersByTimeAsync(10);
      expect(byName("a").retryAt).not.toBeNull();
      expect(named()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(40_100);
      expect(tries).toBe(4);
      expect(byName("a")).toMatchObject({ id: t.id, status: "error", retryAt: null });
      expect(named()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a new S3 object is marked as new until an answer is lost or another job has stored it", async () => {
    vi.useFakeTimers();
    try {
      const calls: { ok: () => void; fail: (e: string) => void }[] = [];
      io.handlers.s3_upload = () => new Promise<void>((ok, fail) => calls.push({ ok, fail }));
      const isNew = () => io.of("s3_upload").map((x) => x.isNew);
      const t = m.enqueue({ ...up("s"), protocol: "s3", etag: "" });
      await vi.advanceTimersByTimeAsync(10);
      await progress(t.id, 100, 100);
      calls[0].fail("err.http.connection|{}");
      await vi.advanceTimersByTimeAsync(3_000);
      const next = m.enqueue({ ...up("s"), protocol: "s3", etag: "" });
      calls[1].ok();
      await vi.advanceTimersByTimeAsync(10);
      expect(isNew()).toEqual([true, false, false]);
      expect(next.etag).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("non-resumable S3/WebDAV transfers reset done and resume=false when paused on disconnect or retried", async () => {
    io.handlers.transfer_cancel = () => undefined;
    io.handlers.transfer_rebind_conn = () => undefined;
    let fail: (e: string) => void = () => {};
    io.handlers.webdav_upload = () => new Promise((_, reject) => (fail = reject));
    const t = m.enqueue({ ...up("w"), protocol: "webdav", total: 10_000 });
    await settle();
    await progress(t.id, 6_000, 10_000);
    expect(t.done).toBe(6_000);

    m.pauseConnTransfers("c1");
    fail("err.sftp.cancelled");
    await settle();
    expect(t).toMatchObject({ status: "paused", resume: false, done: 0 });
    m.rebindConnTransfers("c1", "c2");
    await settle();
    expect(t.resumedDone).toBe(0);

    await progress(t.id, 4_000, 10_000);
    fail("err.fs.denied");
    await settle();
    expect(t.status).toBe("error");
    m.resumeTransfer(t.id);
    await settle();
    expect(t).toMatchObject({ status: "running", resume: false, done: 0, resumedDone: 0 });
  });

  it("ignores progress events after dropConnTransfers and serializes same-destination jobs across a large queue", async () => {
    io.handlers.transfer_cancel = () => undefined;
    const dropped = m.enqueue(up("drop-me", "c2"));
    await settle();
    await progress(dropped.id, 100, 1_000);
    await m.dropConnTransfers("c2");
    await progress(dropped.id, 500, 1_000);
    expect(dropped.done).toBe(100);

    const first = m.enqueue({ ...up("dup"), from: "/l/v1", to: "/r/same.txt" });
    const second = m.enqueue({ ...up("dup2"), from: "/l/v2", to: "/r/same.txt" });
    for (let i = 0; i < 100; i++) m.enqueue(up(`batch-${i}`));
    await settle();
    expect(first.status).toBe("running");
    expect(second.status).toBe("queued");
    jobs.get(first.id)!.resolve();
    await settle();
    expect(first.status).toBe("done");
    expect(second.status).toBe("running");
  });
});

describe("state transitions in the transfer queue", () => {
  it("a manual resume waits until the connection and part matching are done", async () => {
    const bind = deferred<void>();
    io.handlers.transfer_rebind_conn = () => bind.promise;
    const t = m.enqueue(up("a"), undefined, true);
    m.pauseConnTransfers("c1");
    m.resumeAll("c1");
    await settle();
    expect(io.of("sftp_upload")).toHaveLength(0);
    m.rebindConnTransfers("c1", "c2");
    m.enqueue(up("b", "c2"));
    await settle();
    expect(io.of("sftp_upload")).toHaveLength(0);
    bind.resolve();
    await settle();
    expect(io.of("sftp_upload")).toHaveLength(2);
    expect(t).toMatchObject({ connId: "c2", status: "running" });
  });

  it("when a requeued job is cancelled or the connection closes, its part is not left behind", async () => {
    const a = m.enqueue(up("a"));
    const b = m.enqueue(up("b"));
    await settle();
    m.holdTransfers(true);
    for (const t of [a, b]) jobs.get(t.id)!.reject("err.fs.denied");
    await settle();
    m.retryFailed("c1");
    expect([a.status, b.status]).toEqual(["queued", "queued"]);
    await m.cancelTransfer(a.id);
    await m.dropConnTransfers("c1");
    expect(io.of("transfer_discard")).toEqual([{ transferId: a.id }, { transferId: b.id }]);
  });

  it("the speed of a stream of unknown size does not shorten the remaining time of a known job", async () => {
    const stream = m.enqueue(up("stream"));
    const file = m.enqueue({ ...up("file"), total: 1000 });
    await settle();
    stream.rate = 900;
    file.rate = 100;
    expect(m.transferSummary()).toMatchObject({ rate: 1000, eta: 10 });
    jobs.get(file.id)!.resolve();
    await settle();
    expect(m.transferSummary().eta).toBeNull();
  });
});

it("the previous part is cleaned up when cancelled before the retry command is sent", async () => {
  io.handlers.transfer_cancel = () => undefined;
  const t = m.enqueue(up("a"));
  await settle();
  jobs.get(t.id)!.reject("err.fs.denied");
  await settle();
  m.retryNow(t.id);
  await m.cancelTransfer(t.id);
  await settle();
  expect(t.status).toBe("cancelled");
  expect(io.of("sftp_upload")).toHaveLength(1);
  expect(io.of("transfer_discard")).toEqual([{ transferId: t.id }]);
});

it("the user's pause is kept when the connection drops while waiting for the pause reply", async () => {
  io.handlers.transfer_pause = () => undefined;
  io.handlers.transfer_rebind_conn = () => undefined;
  const t = m.enqueue(up("a"));
  await settle();
  await m.pauseTransfer(t.id);
  m.pauseConnTransfers("c1");
  jobs.get(t.id)!.reject("err.transfer.paused");
  await settle();
  m.rebindConnTransfers("c1", "c2");
  await settle();
  expect(t.status).toBe("paused");
  expect(io.of("sftp_upload")).toHaveLength(1);
});
