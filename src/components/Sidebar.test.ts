import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, expectAccessibleNames, flush, mockApi } from "./test-utils";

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
import { app } from "../lib/app.svelte";
import { toasts } from "../lib/toast.svelte";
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

afterEach(() => clearMocks());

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
    expect(screen.getByText("No matching sessions.")).toBeTruthy();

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
    await fireEvent.click(screen.getByRole("button", { name: "SSH terminal: web-1" }));
    await fireEvent.click(screen.getByRole("button", { name: "SFTP: web-1" }));
    expect(app.tabs.map((t) => [t.kind, t.title])).toEqual([
      ["ssh", "web-1"],
      ["sftp", "SFTP: web-1"],
    ]);
  });
});

describe("Sidebar — context menu", () => {
  it("right-click opens the menu; the first item gets focus; Esc closes it", async () => {
    render(Sidebar);
    await fireEvent.contextMenu(screen.getByText("web-1"));
    const menu = screen.getByRole("menu");
    const items = within(menu).getAllByRole("menuitem").map((b) => b.textContent?.trim());
    expect(items).toEqual([
      "SSH terminal",
      "SFTP",
      "Edit",
      "Duplicate",
      "Add to favorites",
      "Move to group…",
      "Remove from group",
      "Delete",
    ]);
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "SSH terminal" }));
    await fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("the More actions button opens the menu; focus returns to the button on close", async () => {
    render(Sidebar);
    const more = screen.getByRole("button", { name: "More actions: nas" });
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    await fireEvent.click(more);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(more);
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

describe("Sidebar — delete", () => {
  async function askDelete(name: string) {
    await fireEvent.contextMenu(screen.getByText(name));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    return screen.getByRole("dialog", { name: "Delete session" });
  }

  it("a vault lock closes the confirmation and drops the profile it held", async () => {
    render(Sidebar);
    const dlg = await askDelete("web-1");
    app.vault = "locked";
    await flush();
    expect((dlg as HTMLDialogElement).open).toBe(false);
    app.vault = "unlocked";
    await flush();
    expect(document.querySelector("dialog[open]")).toBeNull();
    app.vault = "loading";
  });

  it("the confirmation dialog shows the profile name; Cancel closes without deleting", async () => {
    render(Sidebar);
    const dlg = await askDelete("web-1");
    expect(within(dlg).getByText("web-1")).toBeTruthy();
    await fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    expect((dlg as HTMLDialogElement).open).toBe(false);
    expect(ipc.called("profile_delete")).toBe(false);
  });

  it("once confirmed, deletes the profile (the backend deletes the password), removes it from recents, refreshes the list", async () => {
    app.recent = ["p2", "p1"];
    render(Sidebar);
    const dlg = await askDelete("db-1");
    saved = saved.filter((p) => p.id !== "p2");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Delete" }));
    await flush();
    expect(ipc.called("secret_clear")).toBe(false);
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p2" }]);
    expect(app.recent).toEqual(["p1"]);
    expect(JSON.parse(localStorage.getItem("xaxa.recent")!)).toEqual(["p1"]);
    expect((dlg as HTMLDialogElement).open).toBe(false);
    expect(within(nav()).queryByRole("button", { name: /^db-1/ })).toBeNull();
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["success", '"db-1" deleted']]);
  });

  it("does not touch the vault for a profile without a password", async () => {
    render(Sidebar);
    const dlg = await askDelete("nas");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Delete" }));
    await flush();
    expect(ipc.called("secret_clear")).toBe(false);
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p4" }]);
  });

  it("reports a delete error and keeps recents", async () => {
    mockApi({ profile_delete: () => Promise.reject("delete failed") });
    app.recent = ["p4"];
    render(Sidebar);
    const dlg = await askDelete("nas");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Delete" }));
    await flush();
    expect(app.recent).toEqual(["p4"]);
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["error", "delete failed"]]);
  });

  it("a delete rejected because the profile is a jump host keeps the password", async () => {
    ipc = mockApi({ profile_delete: () => Promise.reject("err.profile.jumpInUse") });
    render(Sidebar);
    const dlg = await askDelete("db-1");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Delete" }));
    await flush();
    expect(ipc.called("secret_clear")).toBe(false);
    expect(toasts.map((t) => t.kind)).toEqual(["error"]);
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
      expect(screen.getByText("Format: [user@]host[:port] or ssh [-p port] [-i keyfile] [-l user] host")).toBeTruthy();
      expect(quick().value).toBe(bad);
    }
    expect(app.tabs).toHaveLength(0);
    await fireEvent.input(quick(), { target: { value: "u@h" } });
    expect(quick().getAttribute("aria-invalid")).toBe("false");
    expect(screen.queryByText("Format: [user@]host[:port] or ssh [-p port] [-i keyfile] [-l user] host")).toBeNull();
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

  it("the import button opens the ssh config import dialog", async () => {
    render(Sidebar);
    await fireEvent.click(screen.getByRole("button", { name: "Import from ~/.ssh/config" }));
    await flush();
    expect(screen.getByRole("dialog", { name: "Import ~/.ssh/config" })).toBeTruthy();
    expect(ipc.called("ssh_config_hosts")).toBe(true);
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

  it("the Snippets section collapses and the preference is stored", async () => {
    const { unmount } = render(Sidebar);
    const toggle = screen.getByRole("button", { name: "Snippets" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "New snippet" })).toBeTruthy();
    await fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "New snippet" })).toBeNull();
    expect(localStorage.getItem("xaxa.snippetsOpen")).toBe("0");
    unmount();
    render(Sidebar);
    expect(screen.getByRole("button", { name: "Snippets" }).getAttribute("aria-expanded")).toBe("false");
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
    await fireEvent.change(screen.getByLabelText("Baud rate"), { target: { value: "9600" } });
    await fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(app.tabs.at(-1)?.serial).toEqual({ port: "/dev/ttyACM0", baud: 9600, dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" });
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

  it("with multi-select the context menu shows bulk actions; Move to group saves the selection in order", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.contextMenu(screen.getByText("nas"));
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem").map((b) => b.textContent?.trim());
    expect(items).toEqual(["Move to group…", "Remove from group", "Delete (2)"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Move to group…" }));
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
    for (const p of saves()) expect(p).not.toHaveProperty("hasSecret");
    expect(ipc.called("profiles_list")).toBe(true);
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["success", "2 sessions moved"]]);
  });

  it("selected profiles hidden by the search are left out of bulk actions", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.click(profileButton("web-1"), { ctrlKey: true });
    await fireEvent.input(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value: "-1" } });
    expect(screen.getByText("2 selected")).toBeTruthy();
    await fireEvent.contextMenu(screen.getByText("web-1"));
    expect(screen.getByRole("menuitem", { name: "Delete (2)" })).toBeTruthy();
  });

  it("the bulk delete confirmation shows the count and deletes them all", async () => {
    render(Sidebar);
    await fireEvent.click(profileButton("db-1"));
    await fireEvent.click(profileButton("nas"), { ctrlKey: true });
    await fireEvent.contextMenu(screen.getByText("db-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Delete (2)" }));
    const dlg = screen.getByRole("dialog", { name: "Delete sessions" });
    expect(within(dlg).getByText(/^2 sessions/)).toBeTruthy();
    await fireEvent.click(within(dlg).getByRole("button", { name: "Delete" }));
    await flush();
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p2" }, { id: "p4" }]);
    expect(ipc.called("secret_clear")).toBe(false);
    expect(toasts.map((t) => [t.kind, t.message])).toEqual([["success", "2 sessions deleted"]]);
  });

  it("bulk delete removes a jump host after the profiles that use it", async () => {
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
    await fireEvent.click(within(screen.getByRole("dialog", { name: "Delete sessions" })).getByRole("button", { name: "Delete" }));
    await flush();
    expect(ipc.argsOf("profile_delete")).toEqual([{ id: "p4" }, { id: "p2" }, { id: "p1" }]);
  });

  it("group header menu: rename rejects an empty name and saves every profile in the group", async () => {
    render(Sidebar);
    // The Ungrouped header has no menu
    await fireEvent.contextMenu(header(/^Ungrouped/));
    expect(screen.queryByRole("menu")).toBeNull();
    await fireEvent.keyDown(header(/^Üretim/), { key: "F10", shiftKey: true });
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem").map((b) => b.textContent?.trim());
    expect(items).toEqual(["Rename group", "Remove group"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Rename group" }));
    const dlg = screen.getByRole("dialog", { name: "Rename group" });
    const input = within(dlg).getByLabelText("Group name") as HTMLInputElement;
    expect(input.value).toBe("Üretim");
    await fireEvent.input(input, { target: { value: "  " } });
    expect(within(dlg).getByText("Group name is required")).toBeTruthy();
    expect((within(dlg).getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    // Merging into an existing group is allowed
    await fireEvent.input(input, { target: { value: "Dev" } });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await flush();
    expect(saves().map((p) => [p.id, p.group])).toEqual([
      ["p1", "Dev"],
      ["p2", "Dev"],
    ]);
    expect(toasts.map((t) => t.message)).toEqual(['Group renamed to "Dev"']);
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
      [...nav().querySelectorAll("button[aria-expanded]")].map((b) => b.textContent?.replace(/\s+/g, " ").trim());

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

