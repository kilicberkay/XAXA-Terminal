<script lang="ts">
  import { capacity, LAYOUTS, sameLayout, setLayout, type Layout, type Tab } from "../lib/app.svelte";
  import { t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";

  let { tab }: { tab: Tab } = $props();

  let open = $state(false);
  const popoverId = `layout-picker-${Math.random().toString(36).slice(2, 8)}`;
  let wrap: HTMLDivElement | undefined = $state();
  let opener: HTMLButtonElement | undefined = $state();
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The panel opened on hover: the following click must not close it */
  let viaHover = false;

  // Opens on hover; closes after a short delay so moving from the button to the panel does not close it
  function show(e: PointerEvent): void {
    clearTimeout(timer);
    if (e.pointerType !== "mouse" || open) return;
    open = true;
    viaHover = true;
  }
  function hide(): void {
    clearTimeout(timer);
    timer = setTimeout(close, 200);
  }
  function close(): void {
    open = viaHover = false;
  }
  function toggle(): void {
    if (viaHover) viaHover = false;
    else open = !open;
  }
  $effect(() => () => clearTimeout(timer));

  const label = (l: Layout): string =>
    l.main
      ? t("terminal.layoutMain", { count: l.rows })
      : capacity(l) === 1
        ? t("terminal.layoutSingle")
        : t("terminal.layoutGrid", { cols: l.cols, rows: l.rows });

  // All cells of the hovered layout are light, the cell under the cursor is dark: the focused pane moves to the clicked cell;
  // keyboard selection does not move it
  function pick(e: MouseEvent, l: Layout): void {
    const cell = (e.target as HTMLElement).closest<HTMLElement>("[data-cell]")?.dataset.cell;
    setLayout(tab, l, cell === undefined ? undefined : Number(cell));
    close();
    opener?.focus();
  }

  function onkeydown(e: KeyboardEvent): void {
    if (e.key !== "Escape" || !open) return;
    e.stopPropagation();
    close();
    opener?.focus();
  }
</script>

<div
  bind:this={wrap}
  class="relative"
  role="presentation"
  onpointerenter={show}
  onpointerleave={hide}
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
    aria-haspopup="true"
    aria-controls={open ? popoverId : undefined}
    onclick={toggle}
  >
    <Icon name="layout-grid" />
  </button>
  {#if open}
    <div id={popoverId} role="group" aria-label={t("terminal.layout")} class="menu absolute end-0 top-full z-30 mt-1 grid w-max min-w-0 grid-cols-5 gap-1.5">
      {#each LAYOUTS as l (label(l))}
        <button
          type="button"
          class="grid h-10 w-14 cursor-pointer gap-0.5 rounded-md border border-line p-0.5 outline-none hover:border-primary-500 focus-visible:border-primary-500 aria-pressed:border-primary-500 [&:focus-visible>span]:bg-primary-500/40 [&:hover>span]:bg-primary-500/40 [&>span:hover]:bg-primary-500!"
          style:grid-template-columns="repeat({l.cols}, minmax(0, 1fr))"
          style:grid-template-rows="repeat({l.rows}, minmax(0, 1fr))"
          aria-label={label(l)}
          title={capacity(l) < tab.panes.length ? `${label(l)} · ${t("terminal.layoutHides", { count: tab.panes.length - capacity(l) })}` : label(l)}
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
