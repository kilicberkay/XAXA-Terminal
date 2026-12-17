import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { app, otherWindows, paneActions, type Pane, type Tab } from "../lib/app.svelte";
import { drawer, openDrawer } from "../lib/drawer.svelte";
import { resetHeads } from "../lib/projects.svelte";
import AgentCockpit from "./AgentCockpit.svelte";

const jumpToPane = vi.hoisted(() => vi.fn());
const focusOtherWaitingWindow = vi.hoisted(() => vi.fn(() => true));

vi.mock("../lib/app.svelte", async (orig) => ({
  ...(await orig<typeof import("../lib/app.svelte")>()),
  jumpToPane,
  focusOtherWaitingWindow,
}));

function makePane(id: string, overrides: Partial<Pane> = {}): Pane {
  return {
    id,
    termId: `term-${id}`,
    key: 1,
    exited: false,
    exitCode: null,
    joined: false,
    cwd: null,
    logging: false,
    searchSeq: 0,
    localCwd: "/work/app",
    ...overrides,
  };
}

function makeTab(id: string, title: string, panes: Pane[]): Tab {
  return {
    id,
    kind: "local",
    title,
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
  };
}

function setTabs(...tabs: Tab[]): void {
  app.tabs = tabs;
  app.order = tabs.map((t) => t.id);
  app.activeId = tabs[0]?.id ?? null;
}

beforeEach(() => {
  resetHeads();
  otherWindows.clear();
  paneActions.clear();
  jumpToPane.mockClear();
  focusOtherWaitingWindow.mockClear();
  openDrawer("agents");
  vi.spyOn(api, "gitHead").mockResolvedValue({ root: "/work/app", branch: "feat/cockpit", sha: "abc1234", ahead: 0, behind: 0 });
  vi.spyOn(api, "gitChangeSummary").mockResolvedValue({ root: "/work/app", worktree: false, files: 2, untracked: 1, insertions: 42, deletions: 7 });
});

afterEach(() => {
  setTabs();
  otherWindows.clear();
  paneActions.clear();
  drawer.open = null;
  vi.restoreAllMocks();
});

