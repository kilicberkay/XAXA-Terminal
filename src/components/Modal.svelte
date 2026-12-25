<script lang="ts">
  import { untrack, type Snippet } from "svelte";
  import { t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";

  let {
    open = $bindable(false),
    title,
    width = "max-w-md",
    flush = false,
    onBeforeClose,
    onclose,
    describedby,
    role,
    children,
    footer,
  }: {
    open?: boolean;
    title: string;
    width?: string;
    flush?: boolean;
    onBeforeClose?: () => boolean;
    onclose?: () => void;
    /** Id of the element that explains the dialog (e.g. a confirmation's body text) */
    describedby?: string;
    /** Optional ARIA role override (e.g. "alertdialog" for urgent approvals); omits role for native dialog semantics */
    role?: "dialog" | "alertdialog";
    children: Snippet;
    footer?: Snippet;
  } = $props();

  const uid = $props.id();
  let dialog: HTMLDialogElement | undefined = $state();
  let body: HTMLDivElement | undefined = $state();
  let backdropDown = false;
  let prevFocus: HTMLElement | null = null;

  function restoreFocus(): void {
    const el = prevFocus;
    prevFocus = null;
    if (!el || !el.isConnected) return;
    // Another dialog keeps the focus, unless this one was opened from it
    if (document.querySelector("dialog[open]") && !el.closest("dialog[open]")) return;
    const active = document.activeElement;
    if (!active || active === document.body || dialog?.contains(active)) {
      el.focus({ preventScroll: true });
    }
  }

  $effect(() => {
    if (!dialog) return;
    if (open && !dialog.open) {
      prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
      focusContent(dialog);
    } else if (!open && dialog.open) {
      dialog.close();
      // Reported here, not from the browser's queued event: by then the dialog may show the next question
      untrack(() => onclose?.());
      restoreFocus();
    }
  });

  $effect(() => () => {
    if (dialog?.open) dialog.close();
    restoreFocus();
  });

  /** showModal focuses the first button (the header's X): start in the content instead, unless something has autofocus */
  function focusContent(d: HTMLDialogElement): void {
    if (d.querySelector("[autofocus]") || !body) return;
    const field = body.querySelector<HTMLElement>(
      "input:not([type=hidden]):not(:disabled), select:not(:disabled), textarea:not(:disabled)",
    );
    (field ?? body).focus();
  }

  function requestClose(): void {
    if (onBeforeClose?.() === false) return;
    open = false;
  }

  /** Chromium lets a page refuse only one Esc, the next one closes the dialog: a guarded dialog takes the key itself */
  function onkeydown(e: KeyboardEvent): void {
    if (!onBeforeClose || e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
    // An Esc in a dialog rendered inside this one is that dialog's
    if ((e.target as Element).closest("dialog") !== dialog) return;
    e.preventDefault();
    // Held down, its repeats would answer the question the first one asked
    if (!e.repeat) requestClose();
  }
</script>

<!-- Native <dialog>: focus trap, Esc and accessibility come from the browser.
     No max-height of its own: the browser's one is below the content's 90vh in a very low window and cut the title off.
     Named by the visible heading; aria-label is the fallback while the content (and the heading) is not rendered. -->
<dialog
  bind:this={dialog}
  role={role === "alertdialog" ? "alertdialog" : undefined}
  aria-label={title}
  aria-labelledby="{uid}-title"
  aria-describedby={describedby}
  class="modal m-auto max-h-none w-[calc(100%-2rem)] {width} overflow-hidden whitespace-normal rounded-xl border border-line bg-surface p-0 text-fg backdrop:bg-black/40 backdrop:backdrop-blur-[2px] dark:backdrop:bg-black/60"
  {onkeydown}
  onpointerdown={(e) => (backdropDown = e.target === dialog)}
  onclick={(e) => {
    if (backdropDown && e.target === dialog) requestClose();
    backdropDown = false;
  }}
  oncancel={(e) => {
    if (e.cancelable && onBeforeClose?.() === false) e.preventDefault();
  }}
  onclose={() => {
    // Only the browser's own close (Esc) is news here; the late event of a close from the code must not touch a reopened or replaced dialog
    if (!open || !dialog || dialog.open) return;
    // Closed without a question (an Esc that never reached onkeydown, e.g. with the focus lost)
    if (onBeforeClose?.() === false) {
      dialog.showModal();
      focusContent(dialog);
      return;
    }
    open = false;
    onclose?.();
    restoreFocus();
  }}
>
  {#if open}
    <div class="flex max-h-[90vh] flex-col overflow-hidden">
      <div class="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-line pe-2 ps-4">
        <h2 id="{uid}-title" class="truncate text-sm font-semibold text-fg-strong" title={title}>{title}</h2>
        <button type="button" class="btn-icon" aria-label={t("common.close")} title={t("common.closeEsc")} onclick={requestClose}>
          <Icon name="x" size={14} />
        </button>
      </div>
      <div bind:this={body} tabindex="-1" class="min-h-0 flex-1 outline-none {flush ? 'flex flex-col overflow-clip' : 'overflow-auto p-4'} text-sm">{@render children()}</div>
      {#if footer}
        <div class="flex shrink-0 flex-wrap justify-end gap-2 border-t border-line bg-page/40 px-4 py-3">{@render footer()}</div>
      {/if}
    </div>
  {/if}
</dialog>
