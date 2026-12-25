import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, expectAccessibleNames, expectMenuToggles, flush, mockApi } from "./test-utils";

// jsdom has no matchMedia; settings.svelte calls it when the module loads
vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

import type { Profile } from "../lib/api";
import { flushSync } from "svelte";
import { answer, app, beforeLock, beforeQuit, prompt } from "../lib/app.svelte";
import { history } from "../lib/history.svelte";
import { settings } from "../lib/settings.svelte";
import { pauseToast, resumeToast, toasts } from "../lib/toast.svelte";
import Sidebar from "./Sidebar.svelte";

const prof = (o: Partial<Profile> & Pick<Profile, "id" | "name">): Profile => ({
  group: null,
  host: `${o.id}.example.com`,
  port: 22,
  username: "root",
  auth: "password",
  keyPath: null,
  jumpProfileId: null,
  hasSecret: false,
  ...o,
});

const PROFILES = [
  prof({ id: "p1", name: "web-1", group: "Üretim", host: "192.0.2.1" }),
  prof({ id: "p2", name: "db-1", group: "Üretim", host: "192.0.2.2", port: 2222, hasSecret: true }),
  prof({ id: "p3", name: "test-box", group: "Dev", username: "deploy", host: "İSTANBUL.example" }),
  prof({ id: "p4", name: "nas", host: "192.0.2.5" }),
];

let ipc: ReturnType<typeof mockApi>;
let saved: Profile[];

beforeEach(() => {
  localStorage.clear();
  app.paletteOpen = app.sshImportOpen = app.knownHostsOpen = false;
  saved = structuredClone(PROFILES);
  ipc = mockApi({
    profiles_list: () => saved,
    // The connection attempt hangs: the tab stays "connecting"
    ssh_connect: () => new Promise(() => {}),
    profile_save: (a) => ({ ...(a.profile as Profile), id: "new", hasSecret: false }),
    ssh_config_hosts: () => [],
  });
  Object.assign(app, {
    profiles: structuredClone(PROFILES),
    profilesStatus: "ready",
    shells: [
      { id: "/bin/bash", name: "bash", path: "/bin/bash", args: [] },
      { id: "/usr/bin/zsh", name: "zsh", path: "/usr/bin/zsh", args: [] },
    ],
    snippets: [],
    tabs: [],
    order: [],
    activeId: null,
    connections: {},
    recent: [],
    editor: null,
  });
  toasts.length = 0;
});

afterEach(async () => {
  // A pending delete outlives the component
  await Promise.all([...beforeLock].map((f) => f()));
  clearMocks();
});

const nav = () => screen.getByRole("navigation", { name: "Session list" });
const profileButton = (name: string) => within(nav()).getByRole("button", { name: new RegExp(`^${name}`) });
const visibleNames = () => [...nav().querySelectorAll("li span.block.truncate.leading-5")].map((e) => e.textContent);

describe("Sidebar — profile list", () => {
  it("wraps an IPv6 address with a custom port in brackets", () => {
    app.profiles[0].host = "2001:db8::1";
    app.profiles[0].port = 2222;
    render(Sidebar);
    expect(screen.getByText("root@[2001:db8::1]:2222")).toBeTruthy();
  });

  it("groups profiles: groups alphabetical, ungrouped last, sorted by name and counted within groups", () => {
    render(Sidebar);
    const headers = within(nav())
      .getAllByRole("button", { expanded: true })
      .map((b) => b.textContent?.replace(/\s+/g, " ").trim());
    expect(headers).toEqual(["Dev 1", "Üretim 2", "Ungrouped 1"]);
    expect(visibleNames()).toEqual(["test-box", "db-1", "web-1", "nas"]);
    // A non-default port is shown, 22 is not
    expect(screen.getByText("root@192.0.2.2:2222")).toBeTruthy();
    expect(screen.getByText("root@192.0.2.1")).toBeTruthy();
  });

  it("clicking a group header collapses and expands it", async () => {
    render(Sidebar);
    const header = within(nav()).getByRole("button", { name: /Üretim/ });
    await fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(within(nav()).queryByRole("button", { name: /^web-1/ })).toBeNull();
    expect(visibleNames()).toEqual(["test-box", "nas"]);
    await fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(profileButton("web-1")).toBeTruthy();
  });

  it("a single ungrouped list renders without headers", () => {
    app.profiles = [prof({ id: "a", name: "solo" })];
    render(Sidebar);
    expect(within(nav()).queryByRole("button", { expanded: true })).toBeNull();
    expect(within(nav()).queryByText("Ungrouped")).toBeNull();
    expect(profileButton("solo")).toBeTruthy();
  });

  it("shows an empty state message without profiles", () => {
    app.profiles = [];
    render(Sidebar);
    expect(screen.getByText(/No saved sessions yet/)).toBeTruthy();
  });

  it("shows loading until the first load, and an error with Retry instead of the empty state when it fails", async () => {
    app.profiles = [];
    app.profilesStatus = "loading";
    render(Sidebar);
    expect(within(nav()).getByRole("status").textContent).toBe("Loading…");
    expect(screen.queryByText(/No saved sessions yet/)).toBeNull();

    app.profilesStatus = "error";
    await flush();
    expect(within(nav()).getByRole("alert").textContent).toBe("Saved sessions could not be loaded.");
    expect(screen.queryByText(/No saved sessions yet/)).toBeNull();
    // Retry loads the list again
    await fireEvent.click(within(nav()).getByRole("button", { name: "Try again" }));
    await flush();
    expect(ipc.called("profiles_list")).toBe(true);
    expect(app.profilesStatus).toBe("ready");
    expect(visibleNames()).toContain("web-1");
  });
});

describe("Sidebar — search", () => {
  it("filters by name, user@host and group; case-insensitive including Turkish letters", async () => {
    render(Sidebar);
    const search = screen.getByRole("searchbox", { name: "Search sessions" });

    await fireEvent.input(search, { target: { value: "WEB" } });
    expect(visibleNames()).toEqual(["web-1"]);

    await fireEvent.input(search, { target: { value: "deploy@" } });
    expect(visibleNames()).toEqual(["test-box"]);

    await fireEvent.input(search, { target: { value: "üretim" } });
    expect(visibleNames()).toEqual(["db-1", "web-1"]);

    await fireEvent.input(search, { target: { value: "istanbul" } });
    expect(visibleNames()).toEqual(["test-box"]);

    // Turkish data on purpose: ASCII "I" must not fold to "ı" under a Turkish UI; unaccented input also matches
    await fireEvent.input(search, { target: { value: "ISTANBUL" } });
    expect(visibleNames()).toEqual(["test-box"]);
    await fireEvent.input(search, { target: { value: "uretim" } });
    expect(visibleNames()).toEqual(["db-1", "web-1"]);

    await fireEvent.input(search, { target: { value: "no-such-thing" } });
    expect(visibleNames()).toEqual([]);
    expect(screen.getByRole("status").textContent?.trim()).toBe("No matching sessions.");

    await fireEvent.input(search, { target: { value: "" } });
    expect(visibleNames()).toHaveLength(4);
  });
});

