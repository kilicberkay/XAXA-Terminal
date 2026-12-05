<script lang="ts">
  import { onDestroy } from "svelte";
  import { api } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import { errorText, toast } from "../../lib/toast.svelte";
  import Icon from "../Icon.svelte";

  let {
    open = $bindable(false),
    connId,
    path,
    onsaved,
  }: { open?: boolean; connId: string; path: string; onsaved?: () => void } = $props();

  let dialog: HTMLDialogElement | undefined = $state();
  let textarea: HTMLTextAreaElement | undefined = $state();
  let text = $state("");
  let original = $state("");
  let loading = $state(false);
  let saving = $state(false);
  let confirmClose = $state(false);
  const dirty = $derived(text !== original);
  const lines = $derived((text.match(/\n/g)?.length ?? 0) + 1);

  let loadSeq = 0;
  let destroyed = false;
  onDestroy(() => {
    destroyed = true;
    loadSeq++;
  });

  $effect(() => {
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      void load();
    } else if (!open && dialog.open) {
      loadSeq++;
      dialog.close();
    }
  });

  async function load() {
    const seq = ++loadSeq;
    loading = true;
    confirmClose = false;
    text = original = "";
    try {
      const content = await api.sftpReadText(connId, path);
      if (destroyed || seq !== loadSeq) return;
      text = original = content;
      requestAnimationFrame(() => {
        if (!destroyed && seq === loadSeq) textarea?.focus();
      });
    } catch (e) {
      if (destroyed || seq !== loadSeq) return;
      toast(errorText(e), "error");
      open = false;
    } finally {
      if (!destroyed && seq === loadSeq) loading = false;
    }
  }

  async function save(): Promise<boolean> {
    if (saving || loading) return false;
    saving = true;
    const content = text;
    try {
      await api.sftpWriteText(connId, path, content);
      original = content;
      toast(t("fmEditor.saved"), "success");
      onsaved?.();
      return true;
    } catch (e) {
      toast(errorText(e), "error");
      return false;
    } finally {
      saving = false;
    }
  }

  function requestClose() {
    if (dirty) confirmClose = true;
    else open = false;
  }

  function onkeydown(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void save();
    }
  }
</script>

<dialog
  bind:this={dialog}
  aria-label={t("fmEditor.dialogLabel", { path })}
  class="modal m-auto flex h-[85vh] w-[min(1100px,95vw)] max-w-none flex-col rounded-xl border border-line bg-surface p-0 text-fg backdrop:bg-black/40 backdrop:backdrop-blur-[2px] not-open:hidden dark:backdrop:bg-black/60"
  oncancel={(e) => {
    e.preventDefault();
    requestClose();
  }}
  onclose={() => (open = false)}
  {onkeydown}
>
  <div class="flex h-12 shrink-0 items-center gap-2 border-b border-line ps-4 pe-2">
    <Icon name="edit" size={14} class="text-muted" />
    <h2 class="min-w-0 flex-1 truncate font-mono text-sm text-fg-strong" dir="ltr" title={path}>
      {path}{#if dirty}<span class="text-warning" aria-label={t("fmEditor.unsavedMark")}> •</span>{/if}
    </h2>
    <button type="button" class="btn btn-primary btn-sm" onclick={save} disabled={!dirty || saving || loading} title={t("fmEditor.saveTitle")}>
      <Icon name="save" size={14} /> {t("fmEditor.save")}
    </button>
    <button type="button" class="btn-icon" aria-label={t("fmEditor.close")} title={t("fmEditor.closeTitle")} onclick={requestClose}>
      <Icon name="x" />
    </button>
  </div>

  {#if confirmClose}
    <div class="flex flex-wrap items-center gap-2 border-b border-warn-line bg-warn-soft px-4 py-2 text-sm text-warn-fg" role="alert">
      <span class="flex-1">{t("fmEditor.unsavedChanges")}</span>
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => (confirmClose = false)}>{t("fm.cancel")}</button>
      <button type="button" class="btn btn-danger btn-sm" onclick={() => (open = false)}>{t("fmEditor.closeWithoutSaving")}</button>
      <button type="button" class="btn btn-primary btn-sm" onclick={async () => (await save()) && (open = false)}>{t("fmEditor.saveAndClose")}</button>
    </div>
  {/if}

  <div class="relative min-h-0 flex-1">
    {#if loading}
      <p class="empty absolute inset-0 text-sm"><Icon name="refresh" size={14} class="animate-spin" />{t("fm.loading")}</p>
    {/if}
    <textarea
      bind:this={textarea}
      bind:value={text}
      aria-label={t("fmEditor.content")}
      spellcheck="false"
      wrap="off"
      dir="auto"
      disabled={loading}
      class="size-full resize-none border-0 bg-transparent p-4 font-mono text-[13px] leading-5 outline-none"
    ></textarea>
  </div>

  <div class="flex h-7 shrink-0 items-center justify-between border-t border-line bg-page/40 px-4 text-[11px] text-muted tabular-nums">
    <span>{t("fmEditor.lines", { count: lines })} · {t("fmEditor.chars", { count: text.length })}</span>
    <span>{t(saving ? "fmEditor.saving" : dirty ? "fmEditor.modified" : "fmEditor.saved")}</span>
  </div>
</dialog>
