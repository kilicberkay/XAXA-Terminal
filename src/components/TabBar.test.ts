import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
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

import { answer, app, prompt, type Pane, type Tab } from "../lib/app.svelte";
import { settings } from "../lib/settings.svelte";
import { runAction } from "./actions";
import TabBar from "./TabBar.svelte";

const pane = (o: Partial<Pane> = {}): Pane => ({
  id: `pane-${Math.random()}`,
  key: 0,
  termId: "term-1", // a running shell (a starting one blocks moving the tab)
  exited: false,
  exitCode: null,
  joined: false,
  cwd: null,
  logging: false,
  searchSeq: 0,
  ...o,
});

const tab = (o: Partial<Tab> & Pick<Tab, "id" | "kind" | "title">): Tab => ({
  shell: null,
  req: null,
  connId: null,
  connecting: false,
  panes: o.kind === "local" || o.kind === "ssh" ? [pane()] : [],
  layout: { cols: 1, rows: 1 },
  focusedPane: "",
  sidePanel: true,
  follow: true,
  offerSave: false,
  reconnect: null,
  ...o,
});

function setTabs(tabs: Tab[], activeId: string | null = tabs[0]?.id ?? null): void {
  app.tabs = tabs;
  app.order = tabs.map((t) => t.id);
  app.activeId = activeId;
}

let ipc: ReturnType<typeof mockApi>;
const scrollIntoView = vi.fn();
const onenter = vi.fn();

beforeEach(() => {
  localStorage.clear();
  // jsdom does not implement scrollIntoView
  Element.prototype.scrollIntoView = scrollIntoView;
  scrollIntoView.mockClear();
  ipc = mockApi();
  Object.assign(app, { connections: {}, multiExec: false, sidebarOpen: true });
  setTabs([
    tab({ id: "t1", kind: "local", title: "bash" }),
    tab({ id: "t2", kind: "ssh", title: "web-1", connId: "c1" }),
    tab({ id: "t3", kind: "sftp", title: "SFTP: web-1", connId: "c1" }),
  ]);
  app.connections = { c1: { label: "web-1", profileId: "p1", status: "connected" } };
});

afterEach(() => clearMocks());

const tabGroup = (title: string) => screen.getByRole("group", { name: title });
const tabButton = (title: string) => within(tabGroup(title)).getByRole("button", { name: new RegExp(`^${title}`) });
const tabTitles = () => screen.getAllByRole("group").map((g) => g.getAttribute("aria-label"));

