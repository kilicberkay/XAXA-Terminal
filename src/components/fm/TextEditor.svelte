<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import { api } from "../../lib/api";
  import { app, connTarget, strandedEditors, unsavedEditors, type StrandedEditor } from "../../lib/app.svelte";
  import { openExternal } from "../../lib/externalEdits.svelte";
  import { endFileEdit, recordFileEdit } from "../../lib/fileEdits";
  import { t } from "../../lib/i18n.svelte";
  import { copyText, errorText, toast } from "../../lib/toast.svelte";
  import { recordClip } from "../../lib/clipboard.svelte";
  import Icon from "../Icon.svelte";
  import { checksBaseline, fileCapabilities, isUnreadable, readCurrent, remoteFs, type FileProtocol } from "./capabilities";
  import { highlightLines, languageOf, type Lang } from "./highlight";
  import { detectEol, restoreEol, toLf } from "./util";

  let {
    open = $bindable(false),
    connId,
    protocol = "sftp",
    path,
    onsaved,
    onOpenExternal,
    onDownload,
    scope = "",
    onrestore,
  }: {
    open?: boolean;
    connId: string;
    protocol?: FileProtocol;
    path: string;
    onsaved?: () => void;
    onOpenExternal?: () => void;
    onDownload?: () => void;
    /** Identifies the server (stable across reconnects); unsaved text is kept under it when the editor unmounts */
    scope?: string;
    /** Called on mount with the path of kept unsaved text for this scope: the parent opens the editor on it */
    onrestore?: (path: string) => void;
  } = $props();

  let dialog: HTMLDialogElement | undefined = $state();
  let backdropDown = false;
  let textarea: HTMLTextAreaElement | undefined = $state();
  let findInput: HTMLInputElement | undefined = $state();
  // text: what is edited (LF, no BOM). original: the exact server text, the conflict baseline for saves.
  let text = $state("");
  let original = $state("");
  const format = $derived(detectEol(original));
  const clean = $derived(toLf(original));
  let loading = $state(false);
  let saving = $state(false);
  let confirmClose = $state(false);
  /** Unsaved changes when "Open in external editor" was pressed: save / discard / cancel before switching */
  let confirmSwitch = $state(false);
  let saveConflict = $state(false);
  let sudoPrompt = $state(false);
  let sudoPassword = $state("");
  let sudoError = $state<string | null>(null);
  let loadError = $state<string | null>(null);
  const caps = $derived(fileCapabilities(protocol));
  const rfs = $derived(remoteFs(protocol, connId));
  let wordWrap = $state(true);
  /** File version session: one per open → close (recordFileEdit keeps the server text before its first write) */
  let sessionId = "";
  /** The sudo prompt came from an Overwrite: the sudo save does not check for outside changes either */
  let sudoForce = false;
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

  const dirty = $derived(text !== clean);
  // Close and quit confirmations count connections with unsaved editors
  $effect(() => {
    if (!open || !dirty) return;
    const id = connId;
    untrack(() => unsavedEditors.push(id));
    return () =>
      untrack(() => {
        const i = unsavedEditors.indexOf(id);
        if (i >= 0) unsavedEditors.splice(i, 1);
      });
  });
  const lines = $derived(countNewlines(text) + 1);

  // Highlighting is capped and line-cached so large files are not redrawn on every keystroke
  const HL_LIMIT = 200_000;
  const lang = $derived(languageOf(path));
  const hlOn = $derived(!!lang && text.length <= HL_LIMIT);
  const hlCache = new Map<string, string>();
  let hlCacheLang: Lang | null = null;
  // Trailing newline: keeps the layer the same height as the textarea
  const highlighted = $derived.by(() => {
    if (!hlOn || !lang) return "";
    if (hlCacheLang !== lang) {
      hlCache.clear();
      hlCacheLang = lang;
    }
    return highlightLines(text, lang, hlCache) + "\n ";
  });
  const lineNumbers = $derived(wordWrap ? "" : Array.from({ length: lines }, (_, i) => i + 1).join("\n") + "\n ");
  // A wrapped line takes several rows: its number hangs on an invisible copy of the line.
  // shortcut: one element per line, so none beyond 5000 lines or HL_LIMIT; draw only the lines in view when that is not enough
  const wrappedLines = $derived(wordWrap && lines <= 5000 && text.length <= HL_LIMIT ? text.split("\n") : null);
  const gutterWidth = $derived(`calc(${String(lines).length}ch + 1.25rem)`);
  let hlEl: HTMLPreElement | undefined = $state();
  let gutterEl: HTMLElement | undefined = $state();
  let markLayer: HTMLPreElement | undefined = $state();
  // Layers are kept narrower by the scrollbar width so wrapped lines break at the same column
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

  function updateScrollbarW(): void {
    if (textarea) scrollbarW = textarea.offsetWidth - textarea.clientWidth;
  }

  $effect(() => {
    const el = textarea;
    if (!el) return;
    updateScrollbarW();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(updateScrollbarW);
    ro.observe(el);
    return () => ro.disconnect();
  });

  $effect(() => {
    void text;
    void wordWrap;
    void tick().then(updateScrollbarW);
  });

  const MAX_MATCHES = 10_000;
  type FindMatch = { start: number; end: number };
  // Match on the original text: toLowerCase can change a string's length (e.g. "İ" → "i̇"), which would shift offsets
  const matches = $derived.by(() => {
    if (!findQuery) return [] as FindMatch[];
    const re = new RegExp(findQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
    const out: FindMatch[] = [];
    for (const m of text.matchAll(re)) {
      out.push({ start: m.index!, end: m.index! + m[0].length });
      if (out.length >= MAX_MATCHES) break;
    }
    return out;
  });

  $effect(() => {
    if (matchIndex >= matches.length) matchIndex = 0;
  });

  /** Beyond this the marks layer costs more than it helps: only the line of a match is scrolled to */
  const MARK_LIMIT = 1_000_000;
  const MAX_MARKS = 2000;
  // While focus is in the search box the textarea selection is invisible: the matches are marked in a separate layer.
  // Many matches or a large file: only the active one, drawn up to the end of its line (enough for wrapping and position).
  const allMarks = $derived(findOpen && matches.length <= MAX_MARKS && text.length <= HL_LIMIT);
  const markParts = $derived.by(() => {
    if (!findOpen || !matches.length || text.length > MARK_LIMIT) return null;
    const active = allMarks ? undefined : matches[matchIndex];
    if (!allMarks && !active) return null;
    let at = 0;
    const parts = (active ? [active] : matches).map((m) => {
      const before = text.slice(at, m.start);
      at = m.end;
      return { before, match: text.slice(m.start, m.end) };
    });
    const eol = active ? text.indexOf("\n", at) : -1;
    return { parts, after: text.slice(at, eol === -1 ? text.length : eol) };
  });

  $effect(() => {
    if (markLayer) syncScroll();
  });

  let loadSeq = 0;
  let destroyed = false;
  let restore: StrandedEditor | null = null;
  // Kept text is reopened only by an editor the user can see: one in a hidden tab (same server) must not take it into an
  // invisible, inert modal. Re-checked when the active tab changes or the vault unlocks.
  $effect(() => {
    void app.activeId;
    void app.vault;
    if (!dialog || open || !scope || !onrestore || dialog.closest("[inert]")) return;
    const i = strandedEditors.findIndex((s) => s.scope === scope);
    if (i < 0) return;
    restore = strandedEditors.splice(i, 1)[0];
    onrestore(restore.path);
  });
  onDestroy(() => {
    destroyed = true;
    loadSeq++;
    endFileEdit(sessionId);
    // The file panel unmounts when the connection drops: keep unsaved text instead of discarding it silently.
    // A closed tab or pane removes its connection first: its text was given up after the close confirmation.
    if (open && dirty && !loading && !loadError && scope && app.connections[connId]?.status === "closed") {
      strandedEditors.push({ scope, connId, path, text, original });
      toast(t("fmEditor.keptUnsaved", { path }), "info");
    }
  });

  $effect(() => {
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        dialog.showModal();
        sessionId = crypto.randomUUID();
        void load();
      }
    } else {
      if (dialog.open) {
        loadSeq++;
        dialog.close();
      }
      // The session ended: its first server text is not kept in memory any longer
      endFileEdit(sessionId);
      text = "";
      original = "";
      confirmClose = false;
      confirmSwitch = false;
      saveConflict = false;
      sudoPrompt = false;
      sudoPassword = "";
      sudoError = null;
      saving = false;
    }
  });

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
    saving = false;
    confirmClose = false;
    confirmSwitch = false;
    saveConflict = false;
    sudoPrompt = false;
    sudoPassword = "";
    sudoError = null;
    loadError = null;
    findOpen = false;
    findQuery = "";
    matchIndex = 0;
    cursorLine = 1;
    cursorCol = 1;
    text = original = "";
    if (restore?.path === path) {
      // Kept text from before the reconnect: "original" stays the old baseline, so SFTP saves still detect outside changes
      ({ text, original } = restore);
      wordWrap = text.length <= MARK_LIMIT;
      restore = null;
      loading = false;
      await tick();
      textarea?.focus();
      return;
    }
    try {
      const content = await rfs.readText(path);
      if (destroyed || seq !== loadSeq) return;
      original = content;
      text = toLf(content);
      // Wrapping megabytes stalls the window
      wordWrap = text.length <= MARK_LIMIT;
      await tick();
      if (!destroyed && seq === loadSeq && textarea) {
        textarea.setSelectionRange(0, 0);
        textarea.focus();
        updateCursor();
      }
    } catch (e) {
      if (destroyed || seq !== loadSeq) return;
      if (isUnreadable(e)) {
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

  function isPermissionError(e: unknown): boolean {
    const raw = typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
    const key = raw.split("|", 1)[0];
    return key === "err.fs.denied" || /permission denied/i.test(raw);
  }

  /**
   * The server text a write replaces. SFTP and WebDAV check the baseline while writing, so it is `original`; FTP, S3,
   * sudo and Overwrite read the file first. undefined: it differs from `original`, a conflict (nothing is written).
   */
  async function serverBefore(force: boolean, sudo: boolean): Promise<string | undefined> {
    if (!force && !sudo && checksBaseline(protocol)) return original;
    let now: string | null;
    try {
      now = await readCurrent(rfs, path);
    } catch (e) {
      // Binary or too large now: changed. An Overwrite stops here too: the text it would replace cannot be kept.
      if (!force && isUnreadable(e)) return undefined;
      throw e;
    }
    if (!force && now !== original) return undefined;
    // A missing file is created
    return now ?? "";
  }

  /**
   * Taken when a save starts; called after a successful write to keep the session's version. Also when the editor
   * closed during the write: the server changed all the same.
   */
  function versionOf(sudo: boolean) {
    const file = { sessionId, protocol, path, profileId: app.connections[connId]?.profileId ?? null, host: connTarget(connId), sudo };
    return (before: string, after: string): void => void recordFileEdit({ ...file, before, after });
  }

  async function save(force = false): Promise<boolean> {
    if (!dirty || saving || loading || loadError) return false;
    const seq = loadSeq;
    saving = true;
    saveConflict = false;
    sudoPrompt = false;
    sudoError = null;
    const content = restoreEol(text, format);
    const keepVersion = versionOf(false);
    try {
      const before = await serverBefore(force, false);
      if (destroyed || seq !== loadSeq) return false;
      if (before === undefined) {
        confirmClose = false;
        saveConflict = true;
        return false;
      }
      await rfs.writeText(path, content, force ? null : original);
      keepVersion(before, content);
      if (destroyed || seq !== loadSeq) return false;
      original = content;
      confirmClose = false;
      toast(t("fmEditor.saved"), "success");
      onsaved?.();
      return true;
    } catch (e) {
      if (destroyed || seq !== loadSeq) return false;
      if (!force && isConflictError(e)) {
        confirmClose = false;
        saveConflict = true;
      } else if (protocol === "sftp" && isPermissionError(e)) {
        confirmClose = false;
        sudoForce = force;
        sudoPrompt = true;
        sudoError = null;
      } else {
        toast(errorText(e), "error");
      }
      return false;
    } finally {
      if (!destroyed && seq === loadSeq) saving = false;
    }
  }

  async function saveWithSudo(e?: SubmitEvent): Promise<boolean> {
    e?.preventDefault();
    if (!dirty || saving || loading || loadError || protocol !== "sftp") return false;
    const seq = loadSeq;
    saving = true;
    sudoError = null;
    const content = restoreEol(text, format);
    const pw = sudoPassword || null;
    const keepVersion = versionOf(true);
    try {
      const before = await serverBefore(sudoForce, true);
      if (destroyed || seq !== loadSeq) return false;
      if (before === undefined) {
        sudoPrompt = false;
        sudoPassword = "";
        confirmClose = false;
        saveConflict = true;
        return false;
      }
      await api.sftpWriteTextSudo(connId, path, content, pw);
      keepVersion(before, content);
      if (destroyed || seq !== loadSeq) return false;
      original = content;
      sudoPrompt = false;
      sudoPassword = "";
      sudoError = null;
      confirmClose = false;
      toast(t("fmEditor.saved"), "success");
      onsaved?.();
      return true;
    } catch (err) {
      if (destroyed || seq !== loadSeq) return false;
      const msg = errorText(err);
      const raw = typeof err === "string" ? err : err instanceof Error ? err.message : String(err);
      if (raw === "err.sftp.sudoAuth" || raw.startsWith("err.sftp.sudoAuth|")) {
        sudoError = msg;
      } else {
        sudoPrompt = false;
        toast(msg, "error");
      }
      return false;
    } finally {
      if (!destroyed && seq === loadSeq) saving = false;
    }
  }

  function requestClose() {
    confirmSwitch = false;
    if (dirty) confirmClose = true;
    else open = false;
  }

  /** The toolbar's "Open in external editor": unsaved changes are never dropped without asking */
  function requestSwitch() {
    confirmClose = false;
    if (dirty && !loading && !loadError) confirmSwitch = true;
    else handleOpenExternal();
  }

  async function saveAndSwitch() {
    if ((await save()) && !dirty) handleOpenExternal();
    // Not saved (conflict, sudo prompt, error) or typed on meanwhile: the editor stays
    else confirmSwitch = false;
  }

  /** Where the cursor was when the search began: typing looks from here on, not from the last hit */
  let findFrom = 0;

  function openFind() {
    if (loading || loadError) return;
    if (!findOpen) findFrom = textarea?.selectionStart ?? 0;
    if (textarea && textarea.selectionStart !== textarea.selectionEnd) {
      const sel = text.slice(textarea.selectionStart, textarea.selectionEnd);
      if (sel && !sel.includes("\n")) findQuery = sel;
    }
    findOpen = true;
    findFirst();
    void tick().then(() => {
      findInput?.focus();
      findInput?.select();
    });
  }

  /** The cursor stays on the match that was found last */
  function closeFind() {
    // Whoever clicked into the text keeps their own cursor
    const pos = document.activeElement === textarea ? undefined : matches[matchIndex];
    findOpen = false;
    textarea?.focus();
    if (pos) textarea?.setSelectionRange(pos.start, pos.end);
    updateCursor();
  }

  /** Shows the first match from the cursor on, or the first one in the file */
  function findFirst() {
    if (!matches.length) return void (matchIndex = 0);
    const next = matches.findIndex((m) => m.start >= findFrom);
    jumpToMatch(Math.max(0, next));
  }

  function jumpToMatch(nextIdx: number) {
    if (!matches.length || !textarea) return;
    matchIndex = ((nextIdx % matches.length) + matches.length) % matches.length;
    const pos = matches[matchIndex];
    const focused = document.activeElement;
    textarea.setSelectionRange(pos.start, pos.end);
    // Some WebKit versions move the focus along with the selection
    if (focused instanceof HTMLElement && focused !== document.activeElement) focused.focus();
    updateCursor();
    // An unfocused textarea does not scroll to the selection: center on the mark position
    void tick().then(() => {
      if (!textarea) return;
      const markEl = markLayer?.querySelector<HTMLElement>("[data-active]");
      if (markEl) {
        textarea.scrollTop = Math.max(0, markEl.offsetTop - textarea.clientHeight / 2);
        textarea.scrollLeft = Math.max(0, markEl.offsetLeft - textarea.clientWidth / 2);
      } else {
        // Large file without the mark layer: center on the match's line (exact unless word wrap is on, which such files start without)
        const lineHeight = parseFloat(getComputedStyle(textarea).lineHeight) || 0;
        textarea.scrollTop = Math.max(0, countNewlines(text, pos.start) * lineHeight - textarea.clientHeight / 2);
      }
      syncScroll();
    });
  }

  function onkeydown(e: KeyboardEvent) {
    if (e.isComposing) return;
    if ((e.ctrlKey || e.metaKey) && (e.code === "KeyS" || (!e.code && e.key.toLowerCase() === "s"))) {
      e.preventDefault();
      void save();
    } else if ((e.ctrlKey || e.metaKey) && (e.code === "KeyF" || (!e.code && e.key.toLowerCase() === "f"))) {
      e.preventDefault();
      openFind();
    } else if (e.key === "F3") {
      e.preventDefault();
      if (findOpen) jumpToMatch(matchIndex + (e.shiftKey ? -1 : 1));
      else openFind();
    } else if (e.key === "Escape") {
      // Taken here, not in oncancel: Chromium lets a page refuse only one Esc, the next one closes the dialog
      e.preventDefault();
      e.stopPropagation();
      if (findOpen) closeFind();
      else requestClose();
    }
  }

  function onTextareaKeydown(e: KeyboardEvent) {
    if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const el = e.currentTarget as HTMLTextAreaElement;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      // Try insertText first to keep the browser's built-in Ctrl+Z undo history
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
  class="modal m-auto flex h-[90vh] w-[calc(100%-2rem)] max-w-[min(96vw,96rem)] flex-col rounded-xl border border-line bg-surface p-0 text-fg backdrop:bg-black/40 backdrop:backdrop-blur-[2px] not-open:hidden dark:backdrop:bg-black/60"
  onpointerdown={(e) => (backdropDown = e.target === dialog)}
  onclick={(e) => {
    if (backdropDown && e.target === dialog) {
      if (findOpen) closeFind();
      else requestClose();
    }
    backdropDown = false;
  }}
  oncancel={(e) => {
    e.preventDefault();
    if (findOpen) closeFind();
    else requestClose();
  }}
  onclose={() => {
    if (!open || !dialog || dialog.open) return;
    if (!dirty) return void (open = false);
    // The browser closed it (an Esc that never reached onkeydown): unsaved text is asked about first
    dialog.showModal();
    textarea?.focus();
    requestClose();
  }}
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
    <!-- A load error shows the same action in the body -->
    {#if caps.canExternalEdit && !loadError}
      <button type="button" class="btn btn-sm" title={t("fmEditor.switchExternalTitle")} onclick={requestSwitch}>
        <Icon name="file" size={14} /> <span class="max-sm:sr-only">{t("fmMenu.openExternal")}</span>
      </button>
    {/if}
    <button type="button" class="btn-icon" aria-label={t("fmEditor.close")} title={t("fmEditor.closeTitle")} onclick={requestClose}>
      <Icon name="x" />
    </button>
  </div>

  {#if saveConflict}
    <div class="flex flex-wrap items-center gap-2 border-b border-warn-line bg-warn-soft px-4 py-2 text-sm text-warn-fg" role="alert">
      <span class="min-w-48 flex-1">{t("fmEditor.conflict")}</span>
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => (saveConflict = false)}>{t("common.cancel")}</button>
      <button type="button" class="btn btn-sm" onclick={() => void copyText(text, t("fmEditor.reviewCopied"), "editor", path)}>{t("fmEditor.copyMine")}</button>
      <button type="button" class="btn btn-sm" onclick={() => void load()}>{t("fmEditor.reload")}</button>
      <button type="button" class="btn btn-danger btn-sm" onclick={() => void save(true)}>{t("fmEditor.overwrite")}</button>
    </div>
  {/if}

  {#if sudoPrompt}
    <form
      class="flex flex-wrap items-center gap-2 border-b border-warn-line bg-warn-soft px-4 py-2 text-sm text-warn-fg"
      role="alert"
      onsubmit={(e) => void saveWithSudo(e)}
    >
      <span class="min-w-48 flex-1">
        {sudoError ?? t("fmEditor.sudoPrompt")}
      </span>
      <!-- The prompt follows a failed save (Ctrl+S): the keyboard goes straight to the password -->
      <!-- svelte-ignore a11y_autofocus -->
      <input
        type="password"
        class="field field-sm w-44"
        autofocus
        bind:value={sudoPassword}
        placeholder={t("fmEditor.sudoPasswordPlaceholder")}
        aria-label={t("fmEditor.sudoPasswordPlaceholder")}
        autocomplete="off"
        disabled={saving}
      />
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        onclick={() => {
          sudoPrompt = false;
          sudoPassword = "";
          sudoError = null;
        }}
      >
        {t("common.cancel")}
      </button>
      <button type="submit" class="btn btn-primary btn-sm" disabled={saving}>
        {t("fmEditor.saveWithSudo")}
      </button>
    </form>
  {/if}

  {#if confirmClose}
    <div class="flex flex-wrap items-center gap-2 border-b border-warn-line bg-warn-soft px-4 py-2 text-sm text-warn-fg" role="alert">
      <span class="min-w-48 flex-1">{t("fmEditor.unsavedChanges")}</span>
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => (confirmClose = false)}>{t("common.cancel")}</button>
      <button type="button" class="btn btn-danger btn-sm" onclick={() => (open = false)}>{t("fmEditor.closeWithoutSaving")}</button>
      <button type="button" class="btn btn-primary btn-sm" onclick={async () => (await save()) && !dirty && (open = false)}>{t("fmEditor.saveAndClose")}</button>
    </div>
  {/if}

  {#if confirmSwitch}
    <div class="flex flex-wrap items-center gap-2 border-b border-warn-line bg-warn-soft px-4 py-2 text-sm text-warn-fg" role="alert">
      <span class="min-w-48 flex-1">{t("fmEditor.switchUnsaved")}</span>
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => (confirmSwitch = false)}>{t("common.cancel")}</button>
      <button type="button" class="btn btn-danger btn-sm" onclick={handleOpenExternal}>{t("fmEditor.discardAndSwitch")}</button>
      <button type="button" class="btn btn-primary btn-sm" disabled={saving} onclick={() => void saveAndSwitch()}>{t("fmEditor.saveAndSwitch")}</button>
    </div>
  {/if}

  {#if findOpen && !loadError}
    <div class="flex flex-wrap items-center gap-2 border-b border-line bg-page/60 px-3 py-2 text-sm">
      <Icon name="search" size={16} class="text-muted" />
      <input
        bind:this={findInput}
        bind:value={findQuery}
        class="field field-sm w-80 max-w-full"
        aria-label={t("fmEditor.findLabel")}
        placeholder={t("fmEditor.findPlaceholder")}
        oninput={(e) => {
          // Moving the selection would break a composition off
          if (!("isComposing" in e && e.isComposing)) findFirst();
        }}
        oncompositionend={findFirst}
        onkeydown={(e) => {
          if (e.isComposing) {
            // Keep composition Escape from closing the surrounding editor dialog
            if (e.key === "Escape") e.stopPropagation();
            return;
          }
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
      <span class="min-w-16 text-center tabular-nums {findQuery && !matches.length ? 'text-danger' : 'text-fg-2'}" role="status">
        {#if findQuery}{matches.length ? `${matchIndex + 1} / ${matches.length >= MAX_MATCHES ? `${MAX_MATCHES}+` : matches.length}` : "0 / 0"}{/if}
      </span>
      <button
        type="button"
        class="btn-icon size-7"
        aria-label={t("fmEditor.findPrev")}
        title={`${t("fmEditor.findPrev")} (Shift+Enter)`}
        disabled={!matches.length}
        onclick={() => jumpToMatch(matchIndex - 1)}
      >
        <Icon name="arrow-up" size={16} />
      </button>
      <button
        type="button"
        class="btn-icon size-7"
        aria-label={t("fmEditor.findNext")}
        title={`${t("fmEditor.findNext")} (Enter)`}
        disabled={!matches.length}
        onclick={() => jumpToMatch(matchIndex + 1)}
      >
        <Icon name="arrow-down" size={16} />
      </button>
      <button
        type="button"
        class="btn-icon size-7 ms-auto"
        aria-label={t("fmEditor.findClose")}
        title={t("fmEditor.findClose")}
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
          <!-- Only SFTP edits binary or large files externally; the others read text like this editor -->
          {#if caps.canExternalEdit && protocol === "sftp"}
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
        <p class="empty absolute inset-0 text-sm"><Icon name="refresh" size={14} class="animate-spin" />{t("common.loading")}</p>
      {/if}
      <div class="relative flex size-full" dir="ltr">
        {#if wrappedLines}
          <div class="shrink-0 border-e border-hairline bg-page/40 font-mono text-[13px]" style:width={gutterWidth}></div>
          <div
            bind:this={gutterEl}
            aria-hidden="true"
            data-numbers
            class="pointer-events-none absolute inset-y-0 left-0 overflow-hidden py-4 pe-4 font-mono text-[13px] leading-5 break-words whitespace-pre-wrap text-transparent select-none"
            style:right="{scrollbarW}px"
            style:padding-left="calc({gutterWidth} + 1rem)"
          >
            {#each wrappedLines as line, i (i)}<div class="relative">{line || " "}<span
                  class="absolute top-0 text-end whitespace-pre text-muted"
                  style:left="calc(-1 * ({gutterWidth} + 1rem))"
                  style:width="calc({gutterWidth} - 0.5rem)">{i + 1}</span
                ></div>{/each}
          </div>
        {:else if lineNumbers}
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
              dir={textDir}>{#each markParts.parts as part, i (i)}{part.before}<mark
                  data-active={!allMarks || i === matchIndex ? "" : undefined}
                  class="rounded-sm text-transparent {!allMarks || i === matchIndex
                    ? 'bg-warning-border/70 outline-2 outline-warning-border'
                    : 'bg-warning-border/25'}">{part.match}</mark>{/each}{markParts.after + "\n "}</pre>
          {/if}
          {#if hlOn}
            <pre
              bind:this={hlEl}
              aria-hidden="true"
              style:right="{scrollbarW}px"
              class="pointer-events-none absolute inset-y-0 left-0 m-0 overflow-hidden p-4 font-mono text-[13px] leading-5 text-fg {wordWrap
                ? 'break-words whitespace-pre-wrap'
                : 'whitespace-pre'}"
              dir="ltr"><!-- highlight() output is HTML-escaped -->{@html highlighted}</pre>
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
            oncopy={(e) => {
              const el = e.currentTarget;
              recordClip(el.value.slice(el.selectionStart, el.selectionEnd), "editor", path);
            }}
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
        <span>{t("fmEditor.cursorPos", { line: cursorLine, col: cursorCol })}</span>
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
          {t("fmEditor.wrap")}
        </button>
      {/if}
      <span>{t(saving ? "fmEditor.saving" : dirty ? "fmEditor.modified" : "fmEditor.saved")}</span>
    </div>
  </div>
</dialog>