describe("Sidebar — opening sessions", () => {
  it("double-click opens an SSH tab, starts connecting and adds it to recents", async () => {
    render(Sidebar);
    await fireEvent.dblClick(profileButton("db-1"));
    await flush();
    expect(app.tabs).toHaveLength(1);
    expect(app.tabs[0]).toMatchObject({ kind: "ssh", title: "db-1", connecting: true });
    expect(app.activeId).toBe(app.tabs[0].id);
    expect(ipc.argsOf("ssh_connect")[0].req).toMatchObject({
      host: "192.0.2.2",
      port: 2222,
      username: "root",
      profileId: "p2",
    });
    expect(app.recent).toEqual(["p2"]);
  });

  it("a single click does not connect", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    expect(app.tabs).toHaveLength(0);
  });

  it("Enter opens an SSH tab", async () => {
    render(Sidebar);
    await fireEvent.keyDown(profileButton("nas"), { key: "Enter" });
    expect(app.tabs.map((t) => [t.kind, t.title])).toEqual([["ssh", "nas"]]);
  });

  it("arrow keys move focus between visible rows", async () => {
    render(Sidebar);
    const rows = [...nav().querySelectorAll<HTMLButtonElement>("[data-row]")];
    rows[0].focus();
    await fireEvent.keyDown(rows[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[1]);
    await fireEvent.keyDown(rows[1], { key: "ArrowUp" });
    expect(document.activeElement).toBe(rows[0]);
    await fireEvent.keyDown(rows[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(rows[0]);
  });

  it("row buttons open SSH and SFTP tabs", async () => {
    render(Sidebar);
    // Default 28px icon-button size, and the hover-only strip also shows on keyboard focus
    for (const name of ["SSH terminal: web-1", "SFTP: web-1", "More actions: web-1"]) {
      const btn = screen.getByRole("button", { name });
      expect(btn.classList.contains("size-6")).toBe(false);
      expect(btn.parentElement?.className).toContain("group-focus-within:opacity-100");
    }
    await fireEvent.click(screen.getByRole("button", { name: "SSH terminal: web-1" }));
    await fireEvent.click(screen.getByRole("button", { name: "SFTP: web-1" }));
    expect(app.tabs.map((t) => [t.kind, t.title])).toEqual([
      ["ssh", "web-1"],
      ["sftp", "SFTP: web-1"],
    ]);
  });
});

describe("Sidebar — keyboard", () => {
  it("Down goes from the view switch and from the search into the list; Home and End switch the view", async () => {
    render(Sidebar);
    const radio = (name: string) => screen.getByRole("radio", { name });
    const list = screen.getByRole("navigation", { name: "Session list" });
    radio("Connections").focus();
    await fireEvent.keyDown(radio("Connections"), { key: "ArrowDown" });
    expect(list.contains(document.activeElement)).toBe(true);
    const search = document.getElementById("sessions-search")!;
    search.focus();
    await fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(list.contains(document.activeElement)).toBe(true);
    const before = app.sidebarView;
    await fireEvent.keyDown(radio("Connections"), { key: "Home" });
    const first = app.sidebarView;
    await fireEvent.keyDown(screen.getAllByRole("radio")[0], { key: "End" });
    expect(new Set([first, app.sidebarView])).toEqual(new Set(["connections", "projects"]));
    app.sidebarView = before;
  });
});

describe("Sidebar — context menu", () => {
  it("right-click opens the menu; the first item gets focus; Esc closes it", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("web-1"));
    const menu = screen.getByRole("menu");
    const items = within(menu).getAllByRole("menuitem").map((b) => b.textContent?.replace(/\s+/g, " ").trim());
    expect(items).toEqual([
      "SSH terminal Enter",
      "SFTP",
      "Edit F2",
      "Duplicate Ctrl+D",
      "Add to favorites",
      "Color label",
      "Copy ssh command",
      "Copy host",
      "Move to group…",
      "Remove from group",
      "Delete Delete",
    ]);
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "SSH terminal" }));
    await fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("the More actions button opens the menu; focus returns to the button on close", async () => {
    render(Sidebar);
    const more = screen.getByRole("button", { name: "More actions: nas" });
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await flush();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(more);
  });

  it("a second click on a row's More actions or the selection's Actions closes the menu", async () => {
    render(Sidebar);
    await expectMenuToggles(screen.getByRole("button", { name: "More actions: nas" }));
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.keyDown(profileButton("nas"), { key: " ", ctrlKey: true });
    await expectMenuToggles(screen.getByRole("button", { name: "Actions…" }));
  });

  it("Shift+F10 and the ContextMenu key open the menu from the keyboard", async () => {
    render(Sidebar);
    const btn = profileButton("nas");
    await fireEvent.keyDown(btn, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu")).toBeTruthy();
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(document.activeElement).toBe(btn);
    await fireEvent.keyDown(btn, { key: "ContextMenu" });
    expect(screen.getByRole("menu")).toBeTruthy();
    // F10 without Shift does not open the menu
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await fireEvent.keyDown(btn, { key: "F10" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("the SSH terminal and SFTP items open the matching tab and close the menu", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("web-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "SFTP" }));
    expect(screen.queryByRole("menu")).toBeNull();
    await fireEvent.contextMenu(screen.getByText("web-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "SSH terminal" }));
    expect(app.tabs.map((t) => [t.kind, t.title])).toEqual([
      ["sftp", "SFTP: web-1"],
      ["ssh", "web-1"],
    ]);
  });

  it("Edit opens the profile editor with that profile", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("db-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    expect(app.editor?.profile?.id).toBe("p2");
  });

  it("Duplicate opens an unsaved '(copy)' draft in the editor; says the password is not copied", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("db-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
    await flush();
    expect(ipc.called("profile_save")).toBe(false);
    const { id: _, hasSecret: __, ...rest } = PROFILES[1];
    expect(app.editor).toEqual({ profile: null, draft: { ...rest, name: "db-1 (copy)" } });
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([
      ["info", "Saved passwords and TOTP aren't copied; enter them for the copy if needed."],
    ]);
  });

  it("shows no note when duplicating a profile without a password", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("nas"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
    expect(app.editor?.draft?.name).toBe("nas (copy)");
    expect(toasts).toEqual([]);
  });
});

describe("Sidebar — delete with Undo", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const undoToast = () => toasts.find((t) => t.action?.label === "Undo");
  const expire = () => vi.advanceTimersByTimeAsync(6000);

  async function deleteViaMenu(name: string) {
    await fireEvent.contextMenu(screen.getByText(name));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  }

  it("hides the row at once without a dialog; the real delete runs when the Undo toast expires", async () => {
    app.recent = ["p2", "p1"];
    render(Sidebar);
    await deleteViaMenu("db-1");
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(within(nav()).queryByRole("button", { name: /^db-1/ })).toBeNull();
    expect(undoToast()?.message).toBe('"db-1" deleted');
    expect(ipc.called("profile_delete")).toBe(false);
    saved = saved.filter((p) => p.id !== "p2");
    await expire();
    expect(ipc.called("secret_clear")).toBe(false);
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p2" }]);
    expect(app.recent).toEqual(["p1"]);
    expect(JSON.parse(localStorage.getItem("xaxa.recent")!)).toEqual(["p1"]);
    expect(within(nav()).queryByRole("button", { name: /^db-1/ })).toBeNull();
    expect(undoToast()).toBeUndefined();
  });

  it("moves focus to the neighbour row, from the Delete key and from the menu", async () => {
    render(Sidebar);
    const rows = () => [...nav().querySelectorAll<HTMLElement>("[data-row]")];
    const [first, second] = rows().map((r) => r.dataset.id);
    rows()[0].focus();
    await fireEvent.keyDown(rows()[0], { key: "Delete" });
    await vi.advanceTimersByTimeAsync(0);
    expect(rows().some((r) => r.dataset.id === first)).toBe(false);
    expect((document.activeElement as HTMLElement).dataset.id).toBe(second);
    // The last row goes: focus moves up
    const last = rows().at(-1)!;
    const above = rows().at(-2)!;
    last.focus();
    await fireEvent.keyDown(last, { key: "ContextMenu" });
    await fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(above);
  });

  it("Undo brings the row back and deletes nothing", async () => {
    render(Sidebar);
    await deleteViaMenu("nas");
    undoToast()!.action!.run();
    await expire();
    expect(ipc.called("profile_delete")).toBe(false);
    expect(within(nav()).getByRole("button", { name: /^nas/ })).toBeTruthy();
  });

  it("the delete waits while its toast is paused (hover/focus); Ctrl+Z undoes it outside text fields", async () => {
    render(Sidebar);
    await deleteViaMenu("nas");
    const id = undoToast()!.id;
    pauseToast(id);
    await expire();
    expect(ipc.called("profile_delete")).toBe(false);
    resumeToast(id);
    await expire();
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p4" }]);

    await deleteViaMenu("web-1");
    await fireEvent.keyDown(screen.getByRole("searchbox", { name: "Search sessions" }), { key: "z", ctrlKey: true });
    expect(undoToast()).toBeTruthy();
    await fireEvent.keyDown(document.body, { key: "z", ctrlKey: true });
    expect(undoToast()).toBeUndefined();
    expect(within(nav()).getByRole("button", { name: /^web-1/ })).toBeTruthy();
    await expire();
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p4" }]);
  });

  it("a second delete commits the first one at once", async () => {
    render(Sidebar);
    await deleteViaMenu("nas");
    await deleteViaMenu("web-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p4" }]);
    await expire();
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p4" }, { id: "p1" }]);
  });

  it("hiding the sidebar keeps Undo; quitting commits the delete, also while it is hidden", async () => {
    const { unmount } = render(Sidebar);
    await deleteViaMenu("nas");
    unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(ipc.called("profile_delete")).toBe(false);
    undoToast()!.action!.run();
    const again = render(Sidebar);
    expect(within(nav()).getByRole("button", { name: /^nas/ })).toBeTruthy();

    await deleteViaMenu("nas");
    again.unmount();
    render(Sidebar);
    expect(within(nav()).queryByRole("button", { name: /^nas/ })).toBeNull();
    await Promise.all([...beforeQuit].map((f) => f()));
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p4" }]);
  });

  it("the beforeLock hook commits a pending delete; a lock from elsewhere brings the row back instead", async () => {
    render(Sidebar);
    await deleteViaMenu("nas");
    await Promise.all([...beforeLock].map((f) => f()));
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p4" }]);

    await deleteViaMenu("web-1");
    app.vault = "locked"; // vault-locked from another window: the delete could only fail now
    flushSync();
    await expire();
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p4" }]);
    expect(undoToast()).toBeUndefined();
    expect(toasts.filter((t) => t.kind === "error")).toEqual([]);
    app.vault = "loading";
  });

  it("the beforeQuit hook waits for a pending delete", async () => {
    render(Sidebar);
    await deleteViaMenu("nas");
    await Promise.all([...beforeQuit].map((f) => f()));
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p4" }]);
  });

  it("a failed delete reports the error, keeps recents and shows the row again", async () => {
    mockApi({ profiles_list: () => saved, profile_delete: () => Promise.reject("delete failed") });
    app.recent = ["p4"];
    render(Sidebar);
    await deleteViaMenu("nas");
    await expire();
    expect(app.recent).toEqual(["p4"]);
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "delete failed"]]);
    expect(within(nav()).getByRole("button", { name: /^nas/ })).toBeTruthy();
  });

  it("a bulk delete goes on after a failure and says which session failed and how many are gone", async () => {
    ipc = mockApi({
      profiles_list: () => saved,
      profile_delete: ({ id }) => (id === "p2" ? Promise.reject("in use") : null),
    });
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.keyDown(profileButton("nas"), { key: "Delete" });
    await expire();
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p2" }, { id: "p4" }]);
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "1 of 2 sessions deleted. db-1: in use"]]);
  });

  it("the Delete key deletes the focused row, or the selection it belongs to", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.keyDown(profileButton("nas"), { key: "Delete" });
    expect(undoToast()?.message).toBe("2 sessions deleted");
    await expire();
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p2" }, { id: "p4" }]);
  });

  it("deleting a jump host asks first, lists the sessions using it and deletes them together", async () => {
    app.profiles = app.profiles.map((p) => (p.id === "p4" || p.id === "p3" ? { ...p, jumpProfileId: "p2" } : p));
    render(Sidebar);
    await deleteViaMenu("db-1");
    const dlg = screen.getByRole("dialog", { name: "Delete session" });
    expect(within(dlg).getByRole("alert").textContent).toContain("jump host");
    expect(within(dlg).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["test-box", "nas"]);
    await fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    expect(ipc.called("profile_delete")).toBe(false);
    expect(undoToast()).toBeUndefined();

    await deleteViaMenu("db-1");
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Delete session" })).getByRole("button", { name: "Delete (3)" }));
    await expire();
    // The users of the jump host go first
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p3" }, { id: "p4" }, { id: "p2" }]);
  });

  it("a vault lock closes the jump host confirmation", async () => {
    app.profiles = app.profiles.map((p) => (p.id === "p4" ? { ...p, jumpProfileId: "p2" } : p));
    render(Sidebar);
    await deleteViaMenu("db-1");
    const dlg = screen.getByRole("dialog", { name: "Delete session" });
    app.vault = "locked";
    await vi.advanceTimersByTimeAsync(0);
    expect((dlg as HTMLDialogElement).open).toBe(false);
    app.vault = "loading";
  });
});

