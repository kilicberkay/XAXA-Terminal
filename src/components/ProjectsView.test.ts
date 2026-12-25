// Sidebar Projects view: segment switch, waiting badge and box, panes grouped by project, filter, keyboard and menu
import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, expectAccessibleNames, expectMenuToggles, mockApi } from "./test-utils";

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
const focusOtherWaitingWindow = vi.hoisted(() => vi.fn(() => true));
// Moving a live shell is app.svelte's (its tests cover the output takeover); here: what is moved where
const movePaneToTab = vi.hoisted(() => vi.fn(async () => undefined));
// Folders dropped from the OS: the webview's drag-drop events (only inside Tauri)
type DropPayload = { type: string; paths?: string[]; position: { x: number; y: number } };
const osDrop = vi.hoisted(() => ({ tauri: false, cb: null as ((ev: { payload: DropPayload }) => void) | null }));
vi.mock("@tauri-apps/api/core", async (orig) => ({ ...(await orig()), isTauri: () => osDrop.tauri }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (cb: (ev: { payload: DropPayload }) => void) => {
      osDrop.cb = cb;
      return () => {};
    },
  }),
}));
vi.mock("../lib/app.svelte", async (orig) => ({
  ...(await orig<typeof import("../lib/app.svelte")>()),
  jumpToPane,
  focusNextAgent,
  focusOtherWaitingWindow,
  movePaneToTab,
}));

