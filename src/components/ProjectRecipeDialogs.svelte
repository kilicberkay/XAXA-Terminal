<script lang="ts" module>
  import { t } from "../lib/i18n.svelte";
  import { shellDistro, type Project } from "../lib/projects.svelte";
  import {
    applyRecipe,
    deleteRecipe,
    draftRecipeFromProject,
    getRecipe,
    hasRecipeCommands,
    saveRecipe,
    type ProjectRecipe,
  } from "../lib/projectRecipes.svelte";
  import { toast, UNDO_MS } from "../lib/toast.svelte";
  import type { MenuItem } from "./ContextMenu.svelte";

  const shown = $state<{
    kind: "save" | "confirm" | null;
    recipe: ProjectRecipe | null;
  }>({ kind: null, recipe: null });

  let nextHostId = 1;
  const hostState = $state<{ active: number }>({ active: 0 });
  const mountedHosts: number[] = [];

  /** Opens the Save Recipe dialog pre-filled with the project's current panes and layout */
  export function openSaveRecipeDialog(g: Project): void {
    if (!g.cwd) return;
    const draft = draftRecipeFromProject(g);
    Object.assign(shown, { kind: "save", recipe: draft });
  }

  /**
   * Restores a saved project recipe.
   * SECURITY: If any pane has a startup command, always opens a confirmation dialog listing exact commands
   * before running anything. Recipes with no commands restore immediately.
   */
  export function requestRestoreRecipe(recipe: ProjectRecipe): void {
    if (hasRecipeCommands(recipe)) {
      Object.assign(shown, { kind: "confirm", recipe });
    } else {
      applyRecipe(recipe, false);
    }
  }

  /** Project context-menu items for recipes (only for local projects with a folder) */
  export function recipeMenu(g: Project): MenuItem[] {
    if (!g.cwd) return [];
    const distro = shellDistro(g.shell ?? null);
    const existing = getRecipe(g.cwd, distro);
    return [
      {
        label: t("sidebar.saveRecipe"),
        icon: "save",
        sep: true,
        run: () => openSaveRecipeDialog(g),
      },
      ...(existing
        ? [
            {
              label: t("sidebar.restoreRecipe"),
              icon: "play",
              run: () => requestRestoreRecipe(existing),
            } satisfies MenuItem,
            {
              label: t("sidebar.deleteRecipe"),
              icon: "trash",
              danger: true,
              run: () => {
                deleteRecipe(g.cwd!, distro);
                toast(t("sidebar.recipeDeleted", { name: existing.name }), "info", UNDO_MS, {
                  label: t("common.undo"),
                  run: () => void (getRecipe(g.cwd!, distro) ?? saveRecipe(existing)),
                });
              },
            } satisfies MenuItem,
          ]
        : []),
    ];
  }

  export function closeRecipeDialogs(): void {
    Object.assign(shown, { kind: null, recipe: null });
  }
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import { recipeCommands } from "../lib/projectRecipes.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  const hostId = nextHostId++;
  const uid = $props.id();

  onMount(() => {
    mountedHosts.push(hostId);
    hostState.active = mountedHosts[0];
    return () => {
      const idx = mountedHosts.indexOf(hostId);
      if (idx >= 0) mountedHosts.splice(idx, 1);
      hostState.active = mountedHosts[0] ?? 0;
    };
  });

  const isActiveHost = $derived(hostState.active === hostId);

  let open = $state(true);
  let recipeName = $state("");
  let commands = $state<string[]>([]);

  $effect(() => {
    if (!isActiveHost) return;
    if (shown.kind && shown.recipe) {
      open = true;
      if (shown.kind === "save") {
        recipeName = shown.recipe.name;
        commands = shown.recipe.panes.map((p) => p.command ?? "");
      }
    }
  });

  function close(): void {
    open = false;
    closeRecipeDialogs();
  }

  function handleSave(e: SubmitEvent): void {
    e.preventDefault();
    if (!shown.recipe) return;
    const before = getRecipe(shown.recipe.path, shown.recipe.distro);
    const saved = saveRecipe({
      ...shown.recipe,
      name: recipeName.trim() || shown.recipe.name,
      panes: shown.recipe.panes.map((p, i) => ({
        ...p,
        command: commands[i]?.trim() || undefined,
      })),
    });
    close();
    const message = t("sidebar.recipeSaved", { name: saved.name });
    // The project's earlier recipe was replaced
    if (before) toast(message, "success", UNDO_MS, { label: t("common.undo"), run: () => void saveRecipe(before) });
    else toast(message, "success");
  }

  function handleConfirm(runCommands: boolean): void {
    const rec = shown.recipe;
    close();
    if (rec) applyRecipe(rec, runCommands);
  }
