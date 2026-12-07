<script lang="ts">
  import type { Snippet } from "svelte";
  import { t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";

  let {
    open = $bindable(false),
    title,
    width = "max-w-md",
    flush = false,
    onBeforeClose,
    onclose,
    children,
    footer,
  }: {
    open?: boolean;
    title: string;
    width?: string;
    flush?: boolean;
    onBeforeClose?: () => boolean;
    onclose?: () => void;
    children: Snippet;
    footer?: Snippet;
  } = $props();

  let dialog: HTMLDialogElement | undefined = $state();

  $effect(() => {
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  });

  function requestClose(): void {
    if (onBeforeClose?.() === false) return;
    open = false;
  }
</script>

<!-- Native <dialog>: focus trap, Esc and accessibility come from the browser -->
<dialog
  bind:this={dialog}
  aria-label={title}
  class="modal m-auto w-[calc(100%-2rem)] {width} rounded-xl border border-line bg-surface p-0 text-fg backdrop:bg-black/40 backdrop:backdrop-blur-[2px] dark:backdrop:bg-black/60"
  oncancel={(e) => {
    if (onBeforeClose?.() === false) e.preventDefault();
  }}
  onclose={() => {
    open = false;
    onclose?.();
  }}
>
  {#if open}
    <div class="flex max-h-[85vh] flex-col">
      <div class="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-line pe-2 ps-4">
        <h2 class="truncate text-sm font-semibold text-fg-strong" title={title}>{title}</h2>
        <button type="button" class="btn-icon" aria-label={t("common.close")} title={t("common.closeEsc")} onclick={requestClose}>
          <Icon name="x" />
        </button>
      </div>
      <div class="min-h-0 flex-1 {flush ? 'overflow-hidden' : 'overflow-auto p-4'} text-sm">{@render children()}</div>
      {#if footer}
        <div class="flex shrink-0 flex-wrap justify-end gap-2 border-t border-line bg-page/40 px-4 py-3">{@render footer()}</div>
      {/if}
    </div>
  {/if}
</dialog>
