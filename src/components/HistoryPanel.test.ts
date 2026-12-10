import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// settings.svelte.ts (via app.svelte.ts) needs matchMedia when it loads; jsdom has none
vi.hoisted(() => {
  window.matchMedia ??= ((media: string) => ({
    matches: false,
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

import { app } from "../lib/app.svelte";
import { resetHistory, type HistoryEvent } from "../lib/history.svelte";
import { toasts } from "../lib/toast.svelte";
import HistoryPanel from "./HistoryPanel.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

const DAY = 86_400_000;
const now = Date.now();
let seq = 0;
const ev = (type: HistoryEvent["type"], label: string, extra: Partial<HistoryEvent> = {}): HistoryEvent => ({
  id: `e${++seq}`,
  at: now - 60_000,
  type,
  label,
  ...extra,
});

async function setup(events: HistoryEvent[], handlers: Record<string, Handler> = {}) {
  const m = mockApi({ history_get: () => events, profile_trash_ids: () => ["p1", "p2", "p3"], ...handlers });
  const r = render(HistoryPanel);
  await flush();
  return { m, ...r };
}

const rows = () => screen.queryAllByRole("listitem").map((li) => li.querySelector("p")?.textContent);

describe("HistoryPanel", () => {
  beforeEach(() => {
    toasts.length = 0;
    app.vault = "unlocked";
    app.profiles = [];
    resetHistory(); // events queued by an earlier test would show up in the list
  });
  afterEach(() => {
    clearMocks();
    vi.restoreAllMocks();
  });

  it("lists events newest first under day headings; every control is named", async () => {
    const { container } = await setup([
      ev("conn.open", "web", { at: now - 2 * DAY, target: "root@192.0.2.10:22" }),
      ev("snippet.run", "Disk"),
    ]);
    expect(rows()).toEqual(["Snippet run: Disk", "Connected to web"]);
    expect(screen.getByRole("heading", { name: "Today" })).toBeTruthy();
    expect(screen.getByText("root@192.0.2.10:22").getAttribute("dir")).toBe("ltr");
    expectAccessibleNames(container);
  });

  it("type filter, date range and search filter the list", async () => {
    await setup([
      ev("conn.open", "web"),
      ev("snippet.run", "Disk"),
      ev("alert", "Disk full"),
      ev("transfer.done", "backup.tar", { at: now - 10 * DAY }),
    ]);
    await fireEvent.change(screen.getByLabelText("Filter by type"), { target: { value: "alerts" } });
    expect(rows()).toEqual(["Disk full"]);
    await fireEvent.change(screen.getByLabelText("Filter by type"), { target: { value: "all" } });
    await fireEvent.change(screen.getByLabelText("Time range"), { target: { value: "7" } });
    expect(rows()).toHaveLength(3);
    await fireEvent.change(screen.getByLabelText("Time range"), { target: { value: "all" } });
    await fireEvent.input(screen.getByLabelText("Search history"), { target: { value: "DISK" } });
    expect(rows()).toEqual(["Disk full", "Snippet run: Disk"]);
    await fireEvent.input(screen.getByLabelText("Search history"), { target: { value: "nothing-like-this" } });
    expect(screen.getByText("No matching activity")).toBeTruthy();
  });

  it("Restore button states: enabled, disabled when it makes no sense, Restored after a restore", async () => {
    const deleted = ev("profile.delete", "db", { restore: { kind: "profile", id: "p1" } });
    const back = ev("profile.delete", "web", { restore: { kind: "profile", id: "p2" } });
    const done = ev("profile.delete", "old", { restore: { kind: "profile", id: "p3" } });
    app.profiles = [{ id: "p2", name: "web", group: null, host: "192.0.2.11", port: 22, username: "root", auth: "agent", keyPath: null, jumpProfileId: null, hasSecret: false }];
    const { m } = await setup([deleted, back, done, ev("history.restore", "old", { ref: done.id })], {
      profile_restore: () => ({}),
      profiles_list: () => [],
    });
    expect((screen.getByRole("button", { name: "Restore: Session deleted: web" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Restore: Session deleted: web" }).title).toMatch(/can't be restored/);
    expect(screen.getByRole("button", { name: "Restore: Session deleted: db" }).title).toBe("");
    expect(screen.queryByRole("button", { name: "Restore: Session deleted: old" })).toBeNull();
    expect(screen.getAllByText("Restored")).toHaveLength(1);

    await fireEvent.click(screen.getByRole("button", { name: "Restore: Session deleted: db" }));
    await flush();
    expect(m.argsOf("profile_restore")).toEqual([{ id: "p1" }]);
    expect(screen.queryByRole("button", { name: "Restore: Session deleted: db" })).toBeNull();
    expect(screen.getAllByText("Restored")).toHaveLength(2);
  });

  it("a failed restore shows the error", async () => {
    await setup([ev("profile.delete", "db", { restore: { kind: "profile", id: "p1" } })], {
      profile_restore: () => Promise.reject("err.profile.exists"),
    });
    await fireEvent.click(screen.getByRole("button", { name: "Restore: Session deleted: db" }));
    await flush();
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "A session with this ID already exists" });
  });

  it("only 200 rows render until Show more", async () => {
    await setup(Array.from({ length: 250 }, (_, i) => ev("conn.open", `host-${i}`)));
    expect(rows()).toHaveLength(200);
    await fireEvent.click(screen.getByRole("button", { name: "Show 50 more" }));
    expect(rows()).toHaveLength(250);
    expect(screen.queryByRole("button", { name: /Show \d+ more/ })).toBeNull();
  });

  it("Clear asks for confirmation, then deletes the history and the trash", async () => {
    const { m } = await setup([ev("conn.open", "web")]);
    await fireEvent.click(screen.getByRole("button", { name: "Clear history…" }));
    const dlg = screen.getByRole("dialog", { name: "Clear history" });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    expect(m.called("history_clear")).toBe(false);
    await fireEvent.click(screen.getByRole("button", { name: "Clear history…" }));
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Clear history" })).getByRole("button", { name: "Clear" }));
    await flush();
    expect(m.called("history_clear")).toBe(true);
    expect(m.called("trash_empty")).toBe(true);
    expect(screen.getByText("No activity yet")).toBeTruthy();
  });

  it("a load error is shown", async () => {
    await setup([], { history_get: () => Promise.reject("err.vault.locked") });
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load the history");
  });
});
