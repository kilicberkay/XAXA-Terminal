<script lang="ts">
  import { untrack } from "svelte";
  import { t } from "../lib/i18n.svelte";
  import { actionKeys } from "../lib/leaderKeys";
  import { keyHint } from "../lib/settings.svelte";
  import { actionToast, copyText, dismiss, pauseToast, resumeToast, toasts } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";

  let container: HTMLDivElement | undefined = $state();
  /** Text of the live regions: only the newest toast, cleared again so a re-raised popover does not repeat it */
  let alertText = $state("");
  let statusText = $state("");
  let announced = 0;
  let clearTimer: ReturnType<typeof setTimeout> | undefined;

  let home: HTMLDivElement | undefined = $state();

  /**
   * Everything outside the open modal <dialog> is inert, popovers above it too: a press on a toast there reached the
   * dialog and closed it. The toasts are inside the top dialog while one is open (it has the focus).
   */
  function place(el: HTMLElement): boolean {
    const focused = document.activeElement?.closest<HTMLElement>("dialog[open]");
    if (!focused && el.isConnected && el.parentElement?.matches("dialog[open]")) return false;
    const parent = focused ?? [...document.querySelectorAll<HTMLElement>("dialog[open]")].at(-1) ?? home;
    if (!parent || el.parentElement === parent) return false;
    parent.append(el);
    // The move took the focus away without telling the timers
    for (const x of toasts) resumeToast(x.id, "focus");
    try {
      el.showPopover?.(); // the move closed it
    } catch {
      // as in raise
    }
    return true;
  }
  // A dialog opened or closed while toasts are shown
  $effect(() => {
    const el = container;
    if (!el || !toasts.length) return;
    const watch = new MutationObserver((records) => {
      // The dialog closed and opened again at once: it is above them now
      if (!place(el) && records.some((r) => r.type === "attributes" && r.target === el.parentElement)) raise(el);
    });
    watch.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] });
    return () => watch.disconnect();
  });
  // Not left behind in a dialog
  $effect(() => {
    const el = container;
    return () => el?.remove();
  });

  $effect(() => {
    const el = container;
    const latest = toasts.at(-1);
    if (!el || !latest || latest.id <= announced) return;
    announced = latest.id;
    untrack(() => place(el) || raise(el));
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

  let copiedId = $state<number | null>(null);
  let copyIconTimer: ReturnType<typeof setTimeout> | undefined;

  async function copy(id: number, message: string): Promise<void> {
    if (!(await copyText(message, t("common.copied"), "app"))) return;
    copiedId = id;
    clearTimeout(copyIconTimer);
    copyIconTimer = setTimeout(() => (copiedId = null), 1500);
  }
</script>

<div bind:this={home} class="contents">
<div
  bind:this={container}
  popover="manual"
  class="pointer-events-none fixed inset-auto end-4 bottom-10 z-50 m-0 flex max-h-[calc(100vh-6rem)] w-96 max-w-[calc(100vw-2rem)] flex-col gap-2 overflow-y-auto border-0 bg-transparent p-0"
>
  {#if toasts.length >= 3}
    <div class="pointer-events-auto flex justify-end">
      <button type="button" class="btn btn-xs bg-raised shadow-sm focus-visible:-outline-offset-2" onclick={() => [...toasts].forEach((x) => dismiss(x.id, true))}>
        {t("common.dismissAll")}
      </button>
    </div>
  {/if}
  {#each toasts.slice(-5) as item (item.id)}
    <div
      class="toast group/toast relative overflow-hidden pointer-events-auto"
      role="group"
      onpointerenter={() => pauseToast(item.id)}
      onpointerleave={() => resumeToast(item.id)}
      onfocusin={() => pauseToast(item.id, "focus")}
      onfocusout={() => resumeToast(item.id, "focus")}
    >
      <Icon
        name={item.kind === "error" ? "alert" : item.kind === "success" ? "check" : "info"}
        class="mt-0.5 shrink-0 {item.kind === 'error' ? 'text-danger' : item.kind === 'success' ? 'text-success' : 'text-link'}"
      />
      <span class="sr-only">{t(item.kind === "error" ? "common.toastError" : item.kind === "success" ? "common.toastSuccess" : "common.toastInfo")}</span>
      <div class="min-w-0 flex-1 space-y-1.5">
        <p class="leading-5 break-words text-fg-2 select-text">{item.message}</p>
        {#if item.action}
          {@const action = item.action}
          <div>
            <button type="button" class="btn btn-ghost btn-xs -ms-2 h-6 px-2 text-link" title={item.id === actionToast()?.id ? keyHint(action.label, actionKeys("toastAction")) : undefined} onclick={() => { action.run(); dismiss(item.id); }}>{action.label}</button>
          </div>
        {/if}
      </div>
      {#if item.kind === "error"}
        <button
          type="button"
          class="btn-icon -my-0.5 size-6 shrink-0"
          aria-label={t("common.copyMessage")}
          title={t("common.copyMessage")}
          onclick={() => copy(item.id, item.message)}
        >
          <Icon name={copiedId === item.id ? "check" : "copy"} size={13} class={copiedId === item.id ? "text-success" : ""} />
        </button>
      {/if}
      <button type="button" class="btn-icon -my-0.5 -me-1.5 size-6 shrink-0" aria-label={t("common.dismissToast")} onclick={() => dismiss(item.id, true)}>
        <Icon name="x" size={14} />
      </button>
      {#if item.action && item.durationMs}
        <div
          class="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 origin-left rtl:origin-right bg-primary-500/50 animate-[toast-shrink_linear_forwards] group-hover/toast:[animation-play-state:paused] group-focus-within/toast:[animation-play-state:paused]"
          style:animation-duration="{item.durationMs}ms"
          aria-hidden="true"
        ></div>
      {/if}
    </div>
  {/each}
  <div class="sr-only" role="alert">{alertText}</div>
  <div class="sr-only" role="status">{statusText}</div>
</div>
</div>

<style>
  @keyframes -global-toast-shrink {
    from {
      transform: scaleX(1);
    }
    to {
      transform: scaleX(0);
    }
  }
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
