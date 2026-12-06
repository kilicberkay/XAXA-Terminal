<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { api } from "../../lib/api";
  import { openExternal } from "../../lib/externalEdits.svelte";
  import { has, t, type Params } from "../../lib/i18n.svelte";
  import { errorText, toast } from "../../lib/toast.svelte";
  import Icon from "../Icon.svelte";
  import { highlightLines, languageOf, type Lang } from "./highlight";

  const label = (key: string, fallback: string, params?: Params) =>
    has(key) ? t(key, params) : fallback;

  let {
    open = $bindable(false),
    connId,
    protocol = "sftp",
    path,
    onsaved,
    onOpenExternal,
    onDownload,
  }: {
    open?: boolean;
    connId: string;
    protocol?: "sftp" | "ftp";
    path: string;
    onsaved?: () => void;
    onOpenExternal?: () => void;
    onDownload?: () => void;
  } = $props();

  let dialog: HTMLDialogElement | undefined = $state();
  let textarea: HTMLTextAreaElement | undefined = $state();
  let findInput: HTMLInputElement | undefined = $state();
  let text = $state("");
  let original = $state("");
  let loading = $state(false);
  let saving = $state(false);
  let confirmClose = $state(false);
  let saveConflict = $state(false);
  let loadError = $state<string | null>(null);
  let wordWrap = $state(false);
  let cursorLine = $state(1);
  let cursorCol = $state(1);
  let findOpen = $state(false);
  let findQuery = $state("");
  let matchIndex = $state(0);

  function countNewlines(s: string, end = s.length): number {
    let n = 0;
    for (let i = 0; i < end; i++) if (s.charCodeAt(i) === 10) n++;
    return n;
  }

  const dirty = $derived(text !== original);
  const lines = $derived(countNewlines(text) + 1);

  // Vurgulama büyük dosyada her tuşta yeniden çizim yapmasın diye sınırlı + satır önbellekli
  const HL_LIMIT = 200_000;
  const lang = $derived(languageOf(path));
  const hlOn = $derived(!!lang && text.length <= HL_LIMIT);
  const hlCache = new Map<string, string>();
  let hlCacheLang: Lang | null = null;
  // Sondaki satır sonu: katman textarea ile aynı yükseklikte kalsın
  const highlighted = $derived.by(() => {
    if (!hlOn || !lang) return "";
    if (hlCacheLang !== lang) {
      hlCache.clear();
      hlCacheLang = lang;
    }
    return highlightLines(text, lang, hlCache) + "\n ";
  });
  // shortcut: satır kaydırma açıkken numaralar sarılan satırlarla hizalanamaz, gizlenir.
  const lineNumbers = $derived(wordWrap ? "" : Array.from({ length: lines }, (_, i) => i + 1).join("\n") + "\n ");
  let hlEl: HTMLPreElement | undefined = $state();
  let gutterEl: HTMLPreElement | undefined = $state();
  let markLayer: HTMLPreElement | undefined = $state();
  let markEl: HTMLElement | undefined = $state();
  // Katmanlar kaydırma çubuğu kadar dar tutulur: sözcük kaydırmada satırlar aynı sütunda sarılsın
  let scrollbarW = $state(0);
  const textDir = $derived(hlOn || lineNumbers ? "ltr" : "auto");

  function syncScroll(): void {
    if (!textarea) return;
    for (const el of [hlEl, markLayer]) {
      if (!el) continue;
      el.scrollTop = textarea.scrollTop;
      el.scrollLeft = textarea.scrollLeft;
    }
    if (gutterEl) gutterEl.scrollTop = textarea.scrollTop;
  }

  $effect(() => {
    void text;
    void wordWrap;
    void tick().then(() => {
      if (textarea) scrollbarW = textarea.offsetWidth - textarea.clientWidth;
    });
  });
  const matches = $derived.by(() => {
    if (!findQuery) return [] as number[];
    const q = findQuery.toLowerCase();
    const hay = text.toLowerCase();
    const out: number[] = [];
    let idx = 0;
    while ((idx = hay.indexOf(q, idx)) !== -1) {
      out.push(idx);
      idx += Math.max(1, q.length);
    }
    return out;
  });

  $effect(() => {
    void findQuery;
    matchIndex = 0;
  });

  // Odak arama kutusundayken textarea seçimi görünmez: etkin eşleşme ayrı katmanda işaretlenir.
  // Metin yalnız eşleşmenin satır sonuna kadar çizilir (sarma ve konum için yeterli).
  const markParts = $derived.by(() => {
    const pos = findOpen ? (matches[matchIndex] ?? -1) : -1;
    if (pos < 0) return null;
    const end = pos + findQuery.length;
    const eol = text.indexOf("\n", end);
    return { before: text.slice(0, pos), match: text.slice(pos, end), after: text.slice(end, eol === -1 ? text.length : eol) };
  });

  $effect(() => {
    if (markLayer) syncScroll();
  });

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

  function isRecoverableReadError(e: unknown): boolean {
    const raw = typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
    return (
      raw === "err.sftp.notText" ||
      raw === "err.sftp.tooBig" ||
      raw.startsWith("err.sftp.notText|") ||
      raw.startsWith("err.sftp.tooBig|") ||
      raw === "err.ftp.notText" ||
      raw === "err.ftp.tooBig" ||
      raw.startsWith("err.ftp.notText|") ||
      raw.startsWith("err.ftp.tooBig|")
    );
  }

  function updateCursor() {
    if (!textarea) return;
    const pos = textarea.selectionStart ?? 0;
    const nl = text.lastIndexOf("\n", Math.max(0, pos - 1));
    cursorLine = countNewlines(text, pos) + 1;
    cursorCol = nl < 0 ? pos + 1 : pos - nl;
  }

  async function load() {
    const seq = ++loadSeq;
    loading = true;
    confirmClose = false;
    saveConflict = false;
    loadError = null;
    findOpen = false;
    findQuery = "";
    matchIndex = 0;
    cursorLine = 1;
    cursorCol = 1;
    text = original = "";
    try {
      const content = protocol === "ftp"
        ? await api.ftpReadText(connId, path)
        : await api.sftpReadText(connId, path);
      if (destroyed || seq !== loadSeq) return;
      text = original = content;
      await tick();
      if (!destroyed && seq === loadSeq && textarea) {
        textarea.setSelectionRange(0, 0);
        textarea.focus();
        updateCursor();
      }
    } catch (e) {
      if (destroyed || seq !== loadSeq) return;
      if (isRecoverableReadError(e)) {
        loadError = errorText(e);
      } else {
        toast(errorText(e), "error");
        open = false;
      }
    } finally {
      if (!destroyed && seq === loadSeq) loading = false;
    }
  }

  function isConflictError(e: unknown): boolean {
    const raw = typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
    return raw === "err.editor.conflict" || raw.startsWith("err.editor.conflict|");
  }

  async function save(force = false): Promise<boolean> {
    if (!dirty || saving || loading || loadError) return false;
    saving = true;
    saveConflict = false;
    const content = text;
    try {
      if (protocol === "ftp") {
        await api.ftpWriteText(connId, path, content);
      } else {
        await api.sftpWriteText(connId, path, content, force ? undefined : original);
      }
      original = content;
      confirmClose = false;
      toast(t("fmEditor.saved"), "success");
      onsaved?.();
      return true;
    } catch (e) {
      if (!force && isConflictError(e)) {
        saveConflict = true;
      } else {
        toast(errorText(e), "error");
      }
      return false;
    } finally {
      saving = false;
    }
  }

  function requestClose() {
    if (dirty) confirmClose = true;
    else open = false;
  }

  function openFind() {
    if (loading || loadError) return;
    if (textarea && textarea.selectionStart !== textarea.selectionEnd) {
      const sel = text.slice(textarea.selectionStart, textarea.selectionEnd);
      if (sel && !sel.includes("\n")) findQuery = sel;
    }
    findOpen = true;
    void tick().then(() => {
      findInput?.focus();
      findInput?.select();
    });
  }

  function closeFind() {
    findOpen = false;
    textarea?.focus();
  }

  function jumpToMatch(nextIdx: number) {
    if (!matches.length || !textarea) return;
    matchIndex = ((nextIdx % matches.length) + matches.length) % matches.length;
    const pos = matches[matchIndex];
    textarea.setSelectionRange(pos, pos + findQuery.length);
    updateCursor();
    // Odaksız textarea seçime kaymaz: işaret konumuna göre ortala
    void tick().then(() => {
      if (!textarea || !markEl) return;
      textarea.scrollTop = Math.max(0, markEl.offsetTop - textarea.clientHeight / 2);
      textarea.scrollLeft = Math.max(0, markEl.offsetLeft - textarea.clientWidth / 2);
      syncScroll();
    });
  }

  function onkeydown(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && (e.code === "KeyS" || (!e.code && e.key.toLowerCase() === "s"))) {
      e.preventDefault();
      void save();
    } else if ((e.ctrlKey || e.metaKey) && (e.code === "KeyF" || (!e.code && e.key.toLowerCase() === "f"))) {
      e.preventDefault();
      openFind();
    } else if (e.key === "Escape" && findOpen) {
      e.preventDefault();
      e.stopPropagation();
      closeFind();
    }
  }

  function onTextareaKeydown(e: KeyboardEvent) {
    if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const el = e.currentTarget as HTMLTextAreaElement;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      // Tarayıcının yerleşik Ctrl+Z geri alma geçmişini korumak için önce insertText dene
      if (typeof document.execCommand === "function" && document.execCommand("insertText", false, "  ")) {
        text = el.value;
        updateCursor();
        return;
      }
      text = text.slice(0, start) + "  " + text.slice(end);
      void tick().then(() => {
        if (textarea) {
          textarea.selectionStart = textarea.selectionEnd = start + 2;
          updateCursor();
        }
      });
    }
  }

  function handleOpenExternal() {
    if (onOpenExternal) onOpenExternal();
    else void openExternal(connId, path);
    open = false;
  }

  function handleDownload() {
    onDownload?.();
    open = false;
  }