import { flushSync } from "svelte";
import { handleAgentStateChange, resetAgentReviews } from "../lib/agentReview.svelte";
import type { AgentState, BlockedKind } from "../lib/agentStatus";
import { app, notifyPaneReady, openLocalIn, otherWindows, setPaneTerm, type Pane, type Tab } from "../lib/app.svelte";
import { OSC7_HOOK } from "../lib/shell";
import { isRtl, loadLocale } from "../lib/i18n.svelte";
import { resetPorts } from "../lib/ports.svelte";
import { forgetLocalCwd, missingFolders, resetHeads, resetProjectColors } from "../lib/projects.svelte";
import { recentProjects, trackRecentProjects, recordRecentProject, resetProjectPins } from "../lib/projectPins.svelte";
import { resetProjectRecipes } from "../lib/projectRecipes.svelte";
import { settings } from "../lib/settings.svelte";
import { toasts } from "../lib/toast.svelte";
import Sidebar from "./Sidebar.svelte";
import { resetRecordedRecent } from "./ProjectsView.svelte";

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
  resetProjectColors();
  resetProjectPins();
  resetRecordedRecent(); // module-wide: a project recorded by an earlier test would not be recorded again
  resetProjectRecipes();
  resetPorts();
  jumpToPane.mockClear();
  focusNextAgent.mockClear();
  focusOtherWaitingWindow.mockClear();
  movePaneToTab.mockClear();
  otherWindows.clear();
  missingFolders.clear();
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
      "Waiting · Needs approval claude · a approval 0s",
      "Waiting · Has a question Codex · a question 0s",
      "Waiting b #1 · b 0s",
      "+2 more",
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
        "Waiting claude · b 7m",
        "Waiting Codex · a 1m",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("+N in other windows focuses the tab window holding a waiting agent", async () => {
    otherWindows.set("tab-2", { live: true, work: 0, waiting: 2 });
    render(Sidebar);
    expect(waitingBox().textContent).toContain("Waiting for you · 2");
    await fireEvent.click(within(waitingBox()).getByRole("button", { name: "+2 in other windows" }));
    expect(focusOtherWaitingWindow).toHaveBeenCalledTimes(1);
  });

  it("status chips count only the agents this window can filter to; other windows keep their own line", async () => {
    setTabs(tab("a", [agent("working")]));
    otherWindows.set("tab-2", { live: true, work: 0, waiting: 1, working: 2 });
    render(Sidebar);
    const chip = (state: string) => document.querySelector<HTMLElement>(`[data-status-filter="${state}"]`);
    // Zero-count chips in this window are hidden to keep the filter strip calm
    expect(chip("blocked")).toBeNull();
    expect(chip("working")?.textContent?.replace(/\s+/g, " ").trim()).toBe("Working 1");
    within(waitingBox()).getByRole("button", { name: "+1 in other windows" });
  });

  it("the project row has no preview or split buttons, and a click switches to the terminal", async () => {
    const t = tab("proje", [agent("working", "codex"), pane({ termId: "t2" })]);
    t.projectSpace = true;
    setTabs(t);
    app.activeId = t.id;
    render(Sidebar);
    expect(tree().querySelector("[data-peek-row], [data-beside]")).toBeNull();
    await fireEvent.click(tree().querySelector<HTMLElement>("[data-row]")!);
    expect(jumpToPane).toHaveBeenCalledWith(app.tabs[0], app.tabs[0].panes[0], true);
  });

  it("shows more waiting agents from the project list", async () => {
    setTabs(tab("repo", [agent("blocked"), agent("working"), agent("blocked"), agent("blocked"), agent("blocked")]));
    render(Sidebar);
    await fireEvent.click(within(waitingBox()).getByText("+1 more"));
    expect(document.querySelector('[data-status-filter="blocked"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(tree().querySelectorAll("[data-row]")).toHaveLength(4);
  });

  it("displays listening localhost port chip on a project and opens http://localhost:<port> on click", async () => {
    const opened: string[] = [];
    mockApi({
      profiles_list: () => [],
      ssh_config_hosts: () => [],
      git_head: () => ({ root: "/work/web", branch: "main", sha: "1234567", ahead: 0, behind: 0 }),
      local_listening_ports: () => ({ "term-web": [3000] }),
      open_external_url: (a) => {
        opened.push(String(a.url));
        return null;
      },
    });
    const p = pane({ termId: "term-web", localCwd: "/work/web" });
    setTabs(tab("web", [p]));
    render(Sidebar);
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    const chip = screen.getByRole("button", { name: "Open http://localhost:3000" });
    expect(chip.textContent?.trim()).toBe(":3000");
    await fireEvent.click(chip);
    expect(opened).toEqual(["http://localhost:3000"]);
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
  it("tab order, rolled-up state, agent rows and plain panes as one-line terminal rows in pane order", () => {
    setTabs(
      tab("web", [agent("error", "npm", { msg: "exit 1" })]),
      tab("api", [pane(), agent("working", "codex", { msg: "Editing <b>src</b>" }), agent("idle", "claude"), pane()]),
    );
    app.order = ["api", "web"];
    render(Sidebar);
    const headers = [...tree().querySelectorAll("[data-header]")];
    expect(headers.map((h) => h.getAttribute("data-header"))).toEqual(["tab:api", "tab:web"]);
    expect(headers[0].textContent).toContain("api");
    // Expanded headers leave the status dot to the child agent rows (rolled-up dot only shows when collapsed)
    expect(headers[0].querySelector("[data-agent-state]")).toBeNull();
    const rows = [...tree().querySelectorAll<HTMLElement>('[data-row][data-group="tab:api"]')];
    const has = (text: string) => expect.stringContaining(text);
    expect(rows.map((r) => r.textContent)).toEqual([has("api #1"), has("Codex"), has("claude"), has("api #4")]);
    expect(rows.map((r) => !!r.querySelector("[data-plain-row]"))).toEqual([true, false, false, true]);
    // Untrusted text stays plain text
    expect(within(tree()).getByText("· Editing <b>src</b>").title).toBe("Editing <b>src</b>");
    expect(tree().querySelector("b")).toBeNull();
    // Agent rows animate
    expect(within(tree()).getByRole("button", { name: /Codex/ }).querySelector("svg")?.classList.contains("spin")).toBe(true);
  });

  it("an open group with one agent leaves the dot and the count to its row; collapsed, the header shows both", async () => {
    setTabs(tab("api", [agent("working", "codex"), pane()]));
    render(Sidebar);
    const header = tree().querySelector<HTMLElement>("[data-header]")!;
    expect(header.querySelector("[data-agent-state]")).toBeNull();
    expect(header.textContent).not.toContain("2 panes");
    await fireEvent.keyDown(header, { key: "ArrowLeft" });
    expect(header.querySelector("[data-agent-state]")?.getAttribute("data-agent-state")).toBe("working");
    // Collapsed, the header dot spins in place of the hidden agent row
    expect(header.querySelector("svg")?.classList.contains("spin")).toBe(true);
    expect(header.textContent).toContain("2 panes");
  });

  it("two agents of the same name are told apart by their pane", () => {
    setTabs(tab("api", [agent("working", "claude-code"), agent("blocked", "claude-code"), agent("done", "codex")]));
    app.tabs[0].panes[2].localCwd = "/home/user/app";
    render(Sidebar);
    const metas = [...tree().querySelectorAll("[data-row] .font-mono.text-\\[11px\\].text-faint.min-w-0")].map((m) => m.textContent);
    // The codex pane is in the app project: its tab name differs from the project's; duplicate agents get compact #1/#2
    expect(metas).toEqual(["Tab: api", "#1", "#2"]);
  });

  it("the chevron and the arrow keys collapse and expand a tab", async () => {
    setTabs(tab("api", [agent("working", "codex"), pane()]));
    render(Sidebar);
    const header = tree().querySelector<HTMLElement>("[data-header]")!;
    await fireEvent.click(header.parentElement!.previousElementSibling!);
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
    // A row shows only its terminal; the header the whole tab
    await fireEvent.click(within(tree()).getByRole("button", { name: /^Done claude/ }));
    expect(jumpToPane).toHaveBeenLastCalledWith(t, t.panes[1], true);
    await fireEvent.click(within(tree()).getByRole("button", { name: "api #1" }));
    expect(jumpToPane).toHaveBeenLastCalledWith(t, t.panes[0], true);
    await fireEvent.click(tree().querySelector<HTMLElement>("[data-header]")!);
    expect(jumpToPane).toHaveBeenLastCalledWith(t, t.panes[0], false);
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

  it("without agents: the empty hint; one plain pane is a header row with its count, more unfold into terminal rows", async () => {
    setTabs(tab("bash", [pane()]), tab("pwsh", [pane(), pane()]));
    render(Sidebar);
    expect(screen.getByText("Claude Code and Codex appear here when they run in any terminal.").title).toContain("2.1.295");
    screen.getByText("No agents detected");
    const headers = tree().querySelectorAll<HTMLElement>("[data-header]");
    expect(headers).toHaveLength(2);
    expect(headers[0].textContent?.trim()).toBe("bash");
    expect(headers[0].hasAttribute("aria-expanded")).toBe(false);
    expect(headers[0].parentElement!.previousElementSibling?.querySelector("svg")).toBeNull();
    await fireEvent.keyDown(headers[0], { key: "ArrowLeft" });
    expect(localStorage.getItem("xaxa.projectsCollapsed")).toBeNull();
    expect(headers[1].getAttribute("aria-expanded")).toBe("true");
    expect([...tree().querySelectorAll("[data-row]")].map((r) => r.textContent?.trim())).toEqual(["pwsh #1", "pwsh #2"]);
    await fireEvent.keyDown(headers[1], { key: "ArrowLeft" });
    expect(headers[1].getAttribute("aria-expanded")).toBe("false");
    expect(headers[1].textContent).toContain("2 panes");
    expect(tree().querySelector("[data-row]")).toBeNull();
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
    expect(app.tabs[0].panes[0].muted).toBe(true);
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
    const headers = [...tree().querySelectorAll("[data-project-header]")];
    // Open groups leave counts to rows; single plain-terminal groups stay clean without a redundant "1 pane" badge
    expect(headers.map(headerText)).toEqual([
      "user/app main On branch main · Show changes",
      "notes",
      "oss/app 1a2b3c4 Detached HEAD at 1a2b3c4 · Show changes",
      "bash",
    ]);
    // Rows name the agent and their tab when it differs from the project
    const row = within(tree()).getByRole("button", { name: /Claude Code/ });
    within(row).getByText("Tab: tests");
    // Plain panes are rows too: app (app tab); notes and bash are header rows
    expect([...tree().querySelectorAll("[data-plain-row]")].map((r) => r.closest("[data-row]")?.textContent?.trim())).toEqual(["app #1"]);
    // app and notes share the tests tab
    expect(tree().querySelectorAll("[data-mixed]")).toHaveLength(2);
    within(tree()).getByRole("heading", { name: "Other" });
    // With projects already grouped and no actionable reportable terminal, the passive cwd hint stays hidden
    expect(within(tree()).queryByText(/grouped by folder once the shell reports it/)).toBeNull();
  });

  it("done shows how long ago; the collapse state is kept by project across renders", async () => {
    gitApi();
    setTabs(tab("app", [agent("done", "claude-code")]));
    app.tabs[0].panes[0].localCwd = "/home/user/app";
    app.tabs[0].panes[0].agent!.since = Date.now() - 120_000;
    const first = render(Sidebar);
    await settle();
    within(tree()).getByText("2m");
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
    expect(app.tabs.map((t) => !!t.panes[0].muted)).toEqual([true, true]);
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
    const headers = [...tree().querySelectorAll("[data-project-header]")];
    expect(headers.map(headerText)).toEqual([
      "lib feature/login ↑3 ↓19 On branch feature/login · 3 ahead, 19 behind upstream · Show changes",
      "cli main ↓2 On branch main · 2 behind upstream · Show changes",
      "app main On branch main · Show changes",
    ]);
    expect(headers[0].querySelector("[dir=ltr]")?.getAttribute("title")).toBe("On branch feature/login · 3 ahead, 19 behind upstream · Show changes (Ctrl+Shift+G)");
    // The hover actions are laid over the name's container; the branch is outside it, so they cannot cover it
    const actions = headers[0].querySelector("[data-new-terminal]")!.parentElement!;
    expect(actions.className).toContain("absolute");
    expect(actions.parentElement!.classList.contains("relative")).toBe(true);
    expect(actions.parentElement!.contains(headers[0].querySelector("[data-header]"))).toBe(true);
    expect(actions.parentElement!.contains(headers[0].querySelector("[dir=ltr]"))).toBe(false);
    // No horizontal dividers between project header and sessions
    expect(tree().querySelector("[data-project-header] hr")).toBeNull();
    first.unmount();
    localStorage.setItem("xaxa.sidebarWidth", "200");
    render(Sidebar);
    await settle();
    expect(tree().textContent).not.toContain("feature/login");
  });

  it("the key menu's git letters work alone on a focused project of a repository", async () => {
    gitApi();
    setTabs(tab("app", [pane({ localCwd: "/home/user/app" }), pane({ localCwd: "/home/user/app" })]), tab("notes", [pane({ localCwd: "/tmp/notes" })]));
    render(Sidebar);
    await settle();
    const [app1, notes] = tree().querySelectorAll<HTMLElement>("[data-header]");
    expect(app1.getAttribute("aria-keyshortcuts")).toContain("N");
    expect(notes.hasAttribute("aria-keyshortcuts")).toBe(false);
    notes.focus();
    await fireEvent.keyDown(notes, { key: "n" });
    await settle();
    app1.focus();
    await fireEvent.keyDown(app1, { key: "n", ctrlKey: true });
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    // A terminal row stands for its project too
    const row = tree().querySelector<HTMLElement>("[data-row]")!;
    row.focus();
    await fireEvent.keyDown(row, { key: "n" });
    await settle();
    const dialog = screen.getByRole("dialog", { name: /New branch/ });
    // The dialog's state is module-wide: left open it would be there in the next test too
    await fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  });

  it("the status filters are walked with the arrows; Down goes into the list", async () => {
    setTabs(tab("app", [agent("working")]), tab("lib", [agent("blocked")]));
    render(Sidebar);
    await settle();
    const chips = [...document.querySelectorAll<HTMLElement>("[data-status-filter]")];
    expect(chips.length).toBeGreaterThan(1);
    const bar = [...chips[0].parentElement!.querySelectorAll<HTMLElement>("button")];
    bar[0].focus();
    await fireEvent.keyDown(bar[0], { key: "ArrowRight" });
    expect(document.activeElement).toBe(bar[1]);
    await fireEvent.keyDown(bar[1], { key: "End" });
    expect(document.activeElement).toBe(bar.at(-1));
    await fireEvent.keyDown(bar.at(-1)!, { key: "ArrowDown" });
    expect(tree().contains(document.activeElement)).toBe(true);
    expect(bar).not.toContain(document.activeElement);
  });

  it("Other groups have no New tab item", async () => {
    setTabs(tab("bash", [pane()]));
    render(Sidebar);
    await fireEvent.contextMenu(tree().querySelector<HTMLElement>("[data-header]")!);
    expect(within(screen.getByRole("menu")).queryByRole("menuitem", { name: /New tab/ })).toBeNull();
  });

  it("Other groups of tabs with the same name are told apart by the tab's position", async () => {
    setTabs(tab("ubuntu", [pane()]), tab("api", [pane({ localCwd: "/w/api" })]), tab("ubuntu-2", [pane()]));
    app.tabs[2].title = "ubuntu";
    render(Sidebar);
    await settle();
    expect([...tree().querySelectorAll("[data-header]")].map(headerText)).toEqual(["api", "ubuntu #1", "ubuntu #3"]);
  });

  it("Enable folder reporting types the hook into that terminal only when clicked", async () => {
    const writes: unknown[] = [];
    mockApi({ profiles_list: () => [], ssh_config_hosts: () => [], term_write: (a) => void writes.push(a) });
    app.shells = [{ id: "/usr/bin/fish", name: "fish", path: "/usr/bin/fish", args: [] }];
    const nu = tab("nu", [pane({ termId: "t-nu" })]);
    nu.shell = "/usr/bin/nu";
    setTabs(tab("fish", [pane({ termId: "t-fish" })]), tab("busy", [agent("working", "claude-code")]), tab("new", [pane()]), nu);
    app.tabs[1].panes[0].termId = "t-agent";
    app.activeId = "fish";
    render(Sidebar);
    await settle();
    expect(writes).toEqual([]);
    const hdr = (name: string) => [...tree().querySelectorAll<HTMLElement>("[data-header]")].find((h) => h.textContent?.includes(name))!;
    // Not offered for a running agent (it would get the line), a shell that has not started or one the hook is not for
    for (const el of [hdr("busy"), within(tree()).getByRole("button", { name: /Claude Code/ }), hdr("new"), hdr("nu")]) {
      await fireEvent.contextMenu(el);
      expect(within(screen.getByRole("menu")).queryByRole("menuitem", { name: "Enable folder reporting" })).toBeNull();
      await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    }
    await fireEvent.contextMenu(hdr("fish"));
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Enable folder reporting" }));
    expect(writes).toEqual([{ termId: "t-fish", data: OSC7_HOOK }]);
    // The hint's action: the terminal in view
    await fireEvent.click(within(tree()).getByRole("button", { name: "Enable folder reporting" }));
    expect(writes).toHaveLength(2);
    for (const id of ["busy", "nu"]) {
      app.activeId = id;
      flushSync();
      expect(within(tree()).queryByRole("button", { name: "Enable folder reporting" })).toBeNull();
    }
  });
});

describe("Projects as workspaces", () => {
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    flushSync();
  };
  const header = (name: string) => [...tree().querySelectorAll<HTMLElement>("[data-header]")].find((h) => h.textContent?.includes(name))!;
  const plus = (name: string) => screen.getByRole("button", { name: `New terminal in ${name}` });
  const menuItems = () => [...screen.getByRole("menu").querySelectorAll("[role^=menuitem]")].map((m) => m.textContent?.replace(/\s+/g, " ").trim());
  /** Plain folders (no repository): app at /w/app, lib at /w/lib */
  let stopRecent = (): void => {};
  afterEach(() => {
    stopRecent();
    app.vault = "loading";
  });
  async function show(...tabs: Tab[]) {
    setTabs(...tabs);
    app.activeId = tabs[0].id;
    // As App.svelte does
    app.vault = "unlocked";
    stopRecent = trackRecentProjects();
    const r = render(Sidebar);
    await settle();
    return r;
  }

  it("in project space, hides the empty agent hint and shows a single add-terminal button", async () => {
    const project = tab("app", [pane({ localCwd: "/w/app" })]);
    project.projectSpace = true;
    await show(project);
    expect(screen.queryByText("No agents detected")).toBeNull();
    expect(plus("app").hasAttribute("data-new-terminal")).toBe(true);
    // Single plain terminal in a project stays a compact 1-row header instead of unfolding a redundant child row
    expect(tree().querySelectorAll("[data-row]")).toHaveLength(0);
  });

  it("a second click on a project's More actions closes the menu", async () => {
    await show(tab("app", [pane({ localCwd: "/w/app" }), pane({ localCwd: "/w/app" })]));
    await expectMenuToggles(header("app").parentElement!.querySelector<HTMLElement>("[data-project-more]")!);
  });

  it("+ opens a terminal in the project's own tab (unzoomed, in its folder); with no tab of its own, a new tab", async () => {
    const own = tab("app", [pane({ localCwd: "/w/app" }), pane({ localCwd: "/w/app" })]);
    own.zoomed = own.panes[0].id;
    const { container } = await show(own, tab("mixed", [pane({ localCwd: "/w/lib" }), pane({ localCwd: "/w/docs" })]));
    expectAccessibleNames(container);
    const button = plus("app");
    expect(button.classList.contains("btn-icon")).toBe(true);
    // Fully visible when it has keyboard focus.
    expect(button.parentElement?.className).toContain("group-focus-within:opacity-100");
    await fireEvent.click(button);
    expect(app.tabs[0].panes).toHaveLength(3);
    expect(app.tabs[0].panes[2].localCwd).toBe("/w/app");
    expect(app.tabs[0].zoomed).toBeNull();
    expect(jumpToPane).not.toHaveBeenCalled(); // openTerminalIn uses app.svelte's own
    await fireEvent.click(plus("lib"));
    expect(app.tabs).toHaveLength(3);
    expect(app.tabs[2].panes[0].localCwd).toBe("/w/lib");
    expect(app.activeId).toBe(app.tabs[2].id);
  });

  it("the header shows the project's own tab unzoomed, on its focused pane", async () => {
    const mixed = tab("mixed", [pane({ localCwd: "/w/app" }), pane({ localCwd: "/w/lib" })]);
    const own = tab("own", [pane({ localCwd: "/w/app" }), pane({ localCwd: "/w/app" })]);
    own.focusedPane = own.panes[1].id;
    await show(mixed, own);
    await fireEvent.click(header("app"));
    expect(jumpToPane).toHaveBeenLastCalledWith(app.tabs[1], app.tabs[1].panes[1], false);
    // lib has no tab of its own: its first row's tab and pane
    await fireEvent.click(header("lib"));
    expect(jumpToPane).toHaveBeenLastCalledWith(app.tabs[0], app.tabs[0].panes[1], false);
  });

  it("Ctrl+Enter on a project row opens a new terminal in it, like its +", async () => {
    await show(tab("app", [pane({ localCwd: "/w/app" })]));
    expect(plus("app").title).toBe("New terminal in app (Ctrl+Enter)");
    await fireEvent.keyDown(header("app"), { key: "Enter", ctrlKey: true });
    expect(app.tabs[0].panes.map((p) => p.localCwd)).toEqual(["/w/app", "/w/app"]);
  });

  it("Enter in the filter opens the first filtered row, not a waiting agent above the list", async () => {
    await show(tab("tests", [agent("blocked", "claude-code")]), tab("lib", [pane({ localCwd: "/w/lib" })]));
    const filter = document.getElementById("projects-filter") as HTMLInputElement;
    await fireEvent.input(filter, { target: { value: "lib" } });
    await fireEvent.keyDown(filter, { key: "Enter" });
    expect(jumpToPane).toHaveBeenLastCalledWith(app.tabs[1], app.tabs[1].panes[0], false);
    await fireEvent.keyDown(filter, { key: "ArrowDown" });
    expect(document.activeElement).toBe(header("lib"));
  });

  it("filter input ignores Enter, Escape and ArrowDown during IME composition", async () => {
    await show(tab("tests", [agent("blocked", "claude-code")]), tab("lib", [pane({ localCwd: "/w/lib" })]));
    const filter = document.getElementById("projects-filter") as HTMLInputElement;
    filter.focus();
    await fireEvent.input(filter, { target: { value: "lib" } });
    await fireEvent.keyDown(filter, { key: "Enter", isComposing: true });
    expect(jumpToPane).not.toHaveBeenCalled();
    await fireEvent.keyDown(filter, { key: "ArrowDown", isComposing: true });
    expect(document.activeElement).toBe(filter);
    await fireEvent.keyDown(filter, { key: "Escape", isComposing: true });
    expect(filter.value).toBe("lib");
  });

  it("Save layout as recipe saves the whole project while a filter shows part of it", async () => {
    const busy = pane({ localCwd: "/w/app", agent: { app: "claude", state: "working", since: 0, source: "osc7501" } });
    await show(tab("app", [busy, pane({ localCwd: "/w/app" }), pane({ localCwd: "/w/app" })]));
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-status-filter="working"]')!);
    await fireEvent.contextMenu(header("app"));
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Save layout as recipe…" }));
    await settle();
    expect(screen.getByRole("dialog").textContent).toContain("(3 panes)");
    await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
  });

  it("Clear in Recent shows without open terminals and, with a filter, removes only what it shows", async () => {
    recordRecentProject({ path: "/w/api" });
    recordRecentProject({ path: "/w/web" });
    render(Sidebar);
    await settle();
    const filter = document.getElementById("projects-filter") as HTMLInputElement;
    await fireEvent.input(filter, { target: { value: "web" } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-clear-recent]")!);
    expect(recentProjects().map((p) => p.path)).toEqual(["/w/api"]);
    await fireEvent.input(filter, { target: { value: "" } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-clear-recent]")!);
    expect(recentProjects()).toEqual([]);
  });

  it("Clear in Recent keeps the entry of an open project, which Recent does not show", async () => {
    recordRecentProject({ path: "/w/app" });
    recordRecentProject({ path: "/w/web" });
    await show(tab("app", [pane({ localCwd: "/w/app" })]));
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-clear-recent]")!);
    expect(recentProjects().map((p) => p.path)).toEqual(["/w/app"]);
  });

  it("two agents in subfolders of one repository show the shared-folder warning at once", async () => {
    const { api } = await import("../lib/api");
    const { applyStatusReport } = await import("../lib/app.svelte");
    const git = vi.spyOn(api, "gitHead").mockImplementation(async (path) =>
      path.startsWith("/w/shared") ? { root: "/w/shared", branch: "main", sha: null, ahead: null, behind: null } : null,
    );
    await show(tab("app", [pane({ localCwd: "/w/shared/api", termId: "t1" }), pane({ localCwd: "/w/shared/web", termId: "t2" })]));
    const warn = () => document.querySelector("[data-shared-worktree-warn]");
    for (const p of app.tabs[0].panes) applyStatusReport(p, { id: "", state: "working", app: "claude-code" });
    await settle();
    expect(warn()?.textContent).toContain("2");
    applyStatusReport(app.tabs[0].panes[1], { id: "", state: "done", app: "claude-code" });
    await settle();
    expect(warn()).toBeNull();
    git.mockRestore();
  });

  it("the running time goes on in a window that is shown without the focus", async () => {
    const { applyStatusReport } = await import("../lib/app.svelte");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      await show(tab("app", [pane({ localCwd: "/w/app", termId: "t1" })]));
      applyStatusReport(app.tabs[0].panes[0], { id: "", state: "working", app: "claude-code" });
      await settle();
      const text = () => document.querySelector("[data-project-header]")!.parentElement!.textContent;
      const before = text();
      vi.advanceTimersByTime(125_000);
      await settle();
      expect(text()).not.toBe(before);
    } finally {
      focus.mockRestore();
      vi.useRealTimers();
    }
  });

  it("records a project as recent only once its shell started there", async () => {
    await show(tab("app", [pane({ localCwd: "/w/app" })]));
    expect(recentProjects()).toEqual([]);
    setPaneTerm(app.tabs[0].panes[0], "term-1");
    await settle();
    expect(recentProjects().map((p) => p.path)).toEqual(["/w/app"]);
  });

  it("Start Claude Code opens a terminal in the project and types claude once its shell is open", async () => {
    const writes: unknown[] = [];
    mockApi({ profiles_list: () => [], ssh_config_hosts: () => [], term_write: (a) => void writes.push(a) });
    await show(tab("app", [pane({ localCwd: "/w/app" })]));
    await fireEvent.contextMenu(header("app"));
    expect(menuItems()).toEqual([
      "New terminal in app Ctrl+Enter",
      "New tab in this folder",
      "Start Claude Code",
      "Start Codex",
      "Show",
      "Mute notifications",
      "Color label",
      "Pin project",
      "Copy path",
      "Show in file manager",
      "Save layout as recipe…",
      "Close terminal Delete",
    ]);
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Start Claude Code" }));
    const opened = app.tabs[0].panes[1];
    expect(opened.localCwd).toBe("/w/app");
    expect(writes).toEqual([]);
    setPaneTerm(opened, "term-9");
    await settle();
    expect(writes).toEqual([]);
    notifyPaneReady(opened, "prompt");
    await settle();
    expect(writes).toEqual([{ termId: "term-9", data: "claude\r" }]);
  });

  it("a shared tab is said under each of its projects; Separate moves the other projects' panes out", async () => {
    const mixed = tab("mixed", [pane({ localCwd: "/w/app", termId: "t1" }), pane({ localCwd: "/w/lib", termId: "t2" }), pane()]);
    await show(mixed, tab("solo", [pane({ localCwd: "/w/docs" })]));
    const hints = [...tree().querySelectorAll<HTMLElement>("[data-mixed]")];
    // app and lib; docs has its own tab; the pane in Other does not count
    expect(hints.map((h) => h.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "Shares a tab with other projects · Separate",
      "Shares a tab with other projects · Separate",
    ]);
    await fireEvent.click(within(hints[1]).getByRole("button", { name: "Separate" }));
    await settle();
    expect(movePaneToTab).toHaveBeenCalledOnce();
    expect(movePaneToTab).toHaveBeenCalledWith(app.tabs[0].panes[1], app.tabs[0], null);
  });

  it("Separate on several shared tabs gives another project one tab, not one per shared tab", async () => {
    const shared = (id: string, t1: string, t2: string) =>
      tab(id, [pane({ localCwd: "/w/app", termId: t1 }), pane({ localCwd: "/w/lib", termId: t2 })]);
    await show(shared("one", "t1", "t2"), shared("two", "t3", "t4"));
    movePaneToTab.mockImplementation((async (p: Pane, from: Tab, dest: Tab | null) => {
      from.panes = from.panes.filter((x) => x.id !== p.id);
      if (dest) dest.panes.push(p);
      else {
        app.tabs.push(tab("new", [p]));
        app.order.push("new");
      }
      return dest ?? app.tabs.at(-1);
    }) as never);
    try {
      const hint = tree().querySelector<HTMLElement>("[data-mixed]")!;
      await fireEvent.click(within(hint).getByRole("button", { name: "Separate" }));
      await settle();
      await settle();
      expect(app.tabs.map((x) => x.panes.map((p) => p.termId))).toEqual([["t1"], ["t3"], ["t2", "t4"]]);
    } finally {
      movePaneToTab.mockImplementation(async () => undefined);
    }
  });

  it("the row menu: Show only this, Move to project tab in a shared tab, Move to new tab; not for a pane that is not running", async () => {
    const own = tab("own", [pane({ localCwd: "/w/app", termId: "t0" })]);
    const mixed = tab("mixed", [pane({ localCwd: "/w/app", termId: "t1" }), pane({ localCwd: "/w/lib", termId: "t2" }), pane({ localCwd: "/w/app" })]);
    await show(own, mixed);
    const row = (label: string) => within(tree()).getByRole("button", { name: label });
    await fireEvent.contextMenu(row("mixed #1"));
    expect(menuItems()).toEqual(["Show", "Show only this", "Move to project tab", "Move to project", "Move to new tab", "Mute notifications", "Close terminal Delete"]);
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Move to project tab" }));
    expect(movePaneToTab).toHaveBeenLastCalledWith(app.tabs[1].panes[0], app.tabs[1], app.tabs[0]);
    await fireEvent.keyDown(row("mixed #1"), { key: "ContextMenu" });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Move to new tab" }));
    expect(movePaneToTab).toHaveBeenLastCalledWith(app.tabs[1].panes[0], app.tabs[1], null);
    await fireEvent.keyDown(row("mixed #1"), { key: "F10", shiftKey: true });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Show only this" }));
    expect(jumpToPane).toHaveBeenLastCalledWith(app.tabs[1], app.tabs[1].panes[0], true);
    // Its own tab's only pane can still go to another project; a pane whose shell is not open: nothing to move
    await fireEvent.contextMenu(row("own #1"));
    expect(menuItems()).toEqual(["Show", "Show only this", "Move to project", "Mute notifications", "Close terminal Delete"]);
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await fireEvent.contextMenu(row("mixed #3"));
    expect(menuItems()).toEqual(["Show", "Show only this", "Mute notifications", "Close terminal Delete"]);
  });

  describe("closing terminals", () => {
    beforeEach(() => (settings.confirmCloseTab = false));
    afterEach(() => {
      settings.confirmCloseTab = true;
      toasts.length = 0;
    });
    const names = () =>
      [...tree().querySelectorAll<HTMLElement>("[data-header], [data-inactive-project]")].map((x) => x.textContent?.trim());
    const live = (cwd: string) => pane({ localCwd: cwd, termId: `t-${++seq}` });

    it("a row closes with its button, a middle click and Delete (focus goes to the next row); the toast offers to reopen", async () => {
      await show(tab("app", [live("/w/app"), live("/w/app"), live("/w/app"), live("/w/app")]));
      const rows = () => [...tree().querySelectorAll<HTMLElement>("[data-row]")];
      const ids = app.tabs[0].panes.map((p) => p.id);
      await fireEvent.click(tree().querySelectorAll("[data-close-terminal]")[0]);
      await settle();
      expect(app.tabs[0].panes.map((p) => p.id)).toEqual(ids.slice(1));
      expect(toasts.at(-1)?.action?.label).toBe("Reopen");
      await fireEvent(rows()[0], new MouseEvent("auxclick", { bubbles: true, button: 1 }));
      await settle();
      expect(app.tabs[0].panes.map((p) => p.id)).toEqual(ids.slice(2));
      rows()[0].focus();
      await fireEvent.keyDown(rows()[0], { key: "Delete" });
      await waitFor(() => expect(app.tabs[0].panes.map((p) => p.id)).toEqual(ids.slice(3)));
    });

    it("Delete on the project's only terminal keeps the focus in the list", async () => {
      await show(tab("app", [live("/w/app")]));
      header("app").focus();
      await fireEvent.keyDown(header("app"), { key: "Delete" });
      await settle();
      await waitFor(() => expect(app.tabs.flatMap((t) => t.panes)).toHaveLength(0));
      await settle();
      expect(tree().contains(document.activeElement)).toBe(true);
    });

    it("a project with several terminals has no close button or Delete on its header", async () => {
      await show(tab("app", [live("/w/app"), live("/w/app")]));
      expect(header("app").parentElement!.querySelector("[data-close-terminal]")).toBeNull();
      await fireEvent.keyDown(header("app"), { key: "Delete" });
      await fireEvent(header("app"), new MouseEvent("auxclick", { bubbles: true, button: 1 }));
      await settle();
      expect(app.tabs[0].panes).toHaveLength(2);
      // A filter that leaves one of them does not turn the header into that terminal
      app.tabs[0].panes[0].name = "zebra";
      await fireEvent.input(screen.getByRole("searchbox", { name: "Filter by project, tab, agent or status" }), { target: { value: "zebra" } });
      expect(header("app").parentElement!.querySelector("[data-close-terminal]")).toBeNull();
    });

    it("closed projects keep their places as dimmed rows, even all of them; reopening or removing takes the row away", async () => {
      await show(tab("a", [live("/w/aa")]), tab("b", [live("/w/bb")]), tab("c", [live("/w/cc")]));
      const close = async (name: string) => {
        await fireEvent.keyDown(header(name), { key: "Delete" });
        await settle();
      };
      await close("bb");
      expect(names()).toEqual(["aa", "bb", "cc"]);
      await close("aa");
      expect(names()).toEqual(["aa", "bb", "cc"]);
      await close("cc");
      expect(app.tabs).toEqual([]);
      expect(names()).toEqual(["aa", "bb", "cc"]);
      expect(tree().querySelectorAll("[data-closed-project]")).toHaveLength(3);
      await fireEvent.click(screen.getByRole("button", { name: "Remove bb from recent" }));
      expect(names()).toEqual(["aa", "cc"]);
      await fireEvent.click(plus("aa"));
      await settle();
      expect(app.tabs[0].panes[0].localCwd).toBe("/w/aa");
      expect(names().filter((n) => n === "aa")).toHaveLength(1);
      expect(header("aa")).toBeTruthy();
    });

    it("a project closed while the Projects view is hidden is still in its place when the view comes back", async () => {
      await show(tab("a", [live("/w/aa")]), tab("b", [live("/w/bb")]), tab("c", [live("/w/cc")]));
      app.sidebarView = "connections";
      await settle();
      setTabs(app.tabs[0], app.tabs[2]);
      await settle();
      app.sidebarView = "projects";
      await settle();
      expect(names()).toEqual(["aa", "bb", "cc"]);
    });

    it("a terminal that only leaves the folder (cd) leaves no closed row behind", async () => {
      await show(tab("a", [live("/w/aa")]));
      app.tabs[0].panes[0].localCwd = "/w/bb";
      await settle();
      expect(header("bb")).toBeTruthy();
      expect(tree().querySelector("[data-closed-project]")).toBeNull();
    });

    it("a shell title that repeats the project folder shows only the program; another folder or a pane name stays", async () => {
      const t = tab("~/Work Dir/my - app - fish", [live("/w/my - app"), live("/w/my - app"), pane({ localCwd: "/w/my - app", name: "~/my - app - x #1" })]);
      await show(t, tab("~/w/lib/src - fish", [live("/w/lib"), live("/w/lib")]));
      expect([...tree().querySelectorAll("[data-row]")].map((x) => x.textContent?.trim())).toEqual([
        "fish #1", "fish #2", "~/my - app - x #1", "~/w/lib/src - fish #1", "~/w/lib/src - fish #2",
      ]);
      expect(tree().querySelector<HTMLElement>("[data-row]")!.title).toBe("~/Work Dir/my - app - fish #1");
    });
  });

  it("Move to project: the keyboard's drag onto another project, into its own tab or a new tab", async () => {
    const own = tab("own", [pane({ localCwd: "/w/app", termId: "t0" }), pane({ localCwd: "/w/app", termId: "t1" })]);
    const lib = tab("lib", [pane({ localCwd: "/w/lib", termId: "t2" })]);
    const mixed = tab("mixed", [pane({ localCwd: "/w/docs", termId: "t3" }), pane({ localCwd: "/w/web", termId: "t4" })]);
    await show(own, lib, mixed);
    const row = within(tree()).getByRole("button", { name: "own #2" });
    await fireEvent.keyDown(row, { key: "ContextMenu" });
    const item = within(screen.getByRole("menu")).getByRole("menuitem", { name: /Move to project/ });
    await fireEvent.click(item);
    const sub = screen.getAllByRole("menu").at(-1)!;
    expect([...sub.querySelectorAll("[role^=menuitem]")].map((m) => m.textContent?.trim())).toEqual(["lib", "docs", "web"]);
    await fireEvent.click(within(sub).getByRole("menuitem", { name: "lib" }));
    expect(movePaneToTab).toHaveBeenLastCalledWith(own.panes[1], own, lib);
    // docs has no tab of its own: a new tab
    await fireEvent.keyDown(row, { key: "ContextMenu" });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /Move to project/ }));
    await fireEvent.click(within(screen.getAllByRole("menu").at(-1)!).getByRole("menuitem", { name: "docs" }));
    expect(movePaneToTab).toHaveBeenLastCalledWith(own.panes[1], own, null);
  });

  it("the project menu copies and reveals its folder, jumps to its next waiting agent and closes its terminals", async () => {
    const ipc = mockApi({ profiles_list: () => [], ssh_config_hosts: () => [], folder_reveal: () => null });
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const a1 = agent("blocked");
    const a2 = agent("blocked", "codex");
    a1.localCwd = "/w/app";
    a2.localCwd = "/w/app";
    const own = tab("own", [a1, a2]);
    const mixed = tab("mixed", [pane({ localCwd: "/w/app" }), pane({ localCwd: "/w/lib" })]);
    await show(own, mixed);
    const run = async (name: string) => {
      await fireEvent.contextMenu(header("app"));
      await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name }));
      await settle();
    };
    await run("Copy path");
    expect(writeText).toHaveBeenCalledWith("/w/app");
    await run("Show in file manager");
    expect(ipc.argsOf("folder_reveal")).toEqual([{ path: "/w/app", distro: null }]);
    // Next after the focused pane (the first agent), wrapping
    await run("Next waiting agent in project");
    expect(jumpToPane).toHaveBeenLastCalledWith(own, a2);
    // Its own tab closes; the shared tab keeps lib's pane
    settings.confirmCloseTab = false;
    try {
      await run("Close project terminals");
    } finally {
      settings.confirmCloseTab = true;
    }
    expect(app.tabs.map((t) => t.id)).toEqual(["mixed"]);
    expect(app.tabs[0].panes.map((p) => p.localCwd)).toEqual(["/w/lib"]);
    // Without waiting agents there is no next one to jump to
    await fireEvent.contextMenu(header("lib"));
    expect(within(screen.getByRole("menu")).queryByRole("menuitem", { name: "Next waiting agent in project" })).toBeNull();
  });

  it("Show in file manager passes a WSL project's distro and says why it failed", async () => {
    const ipc = mockApi({ profiles_list: () => [], ssh_config_hosts: () => [], folder_reveal: () => Promise.reject("err.local.cwd") });
    const own = tab("own", [pane({ localCwd: "/home/user/app" })]);
    own.shell = "wsl:Ubuntu";
    await show(own);
    await fireEvent.contextMenu(header("app"));
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Show in file manager" }));
    await settle();
    expect(ipc.argsOf("folder_reveal")).toEqual([{ path: "/home/user/app", distro: "Ubuntu" }]);
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "Working folder not found" });
  });

  it("a collapsed project counts its working and waiting agents; narrow, the counts are only read out", async () => {
    const own = tab("own", [agent("working"), agent("working", "codex"), agent("blocked", "gemini"), agent("error"), agent("error"), agent("done", "aider")]);
    for (const p of own.panes) p.localCwd = "/w/app";
    const first = await show(own);
    const counts = () => header("app").querySelector("[data-agent-counts]");
    expect(counts()).toBeNull();
    await fireEvent.keyDown(header("app"), { key: "ArrowLeft" });
    expect(counts()?.textContent).toBe("2 working · 1 waiting · 2 errors · 1 done");
    expect(counts()?.classList.contains("sr-only")).toBe(false);
    expect(counts()?.classList.contains("truncate")).toBe(false);
    first.unmount();
    localStorage.setItem("xaxa.sidebarWidth", "200");
    await show(own);
    expect(counts()?.textContent).toBe("2 working · 1 waiting · 2 errors · 1 done");
    expect(counts()?.classList.contains("sr-only")).toBe(true);
  });

  it("projects open only in a tab window are rows that focus it; they leave the recent list", async () => {
    const focused: unknown[] = [];
    mockApi({ profiles_list: () => [], ssh_config_hosts: () => [], tab_window_focus: (a) => void focused.push(a.label) });
    const { recordRecentProject } = await import("../lib/projectPins.svelte");
    recordRecentProject({ path: "/w/web", name: "web" });
    otherWindows.set("tab-1", { live: true, work: 0, waiting: 0, projects: [{ key: "\n/w/web", name: "web", path: "/w/web" }, { key: "\n/w/app", name: "app" }] });
    await show(tab("own", [pane({ localCwd: "/w/app" })]));
    // app is open here: no second row
    const rows = [...tree().querySelectorAll<HTMLElement>("[data-window-project]")];
    expect(rows.map((r) => r.textContent?.replace(/\s+/g, " ").trim())).toEqual(["web in another window"]);
    expect(rows[0].title).toBe("/w/web");
    expect(tree().querySelector("[data-inactive-project]")).toBeNull();
    await fireEvent.click(rows[0]);
    await settle();
    expect(focused).toEqual(["tab-1"]);
    // Arrow keys reach it like the other rows
    await fireEvent.keyDown(header("app"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[0]);
  });

  it("a pinned or recent folder that could not be opened offers to unpin it or drop it from recent", async () => {
    const { pinProject, recordRecentProject, pinnedProjects, recentProjects } = await import("../lib/projectPins.svelte");
    pinProject({ path: "/w/gone", name: "gone" });
    recordRecentProject({ path: "/w/old", name: "old" });
    await show(tab("own", [pane({ localCwd: "/w/app" })]));
    expect(tree().querySelector("[data-folder-missing]")).toBeNull();
    // Closed projects: the name is muted, the row is not dimmed as a whole (contrast)
    const pinned = tree().querySelector<HTMLElement>('[data-project-kind="pinned"]')!;
    expect(within(pinned).getByText("gone").classList.contains("text-muted")).toBe(true);
    expect(pinned.parentElement!.className).not.toMatch(/opacity/);
    // Opening each falls back to home (TerminalPane forgets the folder)
    await fireEvent.click(tree().querySelector<HTMLElement>('[data-project-kind="pinned"]')!);
    forgetLocalCwd(app.tabs.at(-1)!.panes[0], null);
    await fireEvent.click(tree().querySelector<HTMLElement>('[data-project-kind="recent"]')!);
    forgetLocalCwd(app.tabs.at(-1)!.panes[0], null);
    await settle();
    expect(tree().querySelectorAll("[data-folder-missing]")).toHaveLength(2);
    expect(within(tree()).getAllByText("Folder not found")).toHaveLength(2);
    await fireEvent.click(screen.getByRole("button", { name: "Unpin gone" }));
    expect(pinnedProjects()).toEqual([]);
    await fireEvent.click(screen.getByRole("button", { name: "Remove old from recent" }));
    expect(recentProjects().map((p) => p.name)).not.toContain("old");
  });

  it("a folder mark is per distro and goes once the folder opens again (from the row or the palette)", async () => {
    const { pinProject } = await import("../lib/projectPins.svelte");
    pinProject({ path: "/home/user/app", name: "app", distro: "Ubuntu" });
    pinProject({ path: "/home/user/app", name: "app", distro: "Debian" });
    await show(tab("own", [pane({ localCwd: "/w/own" })]));
    const row = (distro: string) =>
      [...tree().querySelectorAll<HTMLElement>("[data-inactive-project]")].find((r) => r.dataset.inactiveProject === `${distro}\n/home/user/app`)!;
    const missing = () => [...tree().querySelectorAll("[data-folder-missing]")].map((m) => m.closest("[data-inactive-project]")!.getAttribute("data-inactive-project"));
    // Only the Ubuntu one could not be opened
    await fireEvent.click(row("Ubuntu"));
    forgetLocalCwd(app.tabs.at(-1)!.panes[0], "wsl:Ubuntu");
    await settle();
    expect(missing()).toEqual(["Ubuntu\n/home/user/app"]);
    // Opened again, this time without falling back: the mark goes
    await fireEvent.click(row("Ubuntu"));
    await settle();
    expect(missing()).toEqual([]);
    // So it does when the palette (any openLocalIn) opens it
    forgetLocalCwd(app.tabs.at(-1)!.panes[0], "wsl:Ubuntu");
    await settle();
    expect(missing()).toHaveLength(1);
    openLocalIn("wsl:Ubuntu", "/home/user/app/");
    await settle();
    expect(missing()).toEqual([]);
  });

  it("Start Claude Code on a closed project uses a shell of its path, like opening the row", async () => {
    const { pinProject } = await import("../lib/projectPins.svelte");
    app.shells = [
      { id: "wsl:Ubuntu", name: "Ubuntu", path: "wsl.exe", args: [] },
      { id: "pwsh", name: "PowerShell", path: "pwsh.exe", args: [] },
    ];
    settings.defaultShell = "wsl:Ubuntu";
    try {
      let target = { distro: null as string | null, path: "C:\\work\\app", fixedDrive: true };
      mockApi({ profiles_list: () => [], ssh_config_hosts: () => [], local_folder_target: () => target });
      pinProject({ path: "C:\\work\\app", name: "app" });
      await show(tab("own", [pane({ localCwd: "/w/own" })]));
      const startClaude = async () => {
        await fireEvent.contextMenu(tree().querySelector<HTMLElement>('[data-project-kind="pinned"]')!);
        await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Start Claude Code" }));
        await settle();
      };
      await startClaude();
      expect(app.tabs.at(-1)!.shell).toBe("pwsh");
      app.tabs.splice(1);
      flushSync();
      // The drive is a WSL share: in its distro, like the same folder picked in the dialog
      target = { distro: "Ubuntu", path: "/srv/app", fixedDrive: false };
      await startClaude();
      expect([app.tabs.at(-1)!.shell, app.tabs.at(-1)!.panes[0].localCwd]).toEqual(["wsl:Ubuntu", "/srv/app"]);
    } finally {
      settings.defaultShell = "";
    }
  });

  it("the zoomed pane's row stays highlighted", async () => {
    const t = tab("t", [pane({ localCwd: "/w/app" }), pane({ localCwd: "/w/app" })]);
    t.focusedPane = t.panes[1].id;
    t.zoomed = t.panes[1].id;
    await show(t);
    const rows = [...tree().querySelectorAll<HTMLElement>("[data-row]")];
    expect(rows.map((r) => r.closest("li")!.classList.contains("bg-wash-2"))).toEqual([false, true]);
  });

  describe("drag and drop", () => {
    let target: HTMLElement;
    let under: Element | null;
    const rect = { left: 100, top: 0, right: 300, bottom: 100, width: 200, height: 100, x: 100, y: 0 } as DOMRect;
    beforeEach(() => {
      target = document.createElement("div");
      document.body.append(target);
      target.getBoundingClientRect = () => rect;
      under = null;
      document.elementFromPoint = () => under;
    });
    afterEach(() => {
      target.remove();
      document.querySelector("[data-tab-bar]")?.remove();
      // @ts-expect-error jsdom has none
      delete document.elementFromPoint;
    });
    const down = (el: HTMLElement) => fireEvent.pointerDown(el, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    const move = (el: HTMLElement, x: number, y: number) => fireEvent.pointerMove(el, { clientX: x, clientY: y, pointerId: 1, buttons: 1 });
    const up = (el: HTMLElement) => fireEvent.pointerUp(el, { pointerId: 1 });
    const chip = () => document.querySelector("[data-drag-chip]")?.textContent?.trim();

    async function twoTabs() {
      const from = tab("from", [pane({ localCwd: "/w/app", termId: "t1" }), pane({ localCwd: "/w/app", termId: "t2" })]);
      const to = tab("to", [pane({ localCwd: "/w/lib", termId: "t3" })]);
      await show(to, from);
      target.dataset.pane = app.tabs[0].panes[0].id;
      return within(tree()).getByRole("button", { name: "from #2" });
    }

    it("onto the end half of a pane: beside it, highlighted; the click after the drag does nothing", async () => {
      const row = await twoTabs();
      await down(row);
      under = target;
      await move(row, 12, 11); // under the threshold: still a click
      expect(chip()).toBeUndefined();
      await move(row, 280, 40);
      expect(chip()).toBe("Beside this terminal");
      const zone = document.querySelector<HTMLElement>("[data-drop-zone]")!;
      expect(zone.dataset.dropZone).toBe("row");
      expect([zone.style.left, zone.style.width]).toEqual(["200px", "100px"]);
      await up(row);
      await fireEvent.click(row);
      expect(movePaneToTab).toHaveBeenCalledWith(app.tabs[1].panes[1], app.tabs[1], app.tabs[0], { after: app.tabs[0].panes[0], dir: "row" });
      // The very objects in app state: the move finds them by identity
      const [pane, from, to, at] = movePaneToTab.mock.calls[0] as unknown as [Pane, Tab, Tab, { after: Pane }];
      expect(pane === app.tabs[1].panes[1] && from === app.tabs[1] && to === app.tabs[0] && at.after === app.tabs[0].panes[0]).toBe(true);
      expect(jumpToPane).not.toHaveBeenCalled();
      expect(chip()).toBeUndefined();
    });

    it("the bottom half: below; in RTL the end half is on the left", async () => {
      const row = await twoTabs();
      await down(row);
      under = target;
      await move(row, 150, 90);
      expect(chip()).toBe("Below this terminal");
      expect(document.querySelector<HTMLElement>("[data-drop-zone]")?.style.top).toBe("50px");
      await up(row);
      expect(movePaneToTab).toHaveBeenLastCalledWith(app.tabs[1].panes[1], app.tabs[1], app.tabs[0], { after: app.tabs[0].panes[0], dir: "col" });
      settings.language = "ar";
      try {
        await loadLocale("ar");
        await waitFor(() => expect(isRtl()).toBe(true));
        await down(row);
        await move(row, 110, 40);
        const zone = document.querySelector<HTMLElement>("[data-drop-zone]")!;
        expect([zone.dataset.dropZone, zone.style.left, zone.style.width]).toEqual(["row", "100px", "100px"]);
        expect(chip()).toBe("بجانب هذه الطرفية");
      } finally {
        await up(row);
        settings.language = "system";
      }
    });

    it("onto another project's header: into its tab; onto the tab bar: a new tab; Escape cancels", async () => {
      const row = await twoTabs();
      await down(row);
      under = header("lib");
      await move(row, 50, 50);
      expect(chip()).toBe("Into lib");
      expect(header("lib").closest("[data-project-header]")?.className).toContain("ring-primary-500");
      await up(row);
      expect(movePaneToTab).toHaveBeenLastCalledWith(app.tabs[1].panes[1], app.tabs[1], app.tabs[0], undefined);
      // Its own header is no target
      await down(row);
      under = header("app");
      await move(row, 50, 50);
      expect(chip()).toBe("from #2");
      const bar = document.createElement("header");
      bar.dataset.tabBar = "";
      document.body.append(bar);
      under = bar;
      await move(row, 60, 50);
      expect(chip()).toBe("Into a new tab");
      await up(row);
      expect(movePaneToTab).toHaveBeenLastCalledWith(app.tabs[1].panes[1], app.tabs[1], null, undefined);
      movePaneToTab.mockClear();
      await down(row);
      await move(row, 60, 50);
      await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      expect(chip()).toBeUndefined();
      await move(row, 70, 50);
      expect(chip()).toBeUndefined();
      await up(row);
      await fireEvent.click(row);
      expect(movePaneToTab).not.toHaveBeenCalled();
      expect(jumpToPane).not.toHaveBeenCalled();
    });

    it("dragging + onto a pane opens the project's terminal there; a pane that is not running does not drag", async () => {
      const row = await twoTabs();
      const button = plus("app");
      await down(button);
      under = target;
      await move(button, 280, 40);
      expect(chip()).toBe("Beside this terminal");
      await up(button);
      await fireEvent.click(button);
      expect(app.tabs[0].panes.map((p) => p.localCwd)).toEqual(["/w/lib", "/w/app"]);
      expect(app.tabs[0].layout).toEqual({ cols: 2, rows: 1 });
      expect(app.tabs[1].panes).toHaveLength(2);
      app.tabs[1].panes[1].exited = true;
      flushSync();
      await down(row);
      await move(row, 280, 40);
      expect(chip()).toBeUndefined();
    });
  });

  describe("Identity, per-pane mute and B8 enhancements", () => {
    it("waiting rows show project name instead of shell tab title", () => {
      vi.spyOn(Date, "now").mockReturnValue(60_000);
      try {
        const p = agent("blocked", "claude-code");
        p.localCwd = "/home/user/xaxa-terminal";
        p.agent!.since = 0;
        setTabs(tab("zsh", [p]));
        render(Sidebar);
        expect(waitingBox().textContent).toContain("Claude Code · xaxa-terminal");
      } finally {
        vi.mocked(Date.now).mockRestore();
      }
    });

    it("muting a pane row mutes only that pane, not sibling panes in the same tab", async () => {
      const p1 = agent("working", "claude-code");
      const p2 = agent("working", "codex");
      setTabs(tab("dev", [p1, p2]));
      render(Sidebar);
      const rows = [...tree().querySelectorAll<HTMLElement>("[data-row]")];
      await fireEvent.contextMenu(rows[0]);
      await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitemcheckbox", { name: "Mute notifications" }));
      expect(app.tabs[0].panes[0].muted).toBe(true);
      expect(app.tabs[0].panes[1].muted).toBeFalsy();
      expect(app.tabs[0].muted).toBeFalsy();
      expect(rows[0].querySelector("[data-pane-muted]")).not.toBeNull();
      expect(rows[1].querySelector("[data-pane-muted]")).toBeNull();
    });

    it("project color can be assigned via project context menu and persists to localStorage", async () => {
      setTabs(tab("zsh", [pane({ localCwd: "/w/xaxa" })]));
      render(Sidebar);
      const headerEl = tree().querySelector<HTMLElement>("[data-header]")!;
      await fireEvent.contextMenu(headerEl);
      const colorItem = within(screen.getByRole("menu")).getByRole("menuitem", { name: "Color label" });
      await fireEvent.click(colorItem);
      const menus = screen.getAllByRole("menu");
      await fireEvent.click(within(menus.at(-1)!).getByRole("menuitemradio", { name: "Purple" }));
      expect(headerEl.querySelector("[data-project-color='purple']")).not.toBeNull();
      expect(JSON.parse(localStorage.getItem("xaxa.projectColors")!)).toEqual({ "\n/w/xaxa": "purple" });
    });

    it("shows unread dot, live elapsed time on active/waiting rows, and progress bar on working rows", () => {
      vi.useFakeTimers({ now: 120_000 });
      try {
        const working = agent("working", "claude-code");
        working.agent!.since = 75_000; // 45s ago
        working.unread = true;
        const blocked = agent("blocked", "codex");
        blocked.agent!.since = 0; // 2m ago
        setTabs(tab("dev", [working, blocked]));
        render(Sidebar);
        const rows = [...tree().querySelectorAll<HTMLElement>("[data-row]")];
        expect(rows[0].querySelector("[data-unread-dot]")).not.toBeNull();
        expect(rows[1].querySelector("[data-unread-dot]")).toBeNull();
        expect(rows[0].querySelector("[data-elapsed]")?.textContent).toBe("45s");
        expect(rows[1].querySelector("[data-elapsed]")?.textContent).toBe("2m");
        expect(rows[0].querySelector("[data-agent-progress]")).not.toBeNull();
        expect(rows[1].querySelector("[data-agent-progress]")).toBeNull();
        // Progress bar respects reduced motion setting (animateStatus = false)
        settings.animateStatus = false;
        flushSync();
        expect(rows[0].querySelector(".agent-progress-move")).toBeNull();
      } finally {
        settings.animateStatus = true;
        vi.useRealTimers();
      }
    });

    it("status filter chips filter by working, blocked, and error states and toggle off", async () => {
      setTabs(
        tab("a", [agent("working", "claude-code")]),
        tab("b", [agent("blocked", "codex")]),
        tab("c", [agent("error", "npm")]),
      );
      render(Sidebar);
      const chip = (state: string) => document.querySelector<HTMLButtonElement>(`[data-status-filter="${state}"]`)!;
      const headers = () => [...tree().querySelectorAll("[data-header]")].map((h) => h.getAttribute("data-header"));
      expect(headers()).toEqual(["tab:a", "tab:b", "tab:c"]);
      await fireEvent.click(chip("working"));
      expect(chip("working").getAttribute("aria-pressed")).toBe("true");
      expect(headers()).toEqual(["tab:a"]);
      await fireEvent.click(chip("blocked"));
      expect(chip("blocked").getAttribute("aria-pressed")).toBe("true");
      expect(headers()).toEqual(["tab:b"]);
      await fireEvent.click(chip("error"));
      expect(headers()).toEqual(["tab:c"]);
      await fireEvent.click(chip("error"));
      expect(chip("error").getAttribute("aria-pressed")).toBe("false");
      expect(headers()).toEqual(["tab:a", "tab:b", "tab:c"]);
    });
  });

  it("surfaces an inline Resume button on restored Claude rows and sends claude --continue when ready", async () => {
    const writes: unknown[] = [];
    mockApi({ profiles_list: () => [], ssh_config_hosts: () => [], term_write: (a) => void writes.push(a) });
    const p = pane({ localCwd: "/w/app", termId: "t-resume", resumeAgent: "claude-code" });
    notifyPaneReady(p, "prompt");
    await show(tab("app", [p]));
    const btn = tree().querySelector<HTMLButtonElement>("[data-resume-claude]")!;
    expect(btn).toBeTruthy();
    expect(btn.textContent?.trim()).toBe("Resume");
    await fireEvent.click(btn);
    await settle();
    expect(writes).toEqual([{ termId: "t-resume", data: "claude --continue\r" }]);
    expect(app.tabs[0].panes[0].resumeAgent).toBeNull();
  });

  it("nests linked git worktrees visually indented under their open parent main repository", async () => {
    mockApi({
      profiles_list: () => [],
      ssh_config_hosts: () => [],
      git_head: (a) =>
        a.path === "/w/app-worktrees/task-1"
          ? { root: "/w/app-worktrees/task-1", branch: "agent/task-1", sha: null, ahead: null, behind: null, worktreeOf: "/w/app" }
          : { root: "/w/app", branch: "main", sha: null, ahead: null, behind: null, worktreeOf: null },
    });
    await show(tab("wt", [pane({ localCwd: "/w/app-worktrees/task-1" })]), tab("main", [pane({ localCwd: "/w/app" })]));
    await settle();
    const headers = [...tree().querySelectorAll<HTMLElement>("[data-header]")];
    // Main repo comes first, linked worktree is ordered directly beneath it and indented
    expect(headers.map((h) => h.dataset.header)).toEqual(["\n/w/app", "\n/w/app-worktrees/task-1"]);
    const nested = tree().querySelectorAll<HTMLElement>('[data-worktree-child="true"]');
    expect(nested).toHaveLength(1);
    expect(nested[0].querySelector("[data-header]")?.getAttribute("data-header")).toBe("\n/w/app-worktrees/task-1");
  });

  it("displays agent change delta badge and Review button that opens GitChangesDialog for that agent", async () => {
    resetAgentReviews();
    let snapCall = 0;
    mockApi({
      profiles_list: () => [],
      ssh_config_hosts: () => [],
      git_head: () => ({ root: "/w/app", branch: "main", sha: null, ahead: null, behind: null, worktreeOf: null }),
      git_snapshot: () =>
        ++snapCall === 1
          ? { root: "/w/app", head: "a".repeat(40), files: [], untracked: [] }
          : { root: "/w/app", head: "a".repeat(40), files: [{ path: "a.ts", insertions: 42, deletions: 7 }], untracked: [] },
      git_changed_files: () => ({ root: "/w/app", files: [{ path: "a.ts", orig: null, kind: "modified" }], truncated: false }),
      git_file_diff: () => ({ before: "old\n", after: "new\n", binary: false, tooLarge: false }),
    });
    const p = pane({ localCwd: "/w/app", termId: "t-agent", agent: { app: "claude-code", state: "done", since: Date.now(), source: "osc7501" } });
    await show(tab("app", [p]));
    handleAgentStateChange(p, null, "working");
    await settle();
    handleAgentStateChange(p, "working", "done");
    await settle();

    const reviewBtn = tree().querySelector<HTMLButtonElement>("[data-agent-review] [data-review-changes]")!;
    expect(reviewBtn.textContent).toContain("+42");
    expect(reviewBtn.textContent).toContain("−7");
    expect(tree().querySelector("[data-dismiss-review]")?.getAttribute("aria-label")).toBe("Close");
    await fireEvent.click(reviewBtn);
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Changes in app" });
    resetAgentReviews();
    // The dialog host's state outlives this render: closed, it does not open again in the next test
    await fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await settle();
  });
});