describe("Sidebar — quick connect", () => {
  const quick = () => screen.getByRole("textbox", { name: /Quick connect/ }) as HTMLInputElement;
  const submit = async (v: string) => {
    await fireEvent.input(quick(), { target: { value: v } });
    await fireEvent.submit(quick().form!);
  };

  it("valid input opens an SSH tab with agent auth and clears the field", async () => {
    render(Sidebar);
    await submit("deploy@example.com:2222");
    expect(app.tabs.map((t) => [t.kind, t.title])).toEqual([["ssh", "deploy@example.com"]]);
    expect(app.tabs[0].offerSave).toBe(true);
    await flush();
    expect(ipc.argsOf("ssh_connect")[0].req).toMatchObject({
      host: "example.com",
      port: 2222,
      username: "deploy",
      auth: "agent",
      profileId: null,
    });
    expect(quick().value).toBe("");
    expect(quick().getAttribute("aria-invalid")).toBe("false");
  });

  it("accepts a bracketed IPv6 address", async () => {
    render(Sidebar);
    await submit("u@[::1]");
    expect(app.tabs[0].title).toBe("u@::1");
  });

  it("shows an error for bad input and keeps the field; the error clears on typing", async () => {
    render(Sidebar);
    for (const bad of ["ssh -x host", "u@h:70000", "u@h:0"]) {
      await submit(bad);
      expect(quick().getAttribute("aria-invalid")).toBe("true");
      expect(quick().getAttribute("aria-describedby")).toBe("quick-error");
      expect(screen.getByText("Format: [user@]host[:port] or ssh [-p port] [-i keyfile] [-l user] host · IPv6: user@[::1]:22")).toBeTruthy();
      expect(quick().value).toBe(bad);
    }
    expect(app.tabs).toHaveLength(0);
    await fireEvent.input(quick(), { target: { value: "u@h" } });
    expect(quick().getAttribute("aria-invalid")).toBe("false");
    expect(screen.queryByText("Format: [user@]host[:port] or ssh [-p port] [-i keyfile] [-l user] host · IPv6: user@[::1]:22")).toBeNull();
  });

  it("empty input does nothing", async () => {
    render(Sidebar);
    await submit("   ");
    expect(app.tabs).toHaveLength(0);
    expect(quick().getAttribute("aria-invalid")).toBe("false");
  });
});

describe("Sidebar — top buttons and local shells", () => {
  it("New session opens an empty profile editor", async () => {
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "New session" }));
    expect(app.editor).toEqual({ profile: null });
  });

  it("the local terminal tooltip has no empty parentheses when its shortcut is off", () => {
    settings.shortcuts = { newTab: "" };
    try {
      render(Sidebar);
      expect(screen.getByRole("button", { name: "Open a local terminal with the default shell" }).title).toBe("Local terminal");
    } finally {
      settings.shortcuts = {};
    }
  });

  it("a VNC or RDP row's tooltip names its protocol, not Telnet", () => {
    app.profiles = [
      prof({ id: "v", name: "vnc-box", protocol: "vnc", port: 5900 }),
      prof({ id: "r", name: "rdp-box", protocol: "rdp", port: 3389 }),
    ];
    render(Sidebar);
    expect(profileButton("vnc-box").title).toContain("double-click or Enter: VNC session");
    expect(profileButton("rdp-box").title).toContain("double-click or Enter: RDP session");
  });

  it("the import button opens the ssh config import dialog", async () => {
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "Import from ~/.ssh/config" }));
    expect(app.sshImportOpen).toBe(true);
  });

  it("shell list: opens a local terminal with the clicked shell; + uses the default shell", async () => {
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "zsh" }));
    await fireEvent.click(screen.getByRole("button", { name: "Open a local terminal with the default shell" }));
    expect(app.tabs.map((t) => [t.kind, t.title, t.shell])).toEqual([
      ["local", "zsh", "/usr/bin/zsh"],
      ["local", "Local terminal", null],
    ]);
  });

  it("the Local terminal section is collapsible; shows a note without shells", async () => {
    app.shells = [];
    render(Sidebar);
    expect(screen.getByText("No shells found")).toBeTruthy();
    const toggle = screen.getByRole("button", { name: "Local terminal" });
    await fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("No shells found")).toBeNull();
  });
});

describe("Sidebar — accessibility", () => {
  it("accessibility: all controls have accessible names (list, menu and delete confirmation open)", async () => {
    const { container } = render(Sidebar);
    expectAccessibleNames(container);
    await fireEvent.contextMenu(screen.getByText("web-1"));
    expectAccessibleNames(document.body);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expectAccessibleNames(document.body);
  });
});

describe("Sidebar — UX improvements", () => {
  it("collapsed groups are forced open while searching and stay collapsed once the search is cleared", async () => {
    render(Sidebar);
    const header = within(nav()).getByRole("button", { name: /Üretim/ });
    await fireEvent.click(header);
    expect(within(nav()).queryByRole("button", { name: /^web-1/ })).toBeNull();

    const search = screen.getByRole("searchbox", { name: "Search sessions" });
    await fireEvent.input(search, { target: { value: "web" } });
    expect(profileButton("web-1")).toBeTruthy();

    await fireEvent.input(search, { target: { value: "" } });
    expect(within(nav()).queryByRole("button", { name: /^web-1/ })).toBeNull();
  });

  it("live connection status dot: green when connected, pulsing amber when connecting", () => {
    app.connections = {
      c1: { label: "web-1", profileId: "p1", status: "connected" },
      c2: { label: "db-1", profileId: "p2", status: "connecting" },
    };
    render(Sidebar);
    const connectedDot = profileButton("web-1").querySelector("[data-status='connected']") as HTMLElement;
    expect(connectedDot).toBeTruthy();
    expect(connectedDot.className).toContain("bg-success");

    const connectingDot = profileButton("db-1").querySelector("[data-status='connecting']") as HTMLElement;
    expect(connectingDot).toBeTruthy();
    expect(connectingDot.className).toContain("bg-warning");
    expect(connectingDot.className).toContain("animate-pulse");

    expect(profileButton("nas").querySelector("[data-status]")).toBeNull();
  });

  it("shows a Jump badge and description for a profile with ProxyJump", () => {
    app.profiles = [
      prof({ id: "p1", name: "bastion", host: "192.0.2.1" }),
      prof({ id: "p2", name: "internal", host: "192.0.2.2", jumpProfileId: "p1" }),
    ];
    render(Sidebar);
    const badge = within(profileButton("internal")).getByText("Jump");
    expect(badge.getAttribute("title")).toContain("bastion");
    expect(within(profileButton("bastion")).queryByText("Jump")).toBeNull();
  });

  it("a single click selects (highlights) the row; action buttons are positioned as an overlay", async () => {
    render(Sidebar);
    const btn = profileButton("web-1");
    const li = btn.closest("li") as HTMLElement;
    expect(li.hasAttribute("data-selected")).toBe(false);
    await fireEvent.click(btn);
    expect(li.getAttribute("data-selected")).toBe("true");
    expect(li.className).toContain("bg-accent-soft");
    expect(app.tabs).toHaveLength(0);
    const actions = li.querySelector("div.absolute");
    expect(actions?.className).toContain("inset-e-1");
  });

  it("collapsed groups and the Local terminal state are saved to localStorage", async () => {
    const { unmount } = render(Sidebar);
    await fireEvent.click(within(nav()).getByRole("button", { name: /Üretim/ }));
    await fireEvent.click(screen.getByRole("button", { name: "Local terminal" }));
    expect(JSON.parse(localStorage.getItem("xaxa.sidebarCollapsed")!)).toEqual({ Üretim: true });
    expect(localStorage.getItem("xaxa.shellsOpen")).toBe("0");

    unmount();
    render(Sidebar);
    expect(within(nav()).getByRole("button", { name: /Üretim/ }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: "Local terminal" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("resizes the side panel only with the primary button that started the drag", async () => {
    render(Sidebar);
    const sep = screen.getByRole("separator", { name: "Resize sidebar" });
    await fireEvent.pointerDown(sep, { button: 2, clientX: 256 });
    await fireEvent.pointerMove(window, { clientX: 400 });
    await fireEvent.pointerUp(window);
    expect(sep.getAttribute("aria-valuenow")).toBe("256");
    await fireEvent.pointerDown(sep, { pointerId: 1, button: 0, clientX: 256 });
    await fireEvent.pointerMove(window, { pointerId: 2, clientX: 410 });
    await fireEvent.pointerUp(window, { pointerId: 2 });
    expect(sep.getAttribute("aria-valuenow")).toBe("256");
    await fireEvent.pointerMove(window, { pointerId: 1, clientX: 310 });
    await fireEvent.pointerUp(window, { pointerId: 1 });
    expect(sep.getAttribute("aria-valuenow")).toBe("310");
  });

  it("sidebar width is dragged between 200-420px and stored", async () => {
    const { container, unmount } = render(Sidebar);
    const aside = container.querySelector("aside") as HTMLElement;
    expect(aside.style.width).toBe("256px");

    const sep = screen.getByRole("separator", { name: "Resize sidebar" });
    await fireEvent.pointerDown(sep, { clientX: 256 });
    await fireEvent.pointerMove(window, { clientX: 320 });
    await fireEvent.pointerUp(window);
    expect(aside.style.width).toBe("320px");
    expect(localStorage.getItem("xaxa.sidebarWidth")).toBe("320");

    // Upper bound (420px) and lower bound (200px)
    await fireEvent.pointerDown(sep, { clientX: 320 });
    await fireEvent.pointerMove(window, { clientX: 600 });
    await fireEvent.pointerUp(window);
    expect(aside.style.width).toBe("420px");

    await fireEvent.pointerDown(sep, { clientX: 420 });
    await fireEvent.pointerMove(window, { clientX: 100 });
    await fireEvent.pointerUp(window);
    expect(aside.style.width).toBe("200px");

    unmount();
    const { container: c2 } = render(Sidebar);
    expect((c2.querySelector("aside") as HTMLElement).style.width).toBe("200px");

    // Double-click resets to the default (256px)
    await fireEvent.dblClick(screen.getByRole("separator", { name: "Resize sidebar" }));
    expect((c2.querySelector("aside") as HTMLElement).style.width).toBe("256px");
  });
});

describe("Sidebar — favorites, color and serial port", () => {
  it("favorites are a separate group on top; the color label is announced; the menu toggles favorite", async () => {
    app.profiles = [{ ...app.profiles[3], favorite: true, color: "red" }, ...app.profiles.slice(0, 3)];
    render(Sidebar);
    const headers = screen.getAllByRole("button", { expanded: true }).map((b) => b.textContent?.trim());
    expect(headers[0]).toMatch(/^Favorites/);
    expect(screen.getAllByText("Red (production)").length).toBeGreaterThan(0);
    await fireEvent.contextMenu(screen.getAllByText("nas")[0]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Remove from favorites" }));
    await flush();
    expect(ipc.argsOf("profile_save")[0].profile).toMatchObject({ id: "p4", favorite: false, color: "red" });
  });

  it("the serial port dialog lists ports and opens a tab at the chosen speed", async () => {
    ipc = mockApi({ serial_ports: () => ["/dev/ttyACM0"], profiles_list: () => saved });
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "Serial port…" }));
    await flush();
    expect((screen.getByLabelText("Device") as HTMLInputElement).value).toBe("/dev/ttyACM0");
    await fireEvent.input(screen.getByLabelText("Baud rate"), { target: { value: "9600" } });
    await fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(app.tabs.at(-1)?.serial).toEqual({ port: "/dev/ttyACM0", baud: 9600, dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" });
  });

  it("the serial port dialog accepts a custom baud rate", async () => {
    ipc = mockApi({ serial_ports: () => ["/dev/ttyUSB0"], profiles_list: () => saved });
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "Serial port…" }));
    await flush();
    await fireEvent.input(screen.getByLabelText("Baud rate"), { target: { value: "250000" } });
    await fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(app.tabs.at(-1)?.serial?.baud).toBe(250000);
  });

  it("refreshing the port list keeps a typed device; a preselected one that is gone is replaced", async () => {
    let ports = ["/dev/ttyUSB0"];
    ipc = mockApi({ serial_ports: () => ports, profiles_list: () => saved });
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "Serial port…" }));
    await flush();
    const device = () => screen.getByLabelText("Device") as HTMLInputElement;
    const refresh = async () => {
      await fireEvent.click(screen.getByRole("button", { name: "Refresh port list" }));
      await flush();
    };
    ports = ["/dev/ttyUSB1"];
    await refresh();
    expect(device().value).toBe("/dev/ttyUSB1");
    // Typed by the user, even the name of a listed port: another device never takes its place
    for (const typed of ["/dev/ttyAMA0", "/dev/ttyUSB1"]) {
      await fireEvent.input(device(), { target: { value: typed } });
      ports = ["/dev/ttyUSB2"];
      await refresh();
      expect(device().value).toBe(typed);
    }
    await fireEvent.input(device(), { target: { value: "" } });
    await refresh();
    expect(device().value).toBe("/dev/ttyUSB2");
  });

  it("one adapter with two names counts as one serial device", async () => {
    let ports = ["/dev/serial/by-id/usb-Example_UART-if00", "/dev/ttyUSB0"];
    ipc = mockApi({ serial_ports: () => ports, profiles_list: () => saved });
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "Serial port…" }));
    await flush();
    expect(screen.getByText("1 serial device found")).toBeTruthy();
    ports = ["/dev/cu.usbserial-1", "/dev/tty.usbserial-1", "/dev/tty.other"];
    await fireEvent.click(screen.getByRole("button", { name: "Refresh port list" }));
    await flush();
    expect(screen.getByText("2 serial devices found")).toBeTruthy();
  });

  it("the serial port dialog does not open a baud rate the backend cannot take", async () => {
    ipc = mockApi({ serial_ports: () => ["/dev/ttyUSB0"], profiles_list: () => saved });
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "Serial port…" }));
    await flush();
    const before = app.tabs.length;
    await fireEvent.input(screen.getByLabelText("Baud rate"), { target: { value: "4294967296" } });
    await fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(app.tabs).toHaveLength(before);
  });

  it("the serial port dialog opens a tab with the chosen line settings", async () => {
    ipc = mockApi({ serial_ports: () => ["/dev/ttyACM0"], profiles_list: () => saved });
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "Serial port…" }));
    await flush();
    const select = (label: string) => screen.getByLabelText(label) as HTMLSelectElement;
    expect([select("Data bits"), select("Parity"), select("Stop bits"), select("Flow control")].map((s) => s.selectedOptions[0].text)).toEqual(["8", "None", "1", "None"]);
    await fireEvent.change(select("Data bits"), { target: { value: "7" } });
    await fireEvent.change(select("Parity"), { target: { value: "even" } });
    await fireEvent.change(select("Stop bits"), { target: { value: "2" } });
    await fireEvent.change(select("Flow control"), { target: { value: "software" } });
    expect(select("Flow control").selectedOptions[0].text).toBe("Software (XON/XOFF)");
    await fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(app.tabs.at(-1)?.serial).toEqual({ port: "/dev/ttyACM0", baud: 115200, dataBits: 7, parity: "even", stopBits: 2, flowControl: "software" });
  });
});