describe("TabBar — tabs", () => {
  it("groups projects in one button and recalls the last terminal from the link", async () => {
    const { openLocalIn, cycleTab, hideProjectSpace } = await import("../lib/app.svelte");
    openLocalIn(null, "/work/api");
    openLocalIn(null, "/work/web");
    const last = app.activeId;
    render(TabBar, { onenter });
    await flush();
    expect(tabTitles()).toEqual(["bash", "web-1", "SFTP: web-1", "Projects"]);
    expect(tabGroup("Projects").querySelector("[data-tab-close]")).toBeNull();
    await fireEvent.click(tabButton("web-1"));
    await fireEvent.click(tabButton("Projects"));
    expect(app.activeId).toBe(last);
    expect(app.sidebarView).toBe("projects");
    // Arrow keys reach the Projects tab and leave it again
    await fireEvent.keyDown(tabButton("Projects"), { key: "ArrowRight" });
    expect(app.activeId).toBe("t1");
    await fireEvent.keyDown(tabButton("bash"), { key: "End" });
    expect(app.activeId).toBe(last);
    cycleTab(1);
    expect(app.activeId).toBe("t1");
    cycleTab(-1);
    expect(app.activeId).toBe(last);
    hideProjectSpace();
    expect(app.tabs).toHaveLength(5);
    expect(app.activeId).toBe("t3");
    app.tabs[3].projectSpace = false;
    await flush();
    expect(tabTitles()).toEqual(["bash", "web-1", "SFTP: web-1", "api", "Projects"]);
  });

  it("renders tabs in app.order order; the active tab has aria-current=page", () => {
    app.order = ["t3", "t1", "t2"];
    app.activeId = "t2";
    render(TabBar, { onenter });
    expect(tabTitles()).toEqual(["SFTP: web-1", "bash", "web-1"]);
    expect(tabButton("web-1").getAttribute("aria-current")).toBe("page");
    expect(tabButton("bash").hasAttribute("aria-current")).toBe(false);
  });

  it("clicking a tab activates it and scrolls it into view", async () => {
    render(TabBar, { onenter });
    scrollIntoView.mockClear();
    await fireEvent.click(tabButton("SFTP: web-1"));
    expect(app.activeId).toBe("t3");
    expect(tabButton("SFTP: web-1").getAttribute("aria-current")).toBe("page");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(tabGroup("SFTP: web-1"));
  });

  it("announces the connection state with screen reader text; a running local tab has no connection dot", () => {
    app.tabs.push(
      tab({ id: "t4", kind: "ssh", title: "db", connecting: true }),
      tab({ id: "t5", kind: "ssh", title: "old", connId: "gone" }),
      tab({ id: "t6", kind: "forwards", title: "Port forwarding" }),
      tab({ id: "t7", kind: "local", title: "zsh", panes: [pane({ exited: true })] }),
    );
    app.order.push("t4", "t5", "t6", "t7");
    render(TabBar, { onenter });
    // A local tab is connected while it runs: a green dot there would only look like an agent's "done"
    expect(tabButton("bash").textContent).not.toContain("(connected)");
    expect(tabGroup("bash").querySelector('[title="connected"]')).toBeNull();
    expect(tabButton("web-1").textContent).toContain("(connected)");
    expect(tabButton("SFTP: web-1").textContent).toContain("(connected)");
    expect(tabButton("db").textContent).toContain("(connecting)");
    expect(tabButton("old").textContent).toContain("(closed)");
    expect(tabButton("zsh").textContent).toContain("(closed)");
    expect(tabButton("Port forwarding").textContent).not.toMatch(/\((connected|connecting|closed)\)/);
  });

  it("vertical mouse wheel scrolls the tab strip horizontally; horizontal scrolling is left alone", async () => {
    render(TabBar, { onenter });
    const strip = tabGroup("bash").parentElement!;
    await fireEvent.wheel(strip, { deltaY: 40 });
    expect(strip.scrollLeft).toBe(40);
    await fireEvent.wheel(strip, { deltaY: 40, deltaX: 10 });
    expect(strip.scrollLeft).toBe(40);
  });

  it("a program's OSC 9;4 progress shows as a bar on its tab; clearing it removes the bar", async () => {
    render(TabBar, { onenter });
    const pane = app.tabs[0].panes[0];
    pane.progress = { state: 1, value: 40 };
    await tick();
    const bar = within(tabGroup("bash")).getByRole("progressbar", { name: "Progress" });
    expect(bar.getAttribute("aria-valuenow")).toBe("40");
    pane.progress = { state: 3, value: 0 };
    await tick();
    expect(bar.hasAttribute("aria-valuenow")).toBe(false);
    pane.progress = null;
    await tick();
    expect(within(tabGroup("bash")).queryByRole("progressbar")).toBeNull();
  });

  it("updates the tab text when the state changes", async () => {
    render(TabBar, { onenter });
    app.connections.c1.status = "closed";
    await tick();
    expect(tabButton("web-1").textContent).toContain("(closed)");
  });
});

describe("TabBar — closing", () => {
  it("the close button closes the tab; closing the active tab activates the one to its right", async () => {
    render(TabBar, { onenter });
    await fireEvent.click(screen.getByRole("button", { name: "Close tab: bash" }));
    expect(tabTitles()).toEqual(["web-1", "SFTP: web-1"]);
    expect(app.activeId).toBe("t2");
  });

  it("closing the last tab activates the one to its left; no active tab remains when all are closed", async () => {
    app.activeId = "t3";
    render(TabBar, { onenter });
    await fireEvent.click(screen.getByRole("button", { name: "Close tab: SFTP: web-1" }));
    expect(app.activeId).toBe("t2");
    await fireEvent.click(screen.getByRole("button", { name: "Close tab: web-1" }));
    await fireEvent.click(screen.getByRole("button", { name: "Close tab: bash" }));
    expect(screen.queryAllByRole("group")).toHaveLength(0);
    expect(app.activeId).toBeNull();
  });

  it("closing an inactive tab keeps the active tab; terminal focus is requested back", async () => {
    app.activeId = "t3";
    render(TabBar, { onenter });
    const seq = app.focusSeq;
    await fireEvent.click(screen.getByRole("button", { name: "Close tab: bash" }));
    await flush();
    expect(app.activeId).toBe("t3");
    expect(app.focusSeq).toBe(seq + 1);
  });

  it("disconnects SSH when the last tab using the connection closes", async () => {
    render(TabBar, { onenter });
    await fireEvent.click(screen.getByRole("button", { name: "Close tab: web-1" }));
    await flush();
    expect(ipc.called("ssh_disconnect")).toBe(false); // the SFTP tab still uses it
    await fireEvent.click(screen.getByRole("button", { name: "Close tab: SFTP: web-1" }));
    await flush();
    expect(ipc.argsOf("ssh_disconnect")).toEqual([{ connId: "c1" }]);
    expect(app.connections).toEqual({});
  });

  it("middle click closes the tab; other buttons do not", async () => {
    render(TabBar, { onenter });
    await fireEvent(tabButton("web-1"), new MouseEvent("auxclick", { bubbles: true, button: 2 }));
    expect(tabTitles()).toHaveLength(3);
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 1 });
    tabButton("web-1").dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true); // do not start autoscroll
    await fireEvent(tabButton("web-1"), new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(tabTitles()).toEqual(["bash", "SFTP: web-1"]);
  });
});

