<script lang="ts">
  import { onDestroy } from "svelte";
  import { t } from "../../lib/i18n.svelte";
  import { diffLines } from "./diff";
  import { toLf } from "./util";

  export interface SelectedDiffLine {
    side: "left" | "right";
    /** 1-based line number */
    line: number;
    text: string;
  }

  type DiffMode = "split" | "unified";
  const MODE_KEY = "xaxa.diffMode";
  const WRAP_KEY = "xaxa.diffWrap";

  function readStorage(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeStorage(key: string, value: string): void {
    try {
      localStorage.setItem(key, value);
    } catch {
      // ignore storage failures (private mode / quota)
    }
  }

  let {
    before,
    after,
    beforeLabel,
    afterLabel,
    selectedLine = null,
    onSelectLine,
    fill = false,
  }: {
    before: string;
    after: string;
    beforeLabel: string;
    afterLabel: string;
    selectedLine?: SelectedDiffLine | null;
    onSelectLine?: (sel: SelectedDiffLine) => void;
    /** In a column of a set height (from md on): the lines take what is left of it */
    fill?: boolean;
  } = $props();

  type Item = { gap: false; old: number | null; new: number | null; changed: boolean } | { gap: true; old: number; count: number };
  type UnifiedRow =
    | { gap: true; old: number; count: number }
    | { gap: false; kind: "context" | "removed" | "added"; old: number | null; new: number | null; text: string; noEol: boolean };

  // Unified + wrapped by default; an explicit choice saved by the user is kept.
  let mode = $state<DiffMode>(readStorage(MODE_KEY) === "split" ? "split" : "unified");
  let wrap = $state(readStorage(WRAP_KEY) !== "0");

  function setMode(next: DiffMode): void {
    mode = next;
    writeStorage(MODE_KEY, next);
  }

  function toggleWrap(): void {
    wrap = !wrap;
    writeStorage(WRAP_KEY, wrap ? "1" : "0");
  }

  const paneHeight = $derived(fill ? "max-h-[60vh] md:max-h-none md:min-h-0" : "max-h-[60vh]");
  const diff = $derived(diffLines(toLf(before), toLf(after)));
  const noBom = (s: string): string => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
  // The same lines, different bytes: say what differs instead of a bare "0 added, 0 removed"
  const formatOnly = $derived(
    diff.tooLarge || diff.added || diff.removed || before === after ? null : noBom(before) === noBom(after) ? "diff.bomOnly" : "diff.eolOnly",
  );
  // Expanded unchanged regions, keyed by their first old line
  let expanded = $state<number[]>([]);
  $effect(() => {
    void before;
    void after;
    expanded = [];
  });
  // shortcut: every line ends up in the page (no virtualization); fine for review-sized files, virtualize if scrolling a huge one lags.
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

  // Group contiguous removed lines before contiguous added lines within each changed block (standard unified diff order)
  const unifiedItems = $derived.by(() => {
    const out: UnifiedRow[] = [];
    const eolDiffers = diff.oldNoEol !== diff.newNoEol;
    let i = 0;
    while (i < items.length) {
      const item = items[i];
      if (item.gap) {
        out.push(item);
        i++;
        continue;
      }
      if (!item.changed) {
        const text = item.new !== null ? (diff.newLines[item.new] ?? "") : (diff.oldLines[item.old!] ?? "");
        out.push({ gap: false, kind: "context", old: item.old, new: item.new, text, noEol: false });
        i++;
        continue;
      }
      const removed: UnifiedRow[] = [];
      const added: UnifiedRow[] = [];
      while (i < items.length) {
        const cur = items[i];
        if (cur.gap || !cur.changed) break;
        if (cur.old !== null) {
          removed.push({
            gap: false,
            kind: "removed",
            old: cur.old,
            new: null,
            text: diff.oldLines[cur.old] ?? "",
            noEol: eolDiffers && diff.oldNoEol && cur.old === diff.oldLines.length - 1,
          });
        }
        if (cur.new !== null) {
          added.push({
            gap: false,
            kind: "added",
            old: null,
            new: cur.new,
            text: diff.newLines[cur.new] ?? "",
            noEol: eolDiffers && diff.newNoEol && cur.new === diff.newLines.length - 1,
          });
        }
        i++;
      }
      out.push(...removed, ...added);
    }
    return out;
  });

  /** Rows drawn so far: the first screens at once, the rest in steps, so a long file does not block the next click */
  const FIRST_ROWS = 200;
  let drawn = $state(FIRST_ROWS);
  $effect(() => {
    if (drawn >= Math.max(items.length, unifiedItems.length)) return;
    const timer = setTimeout(() => (drawn += 400), 16);
    return () => clearTimeout(timer);
  });

  let leftPane: HTMLElement | undefined = $state();
  let rightPane: HTMLElement | undefined = $state();
  let ignoreSide: "left" | "right" | null = null;
  let ignoreRaf: number | null = null;

  function clearIgnoreScroll() {
    ignoreSide = null;
    if (ignoreRaf !== null) {
      cancelAnimationFrame(ignoreRaf);
      ignoreRaf = null;
    }
  }

  onDestroy(clearIgnoreScroll);

  function syncScroll(side: "left" | "right", el: HTMLElement) {
    if (ignoreSide === side) {
      clearIgnoreScroll();
      return;
    }
    const other = side === "left" ? rightPane : leftPane;
    if (!other) return;
    if (other.scrollTop === el.scrollTop && other.scrollLeft === el.scrollLeft) return;
    clearIgnoreScroll();
    ignoreSide = side === "left" ? "right" : "left";
    other.scrollTop = el.scrollTop;
    other.scrollLeft = el.scrollLeft;
    ignoreRaf = requestAnimationFrame(() => {
      ignoreRaf = null;
      ignoreSide = null;
    });
  }

  function itemKey(item: { gap: true; old: number } | { gap: false; old: number | null; new: number | null }): string {
    return item.gap ? `g:${item.old}` : `${item.old}:${item.new}`;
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

{#snippet splitCell(side: "left" | "right", item: Extract<Item, { gap: false }>, wrapped: boolean)}
  {@const added = side === "right"}
  {@const lines = added ? diff.newLines : diff.oldLines}
  {@const noEol = added ? diff.newNoEol : diff.oldNoEol}
  {@const n = added ? item.new : item.old}
  {#if n === null}
    <div class="{wrapped ? 'min-h-5' : 'h-5'} bg-surface/60"></div>
  {:else}
    {@const isSelected = selectedLine?.side === side && selectedLine.line === n + 1}
    {@const lineClass = `flex ${wrapped ? "min-h-5 min-w-0 items-start" : "h-5 min-w-max"} ${
      isSelected
        ? "bg-primary-500/15 ring-1 ring-inset ring-primary-500"
        : item.changed
          ? added
            ? "bg-success/10 text-success"
            : "bg-danger/10 text-danger"
          : ""
    }`}
    {#if onSelectLine}
      <button
        type="button"
        class="{lineClass} w-full cursor-pointer text-start hover:bg-wash focus-visible:-outline-offset-2"
        aria-pressed={isSelected}
        data-diff-line="{side}:{n + 1}"
        onclick={() => onSelectLine({ side, line: n + 1, text: lines[n] ?? "" })}
      >
        <span aria-hidden="true" class="w-9 shrink-0 select-none pe-1.5 text-end tabular-nums text-muted">{n + 1}</span>
        <span class="w-3.5 shrink-0 select-none">{item.changed ? (added ? "+" : "−") : ""}</span>
        <span dir="auto" class="{wrapped ? 'min-w-0 flex-1 whitespace-pre-wrap break-words' : 'whitespace-pre'} pe-3 [tab-size:2]"
          >{lines[n] || " "}</span
        >
        <!-- Only when the sides differ in it: two texts without a final newline (a snippet) need no note -->
        {#if item.changed && noEol && diff.oldNoEol !== diff.newNoEol && n === lines.length - 1}
          <span class="shrink-0 pe-3 text-muted">{t("diff.noEol")}</span>
        {/if}
      </button>
    {:else}
      <div class={lineClass}>
        <span aria-hidden="true" class="w-9 shrink-0 select-none pe-1.5 text-end tabular-nums text-muted">{n + 1}</span>
        <span class="w-3.5 shrink-0 select-none">{item.changed ? (added ? "+" : "−") : ""}</span>
        <span dir="auto" class="{wrapped ? 'min-w-0 flex-1 whitespace-pre-wrap break-words' : 'whitespace-pre'} pe-3 [tab-size:2]"
          >{lines[n] || " "}</span
        >
        <!-- Only when the sides differ in it: two texts without a final newline (a snippet) need no note -->
        {#if item.changed && noEol && diff.oldNoEol !== diff.newNoEol && n === lines.length - 1}
          <span class="shrink-0 pe-3 text-muted">{t("diff.noEol")}</span>
        {/if}
      </div>
    {/if}
  {/if}
{/snippet}

{#snippet pane(side: "left" | "right", title: string)}
  {@const added = side === "right"}
  <section aria-label={title} class="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-page">
    <h3 class="shrink-0 border-b border-line bg-surface px-3 py-1.5 text-xs font-medium text-fg-2">{title}</h3>
    <!-- Scrollable panes take focus so keyboard users can scroll them (WCAG 2.1.1) -->
    {#if diff.tooLarge}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <pre
        dir="ltr"
        tabindex="0"
        class="{paneHeight} overflow-auto p-3 text-xs [tab-size:2] focus-visible:-outline-offset-2"
        {@attach bindPane(side)}
        onscroll={(e) => syncScroll(side, e.currentTarget)}
      >{added ? after : before}</pre>
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="{paneHeight} overflow-auto py-1.5 font-mono text-xs leading-5 focus-visible:-outline-offset-2"
        dir="ltr"
        tabindex="0"
        role="group"
        aria-label={title}
        {@attach bindPane(side)}
        onscroll={(e) => syncScroll(side, e.currentTarget)}
      >
        {#each items.slice(0, drawn) as item (itemKey(item))}
          {#if item.gap}
            {#if added}
              <div aria-hidden="true" dir="auto" class="h-6 bg-surface px-2 font-sans leading-6 text-muted">
                {t("diff.unchanged", { count: item.count })}
              </div>
            {:else}
              <button
                type="button"
                dir="auto"
                class="block h-6 w-full bg-surface px-2 text-start font-sans leading-6 text-muted hover:text-fg-2 focus-visible:-outline-offset-2"
                title={t("diff.expand")}
                onclick={() => expanded.push(item.old)}
              >
                {t("diff.unchanged", { count: item.count })}
              </button>
            {/if}
          {:else}
            {@render splitCell(side, item, false)}
          {/if}
        {/each}
      </div>
    {/if}
  </section>
{/snippet}

<div class="flex min-h-0 flex-col">
  <div class="mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2">
    {#if diff.tooLarge}
      <p role="status" class="rounded-lg border border-warn-line bg-warn-soft p-3 text-sm text-warn-fg">{t("diff.tooLarge")}</p>
    {:else if formatOnly}
      <p role="status" class="text-xs text-muted">{t(formatOnly)}</p>
    {:else}
      <p role="status" class="text-xs text-muted">{t("diff.summary", { added: diff.added, removed: diff.removed })}</p>
    {/if}
    {#if !diff.tooLarge}
      <div class="flex items-center gap-1.5 text-[11px]">
        <div role="group" aria-label={t("diff.viewMode")} class="inline-flex overflow-hidden rounded-md border border-line bg-surface">
          <button
            type="button"
            class="px-2 py-0.5 transition-colors focus-visible:-outline-offset-2 {mode === 'split'
              ? 'bg-wash font-medium text-fg'
              : 'text-muted hover:text-fg-2'}"
            aria-pressed={mode === "split"}
            onclick={() => setMode("split")}
          >
            {t("diff.split")}
          </button>
          <button
            type="button"
            class="border-s border-line px-2 py-0.5 transition-colors focus-visible:-outline-offset-2 {mode === 'unified'
              ? 'bg-wash font-medium text-fg'
              : 'text-muted hover:text-fg-2'}"
            aria-pressed={mode === "unified"}
            onclick={() => setMode("unified")}
          >
            {t("diff.unified")}
          </button>
        </div>
        <button
          type="button"
          class="rounded-md border border-line px-2 py-0.5 transition-colors focus-visible:-outline-offset-2 {wrap
            ? 'bg-wash font-medium text-fg'
            : 'bg-surface text-muted hover:text-fg-2'}"
          aria-pressed={wrap}
          onclick={toggleWrap}
        >
          {t("diff.wrap")}
        </button>
      </div>
    {/if}
  </div>

  {#if diff.tooLarge || (mode === "split" && !wrap)}
    <div class="grid min-h-0 gap-3 md:grid-cols-2 md:grid-rows-[minmax(0,1fr)]">
      {@render pane("left", beforeLabel)}
      {@render pane("right", afterLabel)}
    </div>
  {:else if mode === "split" && wrap}
    <!-- Wrapped split view: a single 2-column grid keeps left and right rows vertically aligned even when lines wrap -->
    <section aria-label={`${beforeLabel} / ${afterLabel}`} class="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-page">
      <div class="grid shrink-0 grid-cols-2 border-b border-line bg-surface text-xs font-medium text-fg-2" dir="ltr">
        <h3 class="truncate border-e border-line px-3 py-1.5" dir="auto">{beforeLabel}</h3>
        <h3 class="truncate px-3 py-1.5" dir="auto">{afterLabel}</h3>
      </div>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="{paneHeight} overflow-y-auto py-1.5 font-mono text-xs leading-5 focus-visible:-outline-offset-2"
        dir="ltr"
        role="group"
        aria-label={`${beforeLabel} / ${afterLabel}`}
        tabindex="0"
      >
        {#each items.slice(0, drawn) as item (itemKey(item))}
          {#if item.gap}
            <button
              type="button"
              dir="auto"
              class="block h-6 w-full bg-surface px-2 text-start font-sans leading-6 text-muted hover:text-fg-2 focus-visible:-outline-offset-2"
              title={t("diff.expand")}
              onclick={() => expanded.push(item.old)}
            >
              {t("diff.unchanged", { count: item.count })}
            </button>
          {:else}
            <div class="grid grid-cols-2">
              <div class="min-w-0 border-e border-line/60">{@render splitCell("left", item, true)}</div>
              <div class="min-w-0">{@render splitCell("right", item, true)}</div>
            </div>
          {/if}
        {/each}
      </div>
    </section>
  {:else}
    <!-- Unified view: single full-width pane with dual line-number gutters -->
    <section aria-label={`${beforeLabel} → ${afterLabel}`} class="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-page">
      <h3 class="shrink-0 border-b border-line bg-surface px-3 py-1.5 text-xs font-medium text-fg-2">
        {beforeLabel} → {afterLabel}
      </h3>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="{paneHeight} overflow-auto py-1.5 font-mono text-xs leading-5 focus-visible:-outline-offset-2"
        dir="ltr"
        tabindex="0"
        role="group"
        aria-label={`${beforeLabel} → ${afterLabel}`}
      >
        {#each unifiedItems.slice(0, drawn) as row (itemKey(row))}
          {#if row.gap}
            <button
              type="button"
              dir="auto"
              class="block h-6 w-full bg-surface px-2 text-start font-sans leading-6 text-muted hover:text-fg-2 focus-visible:-outline-offset-2"
              title={t("diff.expand")}
              onclick={() => expanded.push(row.old)}
            >
              {t("diff.unchanged", { count: row.count })}
            </button>
          {:else}
            {@const side = row.kind === "removed" ? "left" : "right"}
            {@const lineNo = side === "left" ? (row.old ?? 0) + 1 : (row.new ?? 0) + 1}
            {@const isSelected = selectedLine?.side === side && selectedLine.line === lineNo}
            {@const marker = row.kind === "added" ? "+" : row.kind === "removed" ? "−" : ""}
            {@const rowClass = `flex ${wrap ? "min-h-5 min-w-0 items-start" : "h-5 min-w-max"} ${
              isSelected
                ? "bg-primary-500/15 ring-1 ring-inset ring-primary-500"
                : row.kind === "added"
                  ? "bg-success/10 text-success"
                  : row.kind === "removed"
                    ? "bg-danger/10 text-danger"
                    : ""
            }`}
            {#if onSelectLine}
              <button
                type="button"
                class="{rowClass} w-full cursor-pointer text-start hover:bg-wash focus-visible:-outline-offset-2"
                aria-pressed={isSelected}
                data-diff-line="{side}:{lineNo}"
                onclick={() => onSelectLine({ side, line: lineNo, text: row.text })}
              >
                <span aria-hidden="true" class="w-9 shrink-0 select-none pe-1.5 text-end tabular-nums text-fg-3"
                  >{row.old !== null ? row.old + 1 : ""}</span
                >
                <span aria-hidden="true" class="w-9 shrink-0 select-none pe-1.5 text-end tabular-nums text-fg-3"
                  >{row.new !== null ? row.new + 1 : ""}</span
                >
                <span class="w-4 shrink-0 select-none">{marker}</span>
                <span dir="auto" class="{wrap ? 'min-w-0 flex-1 whitespace-pre-wrap break-words' : 'whitespace-pre'} pe-3 [tab-size:2]"
                  >{row.text || " "}</span
                >
                {#if row.noEol}
                  <span class="shrink-0 pe-3 text-muted">{t("diff.noEol")}</span>
                {/if}
              </button>
            {:else}
              <div class={rowClass}>
                <span aria-hidden="true" class="w-9 shrink-0 select-none pe-1.5 text-end tabular-nums text-fg-3"
                  >{row.old !== null ? row.old + 1 : ""}</span
                >
                <span aria-hidden="true" class="w-9 shrink-0 select-none pe-1.5 text-end tabular-nums text-fg-3"
                  >{row.new !== null ? row.new + 1 : ""}</span
                >
                <span class="w-4 shrink-0 select-none">{marker}</span>
                <span dir="auto" class="{wrap ? 'min-w-0 flex-1 whitespace-pre-wrap break-words' : 'whitespace-pre'} pe-3 [tab-size:2]"
                  >{row.text || " "}</span
                >
                {#if row.noEol}
                  <span class="shrink-0 pe-3 text-muted">{t("diff.noEol")}</span>
                {/if}
              </div>
            {/if}
          {/if}
        {/each}
      </div>
    </section>
  {/if}
</div>