describe("Sidebar — multi-select and grouping", () => {
  const isSel = (name: string) => profileButton(name).closest("li")!.hasAttribute("data-selected");
  const selectedNames = () => ["test-box", "db-1", "web-1", "nas"].filter(isSel);
  const header = (name: RegExp) => within(nav()).getByRole("button", { name });
  const saves = () => ipc.argsOf("profile_save").map((a) => a.profile as Record<string, unknown>);

  it("Ctrl selects one by one, Shift selects a range in visible order; Esc clears; the counter is announced", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("test-box"));
    await fireEvent.click(profileButton("web-1"), { shiftKey: true });
    expect(selectedNames()).toEqual(["test-box", "db-1", "web-1"]);
    expect(screen.getByText("3 selected").closest("[aria-live='polite']")).toBeTruthy();
    await fireEvent.click(profileButton("db-1"), { ctrlKey: true });
    expect(selectedNames()).toEqual(["test-box", "web-1"]);
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    expect(selectedNames()).toEqual(["test-box", "web-1", "nas"]);
    await fireEvent.keyDown(profileButton("nas"), { key: "Escape" });
    expect(selectedNames()).toEqual([]);
    expect(screen.queryByText(/selected$/)).toBeNull();
    // A plain click goes back to a single selection
    await fireEvent.click(profileButton("web-1"), { ctrlKey: true });
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.click(profileButton("db-1"));
    expect(selectedNames()).toEqual(["db-1"]);
  });

  it("Shift+arrow extends the selection, Ctrl+A selects all visible rows, the clear button clears it", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.keyDown(profileButton("db-1"), { key: "ArrowDown", shiftKey: true });
    expect(selectedNames()).toEqual(["db-1", "web-1"]);
    expect(document.activeElement).toBe(profileButton("web-1"));
    await fireEvent.keyDown(profileButton("web-1"), { key: "ArrowDown", shiftKey: true });
    expect(selectedNames()).toEqual(["db-1", "web-1", "nas"]);
    await fireEvent.keyDown(profileButton("nas"), { key: "ArrowUp", shiftKey: true });
    expect(selectedNames()).toEqual(["db-1", "web-1"]);
    await fireEvent.keyDown(profileButton("web-1"), { key: "a", code: "KeyA", ctrlKey: true });
    expect(selectedNames()).toEqual(["test-box", "db-1", "web-1", "nas"]);
    await fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
    expect(selectedNames()).toEqual([]);
  });

  it("rows expose their selection (aria-pressed); Ctrl+Space toggles one; the selection bar's Actions opens the bulk menu", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    expect(profileButton("db-1").getAttribute("aria-pressed")).toBe("true");
    expect(profileButton("nas").getAttribute("aria-pressed")).toBe("false");
    await fireEvent.keyDown(profileButton("nas"), { key: " ", ctrlKey: true });
    expect(selectedNames()).toEqual(["db-1", "nas"]);
    await fireEvent.keyDown(profileButton("nas"), { key: " ", metaKey: true });
    expect(selectedNames()).toEqual(["db-1"]);
    await fireEvent.keyDown(profileButton("nas"), { key: " ", ctrlKey: true });
    const actions = screen.getByRole("button", { name: "Actions…" });
    expect(actions.getAttribute("aria-haspopup")).toBe("menu");
    expect(actions.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(actions);
    expect(actions.getAttribute("aria-expanded")).toBe("true");
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem").map((b) => b.textContent?.replace(/\s+/g, " ").trim());
    expect(items).toContain("Delete (2) Delete");
  });

  it("with multi-select the context menu shows bulk actions; Move to group saves the selection in order", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.contextMenu(screen.getByText("nas"));
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem").map((b) => b.textContent?.replace(/\s+/g, " ").trim());
    expect(items).toEqual([
      "Open all",
      "Color label",
      "Tags",
      "Add to favorites",
      "Edit fields…",
      "Copy as ~/.ssh/config",
      "Move to group (2)…",
      "Remove from group",
      "Delete (2) Delete",
    ]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Move to group (2)…" }));
    const dlg = screen.getByRole("dialog", { name: "Move to group" });
    const box = within(dlg).getByRole("combobox", { name: "Group" });
    await fireEvent.input(box, { target: { value: "de" } });
    await fireEvent.keyDown(box, { key: "Enter" });
    expect((box as HTMLInputElement).value).toBe("Dev");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Move" }));
    await flush();
    expect(saves().map((p) => [p.id, p.group])).toEqual([
      ["p2", "Dev"],
      ["p4", "Dev"],
    ]);
    // Vault fields are not sent: the saved password is unaffected
    for (const p of saves()) {
      expect(p).not.toHaveProperty("hasSecret");
      expect(p).not.toHaveProperty("hasProxySecret");
    }
    expect(ipc.called("profiles_list")).toBe(true);
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["success", "2 sessions moved"]]);
  });

  it("bulk delete hides the selection and deletes them all after the Undo timeout", async () => {
    vi.useFakeTimers();
    try {
      render(Sidebar);
      await fireEvent.click(profileButton("db-1"));
      await fireEvent.click(profileButton("nas"), { ctrlKey: true });
      await fireEvent.contextMenu(screen.getByText("db-1"));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Delete (2)" }));
      expect(document.querySelector("dialog[open]")).toBeNull();
      expect(visibleNames()).toEqual(["test-box", "web-1"]);
      expect(toasts.map((t) => [t.kind, t.message])).toEqual([["info", "2 sessions deleted"]]);
      await vi.advanceTimersByTimeAsync(6000);
      expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p2" }, { id: "p4" }]);
      expect(ipc.called("secret_clear")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bulk delete removes a jump host after the profiles that use it", async () => {
    vi.useFakeTimers();
    try {
      // Chain nas → db-1 → web-1: web-1 last, db-1 after nas
      app.profiles = app.profiles.map((p) =>
        p.id === "p4" ? { ...p, jumpProfileId: "p2" } : p.id === "p2" ? { ...p, jumpProfileId: "p1" } : p,
      );
      render(Sidebar);
      await fireEvent.click(profileButton("web-1"));
      await fireEvent.click(profileButton("db-1"), { ctrlKey: true });
      await fireEvent.click(profileButton("nas"), { ctrlKey: true });
      await fireEvent.contextMenu(screen.getByText("web-1"));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Delete (3)" }));
      // Every user of the jump hosts is deleted too: nothing to ask
      expect(document.querySelector("dialog[open]")).toBeNull();
      await vi.advanceTimersByTimeAsync(6000);
      expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p4" }, { id: "p2" }, { id: "p1" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("group header menu: rename rejects an empty name, asks before merging and saves every profile in the group", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(header(/^Ungrouped/));
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem").map((b) => b.textContent?.trim())).toEqual([
      "Connect all",
      "Select all",
      "New group…",
      "Collapse all",
    ]);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await fireEvent.keyDown(header(/^Üretim/), { key: "F10", shiftKey: true });
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem").map((b) => b.textContent?.replace(/\s+/g, " ").trim());
    expect(items).toEqual([
      "Connect all",
      "Select all",
      "Set color for all",
      "New session in this group",
      "Group defaults…",
      "New group…",
      "Collapse all",
      "Rename group",
      "Remove group",
    ]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Rename group" }));
    const dlg = screen.getByRole("dialog", { name: "Rename group" });
    const input = within(dlg).getByLabelText("Group name") as HTMLInputElement;
    expect(input.value).toBe("Üretim");
    await fireEvent.input(input, { target: { value: "  " } });
    expect(within(dlg).getByText("Group name is required")).toBeTruthy();
    expect((within(dlg).getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    // Merging into an existing group asks once
    await fireEvent.input(input, { target: { value: "Dev" } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await flush();
    expect(ipc.called("profile_save")).toBe(false);
    expect(within(dlg).getByRole("alert").textContent).toContain('"Dev" already exists');
    // Merge is where Save was: the second half of a double click (or a second Enter) does not answer
    await fireEvent.click(within(dlg).getByRole("button", { name: "Merge" }));
    await flush();
    expect(ipc.called("profile_save")).toBe(false);
    await new Promise((r) => setTimeout(r, 420));
    await fireEvent.click(within(dlg).getByRole("button", { name: "Merge" }));
    await flush();
    expect(saves().map((p) => [p.id, p.group])).toEqual([
      ["p1", "Dev"],
      ["p2", "Dev"],
    ]);
    expect(toasts.map((t) => t.message)).toEqual(['Group renamed to "Dev"']);
  });

  it("renaming a group to its own name closes the dialog without saving or an error", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(header(/^Dev/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Rename group" }));
    const dlg = screen.getByRole("dialog", { name: "Rename group" });
    await fireEvent.input(within(dlg).getByLabelText("Group name"), { target: { value: " Dev " } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await flush();
    expect((dlg as HTMLDialogElement).open).toBe(false);
    expect(ipc.called("profile_save")).toBe(false);
    expect(toasts).toEqual([]);
  });

  it("Remove group ungroups the profiles after confirmation without deleting them", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(header(/^Dev/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Remove group" }));
    const dlg = screen.getByRole("dialog", { name: "Remove group" });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Remove group" }));
    await flush();
    expect(saves().map((p) => [p.id, p.group])).toEqual([["p3", null]]);
    expect(ipc.called("profile_delete")).toBe(false);
  });

  it("dragging selected rows onto a group header moves them; the Favorites header is not a drop target", async () => {
    app.profiles[0].favorite = true;
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    const dev = header(/^Dev/);
    await fireEvent.pointerDown(profileButton("nas"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    await fireEvent.pointerMove(dev, { clientX: 10, clientY: 60, pointerId: 1, buttons: 1 });
    expect(dev.className).toContain("bg-accent-soft");
    expect(header(/^Favorites/).hasAttribute("data-drop-group")).toBe(false);
    await fireEvent.pointerUp(dev, { clientX: 10, clientY: 60, pointerId: 1 });
    await flush();
    expect(saves().map((p) => [p.id, p.group])).toEqual([
      ["p2", "Dev"],
      ["p4", "Dev"],
    ]);
  });

  describe("nested groups", () => {
    beforeEach(() => {
      app.profiles = [
        prof({ id: "a", name: "db", group: "Staging/DB" }),
        prof({ id: "b", name: "cache", group: "Staging / Cache" }),
        prof({ id: "c", name: "lb", group: "Staging" }),
        prof({ id: "d", name: "ext", group: "Stagingx" }),
      ];
    });
    const headerNames = () =>
      [...nav().querySelectorAll("button[data-header]")].map((b) => b.textContent?.replace(/\s+/g, " ").trim());

    it("subgroups are indented under the parent; the parent header shows the total; collapsing hides subgroups", async () => {
      render(Sidebar);
      expect(headerNames()).toEqual(["Staging 3", "Cache 1", "DB 1", "Stagingx 1"]);
      expect(header(/^DB/).getAttribute("title")).toBe("Staging/DB");
      expect(header(/^DB/).style.paddingInlineStart).toBe("1.125rem");
      expect(header(/^DB/).dataset.dropGroup).toBe("Staging/DB");
      await fireEvent.click(header(/^Staging 3/));
      expect(headerNames()).toEqual(["Staging 3", "Stagingx 1"]);
      expect(visibleNames()).toEqual(["ext"]);
    });

    it("renaming also changes the subgroups' prefix", async () => {
      render(Sidebar);
      await fireEvent.contextMenu(header(/^Staging 3/));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Rename group" }));
      const dlg = screen.getByRole("dialog", { name: "Rename group" });
      await fireEvent.input(within(dlg).getByLabelText("Group name"), { target: { value: "Test" } });
      await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
      await flush();
      expect(saves().map((p) => [p.id, p.group])).toEqual([
        ["a", "Test/DB"],
        ["b", "Test/Cache"],
        ["c", "Test"],
      ]);
    });

    it("removing a group also ungroups its subgroups, and the confirmation says so", async () => {
      render(Sidebar);
      await fireEvent.contextMenu(header(/^Staging 3/));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Remove group" }));
      const dlg = screen.getByRole("dialog", { name: "Remove group" });
      expect(dlg.textContent).toContain("its subgroups");
      await fireEvent.click(within(dlg).getByRole("button", { name: "Remove group" }));
      await flush();
      expect(saves().map((p) => [p.id, p.group])).toEqual([
        ["a", null],
        ["b", null],
        ["c", null],
      ]);
    });
  });

  it("sort: Recently used puts recent ones first; the choice is stored", async () => {
    app.recent = ["p1"];
    const { unmount } = render(Sidebar);
    expect(visibleNames()).toEqual(["test-box", "db-1", "web-1", "nas"]);
    await fireEvent.click(screen.getByRole("button", { name: "Session order: By name" }));
    expect(localStorage.getItem("xaxa.sidebarSort")).toBe("recent");
    // Groups stay sorted by name; within a group, recently used first
    expect(visibleNames()).toEqual(["test-box", "web-1", "db-1", "nas"]);
    unmount();
    render(Sidebar);
    expect(screen.getByRole("button", { name: "Session order: Recently used" })).toBeTruthy();
  });
});


describe("Sidebar — bulk actions and copy", () => {
  const saves = () => ipc.argsOf("profile_save").map((a) => a.profile as Record<string, unknown>);
  const header = (name: RegExp) => within(nav()).getByRole("button", { name });
  const menuItems = () => within(screen.getAllByRole("menu").at(-1)!).getAllByRole("menuitem").map((b) => b.textContent?.replace(/\s+/g, " ").trim());
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });
  afterEach(() => {
    Reflect.deleteProperty(navigator, "clipboard");
    app.multiExec = false;
  });

  async function selectAndOpenMenu(...names: string[]) {
    await fireEvent.click(profileButton(names[0]));
    for (const n of names.slice(1)) await fireEvent.click(profileButton(n), { ctrlKey: true });
    await fireEvent.contextMenu(screen.getByText(names[0]));
  }

  it("Copy ssh command builds port, key and jump flags; Copy host copies the address", async () => {
    app.profiles = app.profiles.map((p) =>
      p.id === "p2" ? { ...p, auth: "key", keyPath: "/home/user/.ssh/my key", jumpProfileId: "p1" } : p,
    );
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("db-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy ssh command" }));
    await flush();
    expect(writeText).toHaveBeenLastCalledWith("ssh -p 2222 -i '/home/user/.ssh/my key' -J root@192.0.2.1:22 root@192.0.2.2");
    expect(toasts.map((t) => t.message)).toEqual(["Copied to clipboard"]);
    await fireEvent.contextMenu(screen.getByText("nas"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy host" }));
    await flush();
    expect(writeText).toHaveBeenLastCalledWith("192.0.2.5");
  });

  it("Copy ssh command quotes a username with shell characters (pasting it must not run anything)", async () => {
    app.profiles = app.profiles.map((p) =>
      p.id === "p2" ? { ...p, username: "x$(id)'", jumpProfileId: "p1" } : p.id === "p1" ? { ...p, username: "a;b" } : p,
    );
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("db-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy ssh command" }));
    await flush();
    expect(writeText).toHaveBeenLastCalledWith(`ssh -p 2222 -J 'a;b@192.0.2.1:22' 'x$(id)'\\''@192.0.2.2'`);
  });

  it("Copy ssh command ends options before a destination that starts with '-'", async () => {
    app.profiles = app.profiles.map((p) => (p.id === "p2" ? { ...p, username: "-oProxyCommand=id" } : p));
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("db-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy ssh command" }));
    await flush();
    expect(writeText).toHaveBeenLastCalledWith("ssh -p 2222 -- -oProxyCommand=id@192.0.2.2");
  });

  it("rows, ssh command, ssh config and jump hosts use the linked identity or group-default username", async () => {
    const credentials = await import("../lib/credentials.svelte");
    credentials.setCredentials({
      identities: [{ id: "i1", name: "ops", username: "ops", auth: "key", keyPath: "~/.ssh/ops" }],
      groupDefaults: { Üretim: { username: "deploy", jumpProfileId: "p4" } },
    });
    try {
      app.profiles = app.profiles.map((p) =>
        p.id === "p2" ? { ...p, username: "" } : p.id === "p4" ? { ...p, username: "", identityId: "i1" } : p,
      );
      render(Sidebar);
      const row = profileButton("db-1");
      expect(row.textContent).toContain("deploy@192.0.2.2:2222");
      expect(within(row).getByText("Jump")).toBeTruthy();
      await fireEvent.contextMenu(screen.getByText("db-1"));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Copy ssh command" }));
      await flush();
      expect(writeText).toHaveBeenLastCalledWith("ssh -p 2222 -J ops@192.0.2.5:22 deploy@192.0.2.2");
      await selectAndOpenMenu("nas", "web-1");
      await fireEvent.click(screen.getByRole("menuitem", { name: "Copy as ~/.ssh/config" }));
      await flush();
      expect(writeText.mock.lastCall?.[0]).toContain(
        ["Host nas", "  HostName 192.0.2.5", "  Port 22", "  User ops", "  IdentityFile ~/.ssh/ops"].join("\n"),
      );
    } finally {
      credentials.setCredentials(null);
    }
  });

  it("Copy as ~/.ssh/config writes a Host block per SSH profile and skips FTP ones", async () => {
    app.profiles = app.profiles.map((p) =>
      p.id === "p2"
        ? { ...p, auth: "key", keyPath: "~/.ssh/id_ed25519", jumpProfileId: "p1", forwardAgent: true, keepaliveSecs: 60 }
        : p.id === "p4"
          ? { ...p, protocol: "ftp", port: 21 }
          : p,
    );
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas", "web-1");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy as ~/.ssh/config" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith(
      [
        "Host web-1",
        "  HostName 192.0.2.1",
        "  Port 22",
        "  User root",
        "",
        "Host db-1",
        "  HostName 192.0.2.2",
        "  Port 2222",
        "  User root",
        "  IdentityFile ~/.ssh/id_ed25519",
        "  ProxyJump root@192.0.2.1:22",
        "  ForwardAgent yes",
        "  ServerAliveInterval 60",
        "",
      ].join("\n"),
    );
  });

  it("Color submenu sets the color for the selection; a partial failure says how many were updated", async () => {
    let n = 0;
    ipc = mockApi({
      profiles_list: () => saved,
      profile_save: (a) => {
        if (++n === 2) throw "disk full";
        return a.profile;
      },
    });
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Color label" }));
    expect(menuItems()).toEqual(["None", "Red (production)", "Amber (staging)", "Green (development)", "Blue", "Purple"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Red (production)" }));
    await flush();
    expect(saves().map((p) => [p.id, p.color])).toEqual([
      ["p2", "red"],
      ["p4", "red"],
    ]);
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "1 of 2 sessions updated: disk full"]]);
  });

  it("Favorite applies to the whole selection; when all are favorites it removes them", async () => {
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Add to favorites" }));
    await flush();
    expect(saves().map((p) => [p.id, p.favorite])).toEqual([
      ["p2", true],
      ["p4", true],
    ]);
    expect(toasts.map((t) => t.message)).toEqual(["2 sessions updated"]);

    app.profiles = app.profiles.map((p) => ({ ...p, favorite: p.id === "p2" || p.id === "p4" }));
    await fireEvent.contextMenu(within(nav()).getAllByText("nas")[0]);
    expect(screen.getByRole("menuitem", { name: "Remove from favorites" })).toBeTruthy();
  });

  it("two quick bulk actions both stay: the second one starts from what the first one saved", async () => {
    let release = () => {};
    const slow = new Promise<void>((done) => (release = done));
    Object.assign(ipc, mockApi({
      profiles_list: () => structuredClone(saved),
      profile_save: async (a) => {
        await slow;
        const p = a.profile as Profile;
        // As the backend does: the whole record is replaced
        saved = saved.map((x) => (x.id === p.id ? { ...p, hasSecret: x.hasSecret } : x));
        return p;
      },
    }));
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Color label" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Red (production)" }));
    await fireEvent.contextMenu(screen.getByText("db-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Add to favorites" }));
    release();
    await flush();
    await flush();
    for (const id of ["p2", "p4"]) expect(saved.find((p) => p.id === id)).toMatchObject({ color: "red", favorite: true });
  });

  it("Tiled opens the first 9 terminals and names the sessions it left out", async () => {
    app.profiles = [
      ...Array.from({ length: 11 }, (_, i) => prof({ id: `s${i}`, name: `srv-${String(i).padStart(2, "0")}` })),
      prof({ id: "f", name: "files", protocol: "ftp", port: 21 }),
    ];
    render(Sidebar);
    await selectAndOpenMenu("srv-00", ...app.profiles.slice(1).map((p) => p.name));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Open all" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Tiled in one tab (multi-exec)" }));
    expect(app.tabs[0].panes).toHaveLength(9);
    expect(toasts.map((x) => x.message)).toEqual([expect.stringMatching(/^3 sessions not opened in the tiled tab: .*files.*\./)]);
  });

  it("Tiled with every login cancelled leaves neither the tab nor broadcast input behind", async () => {
    app.multiExec = false;
    mockApi({ profiles_list: () => saved, ssh_connect: () => Promise.reject("err.ssh.refused") });
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Open all" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Tiled in one tab (multi-exec)" }));
    await flush();
    expect(app.tabs).toEqual([]);
    expect(app.multiExec).toBe(false);
  });

  it("Open all › Each in a new tab opens one tab per profile", async () => {
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Open all" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Each in a new tab" }));
    expect(app.tabs.map((t) => t.title)).toEqual(["db-1", "nas"]);
  });

  it("Open all › Tiled opens the SSH and Telnet profiles as panes of one tab with broadcast input on", async () => {
    app.profiles = app.profiles.map((p) => (p.id === "p3" ? { ...p, protocol: "telnet", port: 23 } : p));
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas", "web-1", "test-box");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Open all" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Tiled in one tab (multi-exec)" }));
    expect(app.tabs).toHaveLength(1);
    expect(app.tabs[0].kind).toBe("ssh");
    expect(app.tabs[0].panes).toHaveLength(4);
    expect(app.tabs[0].panes.filter((p) => p.source?.kind === "telnet").map((p) => p.source?.title)).toEqual(["test-box"]);
    expect(app.multiExec).toBe(true);
    expect(app.tabs[0].panes.every((p) => p.joined)).toBe(true);
  });

  it("Tiled is disabled without an SSH profile to host the tab", async () => {
    app.profiles = app.profiles.map((p) => (p.id === "p2" || p.id === "p4" ? { ...p, protocol: "telnet", port: 23 } : p));
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Open all" }));
    expect((screen.getByRole("menuitem", { name: "Tiled in one tab (multi-exec)" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("Tiled is disabled with fewer than two SSH or Telnet profiles", async () => {
    app.profiles = app.profiles.map((p) => (p.id === "p4" ? { ...p, protocol: "ftp", port: 21 } : p));
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Open all" }));
    expect((screen.getByRole("menuitem", { name: "Tiled in one tab (multi-exec)" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("tags show as chips, notes in the tooltip; search matches both and tag: filters", async () => {
    app.profiles = app.profiles.map((p) =>
      p.id === "p1" ? { ...p, tags: ["prod", "frontend"], notes: "Behind the load balancer" } : p.id === "p4" ? { ...p, tags: ["backup"] } : p,
    );
    render(Sidebar);
    const row = profileButton("web-1");
    expect([...row.querySelectorAll("[data-tags] > span")].map((e) => e.textContent)).toEqual(["prod", "frontend"]);
    expect(row.title).toContain("#prod #frontend");
    expect(row.title).toContain("Behind the load balancer");
    const search = screen.getByRole("searchbox", { name: "Search sessions" });
    await fireEvent.input(search, { target: { value: "tag:BACK" } });
    expect(visibleNames()).toEqual(["nas"]);
    await fireEvent.input(search, { target: { value: "tag:prod group:üretim" } });
    expect(visibleNames()).toEqual(["web-1"]);
    await fireEvent.input(search, { target: { value: "load balancer" } });
    expect(visibleNames()).toEqual(["web-1"]);
    await fireEvent.input(search, { target: { value: "tag:none" } });
    expect(visibleNames()).toEqual([]);
  });

  it("Tags submenu adds a tag to all selected or, when all have it, removes it", async () => {
    // The list reloads from profiles_list after each save
    saved = PROFILES.map((p) => (p.id === "p2" ? { ...p, tags: ["db", "prod"] } : p.id === "p4" ? { ...p, tags: ["prod"] } : p));
    app.profiles = structuredClone(saved);
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Tags" }));
    expect(menuItems()).toEqual(["db", "prod", "Add or remove tags…"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "db" }));
    await flush();
    // db-1 already has it: only nas is saved
    expect(saves()).toMatchObject([{ id: "p4", tags: ["prod", "db"] }]);

    ipc.calls.length = 0;
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Tags" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "prod" }));
    await flush();
    expect(saves()).toMatchObject([
      { id: "p2", tags: ["db"] },
      { id: "p4", tags: [] },
    ]);
  });

  it("bulk edit adds and removes comma-separated tags", async () => {
    app.profiles = app.profiles.map((p) => (p.id === "p2" ? { ...p, tags: ["old", "keep"] } : p));
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Edit fields…" }));
    const dlg = screen.getByRole("dialog", { name: "Edit 2 sessions" });
    await fireEvent.click(within(dlg).getByRole("checkbox", { name: "Add tags" }));
    await fireEvent.input(within(dlg).getByRole("textbox", { name: "Add tags" }), { target: { value: "x".repeat(33) } });
    expect(within(dlg).getByRole("alert").textContent).toBe("A tag can be at most 32 characters.");
    await fireEvent.input(within(dlg).getByRole("textbox", { name: "Add tags" }), { target: { value: " web, ,KEEP " } });
    await fireEvent.click(within(dlg).getByRole("checkbox", { name: "Remove tags" }));
    await fireEvent.input(within(dlg).getByRole("textbox", { name: "Remove tags" }), { target: { value: "OLD" } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await flush();
    expect(saves()).toMatchObject([
      { id: "p2", tags: ["keep", "web"] },
      { id: "p4", tags: ["web", "KEEP"] },
    ]);
  });

  it("a bulk edit that failed for some sessions comes back for those, as typed", async () => {
    app.vault = "unlocked";
    ipc = mockApi({
      profiles_list: () => saved,
      profile_save: ({ profile }) => ((profile as { id: string }).id === "p2" ? Promise.reject("disk full") : profile),
    });
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Edit fields…" }));
    const dlg = screen.getByRole("dialog", { name: "Edit 2 sessions" });
    await fireEvent.click(within(dlg).getByRole("checkbox", { name: "Add tags" }));
    await fireEvent.input(within(dlg).getByRole("textbox", { name: "Add tags" }), { target: { value: "web" } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await flush();
    const again = screen.getByRole("dialog", { name: /^Edit 1 session/ });
    expect((within(again).getByRole("textbox", { name: "Add tags" }) as HTMLInputElement).value).toBe("web");
  });

  it("bulk edit of the user name leaves S3 access keys and identity logins alone and says so", async () => {
    app.profiles = app.profiles.map((p) =>
      p.id === "p4" ? { ...p, protocol: "s3", username: "AKIAEXAMPLE", s3: { endpoint: "https://s3.example", region: "us-east-1", bucket: null, pathStyle: false } } : p,
    );
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Edit fields…" }));
    const dlg = screen.getByRole("dialog", { name: "Edit 2 sessions" });
    await fireEvent.click(within(dlg).getByRole("checkbox", { name: "Username" }));
    await fireEvent.input(within(dlg).getByRole("textbox", { name: "Username" }), { target: { value: "deploy" } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await flush();
    expect(saves().find((p) => (p as { id: string }).id === "p2")).toMatchObject({ username: "deploy" });
    for (const p of saves().filter((p) => (p as { id: string }).id === "p4")) expect(p).toMatchObject({ username: "AKIAEXAMPLE" });
    expect(toasts.map((t) => t.message)).toContain("User name left as it was in 1 session (S3, a linked identity or no login)");
  });

  it("bulk edit applies only the ticked fields; SSH-only fields skip FTP profiles", async () => {
    app.profiles = app.profiles.map((p) => (p.id === "p4" ? { ...p, protocol: "ftp", port: 21 } : p));
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Edit fields…" }));
    const dlg = screen.getByRole("dialog", { name: "Edit 2 sessions" });
    const save = within(dlg).getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    const tick = (name: string) => fireEvent.click(within(dlg).getByRole("checkbox", { name }));
    await tick("Username");
    expect(within(dlg).getByRole("alert").textContent).toBe("Username is required");
    await fireEvent.input(within(dlg).getByRole("textbox", { name: "Username" }), { target: { value: " deploy " } });
    await tick("KeepAlive interval (seconds)");
    await fireEvent.input(within(dlg).getByRole("textbox", { name: "KeepAlive interval (seconds)" }), { target: { value: "3" } });
    expect(within(dlg).getByRole("alert").textContent).toBe("Enter 0 or a whole number between 5 and 3600.");
    expect(save.disabled).toBe(true);
    await fireEvent.input(within(dlg).getByRole("textbox", { name: "KeepAlive interval (seconds)" }), { target: { value: "45" } });
    await tick("Forward SSH agent (-A)");
    await fireEvent.click(save);
    await flush();
    const [db, nas] = saves();
    expect(db).toMatchObject({ id: "p2", username: "deploy", keepaliveSecs: 45, forwardAgent: true, auth: "password", jumpProfileId: null });
    expect(nas).toMatchObject({ id: "p4", username: "deploy" });
    expect(nas).not.toHaveProperty("keepaliveSecs");
    expect(nas).not.toHaveProperty("forwardAgent");
    for (const p of saves()) expect(p).not.toHaveProperty("hasSecret");
    expect(toasts.map((t) => t.message)).toEqual(["2 sessions updated"]);
  });

  it("bulk edit: a key path switches the SSH profiles to key auth; jump host choices leave out jumping profiles", async () => {
    app.profiles = app.profiles.map((p) => (p.id === "p3" ? { ...p, jumpProfileId: "p1" } : p));
    render(Sidebar);
    await selectAndOpenMenu("db-1", "nas");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Edit fields…" }));
    const dlg = screen.getByRole("dialog", { name: "Edit 2 sessions" });
    await fireEvent.click(within(dlg).getByRole("checkbox", { name: "Private key file" }));
    await fireEvent.input(within(dlg).getByRole("textbox", { name: "Private key file" }), { target: { value: "~/.ssh/id_ed25519" } });
    await fireEvent.click(within(dlg).getByRole("checkbox", { name: "Jump host (ProxyJump)" }));
    const jump = within(dlg).getByRole("combobox", { name: "Jump host (ProxyJump)" }) as HTMLSelectElement;
    expect([...jump.options].map((o) => o.textContent)).toEqual(["None", "web-1", "db-1", "nas"]);
    await fireEvent.change(jump, { target: { value: "p2" } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await flush();
    expect(saves().map((p) => [p.id, p.auth, p.keyPath, p.jumpProfileId])).toEqual([
      ["p2", "key", "~/.ssh/id_ed25519", null],
      ["p4", "key", "~/.ssh/id_ed25519", "p2"],
    ]);
  });

  it("a host with an open tab gets Go to session and Disconnect", async () => {
    render(Sidebar);
    await fireEvent.dblClick(profileButton("nas"));
    const tabId = app.tabs[0].id;
    app.activeId = null;
    await fireEvent.contextMenu(screen.getByText("nas"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Go to session" }));
    expect(app.activeId).toBe(tabId);
    await fireEvent.contextMenu(screen.getByText("nas"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));
    await flush();
    expect(app.tabs).toEqual([]);
    await fireEvent.contextMenu(screen.getByText("nas"));
    expect(screen.queryByRole("menuitem", { name: "Go to session" })).toBeNull();
  });

  it("opening more than 10 sessions at once asks first", async () => {
    app.profiles = Array.from({ length: 11 }, (_, i) => ({ ...structuredClone(PROFILES[0]), id: `m${i}`, name: `m-${i}`, group: "Many" }));
    app.vault = "unlocked";
    render(Sidebar);
    for (const yes of [false, true]) {
      await fireEvent.contextMenu(header(/^Many/));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Connect all" }));
      expect(prompt.current).toMatchObject({ type: "confirm", title: "Open 11 sessions?" });
      answer(prompt.current!, yes);
      await flush();
      expect(app.tabs).toHaveLength(yes ? 11 : 0);
    }
  });

  it("group header: Set color for all, Connect all, Select all, New session in this group", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(header(/^Üretim/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Set color for all" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Blue" }));
    await flush();
    expect(saves().map((p) => [p.id, p.color])).toEqual([
      ["p1", "blue"],
      ["p2", "blue"],
    ]);

    await fireEvent.contextMenu(header(/^Üretim/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Select all" }));
    expect(screen.getByText("2 selected")).toBeTruthy();

    await fireEvent.contextMenu(header(/^Üretim/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Connect all" }));
    expect(app.tabs.map((t) => t.title).sort()).toEqual(["db-1", "web-1"]);

    await fireEvent.contextMenu(header(/^Üretim/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "New session in this group" }));
    expect(app.editor).toEqual({ profile: null, draft: { group: "Üretim" } });
  });

  it("Collapse all / Expand all toggles every group", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(header(/^Dev/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Collapse all" }));
    expect(visibleNames()).toEqual([]);
    await fireEvent.contextMenu(header(/^Dev/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Expand all" }));
    expect(visibleNames()).toEqual(["test-box", "db-1", "web-1", "nas"]);
  });

  it("New group… asks for a name, then opens the new session editor in that group", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(header(/^Ungrouped/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "New group…" }));
    const dlg = screen.getByRole("dialog", { name: "New group" });
    await fireEvent.input(within(dlg).getByLabelText("Group name"), { target: { value: " Lab / Edge " } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Next" }));
    expect(app.editor).toEqual({ profile: null, draft: { group: "Lab/Edge" } });
    expect(ipc.called("profile_save")).toBe(false);
  });

  it("dropping rows onto the Favorites header favorites them and keeps their group", async () => {
    app.profiles[0].favorite = true;
    render(Sidebar);
    await fireEvent.click(profileButton("test-box"));
    const fav = header(/^Favorites/);
    await fireEvent.pointerDown(profileButton("test-box"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    await fireEvent.pointerMove(fav, { clientX: 10, clientY: 60, pointerId: 1, buttons: 1 });
    expect(fav.className).toContain("bg-accent-soft");
    await fireEvent.pointerUp(fav, { clientX: 10, clientY: 60, pointerId: 1 });
    await flush();
    expect(saves().map((p) => [p.id, p.favorite, p.group])).toEqual([["p3", true, "Dev"]]);
  });
});

describe("Sidebar — keyboard, search and fixes", () => {
  const header = (name: RegExp) => within(nav()).getByRole("button", { name });
  const isSel = (name: string) => profileButton(name).closest("li")!.hasAttribute("data-selected");

  it("F2 edits, Ctrl+D duplicates, Home/End jump to the ends", async () => {
    render(Sidebar);
    await fireEvent.keyDown(profileButton("db-1"), { key: "F2" });
    expect(app.editor?.profile?.id).toBe("p2");
    app.editor = null;
    await fireEvent.keyDown(profileButton("db-1"), { key: "d", code: "KeyD", ctrlKey: true });
    expect(app.editor).toMatchObject({ profile: null, draft: { name: "db-1 (copy)" } });
    await fireEvent.keyDown(profileButton("db-1"), { key: "End" });
    expect(document.activeElement).toBe(profileButton("nas"));
    await fireEvent.keyDown(profileButton("nas"), { key: "Home" });
    expect(document.activeElement).toBe(profileButton("test-box"));
  });

  it("Left collapses the row's group and focuses its header; Right expands; Down goes back into the rows", async () => {
    render(Sidebar);
    await fireEvent.keyDown(profileButton("web-1"), { key: "ArrowLeft" });
    const h = header(/^Üretim/);
    expect(document.activeElement).toBe(h);
    expect(h.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.keyDown(h, { key: "ArrowRight" });
    expect(h.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.keyDown(h, { key: "ArrowLeft" });
    expect(h.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.keyDown(h, { key: "ArrowRight" });
    await fireEvent.keyDown(h, { key: "ArrowDown" });
    expect(document.activeElement).toBe(profileButton("db-1"));
  });

  it("Up/Down on a header move between rows and headers, also past collapsed groups", async () => {
    render(Sidebar);
    await fireEvent.click(header(/^Üretim/));
    await fireEvent.keyDown(header(/^Üretim/), { key: "ArrowDown" });
    expect(document.activeElement).toBe(header(/^Ungrouped/));
    await fireEvent.keyDown(header(/^Üretim/), { key: "ArrowUp" });
    expect(document.activeElement).toBe(profileButton("test-box"));
  });

  it("a plain click highlights one row without the bulk bar; Esc clears it", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("nas"));
    expect(isSel("nas")).toBe(true);
    expect(screen.queryByText(/selected$/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Actions…" })).toBeNull();
    await fireEvent.click(profileButton("db-1"), { ctrlKey: true });
    expect(screen.getByText("2 selected")).toBeTruthy();
    await fireEvent.click(profileButton("db-1"), { ctrlKey: true });
    expect(screen.queryByText(/selected$/)).toBeNull();
    await fireEvent.keyDown(profileButton("nas"), { key: "Escape" });
    expect(isSel("nas")).toBe(false);
  });

  it("clicking the list's empty space clears the selection; clicking a row does not", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.click(profileButton("nas").closest("li")!);
    expect(isSel("db-1") && isSel("nas")).toBe(true);
    await fireEvent.click(nav());
    expect(isSel("db-1") || isSel("nas")).toBe(false);
  });

  it("rows hidden by a collapsed group or the search leave the selection", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.click(header(/^Üretim/));
    expect(screen.queryByText(/selected$/)).toBeNull();
    await fireEvent.click(header(/^Üretim/));
    expect(isSel("db-1")).toBe(false);
    expect(isSel("nas")).toBe(true);

    await fireEvent.click(profileButton("web-1"), { ctrlKey: true });
    expect(screen.getByText("2 selected")).toBeTruthy();
    await fireEvent.input(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value: "nas" } });
    expect(screen.queryByText(/selected$/)).toBeNull();
    await fireEvent.input(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value: "" } });
    expect(isSel("web-1")).toBe(false);
    expect(isSel("nas")).toBe(true);
  });

  it("Select all on a collapsed group opens it so the selection is visible", async () => {
    render(Sidebar);
    await fireEvent.click(header(/^Üretim/));
    await fireEvent.contextMenu(header(/^Üretim/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Select all" }));
    expect(header(/^Üretim/).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("2 selected")).toBeTruthy();
  });

  it("Ctrl+A works with focus on a group header", async () => {
    render(Sidebar);
    await fireEvent.keyDown(header(/^Dev/), { key: "a", code: "KeyA", ctrlKey: true });
    expect(screen.getByText("4 selected")).toBeTruthy();
  });

  it("the More actions button acts on the selection like right-click", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.click(screen.getByRole("button", { name: "More actions: nas" }));
    expect(screen.getByRole("menuitem", { name: "Delete (2)" })).toBeTruthy();
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    // A row outside the selection becomes the selection
    await fireEvent.click(screen.getByRole("button", { name: "More actions: web-1" }));
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeTruthy();
    expect(isSel("web-1")).toBe(true);
    expect(isSel("db-1")).toBe(false);
  });

  it("search matches the color label and supports color:, proto: and group: filters", async () => {
    app.profiles = app.profiles.map((p) =>
      p.id === "p1" ? { ...p, color: "red" } : p.id === "p4" ? { ...p, protocol: "ftp", port: 21 } : p,
    );
    render(Sidebar);
    const box = screen.getByRole("searchbox", { name: "Search sessions" });
    const find = async (q: string) => {
      await fireEvent.input(box, { target: { value: q } });
      return visibleNames();
    };
    expect(await find("production")).toEqual(["web-1"]);
    expect(await find("color:red")).toEqual(["web-1"]);
    expect(await find("proto:ftp")).toEqual(["nas"]);
    expect(await find("proto:ssh group:üret")).toEqual(["db-1", "web-1"]);
    expect(await find("group:üret db")).toEqual(["db-1"]);
    expect(await find("color:blue")).toEqual([]);
  });

  it("the row tooltip names the protocol's action", async () => {
    app.profiles = [
      ...app.profiles.map((p) =>
        p.id === "p3" ? { ...p, protocol: "telnet" as const, port: 23 } : p.id === "p4" ? { ...p, protocol: "ftps" as const, port: 21 } : p,
      ),
      {
        id: "p5",
        name: "uart-dev",
        group: null,
        host: "/dev/ttyUSB0",
        port: 1,
        username: "",
        auth: "password",
        keyPath: null,
        jumpProfileId: null,
        protocol: "serial",
        serial: { baud: 115200, dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" },
        hasSecret: false,
      },
    ];
    render(Sidebar);
    expect(profileButton("web-1").title).toBe("web-1 — double-click or Enter: SSH terminal");
    expect(profileButton("test-box").title).toBe("test-box — double-click or Enter: Telnet terminal");
    expect(profileButton("nas").title).toBe("nas — double-click or Enter: FTPS file browser");
    expect(profileButton("uart-dev").title).toBe("uart-dev — double-click or Enter: Serial terminal");
    expect(screen.getByRole("button", { name: "Serial: uart-dev" })).toBeTruthy();
    await fireEvent.contextMenu(profileButton("uart-dev").closest("li")!);
    expect(screen.getByRole("menuitem", { name: "Serial" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Telnet" })).toBeNull();
  });

  it("the empty state offers Import from ~/.ssh/config", async () => {
    app.profiles = [];
    render(Sidebar);
    await fireEvent.click(within(nav()).getByRole("button", { name: "Import from ~/.ssh/config" }));
    expect(app.sshImportOpen).toBe(true);
  });
});

describe("Sidebar — group defaults", () => {
  const header = (name: RegExp) => within(nav()).getByRole("button", { name });
  let credentials: typeof import("../lib/credentials.svelte");
  beforeEach(async () => {
    credentials = await import("../lib/credentials.svelte");
    credentials.setCredentials({
      identities: [{ id: "i1", name: "ops", username: "ops", auth: "password" }],
      groupDefaults: { Dev: { username: "dev" } },
    });
  });
  afterEach(() => credentials.setCredentials(null));

  it("the group menu edits the defaults of that group", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(header(/^Üretim/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Group defaults…" }));
    const dlg = screen.getByRole("dialog", { name: "Defaults for Üretim" });
    await fireEvent.change(within(dlg).getByLabelText("Identity"), { target: { value: "i1" } });
    expect((within(dlg).getByLabelText("Username") as HTMLInputElement).disabled).toBe(true);
    await fireEvent.change(within(dlg).getByLabelText("Jump host (ProxyJump)"), { target: { value: "p4" } });
    await fireEvent.input(within(dlg).getByLabelText(/KeepAlive/), { target: { value: "3" } });
    expect(within(dlg).getByRole("alert").textContent).toBe("Enter 0 or a whole number between 5 and 3600.");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    expect(ipc.called("group_defaults_set")).toBe(false);
    await fireEvent.input(within(dlg).getByLabelText(/KeepAlive/), { target: { value: "60" } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await flush();
    expect(ipc.argsOf("group_defaults_set")).toEqual([
      { group: "Üretim", defaults: { username: null, identityId: "i1", jumpProfileId: "p4", keepaliveSecs: 60 } },
    ]);
    expect(toasts.map((t) => t.message)).toEqual(["Defaults saved for Üretim"]);
  });

  it("an existing group's defaults prefill the dialog; jump hosts show the username they log in with", async () => {
    app.profiles = app.profiles.map((p) => (p.id === "p3" ? { ...p, username: "" } : p));
    render(Sidebar);
    await fireEvent.contextMenu(header(/^Dev/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Group defaults…" }));
    const dlg = screen.getByRole("dialog", { name: "Defaults for Dev" });
    expect((within(dlg).getByLabelText("Username") as HTMLInputElement).value).toBe("dev");
    expect(within(dlg).getByRole("option", { name: "test-box (dev@İSTANBUL.example)" })).toBeTruthy();
  });

  it("removing a group keeps the login, jump host and keepalive its sessions inherited", async () => {
    credentials.setCredentials({
      identities: [{ id: "i1", name: "ops", username: "ops", auth: "password" }],
      groupDefaults: { Üretim: { identityId: "i1", jumpProfileId: "p4", keepaliveSecs: 60 } },
    });
    app.profiles[0].username = "";
    app.profiles[1].username = "";
    app.profiles[1].keepaliveSecs = 0;
    app.vault = "unlocked";
    history.loaded = true;
    render(Sidebar);
    await fireEvent.contextMenu(header(/^Üretim/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Remove group" }));
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Remove group" })).getByRole("button", { name: "Remove group" }));
    await flush();
    const saves = ipc.argsOf("profile_save").map((a) => a.profile as Record<string, unknown>);
    expect(saves.map((p) => [p.id, p.group, p.identityId, p.username, p.jumpProfileId, p.keepaliveSecs])).toEqual([
      ["p1", null, "i1", "ops", "p4", 60],
      // Its own keepalive stays
      ["p2", null, "i1", "ops", "p4", 0],
    ]);
    // Undo gets the old values of the copied fields
    const event = history.events.at(-1)!;
    expect(event.restore).toEqual({
      kind: "groups",
      moves: [
        { id: "p1", group: "Üretim", before: { identityId: null, username: "", jumpProfileId: null, keepaliveSecs: null } },
        { id: "p2", group: "Üretim", before: { identityId: null, username: "", jumpProfileId: null } },
      ],
    });
  });

  it("a rename's undo knows where the defaults went, unless the new name already had its own", async () => {
    const rename = async (from: RegExp, to: string) => {
      await fireEvent.contextMenu(header(from));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Rename group" }));
      const dlg = screen.getByRole("dialog", { name: "Rename group" });
      await fireEvent.input(within(dlg).getByLabelText("Group name"), { target: { value: to } });
      await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
      await flush();
      return history.events.at(-1)!.restore;
    };
    app.vault = "unlocked";
    history.loaded = true;
    render(Sidebar);
    expect(await rename(/^Dev/, "Test")).toMatchObject({ kind: "groups", defaults: { from: "Dev", to: "Test" } });
    credentials.setCredentials({ identities: [], groupDefaults: { Üretim: { username: "deploy" }, Spare: { username: "own" } } });
    expect(await rename(/^Üretim/, "Spare")).not.toHaveProperty("defaults");
  });

  it("defaults stay with the group while a session could not leave it", async () => {
    app.vault = "unlocked";
    history.loaded = true;
    credentials.setCredentials({ identities: [], groupDefaults: { Üretim: { username: "deploy" } } });
    ipc = mockApi({
      profiles_list: () => saved,
      profile_save: ({ profile }) => ((profile as { id: string }).id === "p2" ? Promise.reject("disk full") : profile),
    });
    render(Sidebar);
    await fireEvent.contextMenu(header(/^Üretim/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Remove group" }));
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Remove group" })).getByRole("button", { name: "Remove group" }));
    await flush();
    expect(ipc.argsOf("profile_save")).toHaveLength(2);
    expect(ipc.called("group_defaults_move")).toBe(false);

    await fireEvent.contextMenu(header(/^Üretim/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Rename group" }));
    const dlg = screen.getByRole("dialog", { name: "Rename group" });
    await fireEvent.input(within(dlg).getByLabelText("Group name"), { target: { value: "Test" } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await flush();
    expect(ipc.called("group_defaults_move")).toBe(false);
    expect(history.events.at(-1)!.restore).not.toHaveProperty("defaults");
  });

  it("defaults follow a group rename and go with a group removal; groups without defaults make no call", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(header(/^Dev/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Rename group" }));
    const dlg = screen.getByRole("dialog", { name: "Rename group" });
    await fireEvent.input(within(dlg).getByLabelText("Group name"), { target: { value: "Test" } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await flush();
    expect(ipc.argsOf("group_defaults_move")).toEqual([{ from: "Dev", to: "Test" }]);

    credentials.setCredentials({ identities: [], groupDefaults: { Üretim: { username: "deploy" } } });
    await fireEvent.contextMenu(header(/^Üretim/));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Remove group" }));
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Remove group" })).getByRole("button", { name: "Remove group" }));
    await flush();
    expect(ipc.argsOf("group_defaults_move")).toEqual([
      { from: "Dev", to: "Test" },
      { from: "Üretim", to: "" },
    ]);
  });
});
