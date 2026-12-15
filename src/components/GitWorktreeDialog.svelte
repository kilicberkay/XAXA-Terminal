<script lang="ts">
  import { onMount } from "svelte";
  import { api, type GitWorktree } from "../lib/api";
  import { openLocalIn } from "../lib/app.svelte";
  import { t } from "../lib/i18n.svelte";
  import { errorText } from "../lib/toast.svelte";
  import Modal from "./Modal.svelte";

  /** New branch in a new worktree next to the repository; on success a new tab opens there */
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
  let branch = $state("");
  // svelte-ignore state_referenced_locally
  let base = $state(start);
  let busy = $state(false);
  let error = $state("");
  let worktrees = $state<GitWorktree[]>([]);

  onMount(() => {
    api.gitWorktrees(root, distro).then(
      (w) => (worktrees = w ?? []),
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
      openLocalIn(shell, dir);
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
