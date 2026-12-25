<script lang="ts">
  import { onMount, tick } from "svelte";
  import type { ClipEdit, ClipEntry, ClipSource } from "../lib/api";
  import { activeTab, focusedPane, paneActions } from "../lib/app.svelte";
  import { CLIP_SOURCES, clips, editClipboard, loadClipboard, restoreClip, unloadClipboard } from "../lib/clipboard.svelte";
  import { drawer, openDrawer } from "../lib/drawer.svelte";
  import { fold } from "../lib/fold";
  import { fmtDate, locale, t } from "../lib/i18n.svelte";
  import { settings } from "../lib/settings.svelte";
  import { copyText, errorText, toast, UNDO_MS } from "../lib/toast.svelte";
  import ClipboardClearDialog from "./ClipboardClearDialog.svelte";
  import Icon from "./Icon.svelte";

  const SOURCE_LABEL: Record<ClipSource, string> = {
    app: "clipboard.sourceApp",
    terminal: "clipboard.sourceTerminal",
    osc52: "clipboard.sourceOsc52",
    paste: "clipboard.sourcePaste",
    editor: "clipboard.sourceEditor",
    desktop: "clipboard.sourceDesktop",
  };

  let query = $state("");
  let source = $state<ClipSource | "all">("all");
  let loadError = $state("");
  let clearOpen = $state(false);
  let busy = $state(false);
  /** Ids of the rows showing their full text */
  let expanded = $state<string[]>([]);
  let now = $state(Date.now());
  let list: HTMLElement | undefined = $state();
  let search: HTMLInputElement | undefined = $state();

  onMount(() => {
    loadClipboard().catch((e) => (loadError = errorText(e)));
    const timer = setInterval(() => (now = Date.now()), 60_000);
    return () => {
      clearInterval(timer);
      unloadClipboard();
    };
  });

  /** Pinned first, each part newest first */
  const shown = $derived.by(() => {
    const q = fold(query.trim());
    const hits = clips.entries.filter(
      (e) => (source === "all" || e.source === source) && (!q || fold(`${e.text} ${e.target ?? ""}`).includes(q)),
    );
    return [...hits.filter((e) => e.pinned), ...hits.filter((e) => !e.pinned)];
  });

  const firstLine = (e: ClipEntry): string => e.text.trim().split(/\r?\n/, 1)[0];
  /** For button labels: the first ~40 characters */
  const short = (e: ClipEntry): string => {
    const line = firstLine(e);
    return line.length > 40 ? `${line.slice(0, 40)}…` : line;
  };

  const rtf = $derived(new Intl.RelativeTimeFormat(locale(), { numeric: "auto" }));
  function ago(at: number): string {
    const s = Math.round((at - now) / 1000);
    if (Math.abs(s) < 60) return rtf.format(0, "second");
    if (Math.abs(s) < 3600) return rtf.format(Math.round(s / 60), "minute");
    if (Math.abs(s) < 86400) return rtf.format(Math.round(s / 3600), "hour");
    return rtf.format(Math.round(s / 86400), "day");
  }

  const rows = (): HTMLElement[] => [...(list?.querySelectorAll<HTMLElement>("[data-clip-row]") ?? [])];

  /** Up/Down/Home/End move between rows; Enter on a row copies it (its button) */
  function onListKey(ev: KeyboardEvent): void {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(ev.key)) return;
    const all = rows();
    if (!all.length) return;
    const li = (ev.target as Element).closest("li");
    const i = all.findIndex((r) => r.closest("li") === li);
    const next =
      ev.key === "Home" ? 0 : ev.key === "End" ? all.length - 1 : Math.max(0, Math.min(all.length - 1, i + (ev.key === "ArrowDown" ? 1 : -1)));
    all[next].focus();
    ev.preventDefault();
  }

  async function edit(change: ClipEdit): Promise<boolean> {
    if (busy) return false;
    busy = true;
    try {
      await editClipboard(change);
      return true;
    } catch (e) {
      toast(errorText(e), "error");
      return false;
    } finally {
      busy = false;
    }
  }

  /** Copying again moves the entry to the top (no duplicate) */
  const copyBack = (e: ClipEntry) => copyText(e.text, t("clipboard.copied"), e.source, e.target);

  /** A row that moves takes its buttons out of the page for a moment, which drops the focus: it goes back to the button used */
  async function keepFocus(button: HTMLElement, change: Promise<unknown>): Promise<void> {
    await change;
    await tick();
    if (document.activeElement === document.body) button.focus();
  }

  /** Goes through the terminal's own paste: multi-line and risky-paste confirmations, escape sequences removed */
  function pasteInto(e: ClipEntry): void {
    const tab = activeTab();
    const pane = tab && focusedPane(tab);
    const paste = pane ? paneActions.get(pane.id)?.paste : undefined;
    if (paste && pane?.termId) paste(e.text);
    else toast(t("clipboard.noTerminal"), "info");
  }

  function saveSnippet(e: ClipEntry): void {
    drawer.snippetDraft = e.text;
    openDrawer("snippets");
  }

  function toggleText(e: ClipEntry): void {
    expanded = expanded.includes(e.id) ? expanded.filter((id) => id !== e.id) : [...expanded, e.id];
  }

  /** The deleted row's buttons are gone: focus moves to the next row, or the search field */
  async function remove(e: ClipEntry): Promise<void> {
    const i = shown.indexOf(e);
    const entry = $state.snapshot(e);
    if (!(await edit({ remove: [e.id] }))) return;
    toast(t("clipboard.deleted", { text: short(entry) }), "info", UNDO_MS, {
      label: t("sidebar.undo"),
      run: () => void restoreClip(entry).catch((err) => toast(errorText(err), "error")),
    });
    await tick();
    const all = rows();
    (all[Math.min(i, all.length - 1)] ?? search)?.focus();
  }