describe("TabBar — drag to reorder", () => {
  it("dragging a tab onto another with the pointer reorders them", async () => {
    render(TabBar, { onenter });
    expect(tabGroup("bash").getAttribute("draggable")).toBeNull();
    await fireEvent.pointerDown(tabGroup("bash"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    await fireEvent.pointerMove(tabGroup("SFTP: web-1"), { clientX: 200, clientY: 10, pointerId: 1, buttons: 1 });
    await fireEvent.pointerUp(tabGroup("SFTP: web-1"), { clientX: 200, clientY: 10, pointerId: 1 });
    expect(app.order).toEqual(["t2", "t3", "t1"]);
    expect(tabTitles()).toEqual(["web-1", "SFTP: web-1", "bash"]);
  });

  it("dropping in the same place or releasing without dragging keeps the order", async () => {
    render(TabBar, { onenter });
    await fireEvent.pointerDown(tabGroup("web-1"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    await fireEvent.pointerMove(tabGroup("web-1"), { clientX: 20, clientY: 10, pointerId: 1, buttons: 1 });
    await fireEvent.pointerUp(tabGroup("web-1"), { clientX: 20, clientY: 10, pointerId: 1 });
    await fireEvent.pointerUp(tabGroup("bash"), { clientX: 20, clientY: 10, pointerId: 1 });
    expect(app.order).toEqual(["t1", "t2", "t3"]);
  });

  it("a drag cancelled with pointercancel does not affect the next drop", async () => {
    render(TabBar, { onenter });
    await fireEvent.pointerDown(tabGroup("bash"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    await fireEvent.pointerMove(tabGroup("SFTP: web-1"), { clientX: 200, clientY: 10, pointerId: 1, buttons: 1 });
    await fireEvent.pointerCancel(window, { pointerId: 1 });
    await fireEvent.pointerUp(tabGroup("SFTP: web-1"), { clientX: 200, clientY: 10, pointerId: 1 });
    expect(app.order).toEqual(["t1", "t2", "t3"]);
  });

  it("dragged far below the tab bar, a hint says a release moves the tab to a new window; back on the tabs it goes", async () => {
    render(TabBar, { onenter });
    await fireEvent.pointerDown(tabGroup("bash"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    await fireEvent.pointerMove(window, { clientX: 10, clientY: 60, pointerId: 1, buttons: 1 });
    expect(document.querySelector("[data-detach-hint]")).toBeNull();
    await fireEvent.pointerMove(window, { clientX: 10, clientY: 400, pointerId: 1, buttons: 1 });
    expect(document.querySelector("[data-detach-hint]")?.textContent?.trim()).toBe("Release to move to a new window");
    await fireEvent.pointerMove(tabGroup("web-1"), { clientX: 200, clientY: 10, pointerId: 1, buttons: 1 });
    expect(document.querySelector("[data-detach-hint]")).toBeNull();
    await fireEvent.pointerCancel(window, { pointerId: 1 });
  });

  it("the dragged tab moves, not its neighbor, when a tab to its left closes; it closing ends the drag, and so does Escape", async () => {
    render(TabBar, { onenter });
    const start = async (title: string) => {
      await fireEvent.pointerDown(tabGroup(title), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
      await fireEvent.pointerMove(tabGroup(title), { clientX: 20, clientY: 10, pointerId: 1, buttons: 1 });
    };
    const remove = async (id: string) => {
      app.tabs = app.tabs.filter((t) => t.id !== id);
      app.order = app.order.filter((x) => x !== id);
      await flush();
    };
    setTabs([...app.tabs, tab({ id: "t4", kind: "local", title: "zsh" })]);
    await flush();
    await start("web-1");
    await remove("t1");
    await fireEvent.pointerUp(tabGroup("zsh"), { clientX: 200, clientY: 10, pointerId: 1 });
    expect(app.order).toEqual(["t3", "t4", "t2"]);

    await start("web-1");
    await fireEvent.keyDown(document.body, { key: "Escape" });
    await fireEvent.pointerUp(tabGroup("SFTP: web-1"), { clientX: 10, clientY: 10, pointerId: 1 });
    expect(app.order).toEqual(["t3", "t4", "t2"]);

    await start("SFTP: web-1");
    await remove("t3");
    await fireEvent.pointerUp(tabGroup("web-1"), { clientX: 200, clientY: 10, pointerId: 1 });
    expect(app.order).toEqual(["t4", "t2"]);
  });

  it("the menu of a tab goes with the tab: its bulk actions would hit every other tab", async () => {
    render(TabBar, { onenter });
    await fireEvent.contextMenu(tabButton("web-1"));
    expect(screen.getByRole("menuitem", { name: "Close tabs to the right" })).toBeTruthy();
    app.tabs = app.tabs.filter((t) => t.id !== "t2");
    app.order = ["t1", "t3"];
    await flush();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(tabTitles()).toEqual(["bash", "SFTP: web-1"]);
  });

  it("movement below the drag threshold keeps the order", async () => {
    render(TabBar, { onenter });
    await fireEvent.pointerDown(tabGroup("bash"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    await fireEvent.pointerMove(tabGroup("SFTP: web-1"), { clientX: 12, clientY: 10, pointerId: 1, buttons: 1 });
    await fireEvent.pointerUp(tabGroup("SFTP: web-1"), { clientX: 12, clientY: 10, pointerId: 1 });
    expect(app.order).toEqual(["t1", "t2", "t3"]);
  });
});

describe("TabBar — toolbar buttons", () => {
  it("the sidebar button toggles its state and reports it with aria-pressed", async () => {
    render(TabBar, { onenter });
    const btn = screen.getByRole("button", { name: "Toggle sidebar" });
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(btn);
    expect(app.sidebarOpen).toBe(false);
    expect(btn.getAttribute("aria-pressed")).toBe("false");
  });

  it("the + button opens and activates a new local terminal tab", async () => {
    render(TabBar, { onenter });
    await fireEvent.click(screen.getByRole("button", { name: "New local terminal" }));
    expect(tabTitles()).toEqual(["bash", "web-1", "SFTP: web-1", "Local terminal"]);
    expect(tabButton("Local terminal").getAttribute("aria-current")).toBe("page");
  });

  it("turning on multi-exec joins only the active tab's panes and shows a badge; clicking again turns it off", async () => {
    render(TabBar, { onenter });
    const btn = screen.getByRole("button", { name: "Multi-exec" });
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(btn);
    expect(app.multiExec).toBe(true);
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    // The active tab t1 (bash) joins; the background t2 (web-1) does not
    expect(app.tabs[0].panes.every((p) => p.joined)).toBe(true);
    expect(app.tabs[1].panes.every((p) => !p.joined)).toBe(true);
    expect(tabGroup("bash").querySelector("[data-broadcast-badge]")).not.toBeNull();
    expect(tabGroup("web-1").querySelector("[data-broadcast-badge]")).toBeNull();
    await fireEvent.click(btn);
    expect(app.multiExec).toBe(false);
    expect(tabGroup("bash").querySelector("[data-broadcast-badge]")).toBeNull();
  });

  it("bell activity in a background tab shows a dot that hides when the tab is activated", async () => {
    app.tabs[1].bell = true;
    render(TabBar, { onenter });
    expect(tabGroup("web-1").querySelector("[data-bell-dot]")).not.toBeNull();
    await fireEvent.click(tabButton("web-1"));
    await tick();
    expect(tabGroup("web-1").querySelector("[data-bell-dot]")).toBeNull();
  });

  it("an agent dot replaces the bell and connection dots; idle agents and the steady bell keep theirs", async () => {
    app.tabs[1].bell = true;
    app.tabs[1].panes = [pane(), pane()];
    render(TabBar, { onenter });
    const web = () => tabGroup("web-1");
    const agentDot = () => web().querySelector("[data-agent-state]");
    // No agent: steady bell dot (pulse is only for waiting agents) and the SSH connection dot
    expect(web().querySelector("[data-bell-dot]")!.classList.contains("animate-pulse")).toBe(false);
    expect(web().querySelector('[title="connected"]')).not.toBeNull();
    expect(agentDot()).toBeNull();

    app.tabs[1].panes[0].agent = { app: "claude", state: "idle", since: 0, source: "osc7501" };
    await tick();
    expect(agentDot()).toBeNull();
    expect(web().querySelector("[data-bell-dot]")).not.toBeNull();
    expect(web().querySelector('[title="connected"]')).not.toBeNull();

    // The most urgent pane wins: waiting over working
    app.tabs[1].panes[0].agent = { app: "claude", state: "working", since: 0, source: "osc7501" };
    app.tabs[1].panes[1].agent = { app: "codex", state: "blocked", kind: "question", since: 0, source: "osc7501" };
    await tick();
    expect(agentDot()!.getAttribute("data-agent-state")).toBe("blocked");
    expect(agentDot()!.querySelector("svg")!.getAttribute("width")).toBe("8");
    expect(tabButton("web-1").textContent).toContain("Waiting · Has a question");
    expect(web().querySelector("[data-bell-dot]")).toBeNull();
    expect(web().querySelector('[title="connected"]')).toBeNull();
  });

  it("double-clicking empty space opens a new local terminal", async () => {
    const { container } = render(TabBar, { onenter });
    const spacer = container.querySelector("[data-tab-spacer]")!;
    await fireEvent.dblClick(spacer);
    expect(tabTitles()).toEqual(["bash", "web-1", "SFTP: web-1", "Local terminal"]);
  });

  it("the port forwarding button opens the forwarding tab, or switches to it if open", async () => {
    render(TabBar, { onenter });
    const btn = screen.getByRole("button", { name: "Port forwarding" });
    await fireEvent.click(btn);
    await fireEvent.click(tabButton("bash"));
    await fireEvent.click(btn);
    expect(tabTitles().filter((t) => t === "Port forwarding")).toHaveLength(1);
    expect(app.activeId).toBe(app.tabs.find((t) => t.kind === "forwards")?.id);
  });
});

describe("TabBar — tab menu", () => {
  const allLabels = () => screen.queryAllByRole("menuitem").map((b) => b.textContent?.replace(/\s+/g, " ").trim());
  // The color submenu closes every tab menu, the notify submenu every terminal tab menu
  const labels = () => allLabels().filter((l) => l !== "Color label" && l !== "Notify me");

  it("pins a background tab from the menu, keeps the drag boundary and unpins", async () => {
    render(TabBar, { onenter });
    await fireEvent.contextMenu(tabButton("web-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Pin tab" }));
    expect(tabTitles()).toEqual(["web-1", "bash", "SFTP: web-1"]);
    expect(app.activeId).toBe("t1");
    expect(tabButton("web-1").textContent).toContain("Pinned");
    await fireEvent.pointerDown(tabGroup("SFTP: web-1"), { button: 0, clientX: 250, pointerId: 1 });
    await fireEvent.pointerMove(tabGroup("web-1"), { clientX: 10, pointerId: 1, buttons: 1 });
    await fireEvent.pointerUp(tabGroup("web-1"), { clientX: 10, pointerId: 1 });
    expect(tabTitles()).toEqual(["web-1", "SFTP: web-1", "bash"]);
    await fireEvent.contextMenu(tabButton("web-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Unpin tab" }));
    expect(tabButton("web-1").textContent).not.toContain("Pinned");
  });

  it("reopens the last closed terminal with its name and color from the tab menu", async () => {
    Object.assign(app.tabs[0], { title: "Yerel iş", renamed: true, color: "blue" });
    render(TabBar, { onenter });
    await fireEvent.click(screen.getByRole("button", { name: "Close tab: Yerel iş" }));
    await flush();
    expect(tabTitles()).not.toContain("Yerel iş");
    await fireEvent.contextMenu(tabButton("web-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Reopen closed tab" }));
    await flush();
    const active = app.tabs.find((tab) => tab.id === app.activeId);
    expect(active).toMatchObject({ kind: "local", title: "Yerel iş", renamed: true, color: "blue" });
  });

  it("keeps a tab opened while the bulk close confirmation is pending", async () => {
    app.tabs[0].panes[0].agent = { app: "codex", state: "working", source: "osc7501", since: 1 };
    render(TabBar, { onenter });
    await fireEvent.contextMenu(tabButton("web-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Close all tabs" }));
    await flush();
    app.tabs.push(tab({ id: "new", kind: "local", title: "Yeni" }));
    app.order.push("new");
    answer(prompt.current!, true);
    await flush();
    expect(app.order).toEqual(["new"]);
  });

  it("context menu: close items depend on position and work", async () => {
    render(TabBar, { onenter });
    await fireEvent.contextMenu(tabButton("web-1"));
    expect(labels()).toEqual(["Close", "Close other tabs", "Close tabs to the right", "Close all tabs", "Reopen closed tab Ctrl+Shift+Y", "Rename tab", "Pin tab", "Duplicate", "Move to new window"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs to the right" }));
    await tick();
    expect(tabTitles()).toEqual(["bash", "web-1"]);
    await fireEvent.contextMenu(tabButton("web-1"));
    expect(labels()).toEqual(["Close", "Close other tabs", "Close all tabs", "Reopen closed tab Ctrl+Shift+Y", "Rename tab", "Pin tab", "Duplicate", "Move to new window"]);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Close other tabs" }));
    await tick();
    expect(tabTitles()).toEqual(["web-1"]);
  });

  it("context menu: bulk close leaves pinned tabs open", async () => {
    app.tabs[0].pinned = true;
    render(TabBar, { onenter });
    await fireEvent.contextMenu(tabButton("web-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Close other tabs" }));
    await tick();
    expect(tabTitles()).toEqual(["bash", "web-1"]);
    await fireEvent.contextMenu(tabButton("web-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Close all tabs" }));
    await tick();
    expect(tabTitles()).toEqual(["bash"]);
    // Nothing left that a bulk close would take
    app.tabs.push(tab({ id: "t4", kind: "local", title: "zsh", pinned: true }));
    app.order.push("t4");
    await tick();
    await fireEvent.contextMenu(tabButton("bash"));
    expect(labels()).not.toContain("Close other tabs");
    expect(labels()).not.toContain("Close tabs to the right");
    expect(labels()).not.toContain("Close all tabs");
  });

  it("Move to new window: offered for terminal tabs only; a tab sharing its connection stays and says why", async () => {
    render(TabBar, { onenter });
    await fireEvent.contextMenu(tabButton("SFTP: web-1"));
    expect(labels()).not.toContain("Move to new window");
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    // web-1 shares c1 with the SFTP tab
    await fireEvent.contextMenu(tabButton("web-1"));
    expect(labels()).not.toContain("Move to main window");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Move to new window" }));
    await flush();
    expect(ipc.called("tab_window_open")).toBe(false);
    expect(tabTitles()).toContain("web-1");

    await fireEvent.contextMenu(tabButton("bash"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Move to new window" }));
    await flush();
    expect(ipc.argsOf("tab_window_open")).toEqual([{ protected: false }]);
  });

  it("dropping a dragged tab far below the tab bar moves it to a new window; dropping on the strip only reorders", async () => {
    render(TabBar, { onenter });
    await fireEvent.pointerDown(tabGroup("bash"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    await fireEvent.pointerMove(document.body, { clientX: 10, clientY: 400, pointerId: 1, buttons: 1 });
    await fireEvent.pointerUp(document.body, { clientX: 10, clientY: 400, pointerId: 1 });
    await flush();
    expect(ipc.argsOf("tab_window_open")).toHaveLength(1);
    expect(tabTitles()).toEqual(["bash", "web-1", "SFTP: web-1"]);

    // An SFTP tab cannot move: the drop does nothing
    await fireEvent.pointerDown(tabGroup("SFTP: web-1"), { button: 0, clientX: 10, clientY: 10, pointerId: 2 });
    await fireEvent.pointerMove(document.body, { clientX: 10, clientY: 400, pointerId: 2, buttons: 1 });
    await fireEvent.pointerUp(document.body, { clientX: 10, clientY: 400, pointerId: 2 });
    await flush();
    expect(ipc.argsOf("tab_window_open")).toHaveLength(1);
  });

  it("renaming a tab and closing all tabs work; a connected SSH tab offers a forced Reconnect", async () => {
    app.tabs[1].req = { host: "h", port: 22, username: "u" } as unknown as Tab["req"];
    render(TabBar, { onenter });

    // A connected SSH tab only offers the forced reconnect
    await fireEvent.contextMenu(tabButton("web-1"));
    expect(labels()).toContain("Reconnect (force)");
    expect(labels()).not.toContain("Reconnect");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Rename tab" }));
    await tick();
    const input = screen.getByRole("textbox", { name: "Rename tab" }) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "prod-api" } });
    await fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(tabTitles()).toContain("prod-api");

    // An empty name gives the automatic name back
    await fireEvent.contextMenu(tabButton("prod-api"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Rename tab" }));
    await tick();
    const again = screen.getByRole("textbox", { name: "Rename tab" }) as HTMLInputElement;
    await fireEvent.input(again, { target: { value: "  " } });
    await fireEvent.keyDown(again, { key: "Enter" });
    await tick();
    expect(tabTitles()).toContain("web-1");

    await fireEvent.contextMenu(tabButton("web-1"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Close all tabs" }));
    await tick();
    expect(screen.queryAllByRole("group")).toHaveLength(0);
  });

  it("Reconnect (force) asks first; the running shell keeps its connection if declined", async () => {
    app.tabs[1].req = { host: "h", port: 22, username: "u" } as unknown as Tab["req"];
    settings.confirmCloseTab = true;
    try {
      render(TabBar, { onenter });
      await fireEvent.contextMenu(tabButton("web-1"));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Reconnect (force)" }));
      await flush();
      expect(prompt.current?.type).toBe("confirm");
      answer(prompt.current!, false);
      await flush();
      expect(ipc.called("ssh_connect")).toBe(false);
      expect(app.tabs[1].connId).toBe("c1");
    } finally {
      settings.confirmCloseTab = false;
    }
  });

  it("Shift+F10 opens the menu; closing with Esc returns focus to the tab", async () => {
    render(TabBar, { onenter });
    const b = tabButton("bash");
    b.focus();
    await fireEvent.keyDown(b, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu")).toBeTruthy();
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(b);
  });

  it("duplicates a local tab; a disconnected SSH tab offers Reconnect", async () => {
    ipc = mockApi({ local_open: () => "x", ssh_connect: () => ({ status: "connected", connId: "c9" }) });
    app.tabs[1].req = { host: "h", port: 22, username: "u" } as unknown as Tab["req"];
    app.connections = {};
    render(TabBar, { onenter });
    await fireEvent.contextMenu(tabButton("bash"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
    await tick();
    expect(tabTitles()).toEqual(["bash", "web-1", "SFTP: web-1", "bash"]);
    await fireEvent.contextMenu(tabButton("web-1"));
    expect(labels()).toContain("Reconnect");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Reconnect" }));
    await flush();
    expect(ipc.called("ssh_connect")).toBe(true);
  });
});

describe("TabBar — colors, restart and indicators", () => {
  const labels = () => screen.queryAllByRole("menuitem").map((b) => b.textContent?.replace(/\s+/g, " ").trim());

  it("the tab menu sets a color for this tab only and goes back to the profile's", async () => {
    render(TabBar, { onenter });
    await fireEvent.contextMenu(tabButton("bash"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Color label" }));
    const radios = () => screen.getAllByRole("menuitemradio");
    expect(radios().map((r) => r.textContent?.trim())).toEqual(["Profile default", "Red (production)", "Amber (staging)", "Green (development)", "Blue", "Purple"]);
    expect(screen.getByRole("menuitemradio", { name: "Profile default" }).getAttribute("aria-checked")).toBe("true");
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "Green (development)" }));
    await tick();
    expect(app.tabs[0].color).toBe("green");
    expect(tabGroup("bash").querySelector("[data-tab-color]")?.getAttribute("data-tab-color")).toBe("green");
    expect(screen.queryByRole("menu")).toBeNull();
    await fireEvent.contextMenu(tabButton("bash"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Color label" }));
    expect(radios().filter((r) => r.getAttribute("aria-checked") === "true").map((r) => r.textContent?.trim())).toEqual(["Green (development)"]);
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "Profile default" }));
    await tick();
    expect(app.tabs[0].color).toBeNull();
    expect(tabGroup("bash").querySelector("[data-tab-color]")).toBeNull();
  });

  it("the notify submenu arms on/off watches for terminal tabs only", async () => {
    const { toggleWatch, watching } = await import("../lib/notify");
    render(TabBar, { onenter });
    await fireEvent.contextMenu(tabButton("SFTP: web-1"));
    expect(labels()).not.toContain("Notify me");
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    await fireEvent.contextMenu(tabButton("bash"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Notify me" }));
    const boxes = () => screen.getAllByRole("menuitemcheckbox");
    expect(boxes().map((b) => [b.textContent?.trim(), b.getAttribute("aria-checked")])).toEqual([
      ["On new output", "false"],
      ["When output stops (30 s)", "false"],
      ["When the command finishes", "false"],
    ]);
    await fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "When output stops (30 s)" }));
    await tick();
    expect(watching(app.tabs[0].id, "silence")).toBe(true);
    await fireEvent.contextMenu(tabButton("bash"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Notify me" }));
    expect(screen.getByRole("menuitemcheckbox", { name: "When output stops (30 s)" }).getAttribute("aria-checked")).toBe("true");
    toggleWatch(app.tabs[0].id, "silence");
  });

  it("Enter and Down on a tab go into it; the tab list and the active tab's menu open by their keys", async () => {
    render(TabBar, { onenter });
    onenter.mockClear();
    await fireEvent.keyDown(tabButton("web-1"), { key: "ArrowDown" });
    expect(app.activeId).toBe("t2");
    await fireEvent.keyDown(tabButton("bash"), { key: "Enter" });
    expect(app.activeId).toBe("t1");
    expect(onenter).toHaveBeenCalledTimes(2);
    await fireEvent.keyDown(tabButton("bash"), { key: "End", ctrlKey: true, altKey: true });
    expect(app.activeId).toBe("t1");
    runAction("allTabs");
    await tick();
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "web-1" }));
    expect(app.activeId).toBe("t2");
    expect(onenter).toHaveBeenCalledTimes(3);
    runAction("tabMenu");
    await tick();
    // The keys act on the active tab, so only its menu shows them
    expect(labels()).toContain("Close Ctrl+Shift+W");
  });

  it("a local tab with an ended pane offers Restart; a live one does not", async () => {
    render(TabBar, { onenter });
    await fireEvent.contextMenu(tabButton("bash"));
    expect(labels()).not.toContain("Restart Ctrl+Shift+K S C");
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    app.tabs[0].panes[0].exited = true;
    await tick();
    await fireEvent.contextMenu(tabButton("bash"));
    expect(labels()).toContain("Restart Ctrl+Shift+K S C");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Restart" }));
    expect(app.tabs[0].panes[0]).toMatchObject({ exited: false, key: 1 });
  });

  it("the broadcast badge is an icon, unlike the status dot; the close tooltip names the close-tab shortcut", async () => {
    render(TabBar, { onenter });
    await fireEvent.click(screen.getByRole("button", { name: /Multi-exec/ }));
    const badge = tabGroup("bash").querySelector("[data-broadcast-badge]");
    expect(badge?.querySelector("svg")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Close tab: bash" }).title).toBe("Close (Ctrl+Shift+W)");
    settings.shortcuts = { closeTab: "Ctrl+Alt+W" };
    await tick();
    expect(screen.getByRole("button", { name: "Close tab: bash" }).title).toBe("Close (Ctrl+Alt+W)");
    settings.shortcuts = {};
  });
});

describe("TabBar — overflow and rename request", () => {
  it("Home and End activate the first and last tab and move focus", async () => {
    render(TabBar, { onenter });
    await fireEvent.keyDown(tabButton("web-1"), { key: "End" });
    expect(app.activeId).toBe("t3");
    expect(document.activeElement).toBe(tabButton("SFTP: web-1"));
    await fireEvent.keyDown(tabButton("SFTP: web-1"), { key: "Home" });
    expect(app.activeId).toBe("t1");
    expect(document.activeElement).toBe(tabButton("bash"));
  });

  it("shows the All tabs list when tabs overflow; the chosen tab is activated", async () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          observers.push(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      render(TabBar, { onenter });
      await flush();
      expect(screen.queryByRole("button", { name: "All tabs" })).toBeNull();
      const strip = tabGroup("bash").parentElement!;
      Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 900 });
      Object.defineProperty(strip, "clientWidth", { configurable: true, value: 300 });
      scrollIntoView.mockClear();
      observers.forEach((cb) => cb());
      await flush();
      expect(scrollIntoView.mock.contexts[0]).toBe(tabGroup("bash"));
      const list = screen.getByRole("button", { name: "All tabs" });
      await fireEvent.click(list);
      // A second click closes it: the press comes first and must not be undone by its click
      await fireEvent.pointerDown(list);
      await fireEvent.click(list);
      expect(screen.queryByRole("menu")).toBeNull();
      await fireEvent.pointerDown(list);
      await fireEvent.click(list);
      const items = screen.getAllByRole("menuitemradio");
      expect(items.map((m) => m.textContent?.trim())).toEqual(["bash", "web-1", "SFTP: web-1"]);
      // The active tab is the checked radio item, not just an icon
      expect(items.map((m) => m.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
      await fireEvent.click(screen.getByRole("menuitemradio", { name: "SFTP: web-1" }));
      expect(app.activeId).toBe("t3");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("app.renameId (command palette) opens the tab's name field", async () => {
    render(TabBar, { onenter });
    app.renameId = "t2";
    await flush();
    const input = screen.getByRole("textbox", { name: "Rename tab" }) as HTMLInputElement;
    expect(input.value).toBe("web-1");
    expect(app.renameId).toBeNull();
  });

  it("a rename ended by a click elsewhere leaves the focus there; Enter returns it to the tab", async () => {
    render(TabBar, { onenter });
    const field = async () => {
      app.renameId = "t2";
      await flush();
      return screen.getByRole("textbox", { name: "Rename tab" });
    };
    const elsewhere = document.body.appendChild(document.createElement("input"));
    await field();
    elsewhere.focus();
    await flush();
    expect(screen.queryByRole("textbox", { name: "Rename tab" })).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
    await fireEvent.keyDown(await field(), { key: "Enter" });
    await flush();
    expect(tabGroup("web-1").contains(document.activeElement)).toBe(true);
    elsewhere.remove();
  });

  it("a rename started by a key or the palette ends in the active tab's content, also when canceled", async () => {
    app.activeId = "t2";
    render(TabBar, { onenter });
    for (const key of ["Enter", "Escape"]) {
      onenter.mockClear();
      app.renameId = "t2";
      await flush();
      await fireEvent.keyDown(screen.getByRole("textbox", { name: "Rename tab" }), { key });
      await flush();
      expect(onenter).toHaveBeenCalledTimes(1);
    }
  });

  it("local tab in a project displays project name and project color accent, while respecting manual rename", async () => {
    const { setProjectColor, resetProjectColors, resetHeads } = await import("../lib/projects.svelte");
    localStorage.clear();
    resetHeads();
    resetProjectColors();
    app.tabs[0].panes[0].localCwd = "/home/user/xaxa-terminal";
    setProjectColor("\n/home/user/xaxa-terminal", "blue");
    render(TabBar, { onenter });
    await flush();
    const group = tabGroup("xaxa-terminal");
    expect(group.querySelector("[data-tab-color='blue']")).not.toBeNull();
    // Manual rename takes precedence over project name
    app.tabs[0].title = "Custom Name";
    app.tabs[0].renamed = true;
    await flush();
    expect(tabGroup("Custom Name")).not.toBeNull();
    setProjectColor("\n/home/user/xaxa-terminal", null);
  });
});

describe("TabBar — accessibility", () => {
  it("all controls have accessible names (with and without tabs)", () => {
    const { container, unmount } = render(TabBar, { onenter });
    expectAccessibleNames(container);
    unmount();
    setTabs([]);
    expectAccessibleNames(render(TabBar, { onenter }).container);
  });
});
