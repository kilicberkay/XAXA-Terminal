<script lang="ts">
  import { app, saveSnippets } from "../lib/app.svelte";
  import { NAME_MAX, snippetError, type Snippet } from "../lib/snippets";
  import { t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let { onRun }: { onRun: (command: string, execute: boolean) => void } = $props();

  const uid = $props.id();
  const snippets = $derived(app.snippets);

  let form = $state({ id: "", name: "", command: "", execute: false });
  let formOpen = $state(false);
  let tried = $state(false);
  let busy = $state(false);
  const formError = $derived(tried ? snippetError(form.name, form.command) : null);
  const nameBad = $derived(tried && (!form.name.trim() || form.name.trim().length > NAME_MAX));
  const cmdBad = $derived(tried && !nameBad && !form.command.trim());

  let deleting = $state<Snippet | null>(null);
  let deleteOpen = $state(false);

  async function persist(next: Snippet[]): Promise<boolean> {
    busy = true;
    try {
      return await saveSnippets(next);
    } finally {
      busy = false;
    }
  }

  function edit(s?: Snippet) {
    form = s ? { ...s } : { id: "", name: "", command: "", execute: false };
    tried = false;
    formOpen = true;
  }

  async function save(e: SubmitEvent) {
    e.preventDefault();
    tried = true;
    if (busy || snippetError(form.name, form.command)) return;
    const s: Snippet = { ...form, id: form.id || crypto.randomUUID(), name: form.name.trim() };
    const next = form.id ? snippets.map((x) => (x.id === s.id ? s : x)) : [...snippets, s];
    if (await persist(next)) formOpen = false;
  }

  function askDelete(s: Snippet) {
    deleting = s;
    deleteOpen = true;
  }

  async function doDelete() {
    const s = deleting;
    if (s && !busy && (await persist(snippets.filter((x) => x.id !== s.id)))) deleteOpen = false;
  }
</script>

<div class="text-sm">
  <div class="flex items-center justify-end px-2 py-0.5">
    <button type="button" class="btn btn-ghost btn-xs" onclick={() => edit()}>
      <Icon name="plus" size={13} /> {t("snippets.new")}
    </button>
  </div>

  {#if snippets.length}
    <ul aria-label={t("snippets.saved")}>
      {#each snippets as s (s.id)}
        <li class="group relative flex items-center hover:bg-wash focus-within:bg-wash">
          <button
            type="button"
            class="flex min-w-0 flex-1 items-center gap-2 py-1 pe-1 ps-3 text-start outline-none"
            title={s.execute ? s.command : t("snippets.noEnterTitle", { command: s.command })}
            aria-label={t(s.execute ? "snippets.runLabel" : "snippets.typeLabel", { name: s.name })}
            onclick={() => onRun(s.command, s.execute)}
          >
            <Icon name={s.execute ? "play" : "terminal"} size={13} class="text-muted {s.execute ? 'rtl:-scale-x-100' : ''}" />
            <span class="min-w-0 flex-1">
              <span class="block truncate text-fg">{s.name}</span>
              <span class="block truncate font-mono text-[11px] text-muted" dir="ltr">{s.command.split("\n")[0]}</span>
            </span>
          </button>
          <div class="flex shrink-0 items-center pe-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
            <button type="button" class="btn-icon size-6" aria-label={t("snippets.editFor", { name: s.name })} title={t("snippets.edit")} onclick={() => edit(s)}>
              <Icon name="pencil" size={13} />
            </button>
            <button type="button" class="btn-icon size-6 hover:text-danger" aria-label={t("snippets.deleteFor", { name: s.name })} title={t("common.delete")} onclick={() => askDelete(s)}>
              <Icon name="trash" size={13} />
            </button>
          </div>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="px-3 py-2 text-xs text-muted">
      {t("snippets.empty")}
    </p>
  {/if}
</div>

<Modal bind:open={formOpen} title={t(form.id ? "snippets.editTitle" : "snippets.new")} width="max-w-lg">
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
      ></textarea>
      <p id="{uid}-cmd-help" class="help">{t("snippets.multilineHelp")}</p>
    </div>
    <label class="check">
      <input type="checkbox" bind:checked={form.execute} />
      {t("snippets.executeOnEnter")}
    </label>
    <p id="{uid}-err" class="field-error min-h-4" role="alert">{formError ? t(formError, { max: NAME_MAX }) : ""}</p>
  </form>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (formOpen = false)}>{t("common.dismiss")}</button>
    <button type="submit" form="{uid}-form" class="btn btn-primary" disabled={busy}>{t("common.save")}</button>
  {/snippet}
</Modal>

<Modal bind:open={deleteOpen} title={t("snippets.deleteTitle")}>
  <p>{t("snippets.deleteConfirm", { name: deleting?.name ?? "" })}</p>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (deleteOpen = false)}>{t("common.dismiss")}</button>
    <button type="button" class="btn btn-danger" disabled={busy} onclick={doDelete}>
      <Icon name="trash" size={14} /> {t("common.delete")}
    </button>
  {/snippet}
</Modal>