</script>

<dialog
  bind:this={dialog}
  aria-label={t("fmEditor.dialogLabel", { path })}
  class="modal m-auto flex h-[85vh] w-[min(1100px,95vw)] max-w-none flex-col rounded-xl border border-line bg-surface p-0 text-fg backdrop:bg-black/40 backdrop:backdrop-blur-[2px] not-open:hidden dark:backdrop:bg-black/60"
  oncancel={(e) => {
    e.preventDefault();
    if (findOpen) closeFind();
    else requestClose();
  }}
  onclose={() => (open = false)}
  {onkeydown}
>
  <div class="flex h-12 shrink-0 items-center gap-2 border-b border-line ps-4 pe-2">
    <Icon name="edit" size={14} class="text-muted" />
    <h2 class="flex min-w-0 flex-1 items-center gap-1 font-mono text-sm text-fg-strong" title={path}>
      {#if path.includes("/")}
        {@const i = path.lastIndexOf("/")}
        <span class="min-w-0 truncate text-muted" dir="ltr">{path.slice(0, i + 1)}</span><span class="shrink-0" dir="ltr">{path.slice(i + 1)}</span>
      {:else}
        <span class="min-w-0 truncate" dir="ltr">{path}</span>
      {/if}{#if dirty}<span class="shrink-0 text-warning" aria-label={t("fmEditor.unsavedMark")}>•</span>{/if}
    </h2>
    {#if !loadError}
      <button type="button" class="btn btn-primary btn-sm" onclick={() => void save()} disabled={!dirty || saving || loading} title={t("fmEditor.saveTitle")}>
        <Icon name="save" size={14} /> {t("fmEditor.save")}
      </button>
    {/if}
    <button type="button" class="btn-icon" aria-label={t("fmEditor.close")} title={t("fmEditor.closeTitle")} onclick={requestClose}>
      <Icon name="x" />
    </button>
  </div>

  {#if saveConflict}
    <div class="flex flex-wrap items-center gap-2 border-b border-warn-line bg-warn-soft px-4 py-2 text-sm text-warn-fg" role="alert">
      <span class="flex-1">{label("fmEditor.conflict", "This file changed on the server since you opened it. Reload or overwrite?")}</span>
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => (saveConflict = false)}>{t("fm.cancel")}</button>
      <button type="button" class="btn btn-sm" onclick={() => void load()}>{label("fmEditor.reload", "Reload")}</button>
      <button type="button" class="btn btn-danger btn-sm" onclick={() => void save(true)}>{label("fmEditor.overwrite", "Overwrite")}</button>
    </div>
  {/if}

  {#if confirmClose}
    <div class="flex flex-wrap items-center gap-2 border-b border-warn-line bg-warn-soft px-4 py-2 text-sm text-warn-fg" role="alert">
      <span class="flex-1">{t("fmEditor.unsavedChanges")}</span>
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => (confirmClose = false)}>{t("fm.cancel")}</button>
      <button type="button" class="btn btn-danger btn-sm" onclick={() => (open = false)}>{t("fmEditor.closeWithoutSaving")}</button>
      <button type="button" class="btn btn-primary btn-sm" onclick={async () => (await save()) && (open = false)}>{t("fmEditor.saveAndClose")}</button>
    </div>
  {/if}

  {#if findOpen && !loadError}
    <div class="flex flex-wrap items-center gap-1.5 border-b border-line bg-page/60 px-3 py-1.5 text-xs">
      <Icon name="search" size={13} class="text-muted" />
      <input
        bind:this={findInput}
        bind:value={findQuery}
        class="field field-sm w-56 max-w-full"
        aria-label={label("fmEditor.findLabel", "Find in file")}
        placeholder={label("fmEditor.findPlaceholder", "Find…")}
        onkeydown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            jumpToMatch(e.shiftKey ? matchIndex - 1 : matchIndex + 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            closeFind();
          }
        }}
      />
      <span class="min-w-12 text-center text-muted tabular-nums">
        {#if findQuery}{matches.length ? `${matchIndex + 1} / ${matches.length}` : "0 / 0"}{/if}
      </span>
      <button
        type="button"
        class="btn-icon size-6"
        aria-label={label("fmEditor.findPrev", "Previous match")}
        title={label("fmEditor.findPrev", "Previous match")}
        disabled={!matches.length}
        onclick={() => jumpToMatch(matchIndex - 1)}
      >
        <Icon name="arrow-up" size={13} />
      </button>
      <button
        type="button"
        class="btn-icon size-6"
        aria-label={label("fmEditor.findNext", "Next match")}
        title={label("fmEditor.findNext", "Next match")}
        disabled={!matches.length}
        onclick={() => jumpToMatch(matchIndex + 1)}
      >
        <Icon name="arrow-down" size={13} />
      </button>
      <button
        type="button"
        class="btn-icon size-6 ms-auto"
        aria-label={label("fmEditor.findClose", "Close find")}
        title={label("fmEditor.findClose", "Close find")}
        onclick={closeFind}
      >
        <Icon name="x" size={13} />
      </button>
    </div>
  {/if}

  <div class="relative min-h-0 flex-1">
    {#if loadError}
      <div class="empty h-full gap-3 px-6 text-center" role="alert">
        <Icon name="alert" size={24} class="text-warning" />
        <p class="text-sm font-medium text-fg-strong">{loadError}</p>
        <div class="flex flex-wrap items-center justify-center gap-2">
          {#if protocol !== "ftp"}
            <button type="button" class="btn btn-primary btn-sm" onclick={handleOpenExternal}>
              <Icon name="file" size={14} /> {t("fmMenu.openExternal")}
            </button>
          {/if}
          {#if onDownload}
            <button type="button" class="btn btn-sm" onclick={handleDownload}>
              <Icon name="download" size={14} /> {t("fm.download")}
            </button>
          {/if}
          <button type="button" class="btn btn-ghost btn-sm" onclick={() => (open = false)}>
            {t("fmEditor.close")}
          </button>
        </div>
      </div>
    {:else}
      {#if loading}
        <p class="empty absolute inset-0 text-sm"><Icon name="refresh" size={14} class="animate-spin" />{t("fm.loading")}</p>
      {/if}
      <div class="flex size-full">
        {#if lineNumbers}
          <pre
            bind:this={gutterEl}
            aria-hidden="true"
            class="m-0 shrink-0 overflow-hidden border-e border-hairline bg-page/40 py-4 ps-3 pe-2 text-end font-mono text-[13px] leading-5 text-muted select-none"
            dir="ltr">{lineNumbers}</pre>
        {/if}
        <div class="relative min-w-0 flex-1">
          {#if markParts}
            <pre
              bind:this={markLayer}
              aria-hidden="true"
              class="pointer-events-none absolute inset-y-0 start-0 m-0 overflow-hidden p-4 font-mono text-[13px] leading-5 text-transparent {wordWrap
                ? 'break-words whitespace-pre-wrap'
                : 'whitespace-pre'}"
              style:inset-inline-end="{scrollbarW}px"
              dir={textDir}>{markParts.before}<mark bind:this={markEl} class="rounded-sm bg-warning/40 text-transparent">{markParts.match}</mark>{markParts.after}</pre>
          {/if}
          {#if hlOn}
            <pre
              bind:this={hlEl}
              aria-hidden="true"
              style:right="{scrollbarW}px"
              class="pointer-events-none absolute inset-y-0 left-0 m-0 overflow-hidden p-4 font-mono text-[13px] leading-5 text-fg {wordWrap
                ? 'break-words whitespace-pre-wrap'
                : 'whitespace-pre'}"
              dir="ltr"><!-- highlight() çıktısı HTML kaçışlıdır -->{@html highlighted}</pre>
          {/if}
          <textarea
            bind:this={textarea}
            bind:value={text}
            aria-label={t("fmEditor.content")}
            spellcheck="false"
            wrap={wordWrap ? "soft" : "off"}
            dir={textDir}
            disabled={loading}
            onkeydown={onTextareaKeydown}
            oninput={updateCursor}
            onclick={updateCursor}
            onkeyup={updateCursor}
            onselect={updateCursor}
            onscroll={syncScroll}
            class="relative size-full resize-none border-0 bg-transparent p-4 font-mono text-[13px] leading-5 outline-none {hlOn
              ? 'text-transparent caret-fg selection:bg-primary-500/30 selection:text-transparent'
              : ''}"
          ></textarea>
        </div>
      </div>
    {/if}
  </div>

  <div class="flex h-7 shrink-0 items-center justify-between gap-2 border-t border-line bg-page/40 px-4 text-[11px] text-muted tabular-nums">
    <div class="flex items-center gap-3">
      <span>{t("fmEditor.lines", { count: lines })} · {t("fmEditor.chars", { count: text.length })}</span>
      {#if !loadError}
        <span>{label("fmEditor.cursorPos", `Ln ${cursorLine}, Col ${cursorCol}`, { line: cursorLine, col: cursorCol })}</span>
      {/if}
    </div>
    <div class="flex items-center gap-2">
      {#if !loadError}
        <button
          type="button"
          class="btn btn-ghost btn-xs h-5 px-1.5 text-[11px]"
          aria-pressed={wordWrap}
          onclick={() => (wordWrap = !wordWrap)}
        >
          {label("fmEditor.wrap", "Wrap")}
        </button>
      {/if}
      <span>{t(saving ? "fmEditor.saving" : dirty ? "fmEditor.modified" : "fmEditor.saved")}</span>
    </div>
  </div>
</dialog>
