import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { resetHeads, type Project } from "../lib/projects.svelte";
import { getRecipe, resetProjectRecipes, saveRecipe } from "../lib/projectRecipes.svelte";
import { toasts } from "../lib/toast.svelte";
import ProjectRecipeDialogs, { closeRecipeDialogs, openSaveRecipeDialog, recipeMenu, requestRestoreRecipe } from "./ProjectRecipeDialogs.svelte";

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
  localStorage.clear();
  resetHeads();
  resetProjectRecipes();
  closeRecipeDialogs();
  mockApi({});
  Object.assign(app, { tabs: [], order: [], activeId: null, shells: [] });
});

afterEach(() => {
  closeRecipeDialogs();
  clearMocks();
});

describe("ProjectRecipeDialogs", () => {
  it("saves a recipe with editable name and per-pane commands", async () => {
    render(ProjectRecipeDialogs);
    const p1 = makePane({ localCwd: "/w/app", agent: { app: "claude-code", state: "working", since: 1, source: "osc7501" } });
    const p2 = makePane({ localCwd: "/w/app" });
    const tab: Tab = {
      id: "t-save",
      kind: "local",
      title: "app",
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
    const g: Project = {
      key: "\n/w/app",
      name: "app",
      cwd: "/w/app",
      shell: null,
      rows: [
        { tab, pane: p1 },
        { tab, pane: p2 },
      ],
    };

    openSaveRecipeDialog(g);
    const nameInput = await screen.findByLabelText("Recipe name");
    const pane1Input = screen.getByLabelText("Pane 1") as HTMLInputElement;
    const pane2Input = screen.getByLabelText("Pane 2") as HTMLInputElement;
    expect(pane1Input.value).toBe("claude");
    expect(pane2Input.value).toBe("");

    await fireEvent.input(nameInput, { target: { value: "App Dev" } });
    await fireEvent.input(pane2Input, { target: { value: "npm run dev" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));

    const saved = getRecipe("/w/app");
    expect(saved?.name).toBe("App Dev");
    expect(saved?.layout).toEqual({ cols: 2, rows: 1 });
    expect(saved?.panes.map((p) => p.command)).toEqual(["claude", "npm run dev"]);
  });

  it("deleting or replacing a recipe can be undone", async () => {
    render(ProjectRecipeDialogs);
    const g: Project = { key: "\n/w/undo", name: "undo", cwd: "/w/undo", shell: null, rows: [] };
    saveRecipe({ projectKey: "", path: "/w/undo", name: "first", layout: { cols: 1, rows: 1 }, panes: [{ command: "npm test" }], savedAt: 1 });
    recipeMenu(g).find((i) => i.label === "Delete recipe")!.run!();
    expect(getRecipe("/w/undo")).toBeUndefined();
    toasts.at(-1)!.action!.run();
    expect(getRecipe("/w/undo")).toMatchObject({ name: "first", panes: [{ command: "npm test" }] });

    openSaveRecipeDialog(g);
    await fireEvent.input(await screen.findByLabelText("Recipe name"), { target: { value: "second" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(getRecipe("/w/undo")?.name).toBe("second");
    toasts.at(-1)!.action!.run();
    expect(getRecipe("/w/undo")).toMatchObject({ name: "first", panes: [{ command: "npm test" }] });
    toasts.length = 0;
  });

  it("restores a layout-only recipe (no commands) immediately without confirmation dialog", () => {
    render(ProjectRecipeDialogs);
    const recipe = saveRecipe({
      projectKey: "\n/w/plain",
      path: "/w/plain",
      name: "plain",
      layout: { cols: 2, rows: 1 },
      panes: [{}, {}],
      savedAt: Date.now(),
    });

    requestRestoreRecipe(recipe);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(app.tabs).toHaveLength(1);
    expect(app.tabs[0].layout).toEqual({ cols: 2, rows: 1 });
    expect(app.tabs[0].panes).toHaveLength(2);
  });

  it("SECURITY: always shows confirmation listing exact commands before executing, and respects Cancel / Open layout only / Restore & run", async () => {
    const writes: unknown[] = [];
    mockApi({ term_write: (a) => void writes.push(a) });
    render(ProjectRecipeDialogs);

    const recipe = saveRecipe({
      projectKey: "\n/w/secure",
      path: "/w/secure",
      name: "Secure App",
      layout: { cols: 2, rows: 1 },
      panes: [{ command: "claude" }, { label: "Server", command: "npm run dev" }],
      savedAt: Date.now(),
    });

    // 1. Trigger restore -> MUST open confirmation dialog, NOT open tabs or write commands
    requestRestoreRecipe(recipe);
    const dlg = await screen.findByRole("dialog");
    expect(app.tabs).toHaveLength(0);
    expect(writes).toEqual([]);
    const list = dlg.querySelector("[data-recipe-commands]")!;
    expect(list.textContent).toContain("claude");
    expect(list.textContent).toContain("npm run dev");

    // 2. Cancel -> nothing opened, nothing executed
    await fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    expect(app.tabs).toHaveLength(0);
    expect(writes).toEqual([]);

    // 3. Open layout only -> opens panes without queuing commands
    requestRestoreRecipe(recipe);
    const dlg2 = await screen.findByRole("dialog");
    await fireEvent.click(within(dlg2).getByRole("button", { name: "Open layout only" }));
    expect(app.tabs).toHaveLength(1);
    setPaneTerm(app.tabs[0].panes[0], "t-layout-1");
    setPaneTerm(app.tabs[0].panes[1], "t-layout-2");
    expect(writes).toEqual([]);

    // 4. Restore & run -> opens panes and executes confirmed commands
    requestRestoreRecipe(recipe);
    const dlg3 = await screen.findByRole("dialog");
    await fireEvent.click(within(dlg3).getByRole("button", { name: "Restore & run" }));
    expect(app.tabs).toHaveLength(2);
    setPaneTerm(app.tabs[1].panes[0], "t-run-1");
    setPaneTerm(app.tabs[1].panes[1], "t-run-2");
    notifyPaneReady(app.tabs[1].panes[0], "prompt");
    notifyPaneReady(app.tabs[1].panes[1], "prompt");
    expect(writes).toEqual([
      { termId: "t-run-1", data: "claude\r" },
      { termId: "t-run-2", data: "npm run dev\r" },
    ]);
  });
});
