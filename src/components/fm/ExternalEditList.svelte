<script lang="ts">
  import { untrack } from "svelte";
  import { externalEdits, overwriteExternal, stopExternal, type ExternalEdit } from "../../lib/externalEdits.svelte";
  import { api, type ExternalEditPreview } from "../../lib/api";
  import { app } from "../../lib/app.svelte";
  import { locale, t } from "../../lib/i18n.svelte";
  import { copyText, errorText } from "../../lib/toast.svelte";
  import Icon from "../Icon.svelte";
  import ConfirmDialog from "../ConfirmDialog.svelte";
  import Modal from "../Modal.svelte";
  import DiffView from "./DiffView.svelte";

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
  let overwrite = $state<ExternalEdit | null>(null);
  let overwriteOpen = $state(false);
  let request = 0;
  let section: HTMLElement | undefined = $state();
  const conflict = $derived(preview !== null && preview.remote !== null && preview.remote !== preview.baseline);
  const noChanges = $derived(preview !== null && !conflict && !preview.issue && preview.remote != null && preview.draft === preview.baseline);
  const canSave = $derived(!busy && !conflict && preview?.remote != null && preview.draft !== preview.baseline);

  $effect(() => {
    if (app.vault === "locked") {
      if (open) closeReview();
      if (discardOpen) discardOpen = false;
      if (overwriteOpen) overwriteOpen = false;
    }
  });

  // An auto upload found the server copy changed: the edit is now a review edit, show its diff once
  $effect(() => {
    const x = list.find((e) => e.conflict);
    void app.activeId;
    // In a hidden tab the dialog would open over another one: it waits for its tab
    if (!x || open || app.vault === "locked" || section?.closest("[inert]")) return;
    delete x.conflict;
    untrack(() => void loadReview(x));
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

  function copyDraft() {
    if (preview) void copyText(preview.draft, t("fmEditor.reviewCopied"), "app");
  }

  function stop(edit: ExternalEdit) {
    // Stopping deletes the local copy: ask when the server may not have the last save
    if (!edit.review && !["error", "blocked", "uploading"].includes(edit.status)) return void stopExternal(edit.editId);
    discard = edit;
    discardOpen = true;
  }

  function statusText(x: ExternalEdit): string {
    if (x.offline) return t("fmEditor.reviewOffline");
    if (x.status === "conflict") return t("fmEditor.extConflict");
    if (x.status === "blocked") return t("fmEditor.extBlocked");
    if (x.status === "draft") return t("fmEditor.reviewPending");
    if (x.status === "uploading") return t("fmEditor.extUploading");
    if (x.status === "error") return t("fmEditor.extError", { error: x.message ?? t("fmEditor.extUnknown") });
    if (x.status === "uploaded" && x.savedAt) return t("fmEditor.extSavedAt", { time: timeFmt.format(x.savedAt) });
    return t("fmEditor.extOpened");
  }
</script>

{#if list.length}
  <section bind:this={section} class="shrink-0 border-t border-line bg-surface text-xs" aria-label={t("fmEditor.extListLabel")}>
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
              class="max-w-[50%] shrink-0 truncate {x.status === 'error' || x.status === 'conflict' || x.status === 'blocked'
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
            {:else if x.status === "blocked"}
              <button
                type="button"
                class="btn btn-danger-outline btn-xs"
                aria-label={t("fmEditor.extOverwriteLabel", { name: x.name })}
                onclick={() => {
                  overwrite = x;
                  overwriteOpen = true;
                }}
              >
                {t("fmEditor.extOverwrite")}
              </button>
            {/if}
            <button
              type="button"
              class="btn btn-ghost btn-xs"
              aria-label={x.review ? `${t("fmEditor.reviewDiscard")} ${x.name}` : t("fmEditor.extStopLabel", { name: x.name })}
              title={x.review ? t("fmEditor.reviewDiscardTitle") : t("fmEditor.extStopTitle")}
              onclick={() => stop(x)}
            >
              {t(x.review ? "fmEditor.reviewDiscard" : x.status === "blocked" ? "fmEditor.extStopEditing" : "fmEditor.extStop")}
            </button>
          </div>
        </li>
      {/each}
    </ul>
  </section>
{/if}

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
    <DiffView
      before={preview.remote ?? preview.baseline}
      after={preview.draft}
      beforeLabel={t(preview.remote === null ? "fmEditor.reviewBaseline" : "fmEditor.reviewRemote")}
      afterLabel={t("fmEditor.reviewDraft")}
    />
    {#if conflict}
      <details class="mt-3">
        <summary class="cursor-pointer text-sm text-fg-2">{t("fmEditor.reviewBaseline")}</summary>
        <pre dir="ltr" class="mt-2 max-h-52 overflow-auto rounded-lg border border-line bg-page p-3 text-xs">{preview.baseline}</pre>
      </details>
    {/if}
  {:else if busy}
    <p role="status" class="empty py-8"><Icon name="refresh" class="animate-spin" />{t("common.loading")}</p>
  {/if}
  {#snippet footer()}
    {#if noChanges}
      <span class="me-auto text-xs text-muted">{t("fmEditor.reviewNoChanges")}</span>
    {/if}
    <button type="button" class="btn btn-ghost btn-sm" disabled={!preview} onclick={copyDraft}>{t("fmEditor.reviewCopy")}</button>
    <button type="button" class="btn btn-sm" disabled={busy || !selected} onclick={() => selected && void loadReview(selected)}>{t("fmMenu.refresh")}</button>
    <button type="button" class="btn btn-primary btn-sm" disabled={!canSave} onclick={() => void saveReview()}>
      <Icon name="upload" size={14} />{t(busy && preview ? "fmEditor.saving" : "fmEditor.reviewSend")}
    </button>
  {/snippet}
</Modal>

<ConfirmDialog
  bind:open={discardOpen}
  title={t("fmEditor.reviewDiscard")}
  action={t("fmEditor.reviewDiscard")}
  onconfirm={() => {
    if (discard) void stopExternal(discard.editId);
    discardOpen = false;
  }}
  onclose={() => (discard = null)}
>
  <p>{t("fmEditor.reviewDiscardConfirm")}</p>
  {#if discard}<p dir="auto" class="mt-2 break-all font-mono text-xs text-muted">{discard.remotePath}</p>{/if}
</ConfirmDialog>

<ConfirmDialog
  bind:open={overwriteOpen}
  title={t("fmEditor.extOverwrite")}
  action={t("fmEditor.extOverwrite")}
  onconfirm={() => {
    if (overwrite) void overwriteExternal(overwrite.editId);
    overwriteOpen = false;
  }}
  onclose={() => (overwrite = null)}
>
  <p>{t("fmEditor.extOverwriteConfirm")}</p>
  {#if overwrite}<p dir="auto" class="mt-2 break-all font-mono text-xs text-muted">{overwrite.remotePath}</p>{/if}
</ConfirmDialog>
