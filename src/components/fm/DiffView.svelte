<script lang="ts">
  import { t } from "../../lib/i18n.svelte";
  import { diffLines } from "./diff";
  import { toLf } from "./util";

  let {
    before,
    after,
    beforeLabel,
    afterLabel,
  }: { before: string; after: string; beforeLabel: string; afterLabel: string } = $props();

  type Item = { gap: false; old: number | null; new: number | null; changed: boolean } | { gap: true; old: number; count: number };

  const diff = $derived(diffLines(toLf(before), toLf(after)));
  const noBom = (s: string): string => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
  // The same lines, different bytes: say what differs instead of a bare "0 added, 0 removed"
  const formatOnly = $derived(
    diff.tooLarge || diff.added || diff.removed || before === after ? null : noBom(before) === noBom(after) ? "diff.bomOnly" : "diff.eolOnly",
  );
  // Expanded unchanged regions, keyed by their first old line
  let expanded = $state<number[]>([]);
  // shortcut: an expanded region renders every line (no virtualization); fine for review-sized files, virtualize if huge expands lag.
  const items = $derived.by(() => {
    const out: Item[] = [];
    let i = 0;
    let j = 0;
    const unchanged = (end: number) => {
      const count = end - i;
      if (count <= 0) return;
      if (!expanded.includes(i)) out.push({ gap: true, old: i, count });
      else for (let k = 0; k < count; k++) out.push({ gap: false, old: i + k, new: j + k, changed: false });
    };
    for (const h of diff.hunks) {
      unchanged(h.oldStart);
      for (const row of h.rows) out.push({ gap: false, ...row });
      i = h.oldEnd;
      j = h.newEnd;
    }
    unchanged(diff.oldLines.length);
    return out;
  });

  let leftPane: HTMLElement | undefined = $state();
  let rightPane: HTMLElement | undefined = $state();
  let syncingScroll = false;

  function syncScroll(side: "left" | "right", el: HTMLElement) {
    if (syncingScroll) return;
    const other = side === "left" ? rightPane : leftPane;
    if (!other) return;
    syncingScroll = true;
    other.scrollTop = el.scrollTop;
    other.scrollLeft = el.scrollLeft;
    queueMicrotask(() => {
      syncingScroll = false;
    });
  }

  function bindPane(side: "left" | "right") {
    return (el: HTMLElement) => {
      if (side === "left") leftPane = el;
      else rightPane = el;
      return () => {
        if (side === "left" && leftPane === el) leftPane = undefined;
        if (side === "right" && rightPane === el) rightPane = undefined;
      };
    };
  }
</script>

{#snippet pane(side: "left" | "right", title: string)}
  {@const added = side === "right"}
  {@const lines = added ? diff.newLines : diff.oldLines}
  {@const noEol = added ? diff.newNoEol : diff.oldNoEol}
  <section aria-label={title} class="min-w-0 overflow-hidden rounded-lg border border-line bg-page">
    <h3 class="border-b border-line bg-surface px-3 py-2 text-xs font-medium text-fg-2">{title}</h3>
    <!-- Scrollable panes take focus so keyboard users can scroll them (WCAG 2.1.1) -->
    {#if diff.tooLarge}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <pre
        dir="ltr"
        tabindex="0"
        class="max-h-[45vh] overflow-auto p-3 text-xs"
        {@attach bindPane(side)}
        onscroll={(e) => syncScroll(side, e.currentTarget)}
      >{added ? after : before}</pre>
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="max-h-[45vh] overflow-auto py-2 font-mono text-xs leading-5"
        dir="ltr"
        tabindex="0"
        role="group"
        aria-label={title}
        {@attach bindPane(side)}
        onscroll={(e) => syncScroll(side, e.currentTarget)}
      >
        {#each items as item, r (r)}
          {#if item.gap}
            {#if added}
              <div aria-hidden="true" dir="auto" class="h-6 bg-surface px-2 font-sans leading-6 text-muted">
                {t("diff.unchanged", { count: item.count })}
              </div>
            {:else}
              <button
                type="button"
                dir="auto"
                class="block h-6 w-full bg-surface px-2 text-start font-sans leading-6 text-muted hover:text-fg-2"
                title={t("diff.expand")}
                onclick={() => expanded.push(item.old)}
              >
                {t("diff.unchanged", { count: item.count })}
              </button>
            {/if}
          {:else}
            {@const n = added ? item.new : item.old}
            {#if n === null}
              <div class="h-5 bg-surface/60"></div>
            {:else}
              <div
                class="flex h-5 min-w-max {item.changed ? (added ? 'bg-success/10 text-success' : 'bg-danger/10 text-danger') : ''}"
              >
                <span aria-hidden="true" class="w-10 shrink-0 select-none pe-2 text-end tabular-nums text-muted">{n + 1}</span>
                <span class="w-4 shrink-0 select-none">{item.changed ? (added ? "+" : "−") : ""}</span>
                <span dir="auto" class="whitespace-pre pe-3">{lines[n] || " "}</span>
                <!-- Only when the sides differ in it: two texts without a final newline (a snippet) need no note -->
                {#if item.changed && noEol && diff.oldNoEol !== diff.newNoEol && n === lines.length - 1}
                  <span class="pe-3 text-muted">{t("diff.noEol")}</span>
                {/if}
              </div>
            {/if}
          {/if}
        {/each}
      </div>
    {/if}
  </section>
{/snippet}

<div>
  {#if diff.tooLarge}
    <p role="status" class="mb-3 rounded-lg border border-warn-line bg-warn-soft p-3 text-sm text-warn-fg">{t("diff.tooLarge")}</p>
  {:else if formatOnly}
    <p role="status" class="mb-2 text-xs text-muted">{t(formatOnly)}</p>
  {:else}
    <p role="status" class="mb-2 text-xs text-muted">{t("diff.summary", { added: diff.added, removed: diff.removed })}</p>
  {/if}
  <div class="grid gap-3 md:grid-cols-2">
    {@render pane("left", beforeLabel)}
    {@render pane("right", afterLabel)}
  </div>
</div>
