<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import { readStore, writeStore } from "../lib/app.svelte";
  import { isRtl, t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";

  let {
    title,
    onclose,
    actions,
    children,
  }: { title: string; onclose: () => void; actions?: Snippet; children: Snippet } = $props();

  const WIDTH_KEY = "xaxa.drawerWidth";
  const MIN = 280;
  const uid = $props.id();
  const maxWidth = () => Math.max(MIN, Math.round(window.innerWidth * 0.5));
  const clamp = (w: number) => Math.round(Math.max(MIN, Math.min(maxWidth(), w)));

  let width = $state(clamp(Number(readStore(WIDTH_KEY)) || 360));
  let body: HTMLElement | undefined = $state();

  function setWidth(w: number): void {
    width = clamp(w);
    writeStore(WIDTH_KEY, String(width));
  }

  // No focus trap: the drawer is docked next to a live terminal, Tab and clicks must reach it
  onMount(() => {
    const first =
      body?.querySelector<HTMLElement>("input, select, textarea") ??
      body?.querySelector<HTMLElement>('button, a[href], [tabindex]:not([tabindex="-1"])');
    first?.focus();
  });

  function onKey(e: KeyboardEvent): void {
    // Esc in a nested dialog (snippet editor, confirmations) closes only that dialog
    if (e.key !== "Escape" || e.defaultPrevented || (e.target instanceof Element && e.target.closest("dialog"))) return;
    e.preventDefault();
    onclose();
  }

  function startResize(e: PointerEvent): void {
    const el = e.currentTarget as HTMLElement;
    const startX = e.clientX;
    const startW = width;
    el.setPointerCapture?.(e.pointerId);
    // The drawer sits at the end edge: dragging toward the start widens it
    const dir = isRtl() ? 1 : -1;
    const move = (ev: PointerEvent) => (width = clamp(startW + dir * (ev.clientX - startX)));
    const stop = () => {
      setWidth(width);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", stop);
      el.removeEventListener("pointercancel", stop);
      el.removeEventListener("lostpointercapture", stop);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", stop);
    el.addEventListener("pointercancel", stop);
    el.addEventListener("lostpointercapture", stop);
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<aside
  id="app-drawer"
  class="relative flex min-h-0 shrink-0 flex-col border-s border-line bg-surface"
  style:width="{width}px"
  aria-labelledby="{uid}-title"
  onkeydown={onKey}
>
  <!-- A focusable separator is an interactive widget in ARIA (resized with arrow keys) -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <div
    class="absolute inset-y-0 -start-1 z-10 w-2 cursor-col-resize transition-colors hover:bg-primary-500/40 focus-visible:bg-primary-500/60 focus-visible:outline-none"
    role="separator"
    aria-orientation="vertical"
    aria-label={t("drawer.resize")}
    aria-valuenow={width}
    aria-valuemin={MIN}
    aria-valuemax={maxWidth()}
    tabindex="0"
    onpointerdown={startResize}
    onkeydown={(e) => {
      // Toward the start edge widens: left in LTR, right in RTL
      const step = isRtl() ? -20 : 20;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        setWidth(width + step);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        setWidth(width - step);
      }
    }}
  ></div>
  <header class="flex h-9 shrink-0 items-center gap-1 border-b border-line ps-3 pe-1">
    <h2 id="{uid}-title" class="min-w-0 flex-1 truncate text-sm font-medium text-fg-strong">{title}</h2>
    {@render actions?.()}
    <button type="button" class="btn-icon size-7" aria-label={t("drawer.close")} title={t("drawer.close")} onclick={onclose}>
      <Icon name="x" size={14} />
    </button>
  </header>
  <div bind:this={body} class="min-h-0 flex-1 overflow-y-auto">
    {@render children()}
  </div>
</aside>
