import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { emit } from "@tauri-apps/api/event";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueue, transfers, type Transfer } from "../../lib/transfers.svelte";
import { clearMocks, expectAccessibleNames, mockApi } from "../test-utils";
import TransferList from "./TransferList.svelte";

const NOW = 1_700_000_000_000;

function add(t: Partial<Transfer> & Pick<Transfer, "id" | "name" | "status">): void {
  transfers.push({
    connId: "c1",
    direction: "upload",
    from: `/local/${t.name}`,
    to: `/remote/${t.name}`,
    done: 0,
    total: 0,
    current: "",
    error: null,
    startedAt: NOW,
    resumedDone: 0,
    resume: false,
    ...t,
  });
}

const cancelBtn = (name: string) => screen.queryByRole("button", { name: `Cancel transfer of ${name}` });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW + 4000);
});

afterEach(() => {
  vi.useRealTimers();
  transfers.splice(0);
  cleanup();
  clearMocks();
});

describe("TransferList", () => {
  it("shows the number of files found while scanning a folder", async () => {
    mockApi({ sftp_upload: () => new Promise(() => {}) });
    const { id } = enqueue({ connId: "c1", direction: "upload", from: "/local/folder", to: "/remote/folder", name: "folder" });
    render(TransferList, { connId: "c1" });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByText("Transferring")).toBeTruthy();
    await emit("transfer-scan", { transferId: id, files: 42 });
    await tick();
    expect(screen.getByText("Scanning… 42 files")).toBeTruthy();
  });

  it("renders nothing without transfers", () => {
    add({ id: "x", name: "other.bin", status: "running", connId: "c2" });
    const { container } = render(TransferList, { connId: "c1" });
    expect(container.querySelector("section")).toBeNull();
  });

  it("shows only this connection's transfers with their status", () => {
    add({ id: "1", name: "running.bin", status: "running", done: 4 * 1024 * 1024, total: 8 * 1024 * 1024 });
    add({ id: "2", name: "queued.txt", status: "queued", direction: "download" });
    add({ id: "3", name: "done.txt", status: "done", total: 10, done: 10 });
    add({ id: "4", name: "failed.txt", status: "error", error: "permission denied" });
    add({ id: "5", name: "cancelled.txt", status: "cancelled" });
    add({ id: "6", name: "other.bin", status: "running", connId: "c2" });
    render(TransferList, { connId: "c1" });

    const region = screen.getByRole("region", { name: "Transfers" });
    expect(region.querySelectorAll("li")).toHaveLength(5);
    expect(screen.queryByText("other.bin")).toBeNull();
    expect(screen.getByText("2 active")).toBeTruthy();
    // 4 MiB / 4 s = 1 MiB/s; 4 MiB left → 4s (numbers and units in en format)
    expect(screen.getByText("4.0 MiB / 8.0 MiB · 1.0 MiB/s · 4s")).toBeTruthy();
    expect(screen.getByText("Queued")).toBeTruthy();
    expect(screen.getByText("Completed · 10 B")).toBeTruthy();
    expect(screen.getByText("Error")).toBeTruthy();
    expect(screen.getByText("permission denied")).toBeTruthy();
    expect(screen.getByText("Cancelled")).toBeTruthy();
    expect(screen.getByText("running.bin").getAttribute("title")).toBe("/local/running.bin → /remote/running.bin");
    expectAccessibleNames(document.body);
  });

  it("progress bars only on active transfers, with a percentage", () => {
    add({ id: "1", name: "a", status: "running", done: 25, total: 100 });
    add({ id: "2", name: "b", status: "queued" });
    add({ id: "3", name: "c", status: "done" });
    render(TransferList, { connId: "c1" });
    const bars = screen.getAllByRole("progressbar");
    expect(bars.map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-valuenow")])).toEqual([
      ["a progress", "25"],
      ["b progress", "0"],
    ]);
  });

  it("a finished folder transfer sums up files, size and duration", () => {
    add({
      id: "1",
      name: "photos",
      status: "done",
      done: 340 * 1024 * 1024,
      total: 340 * 1024 * 1024,
      finishedAt: NOW + 41_000,
      files: 12,
      paths: ["/remote/photos/a.jpg"],
    });
    render(TransferList, { connId: "c1" });
    expect(screen.getByText("Completed · 12 files · 340 MiB · 41s")).toBeTruthy();
  });

  it("a transfer opens its details: paths, status, duration, speed and the files of a folder", async () => {
    add({
      id: "1",
      name: "photos",
      direction: "download",
      from: "/srv/photos",
      to: "/home/u/photos",
      status: "done",
      done: 8 * 1024 * 1024,
      total: 8 * 1024 * 1024,
      finishedAt: NOW + 4000,
      files: 3,
      paths: ["/srv/photos/a.jpg", "/srv/photos/2024/b.jpg"],
    });
    render(TransferList, { connId: "c1" });
    const row = screen.getByRole("button", { name: /^photos Completed/ });
    expect(row.getAttribute("aria-haspopup")).toBe("dialog");
    await fireEvent.click(row);
    const dialog = screen.getByRole("dialog", { name: "photos" });
    const text = dialog.textContent!;
    for (const part of ["/srv/photos", "/home/u/photos", "Completed", "8.0 MiB", "4s", "2.0 MiB/s", "… and 1 more item"]) {
      expect(text).toContain(part);
    }
    const files = screen.getByRole("list", { name: "Files" });
    expect([...files.querySelectorAll("li")].slice(0, 2).map((li) => li.textContent)).toEqual(["a.jpg", "2024/b.jpg"]);
    expectAccessibleNames(dialog);
  });

  it("a failed transfer's details show the error; a cancelled one has no duration", async () => {
    add({ id: "1", name: "a.bin", status: "error", error: "permission denied", finishedAt: NOW + 1000 });
    add({ id: "2", name: "b.bin", status: "cancelled", finishedAt: NOW + 1000 });
    render(TransferList, { connId: "c1" });
    await fireEvent.click(screen.getByRole("button", { name: /^a\.bin Error/ }));
    expect(screen.getByRole("dialog", { name: "a.bin" }).textContent).toContain("permission denied");
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await fireEvent.click(screen.getByRole("button", { name: /^b\.bin Cancelled/ }));
    expect(screen.getByRole("dialog", { name: "b.bin" }).textContent).not.toContain("Duration");
  });

  it("a folder transfer shows the current file name", () => {
    add({ id: "1", name: "project", status: "running", current: "project/src/main.rs", total: 10, done: 1 });
    render(TransferList, { connId: "c1" });
    expect(screen.getByText("project/src/main.rs")).toBeTruthy();
  });

  it("the cancel button only on active transfers; a running transfer calls transfer_cancel", async () => {
    const ipc = mockApi();
    add({ id: "t-run", name: "a", status: "running", total: 10, done: 1 });
    add({ id: "t-done", name: "b", status: "done" });
    render(TransferList, { connId: "c1" });
    expect(cancelBtn("b")).toBeNull();
    await fireEvent.click(cancelBtn("a")!);
    await vi.waitFor(() => expect(ipc.argsOf("transfer_cancel")).toEqual([{ transferId: "t-run" }]));
  });

  it("a queued transfer is cancelled without reaching the backend", async () => {
    const ipc = mockApi();
    add({ id: "t-q", name: "a", status: "queued" });
    render(TransferList, { connId: "c1" });
    await fireEvent.click(cancelBtn("a")!);
    await tick();
    expect(screen.getByText("Cancelled")).toBeTruthy();
    expect(cancelBtn("a")).toBeNull();
    expect(ipc.called("transfer_cancel")).toBe(false);
  });

  it("'Clear finished' removes only finished transfers; disabled when all are active", async () => {
    add({ id: "1", name: "a", status: "running" });
    add({ id: "2", name: "b", status: "done" });
    add({ id: "3", name: "c", status: "error", error: "x" });
    add({ id: "4", name: "d", status: "done", connId: "c2" });
    render(TransferList, { connId: "c1" });
    const clear = screen.getByRole("button", { name: "Clear finished" }) as HTMLButtonElement;
    expect(clear.disabled).toBe(false);
    await fireEvent.click(clear);
    expect(screen.queryByText("b")).toBeNull();
    expect(screen.queryByText("c")).toBeNull();
    expect(screen.getByText("a")).toBeTruthy();
    expect(clear.disabled).toBe(true);
    expect(transfers.map((t) => t.id)).toEqual(["1", "4"]);
  });

  it("queue controls: pause, resume, retry, move and pause/resume all", async () => {
    const ipc = mockApi();
    add({ id: "r", name: "a", status: "running", total: 10, done: 1 });
    add({ id: "q1", name: "b", status: "queued" });
    add({ id: "q2", name: "c", status: "queued" });
    add({ id: "p", name: "d", status: "paused", total: 10, done: 4, resume: true });
    add({ id: "e", name: "f", status: "error", error: "disconnected" });
    render(TransferList, { connId: "c1" });
    const btn = (name: string) => screen.queryByRole("button", { name });

    expect(screen.getByText("Paused")).toBeTruthy();
    expect(btn("Move a up in the queue")).toBeNull();
    expect(btn("Pause transfer of d")).toBeNull();
    expect(btn("Cancel transfer of f")).toBeNull();
    expectAccessibleNames(document.body);

    await fireEvent.click(btn("Move c up in the queue")!);
    expect(transfers.map((t) => t.id)).toEqual(["r", "q2", "q1", "p", "e"]);

    await fireEvent.click(btn("Pause transfer of a")!);
    await vi.waitFor(() => expect(ipc.argsOf("transfer_pause")).toEqual([{ transferId: "r" }]));

    await fireEvent.click(btn("Pause all")!);
    expect(transfers.find((t) => t.id === "q1")!.status).toBe("paused");

    await fireEvent.click(btn("Resume transfer of d")!);
    await fireEvent.click(btn("Retry transfer of f")!);
    expect(transfers.find((t) => t.id === "e")).toMatchObject({ resume: true, error: null });
    expect(transfers.find((t) => t.id === "p")!.resume).toBe(true);

    await fireEvent.click(btn("Resume all")!);
    expect(transfers.find((t) => t.id === "q1")!.status).not.toBe("paused");
  });

  it("the collapse/expand button hides the list and reports its state", async () => {
    add({ id: "1", name: "a", status: "running" });
    render(TransferList, { connId: "c1" });
    const toggle = screen.getByRole("button", { name: "Hide transfers" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.click(toggle);
    expect(screen.queryByText("a")).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("Show transfers");
    expect(screen.getByText("1 active")).toBeTruthy();
  });

  it("after pause/resume, speed and ETA use only the bytes above resumedDone", () => {
    // 10 MiB total; 6 MiB transferred earlier (resumedDone), +2 MiB in the last 4 seconds = 512 KiB/s; 2 MiB left -> 4s
    add({
      id: "1",
      name: "resume.bin",
      status: "running",
      done: 8 * 1024 * 1024,
      resumedDone: 6 * 1024 * 1024,
      total: 10 * 1024 * 1024,
    });
    render(TransferList, { connId: "c1" });
    expect(screen.getByText("8.0 MiB / 10 MiB · 512 KiB/s · 4s")).toBeTruthy();
  });

  it("ETA is human-readable and formatted per language (en: 3m 15s, 1h 2m)", () => {
    // 400 B in 4 seconds -> 100 B/s. 19500 B left -> 195s = 3m 15s
    add({ id: "1", name: "min.bin", status: "running", done: 400, total: 19_900 });
    // 400 B in 4 seconds -> 100 B/s. 372000 B left -> 3720s = 1h 2m
    add({ id: "2", name: "hr.bin", status: "running", done: 400, total: 372_400 });
    render(TransferList, { connId: "c1" });
    expect(screen.getByText(/3m 15s/)).toBeTruthy();
    expect(screen.getByText(/1h 2m/)).toBeTruthy();
  });

  it("with failed transfers a 'Retry failed' button appears and retries all of them", async () => {
    mockApi();
    add({ id: "e1", name: "a.bin", status: "error", error: "err1" });
    add({ id: "e2", name: "b.bin", status: "error", error: "err2" });
    render(TransferList, { connId: "c1" });
    const btn = screen.getByRole("button", { name: "Retry failed" });
    await fireEvent.click(btn);
    expect(transfers.every((x) => x.status !== "error")).toBe(true);
  });

  it("the collapsed header shows an overall progress bar for active transfers", async () => {
    add({ id: "1", name: "a.bin", status: "running", done: 50, total: 100 });
    add({ id: "2", name: "b.bin", status: "queued", done: 0, total: 100 });
    render(TransferList, { connId: "c1" });
    await fireEvent.click(screen.getByRole("button", { name: "Hide transfers" }));
    const bar = screen.getByRole("progressbar", { name: "Overall transfer progress" });
    expect(bar.getAttribute("aria-valuenow")).toBe("25");
  });
});
