// Project workspace recipes: save & restore pane layouts and optional per-pane startup commands
import { openProjectLayout, readStore, writeStore, type Layout, type Pane } from "./app.svelte";
import { projectKey, projectTab, shellDistro, type Project } from "./projects.svelte";
import { projectDisplayName } from "./projectPins.svelte";

export const PROJECT_RECIPES_KEY = "xaxa.projectRecipes";

export interface RecipePane {
  label?: string;
  command?: string;
  cwd?: string;
  shell?: string | null;
}

export interface ProjectRecipe {
  projectKey: string;
  path: string;
  name: string;
  distro?: string | null;
  shell?: string | null;
  layout: Layout;
  panes: RecipePane[];
  savedAt: number;
}

function cleanLayout(v: unknown): Layout {
  if (!v || typeof v !== "object") return { cols: 1, rows: 1 };
  const r = v as Record<string, unknown>;
  const cols = Number.isInteger(r.cols) && (r.cols as number) >= 1 && (r.cols as number) <= 4 ? (r.cols as number) : 1;
  const rows = Number.isInteger(r.rows) && (r.rows as number) >= 1 && (r.rows as number) <= 4 ? (r.rows as number) : 1;
  const main = r.main === true && cols === 2 && rows >= 2;
  return main ? { cols, rows, main: true } : { cols, rows };
}

function cleanPane(v: unknown): RecipePane | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const label = typeof r.label === "string" && r.label.trim() ? r.label.trim().slice(0, 120) : undefined;
  const command = typeof r.command === "string" && r.command.trim() ? r.command.trim().slice(0, 500) : undefined;
  const cwd = typeof r.cwd === "string" && r.cwd.trim() ? r.cwd.trim() : undefined;
  const shell = typeof r.shell === "string" && r.shell.trim() ? r.shell.trim() : undefined;
  return { ...(label ? { label } : {}), ...(command ? { command } : {}), ...(cwd ? { cwd } : {}), ...(shell ? { shell } : {}) };
}