</script>

<div class="flex h-full min-h-0 flex-col text-sm">
  <div class="space-y-2 border-b border-line p-2.5">
    <div class="relative">
      <Icon name="search" size={12} class="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
      <input
        bind:this={search}
        type="search"
        class="field field-sm ps-7"
        placeholder={t("clipboard.search")}
        aria-label={t("clipboard.search")}
        bind:value={query}
      />
    </div>
    <div class="flex items-center gap-1.5">
      <select class="field field-sm min-w-0 flex-1" aria-label={t("clipboard.source")} bind:value={source}>
        <option value="all">{t("clipboard.sourceAll")}</option>
        {#each CLIP_SOURCES as s (s)}<option value={s}>{t(SOURCE_LABEL[s])}</option>{/each}
      </select>
      <button
        type="button"
        class="btn-icon size-7 shrink-0 hover:text-danger"
        aria-label={t("clipboard.clear")}
        title={t("clipboard.clear")}
        disabled={!clips.entries.length}
        onclick={() => (clearOpen = true)}
      >
        <Icon name="trash" size={14} />
      </button>
    </div>
    {#if !settings.clipboardHistory}
      <p class="text-[11px] text-muted" role="status">{t("clipboard.off")}</p>
    {/if}
  </div>

  <div class="min-h-0 flex-1 overflow-y-auto p-1">
    {#if loadError && !clips.entries.length}
      <div class="empty">
        <Icon name="alert" size={20} class="mb-2 text-danger opacity-80" />
        <p class="text-xs text-danger" role="alert">{t("clipboard.loadFailed", { error: loadError })}</p>
      </div>
    {:else if !clips.loaded}
      <p class="empty" role="status">{t("common.loading")}</p>
    {:else if !clips.entries.length}
      <div class="empty">
        <Icon name="clipboard" size={20} class="mb-2 opacity-50" />
        <p class="text-xs text-muted">{t("clipboard.empty")}</p>
        <p class="mt-1 text-[11px] text-muted">{t("clipboard.emptyHelp")}</p>
      </div>
    {:else if !shown.length}
      <div class="empty">
        <Icon name="search" size={20} class="mb-2 opacity-50" />
        <p class="text-xs text-muted">{t("clipboard.noMatch")}</p>
      </div>
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <ul bind:this={list} role="list" aria-label={t("status.clipboard")} onkeydown={onListKey}>
        {#each shown as e (e.id)}
          {@const open = expanded.includes(e.id)}
          {@const label = short(e)}
          <li class="rounded-md px-1 py-1 hover:bg-wash">
            <div class="flex items-start gap-0.5">
              <button
                type="button"
                data-clip-row
                class="min-w-0 flex-1 rounded px-1 text-start"
                aria-label={t("clipboard.copyFor", { text: label })}
                title={t("clipboard.copy")}
                onclick={(ev) => void keepFocus(ev.currentTarget, copyBack(e))}
              >
                <span class="block truncate font-mono text-xs text-fg" dir="auto">{firstLine(e)}</span>
                <span class="flex min-w-0 items-center gap-1 text-[11px] text-muted">
                  {#if e.pinned}<Icon name="pin" size={11} class="shrink-0" /><span class="sr-only">{t("clipboard.pinned")}</span>{/if}
                  <span class="shrink-0">{t(SOURCE_LABEL[e.source])}</span>
                  {#if e.target}<span aria-hidden="true">·</span><span class="truncate" dir="auto" title={e.target}>{e.target}</span>{/if}
                  <span aria-hidden="true">·</span>
                  <time
                    class="shrink-0"
                    datetime={new Date(e.at).toISOString()}
                    title={fmtDate(e.at, { dateStyle: "medium", timeStyle: "medium" })}>{ago(e.at)}</time
                  >
                </span>
              </button>
              <button
                type="button"
                class="btn-icon size-6 shrink-0"
                aria-expanded={open}
                aria-label={t("clipboard.expandFor", { text: label })}
                title={t(open ? "clipboard.collapse" : "clipboard.expand")}
                onclick={() => toggleText(e)}
              >
                <Icon name={open ? "chevron-up" : "chevron-down"} size={13} />
              </button>
              <button
                type="button"
                class="btn-icon size-6 shrink-0"
                aria-label={t("clipboard.pasteFor", { text: label })}
                title={t("clipboard.paste")}
                onclick={() => pasteInto(e)}
              >
                <Icon name="terminal" size={13} />
              </button>
              <button
                type="button"
                class="btn-icon size-6 shrink-0"
                aria-label={t("clipboard.saveSnippetFor", { text: label })}
                title={t("clipboard.saveSnippet")}
                onclick={() => saveSnippet(e)}
              >
                <Icon name="code" size={13} />
              </button>
              <button
                type="button"
                class="btn-icon size-6 shrink-0 {e.pinned ? 'text-fg' : ''}"
                aria-pressed={e.pinned}
                aria-label={t("clipboard.pinFor", { text: label })}
                title={t(e.pinned ? "clipboard.unpin" : "clipboard.pin")}
                disabled={busy}
                onclick={(ev) => void keepFocus(ev.currentTarget, edit({ pin: { id: e.id, pinned: !e.pinned } }))}
              >
                <Icon name="pin" size={13} />
              </button>
              <button
                type="button"
                class="btn-icon size-6 shrink-0 hover:text-danger"
                aria-label={t("clipboard.deleteFor", { text: label })}
                title={t("clipboard.delete")}
                disabled={busy}
                onclick={() => void remove(e)}
              >
                <Icon name="trash" size={13} />
              </button>
            </div>
            {#if open}
              <pre class="mx-1 mt-1 max-h-60 overflow-auto rounded bg-wash p-2 font-mono text-[11px] leading-4 break-words whitespace-pre-wrap text-fg-2 select-text" dir="auto">{e.text}</pre>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</div>

<ClipboardClearDialog bind:open={clearOpen} />
