<script lang="ts">
  import { untrack } from "svelte";
  import { t } from "../lib/i18n.svelte";
  import { dismiss, pauseToast, resumeToast, toast, toasts } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";

  let container: HTMLDivElement | undefined = $state();
  /** Text of the live regions: only the newest toast, cleared again so a re-raised popover does not repeat it */
  let alertText = $state("");
  let statusText = $state("");
  let announced = 0;
  let clearTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => {
    const el = container;
    const latest = toasts.at(-1);
    if (!el || !latest || latest.id <= announced) return;
    announced = latest.id;
    untrack(() => raise(el));
    // Set after the region is in the top layer so the change is announced; not cancelled when the list changes
    setTimeout(() => {
      alertText = statusText = "";
      if (latest.kind === "error") alertText = latest.message;
      else statusText = `${t(latest.kind === "success" ? "common.toastSuccess" : "common.toastInfo")} ${latest.message}`;
      clearTimeout(clearTimer);
      clearTimer = setTimeout(() => (alertText = statusText = ""), 3000);
    }, 50);
  });

  /**
   * The popover stays open (the live regions stay mounted); it is re-shown only to move it above a modal <dialog>
   * opened after it. Popovers are missing in jsdom and older WebViews.
   */
  function raise(el: HTMLElement): void {
    try {
      let open = el.hasAttribute("data-popover-open");
      try {
        open ||= el.matches(":popover-open");
      } catch {
        // selector unknown to this engine
      }
      if (open && !document.querySelector("dialog[open]")) return;
      if (open) el.hidePopover?.();
      el.showPopover?.();
    } catch {
      // jsdom or environments without popover support
    }
  }

  async function copy(message: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(message);
      toast(t("common.copied"), "success");
    } catch {
      toast(t("common.copyFailed"), "error");
    }
  }
</script>

<div
  bind:this={container}
  popover="manual"
  class="pointer-events-none fixed inset-auto end-4 bottom-10 z-50 m-0 flex max-h-[calc(100vh-6rem)] w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 overflow-y-auto border-0 bg-transparent p-0"
>
  {#each toasts.slice(-5) as item (item.id)}
    <div
      class="toast pointer-events-auto"
      role="group"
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
      {#if item.kind === "error"}
        <button
          type="button"
          class="btn-icon -my-0.5 size-6 shrink-0"
          aria-label={t("common.copyMessage")}
          title={t("common.copyMessage")}
          onclick={() => copy(item.message)}
        >
          <Icon name="copy" size={13} />
        </button>
      {/if}
      {#if item.action}
        {@const action = item.action}
        <button type="button" class="btn btn-ghost btn-sm shrink-0" onclick={() => { action.run(); dismiss(item.id); }}>{action.label}</button>
      {/if}
      <button type="button" class="btn-icon -my-0.5 -me-1.5 size-6" aria-label={t("common.dismissToast")} onclick={() => dismiss(item.id, true)}>
        <Icon name="x" size={14} />
      </button>
    </div>
  {/each}
  <div class="sr-only" role="alert">{alertText}</div>
  <div class="sr-only" role="status">{statusText}</div>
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
