// Sidebar Projects view: segment switch, waiting badge and box, panes grouped by project, filter, keyboard and menu
import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, expectAccessibleNames, mockApi } from "./test-utils";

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
// Activating a pane lives in app.svelte (focusNextAgent's tests cover it)
const jumpToPane = vi.hoisted(() => vi.fn());
const focusNextAgent = vi.hoisted(() => vi.fn(() => false));
vi.mock("../lib/app.svelte", async (orig) => ({ ...(await orig<typeof import("../lib/app.svelte")>()), jumpToPane, focusNextAgent }));

import { flushSync } from "svelte";
import type { AgentState, BlockedKind } from "../lib/agentStatus";
import { app, otherWindows, type Pane, type Tab } from "../lib/app.svelte";
import { resetHeads } from "../lib/projects.svelte";
import Sidebar from "./Sidebar.svelte";

let seq = 0;
const pane = (o: Partial<Pane> = {}): Pane => ({
  id: `pane-${++seq}`,
  key: 0,
  termId: null,
  exited: false,
  exitCode: null,
  joined: false,
  cwd: null,
  logging: false,
  searchSeq: 0,
  ...o,
});
const agent = (state: AgentState, name: string | null = "claude", o: { kind?: BlockedKind; msg?: string } = {}): Pane =>
  pane({ agent: { app: name, state, since: 0, source: "osc7501", ...o } });
const tab = (id: string, panes: Pane[]): Tab => ({
  id,
  kind: "local",
  title: id,
  shell: null,
  req: null,
  connId: null,
  connecting: false,
  panes,
  layout: { cols: Math.max(1, panes.length), rows: 1 },
  focusedPane: panes[0].id,
  sidePanel: true,
  follow: true,
  offerSave: false,
  reconnect: null,
});

function setTabs(...tabs: Tab[]): void {
  app.tabs = tabs;
  app.order = tabs.map((t) => t.id);
}

beforeEach(() => {
  localStorage.clear();
  resetHeads();
  jumpToPane.mockClear();
  focusNextAgent.mockClear();
  otherWindows.clear();
  mockApi({ profiles_list: () => [], ssh_config_hosts: () => [] });
  Object.assign(app, {
    profiles: [],
    profilesStatus: "ready",
    shells: [],
    tabs: [],
    order: [],
    activeId: null,
    connections: {},
    recent: [],
    sidebarView: "projects",
  });
});
afterEach(() => clearMocks());

const segment = (name: RegExp) => within(screen.getByRole("radiogroup", { name: "Sidebar view" })).getByRole("radio", { name });
const tree = () => screen.getByRole("navigation", { name: "Projects and agents" });
const waitingBox = () => screen.getByRole("region", { name: /^Waiting for you/ });

describe("Sidebar view segments", () => {
  it("Connections shows the session list, Projects the tab tree; arrow keys switch", async () => {
    app.sidebarView = "connections";
    const { container } = render(Sidebar);
    expect(segment(/^Connections/).getAttribute("aria-checked")).toBe("true");
    screen.getByRole("navigation", { name: "Session list" });
    await fireEvent.click(segment(/^Projects/));
    expect(app.sidebarView).toBe("projects");
    expect(screen.queryByRole("navigation", { name: "Session list" })).toBeNull();
    tree();
    await fireEvent.keyDown(screen.getByRole("radiogroup"), { key: "ArrowRight" });
    expect(app.sidebarView).toBe("connections");
    expectAccessibleNames(container);
  });

  it("the Projects badge counts waiting agents here and in tab windows", () => {
    setTabs(tab("api", [agent("blocked"), agent("working")]), tab("web", [agent("blocked", "codex")]));
    otherWindows.set("tab-1", { live: true, work: 0, waiting: 2 });
    render(Sidebar);
    segment(/^Projects, 4 waiting$/);
    expect(document.querySelector("[data-waiting-badge]")?.textContent).toBe("4");
    otherWindows.delete("tab-1");
    flushSync();
    segment(/^Projects, 2 waiting$/);
  });

  it("no badge without waiting agents", () => {
    setTabs(tab("api", [agent("working")]));
    render(Sidebar);
    segment(/^Projects$/);
    expect(document.querySelector("[data-waiting-badge]")).toBeNull();
  });

  it("a narrow sidebar shows icon segments with labels; agent rows lose their status line and tab, the waiting box its key", () => {
    localStorage.setItem("xaxa.sidebarWidth", "200");
    setTabs(tab("api", [agent("working", "claude", { msg: "Reading files" }), agent("blocked", "codex")]));
    app.tabs[0].panes[0].localCwd = "/home/user/app";
    render(Sidebar);
    expect(segment(/^Connections$/).title).toBe("Connections");
    expect(segment(/^Projects/).textContent?.trim()).toBe("1");
    expect(within(tree()).queryByText("· Reading files")).toBeNull();
    expect(within(tree()).queryByText("Tab: api")).toBeNull();
    expect(within(waitingBox()).queryByText("Ctrl+Shift+A")).toBeNull();
    expect(within(waitingBox()).getByRole("heading").title).toBe("Next waiting agent (Ctrl+Shift+A)");
  });
});

