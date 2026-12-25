<script module lang="ts">
  interface PendingDelete {
    id: string;
    undo: () => void;
  }
  // Outside the component: the delete and its Undo go on while the panel is closed
  /** Deleted snippets stay hidden until the Undo toast expires */
  let hiddenIds = $state<string[]>([]);
  let pendingDelete: PendingDelete | null = null;
  let flushHook: (() => Promise<void>) | null = null;
  // Locked from another window or the backend: the delete cannot run anymore, so the item comes back
  $effect.root(() => {
    $effect(() => {
      if (app.vault !== "unlocked") untrack(() => pendingDelete?.undo());
    });
  });
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import { activeTab, app, beforeLock, beforeQuit, draftTargets, sendDraft, saveSnippets, tabProfile } from "../lib/app.svelte";
  import { CONTROL_CHARS, NAME_MAX, rankSnippetsForProfile, snippetError, snippetVars, type Snippet } from "../lib/snippets";
  import { fold } from "../lib/fold";
  import { t } from "../lib/i18n.svelte";
  import { recordClip } from "../lib/clipboard.svelte";
  import { drawer } from "../lib/drawer.svelte";
  import { dismiss, errorText, toast, toasts, UNDO_MS } from "../lib/toast.svelte";
  import DiscardNotice from "./DiscardNotice.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let {
    onRun,
  }: { onRun: (command: string, execute: boolean, name: string, opts?: { broadcast?: boolean }) => unknown } = $props();

  let composing = $state(false);
  let draft = $state("");
  let selected = $state<string[]>([]);
  let execute = $state(false);
  const draftBad = $derived(CONTROL_CHARS.test(draft));
  const targets = $derived(composing ? draftTargets() : []);
  const tags = $derived([...new Set(targets.flatMap((target) => target.tags))]);
  const chosen = $derived(targets.filter((target) => selected.includes(target.id)));
  let confirmDraft = $state(false);
  $effect(() => {
    void [draft, selected, execute];
    confirmDraft = false;
  });
  function beforeComposeClose(): boolean {
    if (!draft.trim() || confirmDraft) return true;
    confirmDraft = true;
    return false;
  }

  /** The text must leave the memory with the vault: a notice says so, it stays until dismissed */
  const textDropped = () => toast(t("snippets.textDropped"), "info", 0);
  $effect(() => {
    if (app.vault !== "unlocked") {
      if (composing && draft.trim()) untrack(textDropped);
      composing = false;
    }
    if (composing && selected.length !== chosen.length) {
      selected = [];
      toast(t("terminal.connectionLost"), "error");
    }
    if (!composing) {
      draft = "";
      selected = [];
      execute = false;
    }
  });

  const uid = $props.id();
  const snippets = $derived.by(() => {
    const visible = app.snippets.filter((s) => !hiddenIds.includes(s.id));
    const tab = activeTab();
    return rankSnippetsForProfile(visible, tab ? tabProfile(tab) : null);
  });
  let filter = $state("");
  const filtered = $derived.by(() => {
    const q = fold(filter.trim());
    if (!q) return snippets;
    return snippets.filter((s) => fold(s.name).includes(q) || fold(s.command).includes(q));
  });

  let confirmId = $state<string | null>(null);
  $effect(() => {
    if (!app.multiExec) confirmId = null;
  });

  let form = $state({ id: "", name: "", command: "", execute: false });
  let formOpen = $state(false);
  let tried = $state(false);
  let busy = $state(false);
  let formError = $derived(tried ? snippetError(form.name, form.command) : null);
  const nameBad = $derived(tried && (!form.name.trim() || form.name.trim().length > NAME_MAX));
  const cmdBad = $derived(tried && !nameBad && !form.command.trim());


  let copiedId = $state<string | null>(null);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  async function copySnippet(s: Snippet): Promise<void> {
    try {
      await navigator.clipboard?.writeText(s.command);
      recordClip(s.command, "app", s.name);
      copiedId = s.id;
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        if (copiedId === s.id) copiedId = null;
      }, 1500);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function persist(next: Snippet[]): Promise<boolean> {
    busy = true;
    try {
      return await saveSnippets(next);
    } finally {
      busy = false;
    }
  }

  // Esc/close must not silently drop typed text (same confirmation as ProfileDialog)
  let initial = "";
  let confirmDiscard = $state(false);
  const dirty = $derived(JSON.stringify(form) !== initial);
  // An edit after the warning re-arms it
  $effect(() => {
    void JSON.stringify(form);
    confirmDiscard = false;
  });

  function beforeClose(): boolean {
    if (!dirty || confirmDiscard) return true;
    confirmDiscard = true;
    return false;
  }

  function edit(s?: Snippet, command = "") {
    form = s ? { ...s } : { id: "", name: "", command, execute: false };
    initial = JSON.stringify(form);
    confirmDiscard = false;
    tried = false;
    formOpen = true;
  }

  async function submitForm() {
    tried = true;
    if (busy || snippetError(form.name, form.command)) return;
    if (form.id && !app.snippets.some((x) => x.id === form.id)) {
      toast(t("snippets.deleted", { name: form.name }), "error");
      form.id = "";
      return;
    }
    const s: Snippet = { ...form, id: form.id || crypto.randomUUID(), name: form.name.trim() };
    // From the full list: a snippet waiting for Undo must not be dropped by this save
    const next = form.id ? app.snippets.map((x) => (x.id === s.id ? s : x)) : [...app.snippets, s];
    if (await persist(next)) formOpen = false;
  }

  async function save(e: SubmitEvent) {
    e.preventDefault();
    await submitForm();
  }

  // Clipboard history's "Save as snippet": the new snippet form opens with the copied text
  $effect(() => {
    const command = drawer.snippetDraft;
    if (command === null) return;
    untrack(() => {
      drawer.snippetDraft = null;
      edit(undefined, command);
    });
  });

  function handleRun(s: Snippet) {
    // Line breaks are sent as Enter: every line but the last runs even without execute
    if (app.multiExec && (s.execute || s.command.includes("\n")) && confirmId !== s.id) {
      confirmId = s.id;
      return;
    }
    confirmId = null;
    onRun(s.command, s.execute, s.name);
  }

  // ---- Delete with Undo: hidden at once, saved when the Undo toast expires ----
  function deleteSnippet(s: Snippet) {
    // shortcut: one pending delete at a time; a new delete commits the previous one at once
    void flushDelete();
    hiddenIds = [...hiddenIds, s.id];
    const entry: PendingDelete = {
      id: s.id,
      undo: () => {
        if (pendingDelete !== entry) return;
        pendingDelete = null;
        for (const x of toasts.filter((x) => x.action?.run === entry.undo)) dismiss(x.id);
        hiddenIds = hiddenIds.filter((id) => id !== s.id);
      },
    };
    pendingDelete = entry;
    // The toast's timer (paused while hovered or focused) decides when the delete runs
    toast(t("snippets.deleted", { name: s.name }), "info", UNDO_MS, { label: t("snippets.undo"), run: entry.undo }, () =>
      void commitDelete(entry),
    );
  }

  function flushDelete(): Promise<void> {
    const entry = pendingDelete;
    if (!entry) return Promise.resolve();
    return commitDelete(entry);
  }

  /** On failure saveSnippets reports the error and the snippet shows again */
  async function commitDelete(entry: PendingDelete): Promise<void> {
    if (pendingDelete === entry) pendingDelete = null;
    for (const x of toasts.filter((x) => x.action?.run === entry.undo)) dismiss(x.id);
    // A lock empties the list meanwhile: saving that would wipe every snippet
    if (app.snippets.some((x) => x.id === entry.id)) await saveSnippets(app.snippets.filter((x) => x.id !== entry.id));
    hiddenIds = hiddenIds.filter((id) => id !== entry.id);
  }

  // Quitting and locking commit it, also while the panel is closed: the hook stays until the next panel's replaces it
  for (const hooks of [beforeQuit, beforeLock]) {
    if (flushHook) hooks.delete(flushHook);
    hooks.add(flushDelete);
  }
  flushHook = flushDelete;

  /**
   * Ctrl/Cmd+Z in this panel (or with focus lost after the deleted row went) undoes the pending delete. Not from the
   * terminal or other views; text fields keep their own undo.
   */
  let undoScope: HTMLElement | undefined = $state();
  function undoKey(e: KeyboardEvent): void {
    if (!pendingDelete || e.key.toLowerCase() !== "z" || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
    if (!(e.target instanceof Element)) return;
    if (e.target !== document.body && !undoScope?.contains(e.target)) return;
    if (e.target.closest("input, textarea, select, [contenteditable='true']")) return;
    e.preventDefault();
    pendingDelete.undo();
  }

  // A lock clears the vault's snippets from memory: the form drops its copy too
  $effect(() => {
    if (app.vault !== "locked" && app.vault !== "setup") return;
    untrack(() => formOpen && dirty && textDropped());
    const empty = { id: "", name: "", command: "", execute: false };
    initial = JSON.stringify(empty);
    form = empty;
    formOpen = false;
  });
</script>

<!-- The second half of a double click on X or Cancel does not answer the question the first half asked -->
<svelte:window onkeydown={undoKey} onclickcapture={(e) => (confirmDiscard || confirmDraft) && e.detail > 1 && e.stopImmediatePropagation()} />

<div bind:this={undoScope} class="text-sm">
  <div class="flex flex-wrap items-center justify-end px-2 py-1">
    <button type="button" class="btn btn-ghost btn-xs" onclick={() => (composing = true)}>
      <Icon name="broadcast" size={13} /> {t("snippets.compose")}
    </button>
    <button type="button" class="btn btn-ghost btn-xs" onclick={() => edit()}>
      <Icon name="plus" size={13} /> {t("snippets.new")}
    </button>
  </div>

  {#if snippets.length > 5 || filter}
    <div class="px-2 pb-1">
      <div class="relative">
        <Icon name="search" size={12} class="pointer-events-none absolute start-2 top-1/2 -translate-y-1/2 text-muted" />
        <input
          type="search"
          class="field field-sm ps-7"
          placeholder={t("snippets.searchPlaceholder")}
          aria-label={t("snippets.search")}
          bind:value={filter}
        />
      </div>
    </div>
  {/if}

  {#if snippets.length}
    {#if filtered.length}
      <ul aria-label={t("snippets.saved")}>
        {#each filtered as s (s.id)}
          {@const hasVars = snippetVars(s.command).length > 0}
          <li class="group relative rounded-md hover:bg-wash focus-within:bg-wash">
            <div class="relative flex items-center">
              <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 pe-3 ps-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-500/60"
                title={s.execute ? s.command : t("snippets.noEnterTitle", { command: s.command })}
                aria-label={t(s.execute ? "snippets.runLabel" : "snippets.typeLabel", { name: s.name })}
                onclick={() => handleRun(s)}
              >
                <Icon name={s.execute ? "play" : "terminal"} size={13} class="text-muted {s.execute ? 'rtl:-scale-x-100' : ''}" />
                <span class="min-w-0 flex-1">
                  <span class="flex items-center gap-1.5">
                    <span class="min-w-0 truncate text-fg">{s.name}</span>
                    {#if hasVars}
                      <span
                        class="shrink-0 rounded bg-accent-soft px-1 font-mono text-[10px] leading-4 text-link"
                        dir="ltr"
                        aria-hidden="true"
                      >{"{{}}"}</span>
                    {/if}
                  </span>
                  <span class="block truncate font-mono text-[11px] text-muted" dir="ltr">{s.command.split("\n")[0]}</span>
                </span>
              </button>
              <div class="pointer-events-none absolute inset-y-0 end-1 flex items-center rounded-md bg-surface/95 ps-1.5 opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
                {#if app.multiExec}
                  <button
                    type="button"
                    class="btn-icon size-6"
                    aria-label={t("snippets.runFocusedFor", { name: s.name })}
                    title={t("snippets.runFocused")}
                    onclick={() => {
                      confirmId = null;
                      onRun(s.command, s.execute, s.name, { broadcast: false });
                    }}
                  >
                    <Icon name="locate" size={13} />
                  </button>
                {/if}
                <button
                  type="button"
                  class="btn-icon size-6 {copiedId === s.id ? 'text-success' : ''}"
                  aria-label="{t('snippets.copy')}: {s.name}"
                  title={t("snippets.copy")}
                  onclick={() => void copySnippet(s)}
                >
                  <Icon name={copiedId === s.id ? "check" : "copy"} size={13} />
                </button>
                <button type="button" class="btn-icon size-6" aria-label={t("snippets.editFor", { name: s.name })} title={t("snippets.edit")} onclick={() => edit(s)}>
                  <Icon name="pencil" size={13} />
                </button>
                <button type="button" class="btn-icon size-6 hover:text-danger" aria-label={t("snippets.deleteFor", { name: s.name })} title={t("common.delete")} onclick={() => deleteSnippet(s)}>
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
            {#if confirmId === s.id && app.multiExec}
              <div class="mx-2 mb-1 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warn-line bg-warn-soft px-2 py-1.5 text-xs text-warn-fg">
                <span class="flex min-w-0 items-center gap-1.5">
                  <Icon name="broadcast" size={12} class="shrink-0" />
                  <span class="leading-4">{t("snippets.confirmBroadcast")}</span>
                </span>
                <span class="ms-auto flex shrink-0 items-center gap-1">
                  <button type="button" class="btn btn-xs" onclick={() => (confirmId = null)}>
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    class="btn btn-xs btn-primary"
                    onclick={() => {
                      confirmId = null;
                      onRun(s.command, s.execute, s.name);
                    }}
                  >
                    {t("snippets.broadcastRun")}
                  </button>
                </span>
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {:else}
      <div class="empty">
        <Icon name="search" size={20} class="mb-2 opacity-50" />
        <p class="text-xs text-muted">{t("snippets.noMatch")}</p>
      </div>
    {/if}
  {:else}
    <div class="empty">
      <Icon name="terminal" size={20} class="mb-2 opacity-50" />
      <p class="text-xs text-muted">{t("snippets.empty")}</p>
    </div>
  {/if}
</div>

<Modal
  bind:open={formOpen}
  title={t(form.id ? "snippets.editTitle" : "snippets.new")}
  width="max-w-lg"
  onBeforeClose={beforeClose}
>
  {#if confirmDiscard}<DiscardNotice onkeep={() => (confirmDiscard = false)} ondiscard={() => (formOpen = false)} />{/if}
  <form id="{uid}-form" class="space-y-3" onsubmit={save} novalidate>
    <div>
      <label class="label" for="{uid}-name">{t("snippets.name")}</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="{uid}-name"
        class="field"
        bind:value={form.name}
        maxlength={NAME_MAX}
        autofocus
        aria-invalid={nameBad}
        aria-describedby={nameBad ? `${uid}-err` : undefined}
      />
    </div>
    <div>
      <label class="label" for="{uid}-cmd">{t("snippets.command")}</label>
      <textarea
        id="{uid}-cmd"
        class="textarea min-h-24 resize-y font-mono text-xs"
        dir="ltr"
        rows="5"
        spellcheck="false"
        bind:value={form.command}
        aria-invalid={cmdBad}
        aria-describedby={cmdBad ? `${uid}-err` : `${uid}-cmd-help`}
        onkeydown={(e) => {
          if (e.isComposing) return;
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            void submitForm();
          }
        }}
      ></textarea>
      <p id="{uid}-cmd-help" class="help">{t("snippets.multilineHelp")}</p>
      <p class="help">{t("snippets.varsHint")}</p>
    </div>
    <label class="check">
      <input type="checkbox" bind:checked={form.execute} />
      {t("snippets.executeOnEnter")}
    </label>
    <p id="{uid}-err" class="field-error min-h-4" role="alert">{formError ? t(formError, { max: NAME_MAX }) : ""}</p>
  </form>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => beforeClose() && (formOpen = false)}>{t("common.cancel")}</button>
    <button type="submit" form="{uid}-form" class="btn btn-primary" disabled={busy}>{t("common.save")}</button>
  {/snippet}
</Modal>

<Modal bind:open={composing} title={t("snippets.compose")} width="max-w-lg" onBeforeClose={beforeComposeClose}>
  {#if confirmDraft}<DiscardNotice onkeep={() => (confirmDraft = false)} ondiscard={() => (composing = false)} />{/if}
  <label class="label" for="{uid}-draft">{t("snippets.command")}</label>
  <input id="{uid}-draft" class="field font-mono" dir="ltr" autocomplete="off" spellcheck="false" bind:value={draft} aria-invalid={draftBad} aria-describedby={draftBad ? `${uid}-draft-err` : undefined} />
  <p id="{uid}-draft-err" class="field-error min-h-4" role="alert">{draftBad ? t("snippets.controlChars") : ""}</p>
  <fieldset class="my-3">
    <legend class="label">{t("snippets.targets")}</legend>
    {#if tags.length}
      <div class="mb-2 flex flex-wrap items-center gap-1">
        <span class="text-xs">{t("profile.tags")}</span>
        {#each tags as tag}
          <button type="button" class="btn btn-xs" onclick={() => {
            selected = targets.filter((target) => !target.prod && target.tags.includes(tag)).map((target) => target.id);
          }}>{tag}</button>
        {/each}
      </div>
    {/if}
    <div class="flex max-h-52 flex-col items-start gap-1.5 overflow-y-auto">
      {#each targets as target, index (target.id)}
        <label class="check" class:text-warning={target.prod}>
          <input type="checkbox" value={target.id} bind:group={selected} />
          <bdi class="min-w-0 break-words">{index + 1}. {target.title} {target.prod ? "[PROD]" : ""}</bdi>
        </label>
      {/each}
    </div>
  </fieldset>
  <label class="check"><input type="checkbox" bind:checked={execute} />{t("snippets.executeOnEnter")}</label>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => beforeComposeClose() && (composing = false)}>{t("common.cancel")}</button>
    <button type="button" class="btn btn-primary" disabled={!draft.trim() || draftBad || !chosen.length} onclick={() => {
      if (sendDraft(selected, draft, execute)) composing = false;
      else toast(t("snippets.targetGone"), "error");
    }}>{t("snippets.sendDraft", { count: chosen.length })}</button>
  {/snippet}
</Modal>
