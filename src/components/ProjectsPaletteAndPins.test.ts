import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { clearMocks, mockApi } from "./test-utils";

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
  ask: vi.fn(),
  save: vi.fn(),
}));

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

import { app, notifyPaneReady, setPaneTerm, type Pane, type Tab } from "../lib/app.svelte";
import { resetHeads } from "../lib/projects.svelte";
import { pinProject, pinnedProjects, recentProjects, trackRecentProjects, recordRecentProject, resetProjectPins } from "../lib/projectPins.svelte";
import { resetProjectRecipes, saveRecipe } from "../lib/projectRecipes.svelte";
import CommandPalette from "./CommandPalette.svelte";
import GitDialogs from "./GitDialogs.svelte";
import ProjectRecipeDialogs, { closeRecipeDialogs } from "./ProjectRecipeDialogs.svelte";
import ProjectsView from "./ProjectsView.svelte";

let seq = 0;
const makePane = (o: Partial<Pane> = {}): Pane => ({
  id: `p-${++seq}`,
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

const makeTab = (title: string, panes: Pane[]): Tab => ({
  id: `tab-${++seq}`,
  kind: "local",
  title,
  shell: null,
  req: null,
  connId: null,
  connecting: false,
  panes,
  layout: { cols: 1, rows: 1 },
  focusedPane: panes[0].id,
  sidePanel: false,
  follow: false,
  offerSave: false,
  reconnect: null,
});

beforeEach(() => {
  localStorage.clear();
  resetHeads();
  resetProjectPins();
  resetProjectRecipes();
  closeRecipeDialogs();
  vi.mocked(openDialog).mockReset();
  mockApi({
    git_head: (args) => {
      const p = (args as { path?: string }).path;
      if (p === "/work/repo") return { root: "/work/repo", branch: "main", sha: null, ahead: 0, behind: 0 };
      return null;
    },
    git_change_summary: () => ({ files: 2, untracked: 1, worktree: false }),
    git_diff: () => ({ files: [], truncated: false }),
    git_worktrees: () => [],
    local_folder_target: (args) => ({ distro: null, path: args.path }),
  });
  Object.assign(app, {
    tabs: [],
    order: [],
    activeId: null,
    profiles: [],
    snippets: [],
    shells: [],
    multiExec: false,
    paletteOpen: false,
  });
});

afterEach(() => {
  closeRecipeDialogs();
  clearMocks();
});

describe("B2: Command Palette project: category", () => {
  it("lists project actions for open git repos and pinned projects, and supports project: prefix filter", async () => {
    const t = makeTab("repo", [makePane({ localCwd: "/work/repo" })]);
    app.tabs = [t];
    app.order = [t.id];
    app.activeId = t.id;
    pinProject({ path: "/work/pinned-app", name: "pinned-app" });
    saveRecipe({
      projectKey: "\n/work/pinned-app",
      path: "/work/pinned-app",
      name: "Pinned Setup",
      layout: { cols: 2, rows: 1 },
      panes: [{}, {}],
      savedAt: Date.now(),
    });

    render(CommandPalette, { props: { open: true } });
    render(GitDialogs);
    render(ProjectRecipeDialogs);

    // Wait for async git_head lookup so git actions appear
    await waitFor(() => {
      expect(screen.getByText("repo: View git changes")).toBeTruthy();
    });

    const input = screen.getByRole("combobox");
    await fireEvent.input(input, { target: { value: "project:" } });

    const options = screen.getAllByRole("option").map((el) => el.textContent ?? "");
    expect(options.some((x) => x.includes("repo: Show project"))).toBe(true);
    expect(options.some((x) => x.includes("repo: New terminal"))).toBe(true);
    expect(options.some((x) => x.includes("repo: Start Claude Code"))).toBe(true);
    expect(options.some((x) => x.includes("repo: Start Codex"))).toBe(true);
    expect(options.some((x) => x.includes("repo: View git changes"))).toBe(true);
    expect(options.some((x) => x.includes("repo: New worktree"))).toBe(true);
    expect(options.some((x) => x.includes("pinned-app: Show project"))).toBe(true);
    expect(options.some((x) => x.includes("pinned-app: Restore recipe"))).toBe(true);
    // Non-project items are excluded when filtering with `project:`
    expect(options.some((x) => x.includes("Toggle Multi-exec"))).toBe(false);
  });

  it("lists recent projects once (not when pinned or open) and Open folder as project…", async () => {
    const t = makeTab("repo", [makePane({ localCwd: "/work/repo" })]);
    app.tabs = [t];
    app.order = [t.id];
    app.activeId = t.id;
    pinProject({ path: "/work/pinned-app", name: "pinned-app" });
    recordRecentProject({ path: "/work/pinned-app", name: "pinned-app" });
    recordRecentProject({ path: "/work/repo", name: "repo" });
    recordRecentProject({ path: "/work/old-app", name: "old-app" });
    vi.mocked(openDialog).mockResolvedValueOnce("/work/picked");

    render(CommandPalette, { props: { open: true } });
    const input = screen.getByRole("combobox");
    await fireEvent.input(input, { target: { value: "Show project" } });
    const options = screen.getAllByRole("option").map((el) => el.textContent ?? "");
    expect(options.filter((x) => x.includes(": Show project")).map((x) => x.split(":")[0].trim()).sort()).toEqual(["old-app", "pinned-app", "repo"]);

    await fireEvent.input(input, { target: { value: "Open folder as project" } });
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(openDialog).toHaveBeenCalledWith({ directory: true, multiple: false, title: "Open folder…" });
    await waitFor(() => expect(app.tabs).toHaveLength(2));
    expect(app.tabs[1].panes[0].localCwd).toBe("/work/picked");
  });

  it("a closed project saved on a drive that is a WSL share opens in its distro", async () => {
    mockApi({ local_folder_target: () => ({ distro: "Ubuntu", path: "/srv/app" }) });
    app.shells = [{ id: "wsl:Ubuntu", name: "Ubuntu", path: "wsl.exe", args: [] }];
    pinProject({ path: "L:\\srv\\app", name: "app", shell: "powershell" });
    render(CommandPalette, { props: { open: true } });
    const input = screen.getByRole("combobox");
    await fireEvent.input(input, { target: { value: "app: New terminal" } });
    await fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(app.tabs.map((x) => [x.shell, x.panes[0].localCwd])).toEqual([["wsl:Ubuntu", "/srv/app"]]));
  });

  it("runs Start Codex in project from Command Palette", async () => {
    const writes: unknown[] = [];
    mockApi({ term_write: (a) => void writes.push(a) });
    const t = makeTab("api", [makePane({ localCwd: "/work/api" })]);
    app.tabs = [t];
    app.order = [t.id];
    app.activeId = t.id;

    render(CommandPalette, { props: { open: true } });
    const input = screen.getByRole("combobox");
    await fireEvent.input(input, { target: { value: "project: Start Codex" } });
    await fireEvent.keyDown(input, { key: "Enter" });

    expect(app.tabs[0].panes).toHaveLength(2);
    setPaneTerm(app.tabs[0].panes[1], "term-codex");
    notifyPaneReady(app.tabs[0].panes[1], "prompt");
    expect(writes).toEqual([{ termId: "term-codex", data: "codex\r" }]);
  });
});

describe("B3: ProjectsView empty state, dimmed inactive pinned/recent rows, and Open folder", () => {
  it("shows empty state with Open folder button and pinned/recent projects when no projects are open", async () => {
    pinProject({ path: "/work/pin1", name: "pin1" });
    recordRecentProject({ path: "/work/rec1", name: "rec1" });
    vi.mocked(openDialog).mockResolvedValueOnce("/work/chosen");

    render(ProjectsView);
    expect(screen.getByText("No projects open")).toBeTruthy();
    expect(screen.getByText("pin1")).toBeTruthy();
    expect(screen.getByText("rec1")).toBeTruthy();

    // Clicking Open folder… invokes folder picker and opens a terminal there (the filter row has it too)
    expect(screen.getAllByRole("button", { name: "Open folder…" })).toHaveLength(2);
    await fireEvent.click(document.querySelector<HTMLElement>("[data-open-folder]")!);
    await waitFor(() => {
      expect(app.tabs).toHaveLength(1);
    });
    expect(app.tabs[0].panes[0].localCwd).toBe("/work/chosen");
  });

  it("keeps Open folder… in the filter row with an open project and an Other group", async () => {
    const open = makeTab("repo", [makePane({ localCwd: "/work/repo" }), makePane()]);
    const other = makeTab("bash", [makePane()]);
    app.tabs = [open, other];
    app.order = [open.id, other.id];
    app.activeId = open.id;
    vi.mocked(openDialog).mockResolvedValueOnce("/work/next");
    const { container } = render(ProjectsView);
    expect(container.querySelector("[data-projects-empty]")).toBeNull();
    const button = screen.getByRole("button", { name: "Open folder…" });
    expect(button.hasAttribute("data-open-folder-icon")).toBe(true);
    await fireEvent.click(button);
    await waitFor(() => expect(app.tabs).toHaveLength(3));
    expect(app.tabs[2].panes[0].localCwd).toBe("/work/next");
  });

  it("keeps closed pinned project visible as dimmed row with 1-click reopen and quick recipe restore", async () => {
    const t = makeTab("active", [makePane({ localCwd: "/work/active" })]);
    app.tabs = [t];
    app.order = [t.id];
    app.activeId = t.id;
    pinProject({ path: "/work/dormant", name: "dormant" });
    saveRecipe({
      projectKey: "\n/work/dormant",
      path: "/work/dormant",
      name: "Dormant Layout",
      layout: { cols: 2, rows: 1 },
      panes: [{}, {}],
      savedAt: Date.now(),
    });

    const { container } = render(ProjectsView);
    const dormantBtn = screen.getByRole("button", { name: /^dormant\b/ });
    expect(dormantBtn).toBeTruthy();
    expect(dormantBtn.dataset.inactiveProject).toBe("\n/work/dormant");
    // Closed: the name is muted, the row itself is not dimmed (contrast)
    expect(within(dormantBtn).getByText("dormant").classList.contains("text-muted")).toBe(true);
    expect(dormantBtn.closest("[class*=opacity]")).toBeNull();

    // Quick restore recipe button on dimmed pinned row opens the 2-pane layout
    const restoreBtn = container.querySelector<HTMLElement>("[data-restore-recipe]")!;
    await fireEvent.click(restoreBtn);
    expect(app.tabs).toHaveLength(2);
    expect(app.tabs[1].layout).toEqual({ cols: 2, rows: 1 });
    expect(app.tabs[1].panes).toHaveLength(2);
  });

  it("allows pinning, unpinning, and reordering pinned projects from the project context menu", async () => {
    const t1 = makeTab("a", [makePane({ localCwd: "/w/a" })]);
    const t2 = makeTab("b", [makePane({ localCwd: "/w/b" })]);
    app.tabs = [t1, t2];
    app.order = [t1.id, t2.id];
    app.activeId = t1.id;

    render(ProjectsView);
    const headerA = screen.getByRole("button", { name: /^a\b/ });
    const headerB = screen.getByRole("button", { name: /^b\b/ });

    await fireEvent.contextMenu(headerA);
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Pin project" }));
    await fireEvent.contextMenu(headerB);
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Pin project" }));
    expect(pinnedProjects().map((p) => p.name)).toEqual(["a", "b"]);

    // Move b up so it becomes Alt+1
    await fireEvent.contextMenu(headerB);
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Move pin up" }));
    expect(pinnedProjects().map((p) => p.name)).toEqual(["b", "a"]);
  });
});

describe("recent projects recorded by the Projects view", () => {
  it("a project closed and reopened in the same session moves to the top again", async () => {
    const open = (): void => {
      const t = makeTab("a", [makePane({ localCwd: "/work/a", termId: `term-${++seq}` })]);
      Object.assign(app, { tabs: [t], order: [t.id], activeId: t.id });
    };
    app.vault = "unlocked";
    const stop = trackRecentProjects();
    render(ProjectsView);
    open();
    await waitFor(() => expect(recentProjects()[0]?.path).toBe("/work/a"));
    recordRecentProject({ path: "/work/b" });
    Object.assign(app, { tabs: [], order: [], activeId: null });
    await waitFor(() => expect(screen.getByText("No projects open")).toBeTruthy());
    open();
    await waitFor(() => expect(recentProjects().map((r) => r.path)).toEqual(["/work/a", "/work/b"]));
    stop();
  });
});
