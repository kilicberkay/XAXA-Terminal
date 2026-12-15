<script lang="ts" module>
  import type { GitWorktree } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { settings } from "../lib/settings.svelte";

  export type WorktreeLaunch = "terminal" | "claude" | "codex";

  /** Suggests the next free `agent/task-N` branch name that does not collide with existing worktrees */
  export function suggestBranchName(worktrees: readonly GitWorktree[]): string {
    const used = new Set(worktrees.map((w) => w.branch).filter((b): b is string => !!b));
    let n = 1;
    while (used.has(`agent/task-${n}`)) n++;
    return `agent/task-${n}`;
  }

  /** Quotes a single-line argument safely for the target shell (POSIX single-quotes, PowerShell single-quotes, or cmd double-quotes) */
  function shellQuoteArg(text: string, shell: string | null): string {
    const clean = text.replace(/[\r\n\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
    const resolved = shell ?? (settings.defaultShell || app.shells[0]?.id || "");
    const id = resolved.toLowerCase();
    if (id.includes("cmd")) return `"${clean.replaceAll('"', "'").replaceAll("%", "%%")}"`;
    if (id.includes("pwsh") || id.includes("powershell")) return `'${clean.replaceAll("'", "''")}'`;
    return `'${clean.replaceAll("'", "'\\''")}'`;
  }

  /** Builds the shell command to launch the selected agent (with optional initial prompt); undefined for a plain terminal */
  export function buildAgentCommand(launch: WorktreeLaunch, prompt: string, shell: string | null): string | undefined {
    if (launch === "terminal") return undefined;
    const bin = launch === "claude" ? "claude" : "codex";
    const trimmed = prompt.trim();
    return trimmed ? `${bin} ${shellQuoteArg(trimmed, shell)}` : bin;
  }
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import { api } from "../lib/api";
  import { openLocalIn, openTerminalIn } from "../lib/app.svelte";
  import { t } from "../lib/i18n.svelte";
  import { errorText } from "../lib/toast.svelte";
  import Modal from "./Modal.svelte";

  /** New branch in a new worktree next to the repository; on success a new tab opens there (optionally launching an agent) */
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
  let branch = $state(suggestBranchName([]));
  let branchEdited = false;
  // svelte-ignore state_referenced_locally
  let base = $state(start);
  let launch = $state<WorktreeLaunch>("terminal");
  let initialPrompt = $state("");
  let busy = $state(false);
  let error = $state("");
  let worktrees = $state<GitWorktree[]>([]);

  const LAUNCH_OPTIONS: { id: WorktreeLaunch; label: string }[] = [
    { id: "terminal", label: "git.launchTerminal" },
    { id: "claude", label: "git.launchClaude" },
    { id: "codex", label: "git.launchCodex" },
  ];

  onMount(() => {
    api.gitWorktrees(root, distro).then(
      (w) => {
        worktrees = w ?? [];
        if (!branchEdited) branch = suggestBranchName(worktrees);
      },
      () => {},
    );
  });

  async function create(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (busy || !branch.trim()) return;
    busy = true;
    error = "";
    try {
      const dir = await api.gitWorktreeAdd(root, distro, branch.trim(), base.trim() || null);
      open = false;
      const command = buildAgentCommand(launch, initialPrompt, shell);
      if (command) openTerminalIn(undefined, shell, dir, { command });
      else openLocalIn(shell, dir);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Modal bind:open title={t("git.newWorktreeTitle")} {onclose}>
  <form id="{uid}-form" class="space-y-4" onsubmit={create} novalidate>
    <div>
      <label class="label" for="{uid}-branch">{t("git.branchName")}</label>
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
      {#if error}<p id="{uid}-err" class="field-error" role="alert">{error}</p>{/if}
    </div>
    <div>
      <label class="label" for="{uid}-base">{t("git.base")}</label>
      <input id="{uid}-base" class="field font-mono" dir="ltr" bind:value={base} spellcheck="false" autocomplete="off" />
    </div>
    <fieldset>
      <legend class="label">{t("git.launchInWorktree")}</legend>
      <div class="grid grid-cols-3 gap-1.5">
        {#each LAUNCH_OPTIONS as opt (opt.id)}
          <label
            class="flex cursor-pointer items-center justify-center rounded-md border px-2 py-1.5 text-xs font-medium transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--focus-ring)] {launch === opt.id
              ? 'border-primary-500 bg-primary-500/10 text-fg'
              : 'border-line bg-surface text-fg-2 hover:bg-wash'}"
          >
            <input
              type="radio"
              name="{uid}-launch"
              value={opt.id}
              bind:group={launch}
              class="sr-only"
            />
            {t(opt.label)}
          </label>
        {/each}
      </div>
    </fieldset>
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
    <p id="{uid}-where" class="text-xs text-muted">{t("git.worktreeWhere", { folder: `${name}-worktrees` })}</p>
    {#if worktrees.length > 1}
      <div>
        <h3 class="eyebrow mb-1">{t("git.worktrees")}</h3>
        <ul class="space-y-0.5 text-xs">
          {#each worktrees as w (w.path)}
            <li class="flex gap-2 font-mono" dir="ltr">
              <span class="min-w-0 truncate text-fg-2" title={w.path}>{w.path}</span>
              <span class="shrink-0 text-muted">{w.branch ?? w.sha ?? ""}</span>
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  </form>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (open = false)}>{t("common.cancel")}</button>
    <button type="submit" form="{uid}-form" class="btn btn-primary" disabled={busy || !branch.trim()}>{t("git.create")}</button>
  {/snippet}
</Modal>
