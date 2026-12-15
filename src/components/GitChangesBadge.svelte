<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { repoChanges } from "../lib/projects.svelte";

  /** Uncommitted changes of a repository root ("3 files +42 −7"); nothing when clean or not known yet */
  let { root, distro }: { root: string; distro: string | null } = $props();

  const c = $derived(repoChanges(root, distro));
  const files = $derived(c ? c.files + c.untracked : 0);
</script>

{#if c && files}
  {@const label = t("git.changesLabel", { files, insertions: c.insertions, deletions: c.deletions })}
  <span class="flex min-w-0 shrink-[2] items-center gap-1 text-[11px] text-muted tabular-nums" title={label}>
    <span class="truncate" aria-hidden="true">{t("git.fileCount", { count: files })}</span>
    {#if c.insertions || c.deletions}
      <span dir="ltr" class="shrink-0 font-mono" aria-hidden="true">+{c.insertions} −{c.deletions}</span>
    {/if}
    <span class="sr-only">{label}</span>
  </span>
{/if}
