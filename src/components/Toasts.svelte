<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { dismiss, pauseToast, resumeToast, toasts } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";

  let container: HTMLDivElement | undefined = $state();

  $effect(() => {
    const el = container;
    // Hide and reshow the popover on every new toast so it stays above an open <dialog> modal.
    const count = toasts.length;
    const latestId = toasts[count - 1]?.id;
    void latestId;
    if (!el) return;
    try {
      if (count > 0) {
        try {
          el.hidePopover?.();
        } catch {
          // ignore if not open yet
        }
        el.showPopover?.();
      } else {
        el.hidePopover?.();
      }
    } catch {
      // jsdom veya popover desteklemeyen ortamlar
    }
  });
</script>

<div
  bind:this={container}
  popover="manual"
  class="pointer-events-none fixed inset-auto end-4 bottom-10 z-50 m-0 flex max-h-[calc(100vh-6rem)] w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 overflow-y-auto border-0 bg-transparent p-0"
>
  {#each toasts.slice(-5) as item (item.id)}
    <div
      class="toast pointer-events-auto"
      role={item.kind === "error" ? "alert" : "status"}
      aria-live={item.kind === "error" ? "assertive" : "polite"}
      onpointerenter={() => pauseToast(item.id)}
      onpointerleave={() => resumeToast(item.id)}
      onfocusin={() => pauseToast(item.id)}
      onfocusout={() => resumeToast(item.id)}
    >
      <Icon
        name={item.kind === "error" ? "alert" : item.kind === "success" ? "check" : "info"}
        class="mt-0.5 {item.kind === 'error' ? 'text-danger' : item.kind === 'success' ? 'text-success' : 'text-link'}"
      />
      <span class="sr-only">{t(item.kind === "error" ? "common.toastError" : item.kind === "success" ? "common.toastSuccess" : "common.toastInfo")}</span>
      <p class="min-w-0 flex-1 leading-5 break-words text-fg-2 select-text">{item.message}</p>
      {#if item.action}
        {@const action = item.action}
        <button type="button" class="btn btn-ghost btn-sm shrink-0" onclick={() => { action.run(); dismiss(item.id); }}>{action.label}</button>
      {/if}
      <button type="button" class="btn-icon -my-0.5 -me-1.5 size-6" aria-label={t("common.dismissToast")} onclick={() => dismiss(item.id)}>
        <Icon name="x" size={14} />
      </button>
    </div>
  {/each}
</div>

<style>
  [popover] {
    display: flex;
    margin: 0;
    border: 0;
    padding: 0;
    background: transparent;
    inset: auto;
    inset-inline-end: 1rem;
    bottom: 2.5rem;
  }
</style>
