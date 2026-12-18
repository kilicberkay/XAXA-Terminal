<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { repoChanges } from "../lib/projects.svelte";

  /** Uncommitted changes of a repository root ("3 files +42 −7"); nothing when clean or not known yet */
  let {
    root,
    distro,
    onclick,
    yields = false,
  }: {
    root: string;
    distro: string | null;
    onclick?: (e: MouseEvent) => void;
    /** Short of space, the line counts go (the tooltip has them) */
    yields?: boolean;
  } = $props();

  const c = $derived(repoChanges(root, distro));
  const files = $derived(c ? c.files + c.untracked : 0);
  const conflicts = $derived(c?.conflicts ?? 0);
</script>

{#snippet body(label: string)}
  <span class="shrink-0" aria-hidden="true">{t("git.fileCount", { count: files })}</span>
  {#if c!.insertions || c!.deletions}
    <span dir="ltr" class="flex {yields ? 'order-last flex-wrap' : 'shrink-0'} items-center gap-x-0.5 font-mono" aria-hidden="true">
      <span class="text-success">+{c!.insertions}</span>
      <span class="text-danger">−{c!.deletions}</span>
    </span>
  {/if}
  {#if conflicts > 0}
    <span class="shrink-0 font-mono font-semibold text-warn-fg" aria-hidden="true">!{conflicts}</span>
  {/if}
  <span class="sr-only">{label}</span>
{/snippet}

{#if c && files}
  <!-- The "!n" mark is hidden from screen readers: the label says the conflicts -->
  {@const label = t("git.changesLabel", { files, insertions: c.insertions, deletions: c.deletions }) + (conflicts > 0 ? ` · ${t("git.kind.conflict")}: ${conflicts}` : "")}
  {#if onclick}
    <!-- yields: the line counts wrap onto a second line, which the height cuts off -->
    <button
      type="button"
      class="flex h-6 {yields ? 'min-w-min flex-wrap content-start justify-end' : 'shrink-0'} gap-x-1 overflow-hidden whitespace-nowrap rounded px-1 text-[11px] leading-6 text-muted tabular-nums transition-colors hover:bg-wash-2 hover:text-fg focus-visible:-outline-offset-2"
      title={label}
      onclick={(e) => {
        e.stopPropagation();
        onclick(e);
      }}
      data-git-changes-badge
    >
      {@render body(label)}
    </button>
  {:else}
    <span
      class="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] text-muted tabular-nums"
      title={label}
      data-git-changes-badge
    >
      {@render body(label)}
    </span>
  {/if}
{/if}