describe("Waiting for you", () => {
  it("lists at most three, then +N more and the count from other windows; the header shows the shortcut", () => {
    setTabs(
      tab("a", [agent("blocked", "claude", { kind: "permission" }), agent("blocked", "codex", { kind: "question" })]),
      tab("b", [agent("blocked", null)]),
      tab("c", [agent("blocked", "claude", { kind: "auth" }), agent("blocked")]),
    );
    otherWindows.set("tab-2", { live: true, work: 0, waiting: 1 });
    vi.spyOn(Date, "now").mockReturnValue(0); // they started waiting just now
    render(Sidebar);
    const box = waitingBox();
    expect(box.textContent).toContain("Waiting for you · 6");
    const rows = within(box).getAllByRole("button");
    expect(rows.map((r) => r.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "Waiting · Needs approval claude · a approval now",
      "Waiting · Has a question Codex · a question now",
      "Waiting b #1 · b now",
      "+1 in other windows",
    ]);
    vi.mocked(Date.now).mockRestore();
    within(box).getByText("+2 more");
    within(box).getByText("Ctrl+Shift+A");
  });

  it("the longest waiting comes first, with how long it has waited", () => {
    vi.useFakeTimers({ now: 10 * 60_000 });
    try {
      const recent = pane({ agent: { app: "codex", state: "blocked", since: 9 * 60_000, source: "osc7501" } });
      const old = pane({ agent: { app: "claude", state: "blocked", since: 3 * 60_000, source: "osc7501" } });
      setTabs(tab("a", [recent]), tab("b", [old]));
      render(Sidebar);
      const rows = within(waitingBox()).getAllByRole("button");
      expect(rows.map((r) => r.textContent?.replace(/\s+/g, " ").trim())).toEqual([
        "Waiting claude · b 7 minutes ago",
        "Waiting Codex · a 1 minute ago",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("+N in other windows goes to the next waiting agent (which tells where it waits)", async () => {
    otherWindows.set("tab-2", { live: true, work: 0, waiting: 2 });
    render(Sidebar);
    expect(waitingBox().textContent).toContain("Waiting for you · 2");
    await fireEvent.click(within(waitingBox()).getByRole("button", { name: "+2 in other windows" }));
    expect(focusNextAgent).toHaveBeenCalledWith("blocked");
  });

  it("hidden without waiting agents; a click opens the pane", async () => {
    const t = tab("a", [agent("working"), agent("blocked", "codex")]);
    setTabs(t);
    render(Sidebar);
    await fireEvent.click(within(waitingBox()).getByRole("button"));
    expect(jumpToPane).toHaveBeenCalledWith(t, t.panes[1]);
    app.tabs[0].panes[1].agent!.state = "working";
    flushSync();
    expect(screen.queryByRole("region", { name: /^Waiting for you/ })).toBeNull();
  });
});

describe("Tab tree", () => {
  it("tab order, rolled-up state, agent rows and plain panes folded into +N terminals", () => {
    setTabs(
      tab("web", [agent("error", "npm", { msg: "exit 1" })]),
      tab("api", [pane(), agent("working", "codex", { msg: "Editing <b>src</b>" }), agent("idle", "claude"), pane()]),
    );
    app.order = ["api", "web"];
    render(Sidebar);
    const headers = [...tree().querySelectorAll("[data-header]")];
    expect(headers.map((h) => h.getAttribute("data-header"))).toEqual(["tab:api", "tab:web"]);
    expect(headers[0].textContent).toContain("api");
    expect(headers[0].querySelector("[data-agent-state]")?.getAttribute("data-agent-state")).toBe("working");
    within(tree()).getByText("+2 terminals");
    // Untrusted text stays plain text
    expect(within(tree()).getByText("· Editing <b>src</b>").title).toBe("Editing <b>src</b>");
    expect(tree().querySelector("b")).toBeNull();
    // Tab rows stay still, agent rows animate
    expect(within(tree()).getByRole("button", { name: /Codex/ }).querySelector("svg")?.classList.contains("spin")).toBe(true);
    expect(headers[0].querySelector("svg")?.classList.contains("spin")).toBe(false);
  });

  it("an open group with one agent leaves the dot and the count to its row; collapsed, the header shows both", async () => {
    setTabs(tab("api", [agent("working", "codex"), pane()]));
    render(Sidebar);
    const header = tree().querySelector<HTMLElement>("[data-header]")!;
    expect(header.querySelector("[data-agent-state]")).toBeNull();
    expect(header.textContent).not.toContain("2 panes");
    await fireEvent.keyDown(header, { key: "ArrowLeft" });
    expect(header.querySelector("[data-agent-state]")?.getAttribute("data-agent-state")).toBe("working");
    expect(header.textContent).toContain("2 panes");
  });

  it("two agents of the same name are told apart by their pane", () => {
    setTabs(tab("api", [agent("working", "claude-code"), agent("blocked", "claude-code"), agent("done", "codex")]));
    app.tabs[0].panes[2].localCwd = "/home/user/app";
    render(Sidebar);
    const metas = [...tree().querySelectorAll("[data-row] .text-\\[11px\\].text-muted.min-w-0")].map((m) => m.textContent);
    // The codex pane is in the app project: its tab name differs from the project's
    expect(metas).toEqual(["Tab: api", "api #1", "api #2"]);
  });

  it("the chevron and the arrow keys collapse and expand a tab", async () => {
    setTabs(tab("api", [agent("working", "codex"), pane()]));
    render(Sidebar);
    const header = tree().querySelector<HTMLElement>("[data-header]")!;
    await fireEvent.click(header.previousElementSibling!);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(within(tree()).queryByText("+1 terminal")).toBeNull();
    await fireEvent.keyDown(header, { key: "ArrowRight" });
    expect(header.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.keyDown(header, { key: "ArrowLeft" });
    expect(header.getAttribute("aria-expanded")).toBe("false");
  });

  it("a click opens the pane (buttons: Enter too); the tab row opens the tab's focused pane", async () => {
    const t = tab("api", [pane(), agent("done", "claude")]);
    t.focusedPane = t.panes[0].id;
    setTabs(t);
    render(Sidebar);
    await fireEvent.click(within(tree()).getByRole("button", { name: /^Done claude/ }));
    expect(jumpToPane).toHaveBeenLastCalledWith(t, t.panes[1]);
    await fireEvent.click(tree().querySelector<HTMLElement>("[data-header]")!);
    expect(jumpToPane).toHaveBeenLastCalledWith(t, t.panes[0]);
  });

  it("arrow keys, Home and End move between rows; ArrowLeft goes back to the tab row", async () => {
    setTabs(tab("api", [agent("working", "codex")]), tab("web", [agent("idle", "claude")]));
    render(Sidebar);
    const [h1, h2] = tree().querySelectorAll<HTMLElement>("[data-header]");
    const rows = tree().querySelectorAll<HTMLElement>("[data-row]");
    h1.focus();
    await fireEvent.keyDown(h1, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[0]);
    await fireEvent.keyDown(rows[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(h2);
    await fireEvent.keyDown(h2, { key: "End" });
    expect(document.activeElement).toBe(rows[1]);
    await fireEvent.keyDown(rows[1], { key: "ArrowLeft" });
    expect(document.activeElement).toBe(h2);
    await fireEvent.keyDown(h2, { key: "Home" });
    expect(document.activeElement).toBe(h1);
    await fireEvent.keyDown(h1, { key: "ArrowRight" });
    expect(document.activeElement).toBe(rows[0]);
  });

  it("the filter matches tab titles, agent names and status words", async () => {
    setTabs(tab("api", [agent("working", "codex"), agent("done", "claude")]), tab("web", [agent("error", "npm")]), tab("notes", [pane()]));
    render(Sidebar);
    const filter = screen.getByRole("searchbox", { name: "Filter by project, tab, agent or status" });
    const headers = () => [...tree().querySelectorAll("[data-header]")].map((h) => h.getAttribute("data-header"));
    await fireEvent.input(filter, { target: { value: "NOTES" } });
    expect(headers()).toEqual(["tab:notes"]);
    await fireEvent.input(filter, { target: { value: "claude" } });
    expect(headers()).toEqual(["tab:api"]);
    expect(within(tree()).queryByText("Codex")).toBeNull();
    await fireEvent.input(filter, { target: { value: "error" } });
    expect(headers()).toEqual(["tab:web"]);
    await fireEvent.input(filter, { target: { value: "nothing" } });
    within(tree()).getByText("No matching tabs.");
  });

  it("without agents: the empty hint and the plain tabs as header rows with their count", async () => {
    setTabs(tab("bash", [pane()]), tab("pwsh", [pane(), pane()]));
    render(Sidebar);
    expect(screen.getByText("Claude Code and Codex appear here when they run in any terminal.").title).toContain("2.1.295");
    screen.getByText("No agents detected");
    const headers = tree().querySelectorAll<HTMLElement>("[data-header]");
    expect(headers).toHaveLength(2);
    expect(headers[1].textContent).toContain("2 panes");
    expect(headers[1].hasAttribute("aria-expanded")).toBe(false);
    expect(headers[1].previousElementSibling?.querySelector("svg")).toBeNull();
    expect(within(tree()).queryByText("+2 terminals")).toBeNull();
    expect(tree().querySelector("ul")).toBeNull();
    await fireEvent.keyDown(headers[1], { key: "ArrowLeft" });
    expect(localStorage.getItem("xaxa.projectsCollapsed")).toBeNull();
  });

  it("the tab menu shows the tab and mutes its agent notifications", async () => {
    const t = tab("api", [agent("working", "codex")]);
    setTabs(t);
    render(Sidebar);
    const header = tree().querySelector<HTMLElement>("[data-header]")!;
    await fireEvent.contextMenu(header);
    const menu = screen.getByRole("menu");
    within(menu).getByRole("menuitem", { name: "Show" });
    await fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name: "Mute notifications" }));
    expect(app.tabs[0].muted).toBe(true);
    within(header).getByText("Notifications muted");
    await fireEvent.keyDown(header, { key: "F10", shiftKey: true });
    const item = within(screen.getByRole("menu")).getByRole("menuitemcheckbox", { name: "Mute notifications" });
    expect(item.getAttribute("aria-checked")).toBe("true");
  });
});

describe("Projects", () => {
  type Head = { root: string; branch: string | null; sha: string | null; ahead: number | null; behind: number | null };
  const HEADS: Record<string, Head> = {
    "/home/user/app": { root: "/home/user/app", branch: "main", sha: null, ahead: null, behind: null },
    "/home/user/app/src": { root: "/home/user/app", branch: "main", sha: null, ahead: null, behind: null },
    "/home/user/oss/app": { root: "/home/user/oss/app", branch: null, sha: "1a2b3c4", ahead: null, behind: null },
    "/home/user/lib": { root: "/home/user/lib", branch: "feature/login", sha: null, ahead: 3, behind: 19 },
    "/home/user/cli": { root: "/home/user/cli", branch: "main", sha: null, ahead: 0, behind: 2 },
  };
  const gitApi = () => mockApi({ profiles_list: () => [], ssh_config_hosts: () => [], git_head: (a) => HEADS[a.path as string] ?? null });
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    flushSync();
  };
  const headerText = (h: Element) => h.textContent?.replace(/\s+/g, " ").trim();

  it("groups panes by repository with the branch; same names get the parent; a mixed tab shows under both; Other last", async () => {
    gitApi();
    setTabs(
      tab("tests", [agent("blocked", "claude-code", { kind: "permission" }), pane({ localCwd: "/tmp/notes" })]),
      tab("app", [pane({ localCwd: "/home/user/app/src" })]),
      tab("bash", [pane()]),
    );
    app.tabs[0].panes[0].localCwd = "/home/user/app";
    app.tabs.push(tab("oss", [agent("done", "codex")]));
    app.order.push("oss");
    app.tabs[3].panes[0].localCwd = "/home/user/oss/app";
    render(Sidebar);
    await settle();
    const headers = [...tree().querySelectorAll("[data-header]")];
    // Open groups with one agent leave the dot and the count to the rows; plain groups keep their count
    expect(headers.map(headerText)).toEqual([
      "user/app main On branch main",
      "notes 1 1 pane",
      "oss/app 1a2b3c4 Detached HEAD at 1a2b3c4",
      "bash 1 1 pane",
    ]);
    // Rows name the agent and their tab when it differs from the project
    const row = within(tree()).getByRole("button", { name: /Claude Code/ });
    within(row).getByText("Tab: tests");
    // Only under agent rows: app (app tab); notes and bash are header rows
    expect(within(tree()).getAllByText("+1 terminal")).toHaveLength(1);
    within(tree()).getByRole("heading", { name: "Other" });
    within(tree()).getByText(/grouped by folder once the shell reports it/);
  });

  it("done shows how long ago; the collapse state is kept by project across renders", async () => {
    gitApi();
    setTabs(tab("app", [agent("done", "claude-code")]));
    app.tabs[0].panes[0].localCwd = "/home/user/app";
    app.tabs[0].panes[0].agent!.since = Date.now() - 120_000;
    const first = render(Sidebar);
    await settle();
    within(tree()).getByText("· 2 minutes ago");
    const header = tree().querySelector<HTMLElement>("[data-header]")!;
    expect(header.getAttribute("data-header")).toBe("\n/home/user/app");
    await fireEvent.keyDown(header, { key: "ArrowLeft" });
    expect(JSON.parse(localStorage.getItem("xaxa.projectsCollapsed")!)).toEqual(["\n/home/user/app"]);
    first.unmount();
    render(Sidebar);
    await settle();
    expect(tree().querySelector("[data-header]")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("the project menu opens a new tab in its folder with the same shell, shows and mutes every tab of it", async () => {
    gitApi();
    app.shells = [{ id: "wsl:Ubuntu", name: "Ubuntu", path: "wsl.exe", args: [] }];
    setTabs(tab("api", [pane({ localCwd: "/home/user/app/src" })]), tab("web", [pane({ localCwd: "/home/user/app" })]));
    app.tabs[0].shell = "wsl:Ubuntu";
    app.tabs[1].shell = "wsl:Ubuntu";
    render(Sidebar);
    await settle();
    const header = tree().querySelector<HTMLElement>("[data-header]")!;
    await fireEvent.contextMenu(header);
    const menu = screen.getByRole("menu");
    // No key hint: the New tab shortcut opens the default shell in the default folder
    expect(within(menu).getByRole("menuitem", { name: "New tab in this folder" }).textContent?.trim()).toBe("New tab in this folder");
    await fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name: "Mute notifications" }));
    expect(app.tabs.map((t) => !!t.muted)).toEqual([true, true]);
    await fireEvent.keyDown(header, { key: "ContextMenu" });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /New tab in this folder/ }));
    const opened = app.tabs.at(-1)!;
    expect(opened).toMatchObject({ kind: "local", shell: "wsl:Ubuntu" });
    expect(opened.panes[0].localCwd).toBe("/home/user/app");
    expect(app.activeId).toBe(opened.id);
  });

  it("the branch chip shows commits ahead and behind upstream, only when not zero; a narrow sidebar hides it", async () => {
    gitApi();
    setTabs(tab("lib", [pane({ localCwd: "/home/user/lib" })]), tab("cli", [pane({ localCwd: "/home/user/cli" })]), tab("app", [pane({ localCwd: "/home/user/app" })]));
    const first = render(Sidebar);
    await settle();
    const headers = [...tree().querySelectorAll("[data-header]")];
    expect(headers.map(headerText)).toEqual([
      "lib feature/login ↑3 ↓19 On branch feature/login · 3 ahead, 19 behind upstream 1 1 pane",
      "cli main ↓2 On branch main · 2 behind upstream 1 1 pane",
      "app main On branch main 1 1 pane",
    ]);
    expect(headers[0].querySelector("[dir=ltr]")?.getAttribute("title")).toBe("On branch feature/login · 3 ahead, 19 behind upstream");
    first.unmount();
    localStorage.setItem("xaxa.sidebarWidth", "200");
    render(Sidebar);
    await settle();
    expect(tree().textContent).not.toContain("feature/login");
  });

  it("Other groups have no New tab item", async () => {
    setTabs(tab("bash", [pane()]));
    render(Sidebar);
    await fireEvent.contextMenu(tree().querySelector<HTMLElement>("[data-header]")!);
    expect(within(screen.getByRole("menu")).queryByRole("menuitem", { name: /New tab/ })).toBeNull();
  });
});
