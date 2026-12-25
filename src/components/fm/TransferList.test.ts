import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { emit } from "@tauri-apps/api/event";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale } from "../../lib/i18n.svelte";
import { settings } from "../../lib/settings.svelte";
import { dropConnTransfers, enqueue, pauseConnTransfers, transferLog, transfers, type Transfer } from "../../lib/transfers.svelte";
import { clearMocks, expectAccessibleNames, expectMenuToggles, mockApi } from "../test-utils";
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
    rate: 0,
    attempt: 0,
    retryAt: null,
    ...t,
  });
}

const rows = () => screen.getAllByRole("listitem");
const isSelected = (row: HTMLElement) => within(row).queryByText("Selected") !== null;
const moreBtn = () => screen.getByRole("button", { name: "More transfer actions" });
const openMore = () => fireEvent.click(moreBtn());
const menuItems = () => screen.getAllByRole("menuitem").map((m) => m.textContent?.replace(/\s+/g, " ").trim());

const cancelBtn = (name: string) => screen.queryByRole("button", { name: `Cancel transfer of ${name}` });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW + 4000);
});

afterEach(() => {
  vi.useRealTimers();
  transfers.splice(0);
  transferLog.splice(0);
  cleanup();
  clearMocks();
});

// Not shuffled (--sequence.shuffle): the progress/scan listeners are registered once per module, on the IPC mock of
// the first test that runs a transfer; the scanning test below emits events and must stay before any retry/resume test
describe("TransferList", { shuffle: false }, () => {
  it.each(["upload", "download"] as const)("after %s, compares the right local and remote file", async (direction) => {
    const ipc = mockApi({ ssh_checksum: () => ({ remote: "a", local: "b" }) });
    const remotePath = "/remote/a";
    const localPath = "/local/b";
    const [from, to] = direction === "upload" ? [localPath, remotePath] : [remotePath, localPath];
    add({ id: "1", name: "a", status: "done", direction, from, to });
    render(TransferList, { connId: "c1" });
    await fireEvent.contextMenu(rows()[0]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Compare SHA-256" }));
    expect(ipc.argsOf("ssh_checksum")).toEqual([{ connId: "c1", remotePath, localPath }]);
  });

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

    expect(rows()).toHaveLength(5);
    expect(screen.queryByText("other.bin")).toBeNull();
    expect(screen.getByText("2 in progress")).toBeTruthy();
    // 4 MiB / 4 s = 1 MiB/s; 4 MiB left → 4s (numbers and units in en format)
    expect(screen.getByText("4.0 MiB / 8.0 MiB · 1.0 MiB/s · 4s left · 4s elapsed")).toBeTruthy();
    expect(screen.getByText("Queued · #1")).toBeTruthy();
    expect(screen.getByText("Completed · 10 B")).toBeTruthy();
    expect(screen.getByText("Transfer failed")).toBeTruthy();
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
    // The overall bar shows while expanded too
    expect(bars.map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-valuenow")])).toEqual([
      ["Overall transfer progress", "25"],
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
    expect(row.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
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
    await fireEvent.click(screen.getByRole("button", { name: /^a\.bin Transfer failed/ }));
    const dialog = screen.getByRole("dialog", { name: "a.bin" });
    expect(dialog.textContent).toContain("permission denied");
    // The error row replaces "Status: Error"; a single transfer is retried with plain "Retry"
    expect(dialog.textContent).not.toContain("Status");
    expect(within(dialog).getByRole("button", { name: "Retry" })).toBeTruthy();
    await fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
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

  it("'More' menu: the log and clear actions; 'Clear finished' removes only finished transfers", async () => {
    add({ id: "1", name: "a", status: "running" });
    add({ id: "2", name: "b", status: "done" });
    add({ id: "3", name: "c", status: "error", error: "x" });
    add({ id: "4", name: "d", status: "done", connId: "c2" });
    render(TransferList, { connId: "c1" });
    expect(moreBtn().getAttribute("aria-expanded")).toBe("false");
    await openMore();
    expect(moreBtn().getAttribute("aria-expanded")).toBe("true");
    expect(menuItems()).toEqual(["Transfer log", "Clear completed", "Clear failed", "Clear finished"]);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(moreBtn().getAttribute("aria-expanded")).toBe("false");
    await openMore();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Clear finished" }));
    expect(screen.queryByText("b")).toBeNull();
    expect(screen.queryByText("c")).toBeNull();
    expect(screen.getByText("a")).toBeTruthy();
    expect(transfers.map((t) => t.id)).toEqual(["1", "4"]);
    // Nothing finished is left to clear
    await openMore();
    expect(menuItems()).toEqual(["Transfer log"]);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await expectMenuToggles(moreBtn());
  });

  it("queue controls: pause, resume, retry, move and pause/resume all", async () => {
    const ipc = mockApi({ sftp_upload: () => new Promise(() => {}) });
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

    await fireEvent.click(btn("Resume transfer of d")!);
    await fireEvent.click(btn("Retry transfer of f")!);
    expect(transfers.find((t) => t.id === "e")).toMatchObject({ resume: true, error: null });
    expect(transfers.find((t) => t.id === "p")!.resume).toBe(true);

    await fireEvent.click(btn("Pause all")!);
    expect(transfers.filter((t) => t.status === "queued")).toEqual([]);
    // Offered while others still run: "Add to queue" items wait for it too
    expect(btn("Resume all")).toBeTruthy();
    for (const t of transfers) if (t.status === "running") t.status = "paused";
    await tick();
    expect(btn("Pause all")).toBeNull();

    await fireEvent.click(btn("Resume all")!);
    expect(transfers.filter((t) => t.status === "paused")).toEqual([]);
  });

  it("S3/WebDAV transfers offer cancel but no pause (no resume support); pause all skips them", async () => {
    const ipc = mockApi();
    add({ id: "s", name: "a", status: "running", protocol: "s3", total: 10, done: 1 });
    add({ id: "w", name: "b", status: "queued", protocol: "webdav" });
    render(TransferList, { connId: "c1" });
    const btn = (name: string) => screen.queryByRole("button", { name });
    expect(btn("Pause transfer of a")).toBeNull();
    expect(btn("Pause transfer of b")).toBeNull();
    expect(btn("Pause all")).toBeNull();
    expect(cancelBtn("a")).toBeTruthy();
    expect(cancelBtn("b")).toBeTruthy();

    await fireEvent.contextMenu(rows()[0]);
    expect(menuItems()).not.toContain("Pause");
    expect(ipc.called("transfer_pause")).toBe(false);

    // Mixed with a pausable SFTP job: "Pause all" pauses only that one
    add({ id: "f", name: "c", status: "queued" });
    await tick();
    await fireEvent.click(btn("Pause all")!);
    expect(transfers.map((t) => t.status)).toEqual(["running", "queued", "paused"]);
  });

  it("the collapse/expand button hides the list, reports its state and keeps it per connection", async () => {
    add({ id: "1", name: "a", status: "running" });
    const { unmount } = render(TransferList, { connId: "c1" });
    const toggle = screen.getByRole("button", { name: "Hide transfers" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.click(toggle);
    expect(screen.queryByText("a")).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("Show transfers");
    expect(screen.getByText("1 in progress")).toBeTruthy();
    // A remount (switching tabs) keeps it collapsed; another connection's list is not affected
    unmount();
    add({ id: "2", name: "b", status: "running", connId: "c2" });
    render(TransferList, { connId: "c1" });
    render(TransferList, { connId: "c2" });
    expect(screen.getAllByRole("button", { name: /^(Show|Hide) transfers$/ }).map((b) => b.getAttribute("aria-label"))).toEqual([
      "Show transfers",
      "Hide transfers",
    ]);
    await fireEvent.click(screen.getByRole("button", { name: "Show transfers" }));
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
      // The earlier runs took a minute: time elapsed goes on from there, the speed does not
      elapsed: 60_000,
    });
    render(TransferList, { connId: "c1" });
    expect(screen.getByText("8.0 MiB / 10 MiB · 512 KiB/s · 4s left · 1m 4s elapsed")).toBeTruthy();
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

  it("with failed transfers a 'Retry all failed' button appears and retries all of them", async () => {
    mockApi();
    add({ id: "e1", name: "a.bin", status: "error", error: "err1" });
    add({ id: "e2", name: "b.bin", status: "error", error: "err2" });
    render(TransferList, { connId: "c1" });
    const btn = screen.getByRole("button", { name: "Retry all failed" });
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
    await fireEvent.click(screen.getByRole("button", { name: "Show transfers" }));
  });

  it("filter strip: counts, muted empty segments, arrow/Home/End keys, kept per connection", async () => {
    add({ id: "1", name: "run.bin", status: "running", total: 10, done: 1 });
    add({ id: "2", name: "wait.bin", status: "queued" });
    add({ id: "3", name: "bad.bin", status: "error", error: "boom" });
    const { unmount } = render(TransferList, { connId: "c1" });
    const seg = (name: RegExp) => screen.getByRole("button", { name });
    expect(seg(/^All 3$/).getAttribute("aria-pressed")).toBe("true");
    // No opacity: dimmed text would fall below 4.5:1 contrast in the light theme
    expect(seg(/^Completed 0$/).className).toContain("text-muted");
    expect(seg(/^Completed 0$/).className).not.toContain("opacity");
    await fireEvent.click(seg(/^Failed 1$/));
    expect(rows().map((r) => r.dataset.id)).toEqual(["3"]);
    // Arrow keys move the pressed segment (roving tabindex)
    seg(/^Failed 1$/).focus();
    await fireEvent.keyDown(seg(/^Failed 1$/), { key: "ArrowRight" });
    expect(seg(/^Completed 0$/).getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(seg(/^Completed 0$/));
    await fireEvent.keyDown(seg(/^Completed 0$/), { key: "Home" });
    expect(document.activeElement).toBe(seg(/^All 3$/));
    await fireEvent.keyDown(seg(/^All 3$/), { key: "End" });
    expect(seg(/^Completed 0$/).getAttribute("aria-pressed")).toBe("true");
    await fireEvent.keyDown(seg(/^Completed 0$/), { key: "ArrowLeft" });
    unmount();
    render(TransferList, { connId: "c1" });
    expect(screen.getByRole("button", { name: /^Failed 1$/ }).getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(screen.getByRole("button", { name: /^All 3$/ }));
  });

  it("a search box appears only with more than 10 transfers", async () => {
    for (let i = 0; i < 11; i++) add({ id: `${i}`, name: `file${i}.bin`, status: "done" });
    render(TransferList, { connId: "c1" });
    const search = screen.getByRole("searchbox", { name: "Search transfers" });
    await fireEvent.input(search, { target: { value: "file10" } });
    expect(rows().map((r) => r.dataset.id)).toEqual(["10"]);
  });

  it("a partly failed folder is a warning with counts and failures by kind", () => {
    const items = [
      ...["a", "b", "c", "d"].map((n) => ({ rel: `sub/${n}.txt`, error: "err.fs.denied" })),
      ...["e", "f"].map((n) => ({ rel: `${n}.txt`, error: "err.sftp.quota" })),
    ];
    add({
      id: "p",
      name: "site",
      status: "error",
      files: 4273,
      error: `err.sftp.skipped|${JSON.stringify({ count: 6, names: "a.txt", items: JSON.stringify(items) })}`,
    });
    render(TransferList, { connId: "c1" });
    const head = screen.getByText("4,267/4,273 · 6 failed").parentElement!;
    expect(head.className).toContain("text-warning");
    expect(head.className).not.toContain("text-danger");
    expect(screen.getByText("Permission denied ×4 · Quota exceeded ×2").className).toContain("text-warning");
    // The header counts failed jobs, not files
    expect(screen.getByText("1 failed", { selector: ".badge" }).className).toContain("text-warning");
  });

  it("a partial job whose failures outnumber its files shows only the failed count, never a negative one", async () => {
    // Failures include skipped folders and unreadable entries, which are not counted as files
    const items = ["a", "b", "c", "d", "e"].map((n) => ({ rel: `${n}`, error: "err.fs.denied" }));
    add({ id: "p", name: "site", status: "error", files: 2, error: `err.sftp.skipped|${JSON.stringify({ count: 5, items: JSON.stringify(items) })}` });
    render(TransferList, { connId: "c1" });
    expect(screen.getByText("5 failed", { selector: "button span" })).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: /^site / }));
    const dialog = screen.getByRole("dialog", { name: "site" });
    expect(dialog.textContent).toContain("5 of 5 files were not transferred");
    expect(dialog.textContent).not.toContain("transferred-");
    expect(dialog.textContent).not.toMatch(/-\d/);
    expect(within(dialog).getByRole("button", { name: "Retry failed items" })).toBeTruthy();
  });

  it("inline expand: hint, target, server reply with copy, actions and the details link", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    add({ id: "f", name: "a.bin", status: "error", error: 'err.ftp.error|{"code":"553","reply":"553 Could not create file."}' });
    render(TransferList, { connId: "c1", onreveal: vi.fn() });
    const more = screen.getByRole("button", { name: "Details of a.bin" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const block = document.getElementById(more.getAttribute("aria-controls")!)!;
    expect(block.textContent).toContain("Copy the details and share them");
    expect(block.textContent).toContain("/remote/a.bin");
    expect(block.textContent).toContain("Server: 553 Could not create file.");
    expect(block.textContent).not.toContain("553 553");
    await fireEvent.click(screen.getByRole("button", { name: "Copy server reply" }));
    expect(writeText).toHaveBeenLastCalledWith("553 Could not create file.");
    await fireEvent.click(screen.getByRole("button", { name: "Copy details" }));
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("Reply: 553 Could not create file."));
    await fireEvent.click(screen.getByRole("button", { name: "All details…" }));
    expect(screen.getByRole("dialog", { name: "a.bin" }).textContent).toContain("553 Could not create file.");
    expectAccessibleNames(document.body);
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("a partial job's group retries only its items; the modal lists the groups", async () => {
    mockApi({ sftp_upload: () => new Promise(() => {}) });
    const items = [
      { rel: "x/1.txt", error: "err.fs.denied" },
      { rel: "x/2.txt", error: "err.fs.denied" },
      { rel: "x/3.txt", error: "err.fs.denied" },
      { rel: "y.txt", error: 'err.ftp.error|{"code":"552","reply":"552 Quota"}' },
    ];
    add({ id: "p", name: "site", status: "error", files: 10, error: `err.sftp.skipped|${JSON.stringify({ count: 4, items: JSON.stringify(items) })}` });
    render(TransferList, { connId: "c1" });
    await fireEvent.click(screen.getByRole("button", { name: /^site / }));
    const dialog = screen.getByRole("dialog", { name: "site" });
    expect(dialog.textContent).toContain("4 of 10 files were not transferred");
    const groups = dialog.querySelectorAll("details");
    expect(groups).toHaveLength(2);
    expect(groups[0].open).toBe(true);
    expect(groups[1].open).toBe(false);
    expect(groups[0].querySelector("summary")!.textContent).toBe("Permission denied ×3");
    expect(dialog.textContent).toContain("y.txt 552 Quota");
    await fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);

    await fireEvent.click(screen.getByRole("button", { name: "Details of site" }));
    expect(screen.getByText("x/1.txt, x/2.txt +1 more")).toBeTruthy();
    await fireEvent.click(screen.getAllByRole("button", { name: "Retry these" })[0]);
    expect(transfers.filter((x) => x.id !== "p").map((x) => x.name)).toEqual(["x/1.txt", "x/2.txt", "x/3.txt"]);
    expect(screen.getAllByText("Transfer failed ×1")).toHaveLength(2);
  });

  it("a group of failures that cannot be retried has no 'Retry these'", async () => {
    const items = [
      { rel: "a.txt", error: "err.fs.denied" },
      { rel: "gone.txt", error: "err.fs.notFound" },
    ];
    add({ id: "p", name: "site", status: "error", files: 10, error: `err.sftp.skipped|${JSON.stringify({ count: 2, items: JSON.stringify(items) })}` });
    render(TransferList, { connId: "c1" });
    await fireEvent.click(screen.getByRole("button", { name: "Details of site" }));
    // Not found: retrying the same path fails the same way
    expect(screen.getAllByRole("button", { name: "Retry these" })).toHaveLength(1);
  });

  it("failed and cancelled rows have a Remove button; done rows do not", async () => {
    add({ id: "e", name: "a", status: "error", error: "x" });
    add({ id: "c", name: "b", status: "cancelled" });
    add({ id: "d", name: "c", status: "done" });
    render(TransferList, { connId: "c1" });
    expect(screen.queryByRole("button", { name: "Remove c from the list" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Remove a from the list" }));
    await fireEvent.click(screen.getByRole("button", { name: "Remove b from the list" }));
    expect(transfers.map((x) => x.id)).toEqual(["d"]);
  });

  it("row context menu: single-row actions and multi-selection Remove/Retry", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const onreveal = vi.fn();
    add({ id: "q1", name: "a", status: "queued" });
    add({ id: "q2", name: "b", status: "queued" });
    add({ id: "e", name: "c", status: "error", error: "boom" });
    add({ id: "d", name: "d", status: "done" });
    render(TransferList, { connId: "c1", onreveal });
    const row = (id: string) => rows().find((r) => r.dataset.id === id)!;
    const items = menuItems;

    await fireEvent.contextMenu(row("q2"));
    expect(items()).toEqual(["Pause", "Move to top", "Copy source path", "Copy target path", "Show in folder", "Cancel"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Move to top" }));
    expect(transfers.map((x) => x.id)).toEqual(["q2", "q1", "e", "d"]);

    await fireEvent.contextMenu(row("e"));
    expect(items()).toEqual(["Retry R", "Copy error", "Copy source path", "Copy target path", "Show in folder", "Remove Delete"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy target path" }));
    await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith("/remote/c"));
    await fireEvent.contextMenu(row("e"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Show in folder" }));
    expect(onreveal).toHaveBeenCalledWith(expect.objectContaining({ id: "e" }), "to");

    // Ctrl+click adds to the selection; Remove applies to its finished rows
    await fireEvent.click(row("e"));
    await fireEvent.click(row("d"), { ctrlKey: true });
    expect(isSelected(row("d"))).toBe(true);
    await fireEvent.contextMenu(row("d"));
    expect(items()).toEqual(["Retry (1) R", "Remove (2) Delete"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Remove (2)" }));
    expect(transfers.map((x) => x.id)).toEqual(["q2", "q1"]);

    // Shift+click selects a range
    await fireEvent.click(row("q2"));
    await fireEvent.click(row("q1"), { shiftKey: true });
    expect(rows().filter(isSelected)).toHaveLength(2);
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("keyboard: arrows move, Enter expands, Shift+Enter opens details, R retries, Delete removes, Shift+F10 opens the menu", async () => {
    mockApi({ sftp_upload: () => new Promise(() => {}) });
    add({ id: "a", name: "a.bin", status: "done" });
    add({ id: "b", name: "b.bin", status: "cancelled" });
    add({ id: "c", name: "c.bin", status: "error", error: "boom" });
    render(TransferList, { connId: "c1" });
    expect(rows().map((r) => r.tabIndex)).toEqual([0, -1, -1]);
    rows()[0].focus();
    await fireEvent.keyDown(rows()[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows()[1]);
    expect(rows().map((r) => r.tabIndex)).toEqual([-1, 0, -1]);

    await fireEvent.keyDown(rows()[1], { key: "Enter" });
    expect(screen.getByRole("button", { name: "Details of b.bin" }).getAttribute("aria-expanded")).toBe("true");
    await fireEvent.keyDown(rows()[1], { key: "Enter", shiftKey: true });
    expect(screen.getByRole("dialog", { name: "b.bin" })).toBeTruthy();
    await fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);

    await fireEvent.keyDown(rows()[1], { key: "Delete" });
    expect(transfers.map((x) => x.id)).toEqual(["a", "c"]);
    await vi.waitFor(() => expect(document.activeElement).toBe(rows()[1]));

    await fireEvent.keyDown(rows()[1], { key: "r" });
    expect(transfers.find((x) => x.id === "c")!.status).not.toBe("error");

    await fireEvent.keyDown(rows()[0], { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("an automatic retry shows its countdown and can run now", async () => {
    mockApi({ sftp_upload: () => new Promise(() => {}) });
    add({ id: "w", name: "w.bin", status: "error", error: "err.ftp.busy", attempt: 1, retryAt: NOW + 4000 + 8000 });
    render(TransferList, { connId: "c1" });
    expect(screen.getByText("Retry 2/3 in 8s")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Queued 1$/ })).toBeTruthy();
    // A waiting retry can be paused or cancelled, not only removed
    expect(screen.getByRole("button", { name: "Pause transfer of w.bin" })).toBeTruthy();
    expect(cancelBtn("w.bin")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove w.bin from the list" })).toBeNull();
    await fireEvent.contextMenu(rows()[0]);
    expect(menuItems()).toEqual(expect.arrayContaining(["Pause", "Cancel"]));
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await fireEvent.click(screen.getByRole("button", { name: "Retry w.bin now" }));
    expect(transfers[0].status).not.toBe("error");
  });

  it("pausing a waiting retry keeps it for later; cancelling ends it", async () => {
    add({ id: "w", name: "w.bin", status: "error", error: "err.ftp.busy", attempt: 1, retryAt: NOW + 12_000 });
    add({ id: "v", name: "v.bin", status: "error", error: "err.ftp.busy", attempt: 1, retryAt: NOW + 12_000 });
    render(TransferList, { connId: "c1" });
    await fireEvent.click(screen.getByRole("button", { name: "Pause transfer of w.bin" }));
    expect(transfers[0]).toMatchObject({ status: "paused", retryAt: null });
    await fireEvent.click(cancelBtn("v.bin")!);
    expect(transfers[1].status).toBe("cancelled");
  });

  it("transfers paused by a dropped connection wait for the reconnect", async () => {
    mockApi();
    add({ id: "q", name: "q.bin", status: "queued", connId: "c9" });
    add({ id: "p", name: "p.bin", status: "queued", connId: "c9" });
    pauseConnTransfers("c9");
    render(TransferList, { connId: "c9" });
    expect(screen.getByText("Waiting for reconnect", { selector: ".badge" })).toBeTruthy();
    expect(screen.getAllByText("Waiting for reconnect", { selector: "button span span" })).toHaveLength(2);
    // Resuming by hand is pointless while the connection is down
    expect(screen.queryByRole("button", { name: "Resume all" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Resume transfer of q.bin" })).toBeNull();
    await dropConnTransfers("c9");
  });

  it("header: aggregate progress, failed badge, all-completed summary and the collapsed bar colour", async () => {
    add({ id: "1", name: "a", status: "running", done: 50, total: 100, rate: 25 });
    add({ id: "2", name: "b", status: "error", error: "boom" });
    const { unmount } = render(TransferList, { connId: "c1" });
    expect(screen.getByText("50% · 25 B/s · ~2s")).toBeTruthy();
    expect(screen.getByText("1 failed").className).toContain("text-danger");
    await fireEvent.click(screen.getByRole("button", { name: "Hide transfers" }));
    const bar = screen.getByRole("progressbar", { name: "Overall transfer progress" });
    expect(bar.firstElementChild!.className).toContain("bg-warning");
    await fireEvent.click(screen.getByRole("button", { name: "Show transfers" }));
    unmount();
    transfers.splice(0);
    add({ id: "3", name: "c", status: "done" });
    add({ id: "4", name: "d", status: "done" });
    render(TransferList, { connId: "c1" });
    // Coloured icon, default badge text: green text on the badge background is below 4.5:1 in the light theme
    const badge = screen.getByText("2 completed");
    expect(badge.className).not.toContain("text-success");
    expect(badge.querySelector("svg")!.getAttribute("class")).toContain("text-success");
  });

  it("progress bars describe bytes and percent in aria-valuetext", () => {
    add({ id: "1", name: "a", status: "running", done: 25, total: 100 });
    render(TransferList, { connId: "c1" });
    expect(screen.getByRole("progressbar", { name: "a progress" }).getAttribute("aria-valuetext")).toBe("25 B / 100 B, 25%");
  });

  it("announces finished, failed and partial transitions, not progress", async () => {
    add({ id: "1", name: "a.bin", status: "running", total: 100, done: 1 });
    add({ id: "2", name: "b.bin", status: "running", total: 100, done: 1 });
    const { container } = render(TransferList, { connId: "c1" });
    const live = container.querySelector('[aria-live="polite"]')!;
    expect(live.textContent).toBe("");
    transfers[0].done = 50;
    await tick();
    expect(live.textContent).toBe("");
    transfers[0].status = "done";
    await vi.waitFor(() => expect(live.textContent).toBe("a.bin completed"));
    transfers[1].error = "err.ftp.busy";
    transfers[1].status = "error";
    await vi.waitFor(() => expect(live.textContent).toBe("b.bin failed: Server busy"));
    // The same sentence again is cleared first, so screen readers read it again
    transfers[1].status = "running";
    await tick();
    transfers[1].status = "error";
    await tick();
    expect(live.textContent).toBe("");
    await vi.waitFor(() => expect(live.textContent).toBe("b.bin failed: Server busy"));
  });

  it("right-to-left: a speed is isolated as a whole and a server reply keeps its order", async () => {
    const prev = settings.language;
    settings.language = "ar";
    await loadLocale("ar");
    try {
      add({ id: "1", name: "a.bin", status: "running", current: "/tmp/ملف.txt", done: 4 * 1024 * 1024, total: 8 * 1024 * 1024 });
      add({ id: "2", name: "b.bin", status: "error", error: 'err.ftp.error|{"code":"553","reply":"553 Could not create file."}' });
      render(TransferList, { connId: "c1" });
      const text = screen.getByText("a.bin").nextElementSibling!.textContent!;
      expect(screen.getByText("/tmp/ملف.txt").dir).toBe("ltr");
      // LRI <size>/s PDI: the unit stays with its number ("4.0 MiB/s", not "s · 1/4.0 MiB")
      expect(text).toMatch(/\u2066[^\u2069]*\/s\u2069/);
      await fireEvent.click(rows()[1].querySelector("[aria-controls]")!);
      expect(document.querySelector("bdi")!.textContent).toBe("553 Could not create file.");
    } finally {
      settings.language = prev;
      await loadLocale("en");
    }
  });

  it("'Cancel all' in the header asks first, then cancels every unfinished transfer (also S3/WebDAV ones)", async () => {
    const ipc = mockApi();
    add({ id: "s", name: "a", status: "running", protocol: "s3", total: 10, done: 1 });
    add({ id: "q", name: "b", status: "queued", protocol: "webdav" });
    add({ id: "p", name: "c", status: "paused" });
    add({ id: "d", name: "d", status: "done" });
    render(TransferList, { connId: "c1" });
    await fireEvent.click(screen.getByRole("button", { name: "Cancel all" }));
    const dlg = screen.getByRole("dialog", { name: "Cancel all" });
    expect(dlg.textContent).toContain("Unfinished transfers to cancel: 3.");
    expect(transfers.map((t) => t.status)).toEqual(["running", "queued", "paused", "done"]);
    await fireEvent.click(within(dlg).getByRole("button", { name: "Cancel all" }));
    await vi.waitFor(() => expect(ipc.argsOf("transfer_cancel")).toEqual([{ transferId: "s" }]));
    expect(transfers.map((t) => t.status)).toEqual(["running", "cancelled", "cancelled", "done"]);
    expect((dlg as HTMLDialogElement).open).toBe(false);
  });

  it("the key menu's transfer letters work alone on a row; X only asks", async () => {
    mockApi({ transfer_cancel: () => undefined });
    add({ id: "q", name: "q.bin", status: "queued" });
    add({ id: "d", name: "d.bin", status: "done" });
    render(TransferList, { connId: "c1" });
    rows()[0].focus();
    await fireEvent.keyDown(rows()[0], { key: "p", ctrlKey: true });
    expect(transfers[0].status).toBe("queued");
    await fireEvent.keyDown(rows()[0], { key: "p" });
    expect(transfers[0].status).toBe("paused");
    await fireEvent.keyDown(rows()[0], { key: "c" });
    expect(transfers.map((x) => x.id)).toEqual(["q"]);
    await fireEvent.keyDown(rows()[0], { key: "x" });
    expect(screen.getByRole("dialog", { name: "Cancel all" })).toBeTruthy();
    expect(transfers[0].status).toBe("paused");
  });

  it("Ctrl+A on a row selects every listed transfer", async () => {
    add({ id: "a", name: "a.bin", status: "done" });
    add({ id: "b", name: "b.bin", status: "error", error: "boom" });
    add({ id: "c", name: "c.bin", status: "cancelled" });
    render(TransferList, { connId: "c1" });
    await fireEvent.keyDown(rows()[1], { key: "a", ctrlKey: true });
    expect(rows().map(isSelected)).toEqual([true, true, true]);
    await fireEvent.contextMenu(rows()[0]);
    expect(menuItems()).toContain("Remove (3) Delete");
  });

  it("renders at most 300 rows with a 'more' row; arrows stop at the last one and Ctrl+A still selects all", async () => {
    for (let i = 0; i < 305; i++) add({ id: `${i}`, name: `f${i}.bin`, status: "done" });
    render(TransferList, { connId: "c1" });
    const items = rows();
    expect(items).toHaveLength(301);
    expect(items[300].textContent?.trim()).toBe("5 more transfers not shown — use the filter or search");
    items[299].focus();
    await fireEvent.keyDown(items[299], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[299]);
    await fireEvent.keyDown(items[0], { key: "a", ctrlKey: true });
    await fireEvent.contextMenu(items[0]);
    expect(menuItems()).toContain("Remove (305) Delete");
  });

  it("the header counts done jobs out of all while busy", () => {
    add({ id: "1", name: "a", status: "running", done: 1, total: 10 });
    add({ id: "2", name: "b", status: "queued" });
    add({ id: "3", name: "c", status: "done" });
    add({ id: "4", name: "d", status: "cancelled" });
    render(TransferList, { connId: "c1" });
    expect(screen.getByText("1/3 done")).toBeTruthy();
  });

  it("a visible 'Clear finished' button shows only when something finished and nothing is busy", async () => {
    add({ id: "r", name: "a", status: "running" });
    add({ id: "d", name: "b", status: "done" });
    add({ id: "e", name: "c", status: "error", error: "x" });
    render(TransferList, { connId: "c1" });
    const clear = () => screen.queryByRole("button", { name: "Clear finished" });
    expect(clear()).toBeNull();
    transfers[0].status = "paused";
    await tick();
    await fireEvent.click(clear()!);
    expect(transfers.map((t) => t.id)).toEqual(["r"]);
    expect(clear()).toBeNull();
  });

  it("queue positions follow moveTransfer's order: a server-to-server copy also waits in its target's line", async () => {
    add({ id: "x", name: "copy.bin", status: "queued", connId: "c2", dstConnId: "c1", direction: "remote" });
    add({ id: "q1", name: "a", status: "queued" });
    add({ id: "q2", name: "b", status: "queued" });
    render(TransferList, { connId: "c1" });
    expect(rows().map((r) => within(r).queryByText(/^Queued · #\d$/)?.textContent)).toEqual(["Queued · #1", "Queued · #2", "Queued · #3"]);
    await fireEvent.click(screen.getByRole("button", { name: "Move b up in the queue" }));
    expect(transfers.map((t) => t.id)).toEqual(["x", "q2", "q1"]);
  });

  it("a queued copy after another transfer on its target connection takes the next place", () => {
    add({ id: "q1", name: "a", status: "queued" });
    add({ id: "x", name: "copy.bin", status: "queued", connId: "c2", dstConnId: "c1", direction: "remote" });
    add({ id: "q2", name: "b", status: "queued" });
    render(TransferList, { connId: "c1" });
    expect(rows().map((r) => within(r).queryByText(/^Queued · #\d$/)?.textContent)).toEqual(["Queued · #1", "Queued · #2", "Queued · #3"]);
  });

  it("moving a queued copy in its target connection's list swaps it within that queue", async () => {
    add({ id: "q1", name: "a", status: "queued" });
    add({ id: "x", name: "copy.bin", status: "queued", connId: "c2", dstConnId: "c1", direction: "remote" });
    add({ id: "q2", name: "b", status: "queued" });
    render(TransferList, { connId: "c1" });
    await fireEvent.click(screen.getByRole("button", { name: "Move copy.bin up in the queue" }));
    expect(transfers.map((t) => t.id)).toEqual(["x", "q1", "q2"]);
    expect(rows().map((r) => within(r).queryByText(/^Queued · #\d$/)?.textContent)).toEqual(["Queued · #1", "Queued · #2", "Queued · #3"]);
    await fireEvent.click(screen.getByRole("button", { name: "Move copy.bin down in the queue" }));
    expect(transfers.map((t) => t.id)).toEqual(["q1", "x", "q2"]);
  });

  it("lists server-to-server copies of the target connection too", () => {
    add({ id: "r", name: "copy.bin", status: "running", connId: "c2", dstConnId: "c1", direction: "remote" });
    render(TransferList, { connId: "c1" });
    expect(screen.getByText("copy.bin")).toBeTruthy();
    expect(screen.getAllByText("Copy between servers").length).toBeGreaterThan(0);
  });

  it("log: errors/skipped filter, search, translated errors and copy", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const entry = (name: string, status: Transfer["status"], error: string | null) =>
      transferLog.push({ connId: "c1", direction: "upload", name, from: `/l/${name}`, to: `/r/${name}`, status, error, startedAt: NOW, done: 0, resumedDone: 0, total: 0, at: NOW });
    entry("ok.bin", "done", null);
    entry("bad.bin", "error", 'err.ftp.error|{"code":"553","reply":"553 Could not create file."}');
    entry("part", "error", `err.sftp.skipped|${JSON.stringify({ count: 1, items: JSON.stringify([{ rel: "z.txt", error: "err.fs.denied" }]) })}`);
    render(TransferList, { connId: "c1" });
    await openMore();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Transfer log" }));
    const dialog = screen.getByRole("dialog", { name: "Transfer log" });
    const names = () => [...dialog.querySelectorAll("li strong")].map((s) => s.textContent);
    expect(names()).toEqual(["ok.bin", "bad.bin", "part"]);
    await fireEvent.click(screen.getByRole("button", { name: /^Errors 2$/ }));
    expect(names()).toEqual(["bad.bin", "part"]);
    expect(dialog.textContent).toContain("Server: 553 Could not create file.");
    await fireEvent.click(screen.getByRole("button", { name: /^Incomplete 1$/ }));
    expect(names()).toEqual(["part"]);
    expect(dialog.textContent).toContain("Some items failed");
    await fireEvent.click(screen.getByRole("button", { name: /^All 3$/ }));
    await fireEvent.input(screen.getByRole("searchbox", { name: "Search log" }), { target: { value: "ok" } });
    expect(names()).toEqual(["ok.bin"]);
    await fireEvent.click(screen.getByRole("button", { name: "Copy log" }));
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("ok.bin"));
    expect(writeText).toHaveBeenLastCalledWith(expect.not.stringContaining("bad.bin"));
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("never shows negative ETA, negative duration/speed, or ~0s aggregate ETA for unknown sizes", async () => {
    add({ id: "g", name: "growing.log", status: "running", done: 2048, total: 1024, rate: 512, startedAt: NOW - 1000 });
    add({ id: "c", name: "clock.bin", status: "done", done: 1024, total: 1024, startedAt: NOW, finishedAt: NOW - 5000 });
    render(TransferList, { connId: "c1" });
    const growingRow = rows()[0];
    expect(growingRow.textContent).not.toContain("-");
    expect(growingRow.textContent).toContain("0s");
    const clockRow = rows()[1];
    expect(clockRow.textContent).not.toContain("-");

    await fireEvent.click(within(clockRow).getByRole("button", { name: /^clock\.bin/ }));
    const dialog = screen.getByRole("dialog", { name: "clock.bin" });
    expect(dialog.textContent).not.toContain("-");
  });

  it("a long list shows the first change at once and the rest within 250 ms", async () => {
    vi.useFakeTimers();
    for (let i = 0; i < 400; i++) add({ id: `q${i}`, name: `f${i}`, status: "queued" });
    render(TransferList, { connId: "c1" });
    const done = () => screen.getByRole("button", { name: /^Completed \d+$/ }).textContent?.replace(/\D/g, "");
    const end = async (i: number) => {
      transfers[i].status = "done";
      await tick();
    };
    await end(0);
    expect(done()).toBe("1");
    await end(1);
    await end(2);
    expect(done()).toBe("1");
    await vi.advanceTimersByTimeAsync(250);
    expect(done()).toBe("3");
    await end(3);
    expect(done()).toBe("4");
  });

  it("an upload whose target exists offers Overwrite instead of a Retry that fails again", async () => {
    mockApi({ webdav_upload: () => new Promise(() => {}) });
    add({ id: "e", name: "a.txt", status: "error", protocol: "webdav", etag: "", error: "err.fs.exists" });
    render(TransferList, { connId: "c1" });
    expect(screen.queryByRole("button", { name: "Retry transfer of a.txt" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry all failed" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Details of a.txt" }));
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
    expect(transfers[0].etag).toBeUndefined();
    expect(transfers[0].status).not.toBe("error");
  });

  it("a partial folder with only links and special files left offers no Retry", () => {
    const only = (error: string) => `err.sftp.skipped|${JSON.stringify({ count: 1, names: "x", items: JSON.stringify([{ rel: "x", error }]) })}`;
    add({ id: "l", name: "links", status: "error", error: only("err.fs.special") });
    render(TransferList, { connId: "c1" });
    expect(screen.queryByRole("button", { name: /^Retry/ })).toBeNull();
    cleanup();
    transfers[0].error = only("err.fs.denied");
    render(TransferList, { connId: "c1" });
    expect(screen.getByRole("button", { name: "Retry all failed" })).toBeTruthy();
  });

  it("the details of a single file show how many items of its batch were skipped", async () => {
    add({ id: "s", name: "a.txt", status: "done", skippedByPolicy: 2 });
    render(TransferList, { connId: "c1" });
    await fireEvent.click(screen.getByRole("button", { name: "Details of a.txt" }));
    await fireEvent.click(screen.getByRole("button", { name: "All details…" }));
    expect(screen.getByRole("dialog", { name: "a.txt" }).textContent).toContain("2 skipped");
  });

  it("omits aggregate ~0s ETA when running transfers have unknown total size", () => {
    add({ id: "u", name: "stream.bin", status: "running", done: 4096, total: 0, rate: 1024, startedAt: NOW - 4000 });
    render(TransferList, { connId: "c1" });
    expect(screen.queryByText(/~0s/)).toBeNull();
  });
});