describe("folders dropped from the OS", () => {
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    flushSync();
  };
  const inside = { x: 10, y: 10 };
  const drop = (paths: string[], position = inside) => osDrop.cb!({ payload: { type: "drop", paths, position } });

  const vault = app.vault;
  beforeEach(() => {
    osDrop.tauri = true;
    osDrop.cb = null;
    app.vault = "unlocked";
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      { left: 0, top: 0, right: 200, bottom: 400, width: 200, height: 400, x: 0, y: 0, toJSON: () => ({}) } as DOMRect,
    );
  });
  afterEach(() => {
    app.vault = vault;
    osDrop.tauri = false;
    osDrop.cb = null;
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockRestore();
    document.querySelectorAll("dialog").forEach((d) => d.remove());
  });

  async function view() {
    const ipc = mockApi({ profiles_list: () => [], ssh_config_hosts: () => [], local_folder_target: (a) => ({ distro: null, path: a.path, fixedDrive: false }) });
    setTabs(tab("own", [pane({ localCwd: "/w/app" })]));
    app.activeId = "own";
    render(Sidebar);
    await settle();
    expect(osDrop.cb).not.toBeNull();
    return ipc;
  }

  it("a drop inside the view resolves each folder once and opens a terminal there", async () => {
    const ipc = await view();
    drop(["/w/one", "/w/two"]);
    await settle();
    expect(ipc.argsOf("local_folder_target")).toEqual([{ path: "/w/one" }, { path: "/w/two" }]);
    expect(app.tabs.slice(1).map((t) => t.panes[0].localCwd)).toEqual(["/w/one", "/w/two"]);
  });

  it("nothing happens for a drop outside the view, with a dialog open, the vault locked or the view hidden", async () => {
    const ipc = await view();
    drop(["/w/one"], { x: 500, y: 500 });
    const dlg = document.body.appendChild(document.createElement("dialog"));
    dlg.setAttribute("open", "");
    drop(["/w/one"]);
    dlg.remove();
    app.vault = "locked";
    drop(["/w/one"]);
    app.vault = "unlocked";
    const root = document.getElementById("projects-filter")!.closest<HTMLElement>(".flex-col")!;
    root.style.visibility = "hidden";
    drop(["/w/one"]);
    await settle();
    expect(ipc.argsOf("local_folder_target")).toEqual([]);
    expect(app.tabs).toHaveLength(1);
    root.style.visibility = "";
    drop(["/w/one"]);
    await settle();
    expect(ipc.argsOf("local_folder_target")).toHaveLength(1);
  });

  it("hides default WSL shell tab meta (Ubuntu-24.04), has no duplicate Cockpit icon, and supports filter keyboard nav + clear actions", async () => {
    const { recordRecentProject, recentProjects } = await import("../lib/projectPins.svelte");
    mockApi({
      profiles_list: () => [],
      ssh_config_hosts: () => [],
      git_head: (a) => ({ root: String(a.path), branch: "feat/long-branch-name", sha: null, ahead: 1, behind: 0, state: "rebasing" }),
    });
    const wslTab = tab("Ubuntu-24.04", [agent("done", "antigravity")]);
    wslTab.shell = "wsl:Ubuntu-24.04";
    wslTab.panes[0].localCwd = "/home/user/xaxa-terminal";
    recordRecentProject({ path: "/home/user/old-repo", name: "old-repo" });
    setTabs(wslTab);
    render(Sidebar);
    await settle();

    // Antigravity formatted cleanly and default WSL tab title not duplicated as "Tab: Ubuntu-24.04"
    const row = within(tree()).getByRole("button", { name: /Antigravity/ });
    expect(row.textContent).not.toContain("Tab: Ubuntu-24.04");
    // No duplicate Agent Cockpit button inside ProjectsView toolbar
    expect(document.querySelector('[data-drawer-toggle="agents"]')).toBeNull();
    // In-progress git state badge rendered on 2nd header line
    expect(tree().textContent).toContain("rebasing");

    // Done status filter chip works and filter keyboard ArrowDown + Clear filter work
    const filter = document.getElementById("projects-filter") as HTMLInputElement;
    await fireEvent.click(document.querySelector<HTMLButtonElement>('[data-status-filter="done"]')!);
    expect(tree().querySelectorAll("[data-row]")).toHaveLength(1);
    await fireEvent.input(filter, { target: { value: "no-such-project" } });
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-clear-filter]")!);
    expect(filter.value).toBe("");
    await fireEvent.keyDown(filter, { key: "ArrowDown" });
    expect(document.activeElement?.hasAttribute("data-header")).toBe(true);

    // Clear recent empties recent projects list
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-clear-recent]")!);
    expect(recentProjects()).toEqual([]);

    // Clear status menu item clears a stuck agent status
    app.tabs[0].panes[0].agent = { app: "claude-code", state: "working", since: Date.now(), source: "osc7501" };
    flushSync();
    await fireEvent.contextMenu(within(tree()).getByRole("button", { name: /Claude Code/ }));
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Clear status" }));
    expect(app.tabs[0].panes[0].agent).toBeNull();
  });
});