describe("AgentCockpit", () => {
  it("lists all agents across projects sorted by urgency with ARIA listbox attributes and diff summary", async () => {
    const pWork = makePane("p-work", {
      agent: { app: "codex", state: "working", since: Date.now() - 60_000, source: "osc7501" },
    });
    const pWait = makePane("p-wait", {
      agent: { app: "claude-code", state: "blocked", kind: "permission", msg: "Run tests?", since: Date.now() - 120_000, source: "osc7501" },
    });
    setTabs(makeTab("t1", "app", [pWork]), makeTab("t2", "app-2", [pWait]));

    render(AgentCockpit);
    await new Promise((r) => setTimeout(r, 0));
    flushSync();

    const listbox = screen.getByRole("listbox", { name: "Agent Cockpit" });
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    // Blocked comes before working
    expect(options[0].textContent).toContain("Claude Code");
    expect(options[0].textContent).toContain("feat/cockpit");
    expect(options[0].textContent).toContain("+42 −7");
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(listbox.getAttribute("aria-activedescendant")).toBe(options[0].id);
    expect(options[1].textContent).toContain("Codex");
  });

  it("supports j/k and ArrowDown/ArrowUp navigation, Space to peek, Enter to jump, and Escape to close", async () => {
    const p1 = makePane("p1", { agent: { app: "claude-code", state: "blocked", since: Date.now() - 60_000, source: "osc7501" } });
    const p2 = makePane("p2", { agent: { app: "codex", state: "working", since: Date.now() - 30_000, source: "osc7501" } });
    const t1 = makeTab("t1", "a", [p1]);
    const t2 = makeTab("t2", "b", [p2]);
    setTabs(t1, t2);
    paneActions.set(p2.id, {
      clear: vi.fn(),
      reset: vi.fn(),
      jumpCommand: vi.fn(() => false),
      copyLastOutput: vi.fn(),
      hasCommands: vi.fn(() => false),
      text: vi.fn(async () => ""),
      reattach: vi.fn(async () => {}),
      tailLines: () => ["codex output line"],
    });

    const onclose = vi.fn();
    render(AgentCockpit, { props: { onclose } });
    const listbox = screen.getByRole("listbox", { name: "Agent Cockpit" });
    const options = screen.getAllByRole("option");

    // j moves down to second option
    await fireEvent.keyDown(listbox, { key: "j" });
    expect(options[1].getAttribute("aria-selected")).toBe("true");
    expect(listbox.getAttribute("aria-activedescendant")).toBe(options[1].id);

    // Space opens peek for selected agent
    await fireEvent.keyDown(listbox, { key: " " });
    expect(screen.getByRole("dialog", { name: "Peek: Codex" })).toBeTruthy();
    expect(screen.getByText("codex output line")).toBeTruthy();

    // Space again closes peek without closing cockpit
    await fireEvent.keyDown(window, { key: " " });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onclose).not.toHaveBeenCalled();

    // k moves back up to first option
    await fireEvent.keyDown(listbox, { key: "k" });
    expect(options[0].getAttribute("aria-selected")).toBe("true");

    // ArrowDown moves down, ArrowUp moves up
    await fireEvent.keyDown(listbox, { key: "ArrowDown" });
    expect(options[1].getAttribute("aria-selected")).toBe("true");
    await fireEvent.keyDown(listbox, { key: "ArrowUp" });
    expect(options[0].getAttribute("aria-selected")).toBe("true");

    // Escape closes cockpit
    await fireEvent.keyDown(listbox, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);

    // Enter jumps to selected pane and closes drawer
    await fireEvent.keyDown(listbox, { key: "Enter" });
    expect(jumpToPane).toHaveBeenCalledWith(t1, p1, true);
    expect(drawer.open).toBeNull();
  });

  it("shows clickable other-windows waiting banner when other windows have waiting agents", async () => {
    setTabs();
    otherWindows.set("tab-1", { live: true, work: 0, waiting: 2 });
    render(AgentCockpit);
    const btn = screen.getByRole("button", { name: /\+2 in other windows/ });
    await fireEvent.click(btn);
    expect(focusOtherWaitingWindow).toHaveBeenCalledTimes(1);
  });

  it("filters rows by status pill and clamps selection cleanly", async () => {
    const p1 = makePane("p1", { agent: { app: "claude-code", state: "blocked", since: Date.now() - 10_000, source: "osc7501" } });
    const p2 = makePane("p2", { agent: { app: "codex", state: "working", since: Date.now() - 5_000, source: "osc7501" } });
    setTabs(makeTab("t1", "a", [p1]), makeTab("t2", "b", [p2]));
    render(AgentCockpit);
    const listbox = screen.getByRole("listbox", { name: "Agent Cockpit" });
    expect(within(listbox).getAllByRole("option")).toHaveLength(2);
    await fireEvent.click(screen.getByRole("button", { name: /Working 1/ }));
    expect(within(listbox).getAllByRole("option")).toHaveLength(1);
    await fireEvent.click(screen.getByRole("button", { name: /Working 1/ }));
    expect(within(listbox).getAllByRole("option")).toHaveLength(2);
  });
  it("keeps the selection on the same pane when rows re-sort", async () => {
    const p1 = makePane("p1", { agent: { app: "claude-code", state: "blocked", since: Date.now() - 10_000, source: "osc7501" } });
    const p2 = makePane("p2", { agent: { app: "codex", state: "working", since: Date.now() - 5_000, source: "osc7501" } });
    setTabs(makeTab("t1", "a", [p1]), makeTab("t2", "b", [p2]));
    render(AgentCockpit);
    const listbox = screen.getByRole("listbox", { name: "Agent Cockpit" });
    await fireEvent.keyDown(listbox, { key: "j" });
    // p1 finishes and drops below p2; the selection must stay on p2
    app.tabs[0].panes[0].agent = { app: "claude-code", state: "done", since: Date.now(), source: "osc7501" };
    flushSync();
    const options = within(listbox).getAllByRole("option");
    expect(options[0].textContent).toContain("Codex");
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    await fireEvent.keyDown(listbox, { key: "Enter" });
    expect(jumpToPane).toHaveBeenCalledWith(app.tabs[1], app.tabs[1].panes[0], true);
  });

  it("keeps the filter chips while a filter is active so it can be cleared with one agent left", async () => {
    const p1 = makePane("p1", { agent: { app: "claude-code", state: "blocked", since: Date.now() - 10_000, source: "osc7501" } });
    const p2 = makePane("p2", { agent: { app: "codex", state: "working", since: Date.now() - 5_000, source: "osc7501" } });
    setTabs(makeTab("t1", "a", [p1]), makeTab("t2", "b", [p2]));
    render(AgentCockpit);
    const listbox = screen.getByRole("listbox", { name: "Agent Cockpit" });
    await fireEvent.click(screen.getByRole("button", { name: /Working 1/ }));
    app.tabs[1].panes[0].agent = undefined;
    flushSync();
    expect(within(listbox).queryAllByRole("option")).toHaveLength(0);
    // Not the "no agents at all" message: another agent is still there
    within(listbox).getByText("No agents in this state");
    expect(within(listbox).queryByText("No active agents")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: /Working 0/ }));
    expect(within(listbox).getAllByRole("option")).toHaveLength(1);
  });

  it("ticks elapsed seconds every second while an agent is working", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      const p1 = makePane("p1", { agent: { app: "codex", state: "working", since: Date.now() - 5_000, source: "osc7501" } });
      setTabs(makeTab("t1", "a", [p1]));
      render(AgentCockpit);
      const option = screen.getByRole("option");
      expect(option.textContent).toContain("5s");
      vi.advanceTimersByTime(1_000);
      flushSync();
      expect(option.textContent).toContain("6s");
    } finally {
      vi.useRealTimers();
    }
  });
});
