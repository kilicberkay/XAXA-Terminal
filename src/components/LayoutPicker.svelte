<script module lang="ts">
  import { capacity, type Layout } from "../lib/app.svelte";
  import { t } from "../lib/i18n.svelte";

  export const layoutLabel = (l: Layout): string =>
    l.main
      ? t("terminal.layoutMain", { count: l.rows })
      : capacity(l) === 1
        ? t("terminal.layoutSingle")
        : t("terminal.layoutGrid", { cols: l.cols, rows: l.rows });
</script>

<script lang="ts">
  import { tick } from "svelte";
  import { LAYOUTS, sameLayout, setLayout, type Tab } from "../lib/app.svelte";
  import { isRtl } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";

  let { tab }: { tab: Tab } = $props();

  const COLS = 5;
  let open = $state(false);
  const popoverId = `layout-picker-${Math.random().toString(36).slice(2, 8)}`;
  let wrap: HTMLDivElement | undefined = $state();
  let opener: HTMLButtonElement | undefined = $state();
  let panel: HTMLDivElement | undefined = $state();
  /** Roving tabindex: the grid is one tab stop, on the last focused cell (first: the current layout) */
  let rove = $state(0);
  const current = $derived(Math.max(0, LAYOUTS.findIndex((l) => sameLayout(l, tab.layout))));

  function close(): void {
    open = false;
  }
  function toggle(): void {
    if (open) close();
    else void focusCell();
  }
  // Opens only on click, Enter/Space (a click) or ArrowDown: not on focus, so tabbing past it does not pop it up
  function backToOpener(): void {
    opener?.focus();
  }

  // The toolbar can wrap and put the button near either edge: the panel is moved back into the window.
  // 10 px: it is measured while its opening animation still draws it 3% smaller
  $effect(() => {
    if (!panel) return;
    const r = panel.getBoundingClientRect();
    const by = Math.max(10 - r.left, Math.min(0, window.innerWidth - 10 - r.right));
    if (by) panel.style.translate = `${by}px`;
  });

  const cells = (): HTMLButtonElement[] => (panel ? [...panel.querySelectorAll<HTMLButtonElement>("button")] : []);

  async function focusCell(): Promise<void> {
    open = true;
    rove = current;
    await tick();
    cells()[rove]?.focus();
  }

  // All cells of the hovered layout are light, the cell under the cursor is dark: the focused pane moves to the clicked cell.
  // A keyboard pick (no cell under a pointer) keeps the focused pane where it fits, like a click on the button's edge.
  function pick(e: MouseEvent, l: Layout): void {
    const cell = (e.target as HTMLElement).closest<HTMLElement>("[data-cell]")?.dataset.cell;
    setLayout(tab, l, cell === undefined ? undefined : Number(cell));
    close();
    backToOpener();
  }

  function onkeydown(e: KeyboardEvent): void {
    if (e.key === "Escape" && open) {
      e.stopPropagation();
      close();
      backToOpener();
      return;
    }
    if (e.target === opener) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        void focusCell();
      }
      return;
    }
    // Arrow keys move in the 5-column grid (mirrored in RTL), Home/End go to the first/last layout
    const list = cells();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    const fwd = isRtl() ? "ArrowLeft" : "ArrowRight";
    const back = isRtl() ? "ArrowRight" : "ArrowLeft";
    const step: Record<string, number> = { [fwd]: 1, [back]: -1, ArrowDown: COLS, ArrowUp: -COLS };
    let next: number;
    if (e.key in step) next = i + step[e.key];
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = list.length - 1;
    else return;
    e.preventDefault();
    if (next < 0 && e.key === "ArrowUp") return backToOpener();
    list[next]?.focus();
  }
</script>

<div
  bind:this={wrap}
  class="relative"
  role="presentation"
  onfocusout={(e) => {
    if (!wrap?.contains(e.relatedTarget as Node | null)) close();
  }}
  {onkeydown}
>
  <button
    bind:this={opener}
    type="button"
    class="btn-icon"
    aria-label={t("terminal.layout")}
    title={t("terminal.layout")}
    aria-expanded={open}
    aria-haspopup="dialog"
    aria-controls={open ? popoverId : undefined}
    onclick={toggle}
  >
    <Icon name="layout-grid" />
  </button>
  {#if open}
    <div
      bind:this={panel}
      id={popoverId}
      role="dialog"
      aria-label={t("terminal.layout")}
      class="menu absolute end-0 top-full z-30 mt-1 grid w-max min-w-0 grid-cols-5 gap-1.5"
    >
      {#each LAYOUTS as l, i (layoutLabel(l))}
        <button
          type="button"
          tabindex={i === rove ? 0 : -1}
          onfocus={() => (rove = i)}
          class="grid h-10 w-14 cursor-pointer gap-0.5 rounded-md border border-line p-0.5 outline-none hover:border-primary-500 focus-visible:border-primary-500 aria-pressed:border-primary-500 [&:focus-visible>span]:bg-primary-500/40 [&:hover>span]:bg-primary-500/40 [&>span:hover]:bg-primary-500!"
          style:grid-template-columns="repeat({l.cols}, minmax(0, 1fr))"
          style:grid-template-rows="repeat({l.rows}, minmax(0, 1fr))"
          aria-label={layoutLabel(l)}
          title={capacity(l) < tab.panes.length ? `${layoutLabel(l)} · ${t("terminal.layoutHides", { count: tab.panes.length - capacity(l) })}` : layoutLabel(l)}
          aria-pressed={sameLayout(l, tab.layout)}
          onclick={(e) => pick(e, l)}
        >
          {#each { length: capacity(l) }, i (i)}
            <span data-cell={i} class="rounded-sm bg-muted/40 transition-colors" style:grid-row={l.main && i === 0 ? "1 / -1" : null}></span>
          {/each}
        </button>
      {/each}
    </div>
  {/if}
</div>