function loadRecipes(): Record<string, ProjectRecipe> {
  try {
    const parsed: unknown = JSON.parse(readStore(PROJECT_RECIPES_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, ProjectRecipe> = {};
    for (const raw of Object.values(parsed as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object") continue;
      const r = raw as Record<string, unknown>;
      if (typeof r.path !== "string" || !r.path.trim()) continue;
      const path = r.path.trim();
      const distro = typeof r.distro === "string" && r.distro.trim() ? r.distro.trim() : null;
      const shell = typeof r.shell === "string" && r.shell.trim() ? r.shell.trim() : distro ? `wsl:${distro}` : null;
      const pk = projectKey(path, distro);
      const name = typeof r.name === "string" && r.name.trim() ? r.name.trim().slice(0, 120) : projectDisplayName(path);
      const panes = Array.isArray(r.panes) ? r.panes.map(cleanPane).filter((p): p is RecipePane => !!p).slice(0, 9) : [];
      if (!panes.length) panes.push({});
      out[pk] = {
        projectKey: pk,
        path,
        name,
        ...(distro ? { distro } : {}),
        ...(shell ? { shell } : {}),
        layout: cleanLayout(r.layout),
        panes,
        savedAt: typeof r.savedAt === "number" ? r.savedAt : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

const store = $state<{ byKey: Record<string, ProjectRecipe> }>({ byKey: loadRecipes() });

function persist(): void {
  writeStore(PROJECT_RECIPES_KEY, JSON.stringify(store.byKey));
}

const keyOf = (path: string, distro?: string | null): string => projectKey(path, distro ?? null);

/** Suggests a startup command from a pane's detected agent (always editable by the user before saving) */
export function detectPaneCommand(pane: Pane): string {
  const id = pane.agent?.app?.toLowerCase();
  if (id === "claude-code" || id === "claude") return "claude";
  if (id === "codex") return "codex";
  if (id === "antigravity" || id === "agy") return "agy";
  if (id === "gemini" || id === "gemini-cli") return "gemini";
  if (id === "aider") return "aider";
  if (id === "opencode") return "opencode";
  if (id === "oh-my-pi" || id === "omp") return "omp";
  if (id === "pi" || id === "pi-coding-agent") return "pi";
  if (id === "command-code" || id === "commandcode") return "cmd";
  return "";
}

function inferLayout(count: number): Layout {
  if (count <= 1) return { cols: 1, rows: 1 };
  if (count === 2) return { cols: 2, rows: 1 };
  if (count === 3) return { cols: 2, rows: 2, main: true };
  if (count <= 4) return { cols: 2, rows: 2 };
  if (count <= 6) return { cols: 3, rows: 2 };
  return { cols: 3, rows: 3 };
}

/** Builds an editable recipe draft from an open project's current workspace */
export function draftRecipeFromProject(g: Project): ProjectRecipe {
  const path = g.cwd ?? "";
  const distro = shellDistro(g.shell ?? null);
  const tab = projectTab(g);
  const sourcePanes = tab ? tab.panes : g.rows.map((r) => r.pane);
  const layout = tab ? { ...tab.layout } : inferLayout(sourcePanes.length);
  const existing = path ? getRecipe(path, distro) : undefined;
  const panes: RecipePane[] = (sourcePanes.length ? sourcePanes : [undefined]).slice(0, 9).map((pane, idx) => {
    const detected = pane ? detectPaneCommand(pane) : "";
    const command = detected || existing?.panes[idx]?.command || "";
    const label = pane?.name ?? existing?.panes[idx]?.label;
    const cwd = pane?.localCwd ?? path;
    const shell = pane?.source?.kind === "local" ? (pane.source.shell ?? undefined) : existing?.panes[idx]?.shell;
    return {
      ...(label ? { label } : {}),
      ...(command ? { command } : {}),
      ...(cwd ? { cwd } : {}),
      ...(shell ? { shell } : {}),
    };
  });
  return {
    projectKey: keyOf(path, distro),
    path,
    name: existing?.name || g.name || projectDisplayName(path),
    ...(distro ? { distro } : {}),
    ...(g.shell ? { shell: g.shell } : {}),
    layout,
    panes,
    savedAt: Date.now(),
  };
}

export function getRecipe(path: string, distro?: string | null): ProjectRecipe | undefined {
  return store.byKey[keyOf(path, distro)];
}

export function saveRecipe(recipe: ProjectRecipe): ProjectRecipe {
  const path = recipe.path.trim();
  const distro = recipe.distro ?? shellDistro(recipe.shell ?? null);
  const shell = recipe.shell ?? (distro ? `wsl:${distro}` : null);
  const pk = keyOf(path, distro);
  const panes = (recipe.panes.length ? recipe.panes : [{}]).slice(0, 9).map((p) => ({
    ...(p.label?.trim() ? { label: p.label.trim().slice(0, 120) } : {}),
    ...(p.command?.trim() ? { command: p.command.trim().slice(0, 500) } : {}),
    ...(p.cwd?.trim() ? { cwd: p.cwd.trim() } : {}),
    ...(p.shell?.trim() ? { shell: p.shell.trim() } : {}),
  }));
  const clean: ProjectRecipe = {
    projectKey: pk,
    path,
    name: recipe.name.trim().slice(0, 120) || projectDisplayName(path),
    ...(distro ? { distro } : {}),
    ...(shell ? { shell } : {}),
    layout: cleanLayout(recipe.layout),
    panes,
    savedAt: Date.now(),
  };
  store.byKey[pk] = clean;
  persist();
  return clean;
}

export function deleteRecipe(path: string, distro?: string | null): boolean {
  const pk = keyOf(path, distro);
  if (!(pk in store.byKey)) return false;
  delete store.byKey[pk];
  persist();
  return true;
}

export interface RecipeCommandEntry {
  paneIndex: number;
  label?: string;
  command: string;
}

/** Lists every non-empty command in a recipe so the confirmation dialog can show them verbatim before execution */
export function recipeCommands(recipe: ProjectRecipe): RecipeCommandEntry[] {
  const list: RecipeCommandEntry[] = [];
  recipe.panes.forEach((p, idx) => {
    const cmd = p.command?.trim();
    if (cmd) list.push({ paneIndex: idx, label: p.label, command: cmd });
  });
  return list;
}

export const hasRecipeCommands = (recipe: ProjectRecipe): boolean => recipeCommands(recipe).length > 0;

/**
 * Applies a recipe by opening a local tab with its saved layout.
 * SECURITY: `runCommands` must ONLY be `true` after explicit user confirmation of the commands list.
 */
export function applyRecipe(recipe: ProjectRecipe, runCommands: boolean): void {
  const shell = recipe.shell ?? (recipe.distro ? `wsl:${recipe.distro}` : null);
  openProjectLayout(
    shell,
    recipe.path,
    recipe.layout,
    recipe.panes.map((p) => ({
      cwd: p.cwd || recipe.path,
      label: p.label,
      shell: p.shell,
      command: runCommands ? p.command?.trim() || undefined : undefined,
    })),
  );
}

/** Reloads in-memory recipes from localStorage (used by tests) */
export function resetProjectRecipes(): void {
  store.byKey = loadRecipes();
}

// Another window (moved tabs) changed the recipes: reload, so a write from here does not drop its entries
addEventListener("storage", (e) => {
  if (e.key === null || e.key === PROJECT_RECIPES_KEY) resetProjectRecipes();
});
