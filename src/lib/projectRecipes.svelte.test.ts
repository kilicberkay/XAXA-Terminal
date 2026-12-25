import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockApi } from "../components/test-utils";
import { stubMatchMedia } from "./test-utils";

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

import { app, notifyPaneReady, setPaneTerm, type Pane, type Tab } from "./app.svelte";
import { resetHeads, type Project } from "./projects.svelte";
import {
  applyRecipe,
  deleteRecipe,
  detectPaneCommand,
  draftRecipeFromProject,
  getRecipe,
  hasRecipeCommands,
  PROJECT_RECIPES_KEY,
  recipeCommands,
  resetProjectRecipes,
  saveRecipe,
} from "./projectRecipes.svelte";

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

beforeEach(() => {
  stubMatchMedia();
  localStorage.clear();
  resetHeads();
  resetProjectRecipes();
  mockApi({});
  Object.assign(app, { tabs: [], order: [], activeId: null, shells: [] });
});

afterEach(() => clearMocks());

describe("projectRecipes", () => {
  it("detects startup commands from agent state", () => {
    expect(detectPaneCommand(makePane({ agent: { app: "claude-code", state: "working", since: 1, source: "osc7501" } }))).toBe("claude");
    expect(detectPaneCommand(makePane({ agent: { app: "codex", state: "idle", since: 1, source: "osc7501" } }))).toBe("codex");
    expect(detectPaneCommand(makePane({ agent: { app: "opencode", state: "working", since: 1, source: "process" } }))).toBe("opencode");
    expect(detectPaneCommand(makePane({ agent: { app: "oh-my-pi", state: "working", since: 1, source: "osc7501" } }))).toBe("omp");
    expect(detectPaneCommand(makePane({ agent: { app: "omp", state: "working", since: 1, source: "process" } }))).toBe("omp");
    expect(detectPaneCommand(makePane({ agent: { app: "pi", state: "working", since: 1, source: "process" } }))).toBe("pi");
    expect(detectPaneCommand(makePane({ agent: { app: "pi-coding-agent", state: "working", since: 1, source: "process" } }))).toBe("pi");
    expect(detectPaneCommand(makePane({ agent: { app: "command-code", state: "working", since: 1, source: "process" } }))).toBe("cmd");
    expect(detectPaneCommand(makePane({ agent: { app: "commandcode", state: "working", since: 1, source: "process" } }))).toBe("cmd");
    expect(detectPaneCommand(makePane())).toBe("");
  });

  it("drafts, saves, reloads, and deletes recipes per project", () => {
    const p1 = makePane({ localCwd: "/w/api", agent: { app: "claude-code", state: "working", since: 1, source: "osc7501" } });
    const p2 = makePane({ localCwd: "/w/api", name: "Server" });
    const tab: Tab = {
      id: "t-1",
      kind: "local",
      title: "api",
      shell: null,
      req: null,
      connId: null,
      connecting: false,
      panes: [p1, p2],
      layout: { cols: 2, rows: 1 },
      focusedPane: p1.id,
      sidePanel: false,
      follow: false,
      offerSave: false,
      reconnect: null,
    };
    const project: Project = {
      key: "\n/w/api",
      name: "api",
      cwd: "/w/api",
      shell: null,
      rows: [
        { tab, pane: p1 },
        { tab, pane: p2 },
      ],
    };

    const draft = draftRecipeFromProject(project);
    expect(draft.layout).toEqual({ cols: 2, rows: 1 });
    expect(draft.panes).toHaveLength(2);
    expect(draft.panes[0].command).toBe("claude");
    expect(draft.panes[1].label).toBe("Server");

    draft.panes[1].command = "npm run dev";
    saveRecipe(draft);

    resetProjectRecipes();
    const loaded = getRecipe("/w/api");
    expect(loaded).toBeDefined();
    expect(loaded!.layout).toEqual({ cols: 2, rows: 1 });
    expect(hasRecipeCommands(loaded!)).toBe(true);
    expect(recipeCommands(loaded!)).toEqual([
      { paneIndex: 0, label: undefined, command: "claude" },
      { paneIndex: 1, label: "Server", command: "npm run dev" },
    ]);
    expect(localStorage.getItem(PROJECT_RECIPES_KEY)).toContain("npm run dev");

    expect(deleteRecipe("/w/api")).toBe(true);
    expect(getRecipe("/w/api")).toBeUndefined();
  });

  it("applyRecipe only queues commands when runCommands is true", () => {
    const writes: unknown[] = [];
    mockApi({ term_write: (a) => void writes.push(a) });

    const recipe = saveRecipe({
      projectKey: "\n/w/web",
      path: "/w/web",
      name: "web",
      layout: { cols: 2, rows: 1 },
      panes: [{ command: "claude" }, { command: "npm run dev" }],
      savedAt: Date.now(),
    });

    // Layout only (runCommands = false): must NOT write commands
    applyRecipe(recipe, false);
    expect(app.tabs).toHaveLength(1);
    expect(app.tabs[0].layout).toEqual({ cols: 2, rows: 1 });
    expect(app.tabs[0].panes).toHaveLength(2);
    setPaneTerm(app.tabs[0].panes[0], "term-1");
    setPaneTerm(app.tabs[0].panes[1], "term-2");
    expect(writes).toEqual([]);

    // Confirmed (runCommands = true): queues exact commands
    applyRecipe(recipe, true);
    expect(app.tabs).toHaveLength(2);
    setPaneTerm(app.tabs[1].panes[0], "term-3");
    setPaneTerm(app.tabs[1].panes[1], "term-4");
    notifyPaneReady(app.tabs[1].panes[0], "prompt");
    notifyPaneReady(app.tabs[1].panes[1], "prompt");
    expect(writes).toEqual([
      { termId: "term-3", data: "claude\r" },
      { termId: "term-4", data: "npm run dev\r" },
    ]);
  });
});

describe("another window", () => {
  it("its recipes are picked up, so a save from here keeps them", () => {
    const recipe = (path: string) => ({ projectKey: `\n${path}`, path, name: path, layout: { cols: 1, rows: 1 }, panes: [{}], savedAt: 1 });
    saveRecipe(recipe("/w/a"));
    const value = JSON.stringify({ ...JSON.parse(localStorage.getItem(PROJECT_RECIPES_KEY)!), "\n/w/b": recipe("/w/b") });
    localStorage.setItem(PROJECT_RECIPES_KEY, value);
    dispatchEvent(new StorageEvent("storage", { key: PROJECT_RECIPES_KEY, newValue: value }));
    expect(getRecipe("/w/b")).toBeDefined();
    saveRecipe(recipe("/w/c"));
    expect(Object.keys(JSON.parse(localStorage.getItem(PROJECT_RECIPES_KEY)!))).toEqual(["\n/w/a", "\n/w/b", "\n/w/c"]);
  });
});
