<script lang="ts" module>
  import type { GitBranch, GitWorktree } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { settings } from "../lib/settings.svelte";

  export type WorktreeLaunch =
    | "terminal"
    | "claude"
    | "codex"
    | "antigravity"
    | "opencode"
    | "oh-my-pi"
    | "pi"
    | "command-code"
    | "gemini"
    | "custom";

  /** Suggests the next free `agent/task-N` branch name that does not collide with active worktrees or local branches */
  export function suggestBranchName(worktrees: readonly GitWorktree[], branches: readonly GitBranch[] = []): string {
    const used = new Set<string>();
    for (const w of worktrees) if (w.branch) used.add(w.branch);
    for (const b of branches) if (b.name) used.add(b.name);
    let n = 1;
    while (used.has(`agent/task-${n}`)) n++;
    return `agent/task-${n}`;
  }

  /** Quotes a single-line argument safely for the target shell (POSIX single-quotes, PowerShell single-quotes, or cmd double-quotes) */
  function shellQuoteArg(text: string, shell: string | null): string {
    const clean = text.replace(/[\r\n\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
    const resolved = shell ?? (settings.defaultShell || app.shells[0]?.id || "");
    const id = resolved.toLowerCase();
    if (/(?:^|[\\/])cmd(?:\.exe)?$/.test(id)) return `"${clean.replaceAll('"', "'").replaceAll("%", "%%")}"`;
    if (/(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/.test(id)) return `'${clean.replaceAll("'", "''")}'`;
    return `'${clean.replaceAll("'", "'\\''")}'`;
  }

  /** Builds the shell command to launch the selected agent (with optional initial prompt); undefined for a plain terminal */
  export function buildAgentCommand(
    launch: WorktreeLaunch,
    prompt: string,
    shell: string | null,
    customCommand = "",
  ): string | undefined {
    if (launch === "terminal") return undefined;
    const bin =
      launch === "claude"
        ? "claude"
        : launch === "codex"
          ? "codex"
          : launch === "antigravity"
            ? "agy"
            : launch === "opencode"
              ? "opencode"
              : launch === "oh-my-pi"
                ? "omp"
                : launch === "pi"
                  ? "pi"
                  : launch === "command-code"
                    ? "cmd"
                    : launch === "gemini"
                      ? "gemini"
                      : customCommand.trim();
    if (!bin) return undefined;
    const trimmed = prompt.trim();
    return trimmed ? `${bin} ${shellQuoteArg(trimmed, shell)}` : bin;
  }
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import { api } from "../lib/api";
  import { openGitWorktreeRemove } from "./GitDialogs.svelte";
  import { openLocalIn, openTerminalIn } from "../lib/app.svelte";
  import { t } from "../lib/i18n.svelte";
  import { removeRecentProject } from "../lib/projectPins.svelte";
  import { forgetRepoCache } from "../lib/projects.svelte";
  import { errorText } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  /** New branch (or existing branch) in a new worktree next to the repository; opens a new tab there */
  let {
    root,
    distro,
    shell,
    name,
    base: start,
    onclose,
  }: { root: string; distro: string | null; shell: string | null; name: string; base: string; onclose: () => void } = $props();

  const uid = $props.id();
  let open = $state(true);
  let useExisting = $state(false);
  let branch = $state(suggestBranchName([]));
  let branchEdited = false;
  // svelte-ignore state_referenced_locally
  let base = $state(start);
  let launch = $state<WorktreeLaunch>("terminal");
  let customCommand = $state("");
  let initialPrompt = $state("");
  let busy = $state(false);
  let error = $state("");
  let worktrees = $state<GitWorktree[]>([]);
  let branches = $state<GitBranch[]>([]);

  const checkedOutBranches = $derived(new Set(worktrees.map((w) => w.branch).filter((b): b is string => !!b)));
  const availableExistingBranches = $derived(branches.filter((b) => !checkedOutBranches.has(b.name)));
  const mainRepoName = $derived(worktrees[0]?.path.split(/[\\/]/).filter(Boolean).at(-1) || name);

  const LAUNCH_OPTIONS: { id: WorktreeLaunch; label: string }[] = [
    { id: "terminal", label: "git.launchTerminal" },
    { id: "claude", label: "git.launchClaude" },
    { id: "codex", label: "git.launchCodex" },
    { id: "antigravity", label: "git.launchAntigravity" },
    { id: "opencode", label: "git.launchOpencode" },
    { id: "oh-my-pi", label: "git.launchOhMyPi" },
    { id: "pi", label: "git.launchPi" },
    { id: "command-code", label: "git.launchCommandCode" },
    { id: "gemini", label: "git.launchGemini" },
    { id: "custom", label: "git.launchCustom" },
  ];

  function refreshWorktrees(): void {
    api.gitWorktrees(root, distro).then(
      (w) => {
        worktrees = w ?? [];
        if (!branchEdited && !useExisting) branch = suggestBranchName(worktrees, branches);
      },
      () => {},
    );
    if (typeof api.gitBranches === "function") {
      api.gitBranches(root, distro).then(
        (b) => {
          branches = b ?? [];
          if (!branchEdited && !useExisting) branch = suggestBranchName(worktrees, branches);
        },
        () => {},
      );
    }
  }

  onMount(() => {
    refreshWorktrees();
  });

  async function create(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (busy || !branch.trim()) return;
    busy = true;
    error = "";
    try {
      const dir = await api.gitWorktreeAdd(root, distro, branch.trim(), useExisting ? null : base.trim() || null, useExisting || undefined);
      open = false;
      const command = buildAgentCommand(launch, initialPrompt, shell, customCommand);
      if (command) openTerminalIn(undefined, shell, dir, { command });
      else openLocalIn(shell, dir);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  function openExistingWorktree(path: string): void {
    open = false;
    const command = buildAgentCommand(launch, initialPrompt, shell, customCommand);
    if (command) openTerminalIn(undefined, shell, path, { command });
    else openLocalIn(shell, path);
  }

  async function removeExistingWorktree(w: GitWorktree): Promise<void> {
    // Its folder is gone: nothing to confirm or close, only git's record of it to drop (from this repository)
    if (w.prunable) {
      busy = true;
      error = "";
      try {
        await api.gitWorktreePrune(root, distro, w.path);
        forgetRepoCache(w.path, distro);
        removeRecentProject(w.path, distro);
        refreshWorktrees();
      } catch (err) {
        error = errorText(err);
      } finally {
        busy = false;
      }
      return;
    }
    const wtName = w.path.split(/[\\/]/).filter(Boolean).at(-1) ?? w.path;
    open = false;
    openGitWorktreeRemove({ root: w.path, distro, shell, name: wtName, branch: w.branch ?? w.sha ?? "" });
  }
</script>

<!-- git is not cancelled: closing now would open the new terminal, or fail, with nothing on screen -->
<Modal bind:open title={t("git.newWorktreeTitle")} onBeforeClose={() => !busy} {onclose}>
  <form id="{uid}-form" class="space-y-4" onsubmit={create} novalidate>
    <!-- This switch and the list below are there before git answers: nothing moves when it does -->
    <div class="segmented w-full text-xs">
      <button
        type="button"
        class="segment flex-1"
        aria-pressed={!useExisting}
        onclick={() => {
          useExisting = false;
          if (!branchEdited) branch = suggestBranchName(worktrees, branches);
        }}
      >
        {t("git.branchName")}
      </button>
      <button
        type="button"
        class="segment flex-1 disabled:pointer-events-none disabled:opacity-40"
        aria-pressed={useExisting}
        disabled={!availableExistingBranches.length}
        onclick={() => {
          useExisting = true;
          branch = availableExistingBranches[0]?.name ?? "";
        }}
      >
        {t("git.existingBranch")}
      </button>
    </div>
    <div>
      <label class="label" for="{uid}-branch">{useExisting ? t("git.existingBranch") : t("git.branchName")}</label>
      {#if useExisting}
        <select
          id="{uid}-branch"
          class="field font-mono"
          dir="ltr"
          bind:value={branch}
          aria-invalid={!!error}
          aria-describedby={error ? `${uid}-err` : undefined}
        >
          {#each availableExistingBranches as b (b.name)}
            <option value={b.name}>{b.name}</option>
          {/each}
        </select>
      {:else}
        <input
          id="{uid}-branch"
          class="field font-mono"
          dir="ltr"
          bind:value={branch}
          oninput={() => (branchEdited = true)}
          spellcheck="false"
          autocomplete="off"
          aria-invalid={!!error}
          aria-describedby={error ? `${uid}-err` : `${uid}-where`}
        />
      {/if}
      {#if error}<p id="{uid}-err" class="field-error" role="alert">{error}</p>{/if}
    </div>
    {#if !useExisting}
      <div>
        <label class="label" for="{uid}-base">{t("git.base")}</label>
        <input id="{uid}-base" class="field font-mono" dir="ltr" bind:value={base} spellcheck="false" autocomplete="off" />
      </div>
    {/if}
    <fieldset>
      <legend class="label">{t("git.launchInWorktree")}</legend>
      <div class="grid grid-cols-2 gap-1.5">
        {#each LAUNCH_OPTIONS as opt (opt.id)}
          <label
            class="flex min-w-0 cursor-pointer items-center justify-center rounded-md border px-2 py-1.5 text-center text-xs font-medium transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--focus-ring)] {launch === opt.id
              ? 'border-primary-strong bg-accent-soft text-fg-strong'
              : 'border-line bg-surface text-fg-2 hover:bg-wash'}"
          >
            <input
              type="radio"
              name="{uid}-launch"
              value={opt.id}
              bind:group={launch}
              class="sr-only"
            />
            <span class="truncate">{t(opt.label)}</span>
          </label>
        {/each}
      </div>
    </fieldset>
    {#if launch === "custom"}
      <div>
        <label class="label" for="{uid}-custom">{t("git.customCommand")}</label>
        <input
          id="{uid}-custom"
          class="field font-mono"
          dir="ltr"
          bind:value={customCommand}
          placeholder="aider --model …"
          spellcheck="false"
          autocomplete="off"
        />
      </div>
    {/if}
    {#if launch !== "terminal"}
      <div>
        <label class="label" for="{uid}-prompt">{t("git.initialPrompt")}</label>
        <input
          id="{uid}-prompt"
          class="field"
          bind:value={initialPrompt}
          placeholder={t("git.initialPromptPlaceholder")}
          autocomplete="off"
        />
      </div>
    {/if}
    <p id="{uid}-where" class="text-xs text-muted">{t("git.worktreeWhere", { folder: `${mainRepoName}-worktrees` })}</p>
    <div>
      <h3 id="{uid}-worktrees" class="eyebrow mb-1">{t("git.worktrees")}</h3>
      <ul class="h-24 space-y-1 overflow-auto text-xs" aria-labelledby="{uid}-worktrees">
        {#each worktrees as w, i (w.path)}
          <li class="flex items-center gap-1.5 font-mono">
            <!-- A prunable worktree's folder is gone: nothing to open there, only git's record to remove -->
            <button
              type="button"
              class="flex min-w-0 flex-1 items-center gap-2 rounded px-1.5 py-0.5 text-start enabled:hover:bg-wash focus-visible:-outline-offset-2"
              title={w.path}
              disabled={w.prunable || busy}
              onclick={() => openExistingWorktree(w.path)}
            >
              <span dir="ltr" class="min-w-0 flex-1 truncate {w.prunable ? 'text-muted' : 'text-fg-2'}">{w.path}</span>
              {#if w.prunable}
                <span class="shrink-0 font-sans text-muted" data-worktree-missing>{t("sidebar.folderMissing")}</span>
              {/if}
              <span dir="ltr" class="max-w-[45%] shrink-0 truncate text-muted" title={w.branch ?? w.sha ?? ""}>{w.branch ?? w.sha ?? ""}</span>
            </button>
            {#if i > 0}
              <button
                type="button"
                class="btn-icon h-6 w-6 shrink-0 hover:text-danger focus-visible:-outline-offset-2"
                title={`${t("git.remove")}: ${w.branch ?? w.path}`}
                aria-label={`${t("git.remove")}: ${w.branch ?? w.path}`}
                disabled={busy}
                onclick={() => void removeExistingWorktree(w)}
              >
                <Icon name="trash" size={12} />
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    </div>
  </form>
  {#snippet footer()}
    <button type="button" class="btn" disabled={busy} onclick={() => (open = false)}>{t("common.cancel")}</button>
    <button
      type="submit"
      form="{uid}-form"
      class="btn btn-primary"
      disabled={busy || !branch.trim() || (launch === "custom" && !customCommand.trim())}
    >
      {t("git.create")}
    </button>
  {/snippet}
</Modal>
