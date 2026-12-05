<script lang="ts">
  import { externalEdits, stopExternal, type ExternalEdit } from "../../lib/externalEdits.svelte";
  import { api, type ExternalEditPreview } from "../../lib/api";
  import { app } from "../../lib/app.svelte";
  import { has, locale, t, type Params } from "../../lib/i18n.svelte";
  import { errorText, toast } from "../../lib/toast.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";
  import { reviewLines } from "./util";

  const label = (key: string, fallback: string, params?: Params) =>
    has(key) ? t(key, params) : fallback;

  let { connId }: { connId?: string } = $props();

  const list = $derived(externalEdits.filter((x) => connId ? x.connId === connId && !x.offline : x.offline));
  const timeFmt = $derived(new Intl.DateTimeFormat(locale(), { timeStyle: "medium" }));
  let selected = $state<ExternalEdit | null>(null);
  let preview = $state<ExternalEditPreview | null>(null);
  let open = $state(false);
  let busy = $state(false);
  let error = $state<string | null>(null);
  let discard = $state<ExternalEdit | null>(null);
  let discardOpen = $state(false);
  let request = 0;
  let leftPane: HTMLElement | undefined = $state();
  let rightPane: HTMLElement | undefined = $state();
  let syncingScroll = false;
  const conflict = $derived(preview !== null && preview.remote !== null && preview.remote !== preview.baseline);
  const noChanges = $derived(preview !== null && !conflict && !preview.issue && preview.remote != null && preview.draft === preview.baseline);
  const canSave = $derived(!busy && !conflict && preview?.remote != null && preview.draft !== preview.baseline);
  const comparison = $derived(preview && reviewLines(preview.remote ?? preview.baseline, preview.draft));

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

  $effect(() => {
    if (app.vault === "locked") {
      if (open) closeReview();
      if (discardOpen) discardOpen = false;
    }
  });

  function closeReview() {
    request++;
    open = false;
    selected = null;
    preview = null;
    error = null;
    busy = false;
  }

  async function loadReview(edit: ExternalEdit) {
    const current = ++request;
    selected = edit;
    preview = null;
    error = null;
    open = true;
    busy = true;
    try {
      const result = await api.externalEditPreview(edit.editId);
      if (request === current) preview = result;
    } catch (e) {
      if (request === current) error = errorText(e);
    } finally {
      if (request === current) busy = false;
    }
  }

  async function saveReview() {
    if (!selected || !preview || !canSave) return;
    const edit = selected;
    const current = ++request;
    busy = true;
    error = null;
    try {
      await api.externalEditSaveReview(edit.editId, preview.draft);
      if (request === current) closeReview();
    } catch (e) {
      if (request !== current) return;
      await loadReview(edit);
      if (request === current + 1) error = errorText(e);
    } finally {
      if (request === current) busy = false;
    }
  }

  async function copyDraft() {
    if (!preview) return;
    try {
      await navigator.clipboard.writeText(preview.draft);
      toast(label("fmEditor.reviewCopied", "Copied"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function stop(edit: ExternalEdit) {
    if (!edit.review) return void stopExternal(edit.editId);
    discard = edit;
    discardOpen = true;
  }

  function statusText(x: ExternalEdit): string {
    if (x.offline) return t("fmEditor.reviewOffline");
    if (x.status === "draft") return t("fmEditor.reviewPending");
    if (x.status === "uploading") return t("fmEditor.extUploading");
    if (x.status === "error") return t("fmEditor.extError", { error: x.message ?? t("fmEditor.extUnknown") });
    if (x.status === "uploaded" && x.savedAt) return t("fmEditor.extSavedAt", { time: timeFmt.format(x.savedAt) });
    return t("fmEditor.extOpened");
  }
</script>

{#if list.length}
  <section class="shrink-0 border-t border-line bg-surface text-xs" aria-label={t("fmEditor.extListLabel")}>
    <div class="px-2 pt-2 pb-1">
      <h3 class="eyebrow">{t(connId ? "fmEditor.extTitle" : "fmEditor.reviewOfflineTitle")}</h3>
      {#if list.some((edit) => !edit.review)}
        <p class="mt-0.5 text-[11px] leading-4 text-muted">{t("fmEditor.extHelp")}</p>
      {/if}
    </div>
    <ul class="max-h-28 overflow-auto" aria-live="polite">
      {#each list as x (x.editId)}
        <li class="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1">
          <div class="flex min-w-0 flex-1 basis-36 items-center gap-2">
            <Icon name="edit" size={14} class="shrink-0 text-muted" />
            <span class="min-w-0 flex-1 truncate text-fg-2" dir="auto" title={x.remotePath}>{x.name}</span>
            <span
              class="max-w-[50%] shrink-0 truncate {x.status === 'error'
                ? 'text-danger'
                : x.status === 'uploaded'
                  ? 'text-success'
                  : 'text-muted'}"
              title={statusText(x)}
            >
              {statusText(x)}
            </span>
          </div>
          <div class="flex max-w-full flex-wrap items-center gap-1">
            {#if x.review}
              <button type="button" class="btn btn-ghost btn-xs" onclick={() => void loadReview(x)}>
                {t("fmEditor.reviewInspect")}
              </button>
            {/if}
            <button
              type="button"
              class="btn btn-ghost btn-xs"
              aria-label={x.review ? `${t("fmEditor.reviewDiscard")} ${x.name}` : t("fmEditor.extStopLabel", { name: x.name })}
              title={x.review ? label("fmEditor.reviewDiscardTitle", "Discard local draft without saving to server") : t("fmEditor.extStopTitle")}
              onclick={() => stop(x)}
            >
              {t(x.review ? "fmEditor.reviewDiscard" : "fmEditor.extStop")}
            </button>
          </div>
        </li>
      {/each}
    </ul>
  </section>
{/if}

{#snippet textPane(side: "left" | "right", title: string, text: string, lines: { text: string; changed: boolean }[] | undefined, added: boolean)}
  <section aria-label={title} class="min-w-0 overflow-hidden rounded-lg border border-line bg-page">
    <h3 class="border-b border-line bg-surface px-3 py-2 text-xs font-medium text-fg-2">{title}</h3>
    {#if lines}
      <div
        class="max-h-[45vh] overflow-auto py-2 font-mono text-xs"
        dir="ltr"
        {@attach bindPane(side)}
        onscroll={(e) => syncScroll(side, e.currentTarget)}
      >
        {#each lines as line, i (i)}
          <div class="flex min-w-max {line.changed ? (added ? 'bg-success/10 text-success' : 'bg-danger/10 text-danger') : ''}">
            <span aria-hidden="true" class="w-10 shrink-0 select-none pe-2 text-end tabular-nums text-muted">{i + 1}</span>
            <span class="w-4 shrink-0 select-none">{line.changed ? (added ? '+' : '−') : ''}</span>
            <span class="whitespace-pre pe-3">{line.text || ' '}</span>
          </div>
        {/each}
      </div>
    {:else}
      <pre
        dir="ltr"
        class="max-h-[45vh] overflow-auto p-3 text-xs"
        {@attach bindPane(side)}
        onscroll={(e) => syncScroll(side, e.currentTarget)}
      >{text}</pre>
    {/if}
  </section>
{/snippet}

<Modal bind:open title={t("fmEditor.reviewTitle")} width="max-w-5xl" onclose={closeReview}>
  {#if selected}
    <p dir="auto" class="mb-3 break-all font-mono text-xs text-muted">{selected.remotePath}</p>
  {/if}
  {#if error || preview?.issue || conflict}
    <p role="alert" class="mb-3 rounded-lg border border-warn-line bg-warn-soft p-3 text-sm text-warn-fg">
      {error ?? (preview?.issue ? errorText(preview.issue) : t("fmEditor.reviewConflict"))}
    </p>
  {/if}
  {#if preview}
    <div class="grid gap-3 md:grid-cols-2">
      {@render textPane("left", t(preview.remote === null ? "fmEditor.reviewBaseline" : "fmEditor.reviewRemote"), preview.remote ?? preview.baseline, comparison?.oldLines, false)}
      {@render textPane("right", t("fmEditor.reviewDraft"), preview.draft, comparison?.newLines, true)}
    </div>
    {#if conflict}
      <details class="mt-3">
        <summary class="cursor-pointer text-sm text-fg-2">{t("fmEditor.reviewBaseline")}</summary>
        <pre dir="ltr" class="mt-2 max-h-52 overflow-auto rounded-lg border border-line bg-page p-3 text-xs">{preview.baseline}</pre>
      </details>
    {/if}
  {:else if busy}
    <p role="status" class="empty py-8"><Icon name="refresh" class="animate-spin" />{t("fm.loading")}</p>
  {/if}
  {#snippet footer()}
    {#if noChanges}
      <span class="me-auto text-xs text-muted">{label("fmEditor.reviewNoChanges", "No changes detected yet")}</span>
    {/if}
    <button type="button" class="btn btn-ghost btn-sm" disabled={!preview} onclick={() => void copyDraft()}>{t("fmEditor.reviewCopy")}</button>
    <button type="button" class="btn btn-sm" disabled={busy || !selected} onclick={() => selected && void loadReview(selected)}>{t("fmMenu.refresh")}</button>
    <button type="button" class="btn btn-primary btn-sm" disabled={!canSave} onclick={() => void saveReview()}>
      <Icon name="upload" size={14} />{t(busy && preview ? "fmEditor.saving" : "fmEditor.reviewSend")}
    </button>
  {/snippet}
</Modal>

<Modal bind:open={discardOpen} title={t("fmEditor.reviewDiscard")} onclose={() => (discard = null)}>
  <p>{t("fmEditor.reviewDiscardConfirm")}</p>
  {#if discard}<p dir="auto" class="mt-2 break-all font-mono text-xs text-muted">{discard.remotePath}</p>{/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (discardOpen = false)}>{t("fm.cancel")}</button>
    <button type="button" class="btn btn-danger" onclick={() => {
      if (discard) void stopExternal(discard.editId);
      discardOpen = false;
    }}>{t("fmEditor.reviewDiscard")}</button>
  {/snippet}
</Modal>
