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

// restore() keeps its behavior; the spy counts how often the panel runs it
vi.mock("../lib/history.svelte", async (orig) => {
  const m = await orig<typeof import("../lib/history.svelte")>();
  return { ...m, restore: vi.fn(m.restore) };
});

import type { Profile } from "../lib/api";
import { app } from "../lib/app.svelte";
import { resetHistory, restore, type HistoryEvent } from "../lib/history.svelte";
import { settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import HistoryPanel from "./HistoryPanel.svelte";
import RestoreDialog from "./RestoreDialog.svelte";
import { clearMocks, expectAccessibleNames, flush, mockApi, type Handler } from "./test-utils";

const DAY = 86_400_000;
// Noon: just after midnight "a minute ago" is yesterday
vi.useFakeTimers({ now: new Date().setHours(12, 0, 0, 0), toFake: ["Date"] });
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
  const m = mockApi({ history_get: () => events, profile_trash_ids: () => ["p1", "p2", "p3"], versions_list: () => [], ...handlers });
  const r = render(HistoryPanel);
  await flush();
  return { m, ...r };
}

/** Clicks Restore on a row and confirms in the dialog */
async function restoreRow(name: string) {
  await fireEvent.click(screen.getByRole("button", { name }));
  await fireEvent.click(within(screen.getByRole("dialog", { name: "Restore this change?" })).getByRole("button", { name: "Restore" }));
  await flush();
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

  it("a transfer batch shows its count; a single transfer shows its name", async () => {
    await setup([
      ev("transfer.done", "a.bin", { at: now - 3 }),
      ev("transfer.done", "c.bin", { at: now - 2, count: 3 }),
      ev("transfer.fail", "d.bin", { at: now - 1, count: 2 }),
    ]);
    expect(rows()).toEqual(["2 transfers failed", "3 transfers finished", "Transfer finished: a.bin"]);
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

    await restoreRow("Restore: Session deleted: db");
    expect(m.argsOf("profile_restore")).toEqual([{ id: "p1" }]);
    expect(screen.queryByRole("button", { name: "Restore: Session deleted: db" })).toBeNull();
    expect(screen.getAllByText("Restored")).toHaveLength(2);
  });

  it("a failed restore shows the error", async () => {
    await setup([ev("profile.delete", "db", { restore: { kind: "profile", id: "p1" } })], {
      profile_restore: () => Promise.reject("err.profile.exists"),
    });
    await restoreRow("Restore: Session deleted: db");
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

const prof = (id: string, extra: Partial<Profile> = {}): Profile => ({
  id,
  name: id,
  group: null,
  host: "192.0.2.11",
  port: 22,
  username: "admin",
  auth: "password",
  keyPath: null,
  jumpProfileId: null,
  hasSecret: false,
  ...extra,
});

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const dialog = () => screen.queryByRole("dialog", { name: "Restore this change?" });
const changeRows = () => within(dialog()!).queryAllByRole("listitem").map((li) => norm(li.textContent));

interface Case {
  /** The row's Restore button */
  button: string;
  events: () => HistoryEvent[];
  /** Texts the dialog shows */
  shows: string[];
  /** Exact list of changed fields, if the kind has one */
  rows?: string[];
  /** Texts that must never appear anywhere */
  hides?: string[];
  /** The restore's effect happened */
  done: (m: ReturnType<typeof mockApi>) => void;
  notDone: (m: ReturnType<typeof mockApi>) => void;
}

const SECRET_VALUES = ["cur-fake-pw", "old-fake-pw", "fake-token-1", "hunter2-fake", "JBSWY3DPEHPK3PXP", "-----BEGIN OPENSSH PRIVATE KEY-----"];
let tabsBefore = 0;

const CASES: Record<string, Case> = {
  profile: {
    button: "Restore: Session deleted: db",
    events: () => [ev("profile.delete", "db", { target: "192.0.2.20:22", restore: { kind: "profile", id: "p1" } })],
    shows: ["The deleted session “db” comes back with its saved passwords and keys.", "192.0.2.20:22"],
    done: (m) => expect(m.argsOf("profile_restore")).toEqual([{ id: "p1" }]),
    notDone: (m) => expect(m.called("profile_restore")).toBe(false),
  },
  profileEdit: {
    button: "Restore: Session edited: web",
    events: () => {
      const cur = prof("p1", {
        name: "web",
        hasSecret: true,
        hasTotp: true,
        hasEmbeddedKey: true,
        expectRules: [{ pattern: "assword:", send: "cur-fake-pw", once: true }],
      });
      app.profiles = [cur];
      const { hasSecret: _, hasTotp: __, hasEmbeddedKey: ___, ...input } = cur;
      // An old or tampered entry carrying secret values: they are listed as changed, never shown
      const before = {
        ...input,
        host: "192.0.2.10",
        expectRules: [{ pattern: "assword:", send: "old-fake-pw", once: true }],
        startupCommand: "export TOKEN=fake-token-1",
        secret: "hunter2-fake",
        totpSecret: "JBSWY3DPEHPK3PXP",
        embeddedKey: "-----BEGIN OPENSSH PRIVATE KEY-----",
      } as unknown as import("../lib/api").ProfileInput;
      return [ev("profile.edit", "web", { restore: { kind: "profileEdit", before } })];
    },
    shows: ["The session “web” goes back to its earlier settings. Saved passwords and keys stay as they are."],
    rows: [
      "Host: 192.0.2.11 → 192.0.2.10",
      "Expect / Auto-respond: changed",
      "Startup command: changed",
      "secret: changed",
      "Two-factor (TOTP) secret: changed",
      "embeddedKey: changed",
    ],
    hides: SECRET_VALUES,
    done: (m) => expect(m.argsOf("profile_save")).toMatchObject([{ profile: { id: "p1", host: "192.0.2.10" } }]),
    notDone: (m) => expect(m.called("profile_save")).toBe(false),
  },
  snippet: {
    button: "Restore: Snippet deleted: Disk",
    events: () => {
      app.snippets = [];
      return [ev("snippet.delete", "Disk", { restore: { kind: "snippet", snippet: { id: "s2", name: "Disk", command: "df -h", execute: true } } })];
    },
    shows: ["The deleted snippet “Disk” comes back:", "After restore", "df -h"],
    rows: [],
    hides: ["Current"],
    done: (m) => expect(m.argsOf("snippets_set")).toEqual([{ snippets: [{ id: "s2", name: "Disk", command: "df -h", execute: true }], base: [] }]),
    notDone: (m) => expect(m.called("snippets_set")).toBe(false),
  },
  snippetEdit: {
    button: "Restore: Snippet edited: Uptime",
    events: () => {
      app.snippets = [{ id: "s1", name: "Uptime", command: "uptime -p", execute: true }];
      return [ev("snippet.edit", "Uptime", { restore: { kind: "snippetEdit", before: { id: "s1", name: "Uptime", command: "uptime", execute: false } } })];
    },
    shows: ["The snippet “Uptime” goes back to its earlier version:", "Current", "uptime -p", "After restore", "uptime"],
    rows: ["Run with Enter: On → Off"],
    done: (m) => expect(m.argsOf("snippets_set")).toEqual([{ snippets: [{ id: "s1", name: "Uptime", command: "uptime", execute: false }], base: [{ id: "s1", name: "Uptime", command: "uptime -p", execute: true }] }]),
    notDone: (m) => expect(m.called("snippets_set")).toBe(false),
  },
  settings: {
    button: "Restore: 2 settings changed",
    events: () => {
      Object.assign(settings, { theme: "dark", cursorBlink: true, fontSize: 14 });
      const before = { ...JSON.parse(JSON.stringify(settings)), theme: "light", cursorBlink: false, fontSize: 20 };
      return [ev("settings.change", "", { target: "theme, cursorBlink", count: 2, restore: { kind: "settings", before } })];
    },
    shows: ["These settings go back to their earlier values:"],
    // fontSize differs too, but a restore keeps it (quiet setting): not listed
    rows: ["Theme: Dark → Light", "Blinking cursor: On → Off"],
    done: () => expect([settings.theme, settings.cursorBlink, settings.fontSize]).toEqual(["light", false, 14]),
    notDone: () => expect([settings.theme, settings.cursorBlink]).toEqual(["dark", true]),
  },
  settingsOpenWith: {
    button: "Restore: 1 setting changed",
    events: () => {
      settings.remoteOpenWith = "external";
      const before = { ...JSON.parse(JSON.stringify(settings)), remoteOpenWith: "ask" };
      return [ev("settings.change", "", { target: "remoteOpenWith", count: 1, restore: { kind: "settings", before } })];
    },
    shows: ["These settings go back to their earlier values:"],
    // Label and values are the ones Settings shows
    rows: ["Open remote files with: External editor → Ask every time"],
    done: () => expect(settings.remoteOpenWith).toBe("ask"),
    notDone: () => expect(settings.remoteOpenWith).toBe("external"),
  },
  tab: {
    button: "Restore: Tab closed: bash",
    events: () => {
      tabsBefore = app.tabs.length;
      const snapshot = { kind: "local", title: "bash", shell: "/bin/bash", req: null, offerSave: false, renamed: false, color: null };
      return [
        ev("tab.close", "bash", {
          target: "/bin/bash",
          restore: { kind: "tab", snapshot: snapshot as unknown as import("../lib/app.svelte").ClosedTab },
        }),
      ];
    },
    shows: ["The tab “bash” reopens. You may be asked to sign in again.", "/bin/bash"],
    done: () => expect(app.tabs.slice(tabsBefore)).toMatchObject([{ kind: "local", title: "bash" }]),
    notDone: () => expect(app.tabs.length).toBe(tabsBefore),
  },
  groups: {
    button: "Restore: 2 sessions moved to Prod",
    events: () => {
      app.profiles = [prof("p1", { group: "Prod" }), prof("p2", { group: "Prod" })];
      // p9 is gone: not counted
      const moves = [
        { id: "p1", group: "Staging" },
        { id: "p2", group: "Staging" },
        { id: "p9", group: null },
      ];
      return [ev("group.move", "Prod", { count: 2, restore: { kind: "groups", moves } })];
    },
    shows: ["2 sessions move back to Staging"],
    hides: ["no group"],
    done: (m) => expect(m.argsOf("profile_save").map((a) => (a.profile as Profile).group)).toEqual(["Staging", "Staging"]),
    notDone: (m) => expect(m.called("profile_save")).toBe(false),
  },
};

describe("HistoryPanel restore confirmation", () => {
  let saved: string;
  beforeEach(() => {
    // Side-by-side restore regions are asserted here; Unified/Wrap default is covered in DiffView.test.
    localStorage.setItem("xaxa.diffMode", "split");
    localStorage.setItem("xaxa.diffWrap", "0");
    toasts.length = 0;
    app.vault = "unlocked";
    app.profiles = [];
    app.snippets = [];
    resetHistory();
    vi.mocked(restore).mockClear();
    saved = JSON.stringify(settings);
  });
  afterEach(() => {
    Object.assign(settings, JSON.parse(saved));
    clearMocks();
  });

  const handlers = { profile_restore: () => ({}), profiles_list: () => app.profiles, profile_save: (a: Record<string, unknown>) => a.profile };

  it.each(Object.keys(CASES))("%s: summary; Cancel and Escape restore nothing; Restore runs it exactly once", async (kind) => {
    const c = CASES[kind];
    const { m } = await setup(c.events(), handlers);
    const open = () => fireEvent.click(screen.getByRole("button", { name: c.button }));

    await open();
    const dlg = dialog()!;
    expect(dlg).toBeTruthy();
    const text = norm(dlg.textContent);
    for (const s of c.shows) expect(text).toContain(norm(s));
    if (c.rows) expect(changeRows()).toEqual(c.rows);
    for (const s of c.hides ?? []) expect(text).not.toContain(s);
    for (const s of c.hides ?? []) expect(document.body.innerHTML).not.toContain(s);
    expectAccessibleNames(dlg);

    await fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    await flush();
    expect(dialog()).toBeNull();
    expect(restore).not.toHaveBeenCalled();
    c.notDone(m);

    await open();
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await flush();
    expect(dialog()).toBeNull();
    expect(restore).not.toHaveBeenCalled();
    c.notDone(m);

    await open();
    await fireEvent.click(within(dialog()!).getByRole("button", { name: "Restore" }));
    await flush();
    expect(dialog()).toBeNull();
    expect(restore).toHaveBeenCalledTimes(1);
    c.done(m);
    // Done once: the row now says Restored instead of a button (a snippet edit's restore is a new, restorable edit)
    expect(screen.getAllByText("Restored")).toHaveLength(1);
    expect(screen.queryAllByRole("button", { name: c.button })).toHaveLength(kind === "snippetEdit" ? 1 : 0);
  });

  it("focus starts on Cancel; Tab goes Close → Cancel → Restore; the confirm button is not a danger button", async () => {
    await setup(CASES.profile.events(), handlers);
    await fireEvent.click(screen.getByRole("button", { name: CASES.profile.button }));
    await flush();
    const dlg = dialog()!;
    const cancel = within(dlg).getByRole("button", { name: "Cancel" });
    expect(cancel.hasAttribute("autofocus")).toBe(true);
    expect(document.activeElement).toBe(cancel);
    const buttons = within(dlg).getAllByRole("button");
    expect(buttons.map((b) => b.textContent?.trim() || b.getAttribute("aria-label"))).toEqual(["Close", "Cancel", "Restore"]);
    expect(dlg.querySelectorAll("[tabindex]:not([tabindex='-1']):not([tabindex='0'])")).toHaveLength(0);
    const confirm = within(dlg).getByRole("button", { name: "Restore" });
    expect(confirm.classList.contains("btn-primary")).toBe(true);
    expect(confirm.classList.contains("btn-danger")).toBe(false);
    expect(document.getElementById(dlg.getAttribute("aria-describedby") ?? "")?.textContent).toContain("“db”");
  });

  it("a double click on Restore restores once", async () => {
    const { m } = await setup(CASES.profile.events(), handlers);
    await fireEvent.click(screen.getByRole("button", { name: CASES.profile.button }));
    const confirm = within(dialog()!).getByRole("button", { name: "Restore" });
    confirm.click();
    confirm.click();
    await flush();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(m.argsOf("profile_restore")).toHaveLength(1);
  });

  it("an entry restored before has no Restore button", async () => {
    const done = ev("snippet.delete", "Disk", { restore: { kind: "snippet", snippet: { id: "s2", name: "Disk", command: "df -h", execute: true } } });
    await setup([done, ev("history.restore", "Disk", { ref: done.id })]);
    expect(screen.queryByRole("button", { name: "Restore: Snippet deleted: Disk" })).toBeNull();
    expect(screen.getByText("Restored")).toBeTruthy();
  });

  it("a failed restore after confirming shows the error and the entry stays restorable", async () => {
    await setup(CASES.profile.events(), { profile_restore: () => Promise.reject("err.profile.exists") });
    await restoreRow(CASES.profile.button);
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "A session with this ID already exists" });
    expect(screen.getByRole("button", { name: CASES.profile.button })).toBeTruthy();
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("a profile edit with nothing left to undo says so", async () => {
    app.profiles = [prof("p1", { name: "web", hasSecret: true })];
    const { hasSecret: _, ...before } = app.profiles[0];
    await setup([ev("profile.edit", "web", { restore: { kind: "profileEdit", before: { ...before } } })], handlers);
    await fireEvent.click(screen.getByRole("button", { name: "Restore: Session edited: web" }));
    expect(changeRows()).toEqual([]);
    expect(dialog()!.textContent).toContain("Nothing differs from the current state.");
  });

  it("labels fields and values like their forms: option names, the jump host's name, an unset flag as Off", () => {
    app.profiles = [prof("p0", { name: "bastion" }), prof("p1", { name: "web", auth: "key", favorite: true })];
    const { hasSecret: _, ...cur } = app.profiles[1];
    const before = { ...cur, auth: "password", jumpProfileId: "p0", favorite: undefined } as import("../lib/api").ProfileInput;
    render(RestoreDialog, { open: true, event: ev("profile.edit", "web", { restore: { kind: "profileEdit", before } }), onconfirm: () => {} });
    expect(changeRows()).toEqual(["Authentication: Private key → Password", "Jump host (ProxyJump): (empty) → bastion", "Pin to favorites: On → Off"]);
    // The arrow is mirrored in RTL so it still points from the old value to the new one
    expect(dialog()!.querySelectorAll("li span.rtl\\:-scale-x-100")).toHaveLength(3);
  });

  it("settings rows use the setting's label and its option names, not keys and raw values", () => {
    Object.assign(settings, { theme: "dark", overwriteUpload: "ask", limitDownKBps: 0 });
    const before = { ...JSON.parse(JSON.stringify(settings)), theme: "light", overwriteUpload: "sizeOrNewer", limitDownKBps: 100 };
    render(RestoreDialog, { open: true, event: ev("settings.change", "", { restore: { kind: "settings", before } }), onconfirm: () => {} });
    expect(changeRows().sort()).toEqual(["Download limit (KiB/s): 0 → 100", "Theme: Dark → Light", "Uploads: if the target already exists: Ask → Overwrite if size differs or source is newer"]);
  });

  it("a snippet restore shows a line diff of the command (current → restored)", () => {
    app.snippets = [{ id: "s1", name: "Uptime", command: "uptime -p", execute: true }];
    const event = ev("snippet.edit", "Uptime", { restore: { kind: "snippetEdit", before: { id: "s1", name: "Uptime", command: "uptime", execute: true } } });
    render(RestoreDialog, { open: true, event, onconfirm: () => {} });
    const dlg = screen.getByRole("dialog", { name: "Restore this change?" });
    expect(within(dlg).getByText("Lines added: 1, removed: 1")).toBeTruthy();
    expect(within(dlg).getByRole("region", { name: "Current" }).textContent).toContain("uptime -p");
    expect(within(dlg).getByRole("region", { name: "After restore" }).textContent).toContain("uptime");
  });
});