</script>

{#if isActiveHost && shown.recipe}
  {@const rec = shown.recipe}
  {#if shown.kind === "save"}
    <Modal bind:open title={t("sidebar.saveRecipeTitle")} onclose={close}>
      <form id="{uid}-save-form" class="space-y-4" onsubmit={handleSave} novalidate>
        <div>
          <label class="label" for="{uid}-name">{t("sidebar.recipeName")}</label>
          <input
            id="{uid}-name"
            class="field"
            type="text"
            bind:value={recipeName}
            autocomplete="off"
          />
        </div>
        <div class="text-xs text-muted">
          {t("sidebar.recipeLayoutSummary", {
            cols: rec.layout.cols,
            rows: rec.layout.rows,
            count: rec.panes.length,
          })}
        </div>
        <div class="space-y-2.5">
          <div class="eyebrow">{t("sidebar.recipeCommandsLabel")}</div>
          <p class="text-xs text-muted">{t("sidebar.recipeCommandsHint")}</p>
          {#each rec.panes as pane, i (i)}
            <div>
              <label class="label" for="{uid}-cmd-{i}">
                {t("sidebar.recipePaneLabel", { n: i + 1 })}{pane.label ? ` · ${pane.label}` : ""}
              </label>
              <input
                id="{uid}-cmd-{i}"
                class="field font-mono text-xs"
                dir="ltr"
                type="text"
                placeholder={t("sidebar.recipeCommandPlaceholder")}
                bind:value={commands[i]}
                spellcheck="false"
                autocomplete="off"
              />
            </div>
          {/each}
        </div>
      </form>
      {#snippet footer()}
        <button type="button" class="btn" onclick={close}>{t("common.cancel")}</button>
        <button type="submit" form="{uid}-save-form" class="btn btn-primary">
          <Icon name="save" size={14} />{t("common.save")}
        </button>
      {/snippet}
    </Modal>
  {:else if shown.kind === "confirm"}
    {@const cmdList = recipeCommands(rec)}
    <Modal bind:open title={t("sidebar.restoreRecipeConfirmTitle", { name: rec.name })} describedby="{uid}-confirm-body" onclose={close}>
      <div id="{uid}-confirm-body" class="space-y-3 text-sm">
        <p>{t("sidebar.restoreRecipeConfirmBody")}</p>
        <ul class="space-y-1.5 rounded-lg border border-line bg-surface p-2.5" data-recipe-commands>
          {#each cmdList as entry (entry.paneIndex)}
            <li class="flex items-baseline gap-2 text-xs">
              <span class="shrink-0 font-medium text-muted">
                {t("sidebar.recipePaneLabel", { n: entry.paneIndex + 1 })}{entry.label ? ` (${entry.label})` : ""}:
              </span>
              <code class="min-w-0 break-all font-mono text-fg" dir="ltr">{entry.command}</code>
            </li>
          {/each}
        </ul>
        <p class="break-all font-mono text-xs text-muted" dir="ltr">{rec.path}</p>
      </div>
      {#snippet footer()}
        <!-- svelte-ignore a11y_autofocus -->
        <button type="button" class="btn" autofocus onclick={close}>{t("common.cancel")}</button>
        <button type="button" class="btn" onclick={() => handleConfirm(false)}>
          {t("sidebar.restoreRecipeLayoutOnly")}
        </button>
        <button type="button" class="btn btn-primary" onclick={() => handleConfirm(true)}>
          <Icon name="play" size={14} />{t("sidebar.restoreRecipeRun")}
        </button>
      {/snippet}
    </Modal>
  {/if}
{/if}
