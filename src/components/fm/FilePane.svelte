<script lang="ts" module>
  import { readStore, writeStore } from "../../lib/app.svelte";

  const HIDDEN_KEY = "xaxa.fm.showHidden";
  /** Pointer drag highlight: shared between panes (target pane id and folder) */
  const dnd = $state<{ over: string | null; overDir: string | null }>({ over: null, overDir: null });
  /** Hidden file visibility: shared by all FilePane instances in the dual view */
  const prefs = $state({ showHidden: readStore(HIDDEN_KEY) === "1" });
  /** Ctrl+C / Ctrl+X: shared, so Ctrl+V in the other pane of the same file manager transfers the items */
  const shared = $state<{ clip: { op: "cut" | "copy"; items: import("../../lib/api").FileEntry[]; dir: string; pane: string; side: "local" | "remote"; conn: string } | null }>({ clip: null });
  /** A move of the cut items has started: they are not on offer for another paste. Until then a cancelled move keeps them */
  export function endCut(items: object): void {
    if (shared.clip?.op === "cut" && shared.clip.items === items) shared.clip = null;
  }
  /** Whether the panes list hidden files */
  export const showsHidden = (): boolean => prefs.showHidden;
  /** Resizable column widths (px), stored per side */
  type ColKey = "ext" | "size" | "mtime" | "perms" | "owner";
  const COL_DEFAULTS: Record<ColKey, number> = { ext: 56, size: 80, mtime: 128, perms: 96, owner: 80 };
</script>

<script lang="ts">
  import { onDestroy, tick, untrack, type Snippet } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { api, type FileEntry } from "../../lib/api";
  import { openExternal } from "../../lib/externalEdits.svelte";
  import { isRtl, locale, t } from "../../lib/i18n.svelte";
  import { actionKeys } from "../../lib/leaderKeys";
  import { keyHint, settings } from "../../lib/settings.svelte";
  import { beginOp, endOp, opDone } from "../../lib/ops.svelte";
  import { copyText, errorText, toast, toastFailures } from "../../lib/toast.svelte";
  import { compareChecksum, currentConn, enqueue, TRANSFER_END, transfers, type TransferEnd } from "../../lib/transfers.svelte";
  import Icon from "../Icon.svelte";
  import ConfirmDialog from "../ConfirmDialog.svelte";
  import DragChip from "../DragChip.svelte";
  import Modal from "../Modal.svelte";
  import { capturePointer } from "../pointerDrag";
  import ChmodDialog from "./ChmodDialog.svelte";
  import ContextMenu, { closedByPress, type MenuItem } from "../ContextMenu.svelte";
  import RemoteFind from "./RemoteFind.svelte";
  import TextEditor from "./TextEditor.svelte";
  import OpenWithDialog from "./OpenWithDialog.svelte";
  import { fileCapabilities, remoteFs, type FileProtocol } from "./capabilities";
  import { caseInsensitiveLocal, crumbStart, decide, extOf, formatSize, isSafeName, isWinPath, joinPath, nameMatcher, parentPath, rwx, type Decision } from "./util";
  import type { OverwritePolicy } from "../../lib/settings.svelte";

  type Side = "local" | "remote";
  /** A stopped operation is no failure */
  const CANCELLED = "err.sftp.cancelled";

  let {
    side,
    connId,
    protocol = "sftp",
    compact = false,
    path = $bindable(""),
    initialPath,
    ontransfer,
    onentries,
    onnavigate,
    onselect,
    compared,
    onupload,
    ondesktop,
    ondesktopdrag,
    ondownloadto,
    ondropfrom,
    oncd,
    editScope = "",
    onsend,
    onswitch,
    onpastefrom,
    onconflict,
    osdropdir = null,
    pathActions,
  }: {
    side: Side;
    connId: string;
    protocol?: FileProtocol;
    /** narrow side panel: name + size only */
    compact?: boolean;
    path?: string;
    /** On open (after reconnect) return to this folder; the home folder if it cannot be opened */
    initialPath?: string;
    /** Send the selection to the other side (remote: Download, local: Upload) */
    ontransfer?: (entries: FileEntry[], held?: boolean) => void;
    onentries?: (entries: FileEntry[]) => void;
    onnavigate?: (path: string) => void;
    onselect?: (count: number) => void;
    compared?: Map<string, "only" | "different" | "newer" | "older">;
    /** Pick a local file/folder and upload it to this (remote) folder */
    onupload?: (directory: boolean) => void;
    ondesktop?: (entries: FileEntry[]) => void;
    ondesktopdrag?: (entries: FileEntry[], signal: AbortSignal) => void;
    /** Remote panel: downloads to the desktop, or to a folder the user picks */
    ondownloadto?: (entries: FileEntry[], desktop: boolean) => void;
    /** Drag and drop from the other pane */
    /** dir: the folder row of this pane the items were dropped on, else null */
    ondropfrom?: (from: Side, dir: string | null) => void;
    /** Remote: cd to this folder in the terminal */
    oncd?: ((path: string) => void) | null;
    /** Remote: the server's identity across reconnects; unsaved editor text survives a dropped connection under it */
    editScope?: string;
    /** F6 / Ctrl+Enter (move: Shift+F6): send the selection to the other pane */
    onsend?: (entries: FileEntry[], move: boolean) => void;
    /** Tab: focus the other pane */
    onswitch?: () => void;
    /** Extra buttons at the end of the path bar (the file manager's bookmark star) */
    pathActions?: Snippet;
    /** Ctrl+V of items copied/cut in the other pane */
    onpastefrom?: (entries: FileEntry[], move: boolean) => void;
    /** Name conflict in a move/paste within this side: the overwrite question (Resume is not offered) */
    onconflict?: (src: FileEntry, dst: FileEntry, remaining: number) => Promise<{ policy: Exclude<OverwritePolicy, "ask">; all: boolean }>;
    /** Folder row an OS drag is over (highlighted) */
    osdropdir?: string | null;
  } = $props();

  const uid = $props.id();
  const remote = $derived(side === "remote");
  const caps = $derived(fileCapabilities(protocol));
  const rfs = $derived(remoteFs(protocol, connId));
  const isFtp = $derived(remote && protocol === "ftp");
  // Visible columns from the pane width (22rem: Modified, 28rem: Permissions). Rows, spacers and headers all use the
  // same count: WebKit's table-fixed treats a 0-wide hidden column as auto and splits Name's width with it
  let paneWidth = $state(0);
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const colStore = untrack(() => `xaxa.fm.cols.${side}`);
  const extStore = untrack(() => `xaxa.fm.ext.${side}`);
  let colW = $state<Record<ColKey, number>>({ ...COL_DEFAULTS, ...readCols() });
  let showExt = $state(readStore(extStore) === "1");
  /** Columns after Name, in order; Modified from 22rem, Permissions from 28rem, Owner (SFTP) from 34rem */
  const extraCols = $derived.by((): ColKey[] => {
    if (compact) return ["size"];
    const out: ColKey[] = showExt ? ["ext", "size"] : ["size"];
    if (paneWidth >= 22 * rem) out.push("mtime");
    if ((!remote || caps.canChmod) && paneWidth >= 28 * rem) out.push("perms");
    if (remote && caps.hasOwner && paneWidth >= 34 * rem) out.push("owner");
    return out;
  });
  const cols = $derived(1 + extraCols.length);
  const COL_LABEL: Record<ColKey, string> = { ext: "fm.colExt", size: "fm.colSize", mtime: "fm.colModified", perms: "fm.colPerms", owner: "fm.colOwner" };
  type Mark = "only" | "different" | "newer" | "older";
  const MARK_TEXT: Record<Mark, string> = { only: "fm.onlyHere", newer: "fm.newer", older: "fm.older", different: "fm.different" };
  const MARK_LABEL: Record<Mark, string> = { only: "fm.onlyHereLabel", newer: "fm.newerLabel", older: "fm.olderLabel", different: "fm.differentLabel" };

  function readCols(): Partial<Record<ColKey, number>> {
    try {
      const saved: unknown = JSON.parse(readStore(colStore) ?? "{}");
      if (!saved || typeof saved !== "object") return {};
      return Object.fromEntries(
        Object.entries(saved).filter(([k, v]) => k in COL_DEFAULTS && typeof v === "number" && v >= 32 && v <= 480),
      );
    } catch {
      return {};
    }
  }

  function setColWidth(k: ColKey, w: number) {
    colW[k] = Math.round(Math.max(32, Math.min(480, w)));
    writeStore(colStore, JSON.stringify(colW)); // storage full: the width still applies for this session
  }

  function toggleExt() {
    showExt = !showExt;
    writeStore(extStore, showExt ? "1" : "0");
  }

  // Dragging a column's start edge away from the column (toward Name) widens it
  function startResize(e: PointerEvent, k: ColKey) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX;
    const w0 = colW[k];
    const dir = isRtl() ? 1 : -1;
    capturePointer(e, (ev) => setColWidth(k, w0 + (ev.clientX - x0) * dir));
  }

  /** Keyboard resize: the arrow pointing toward Name widens */
  function resizeKey(e: KeyboardEvent, k: ColKey) {
    const toward = isRtl() ? "ArrowRight" : "ArrowLeft";
    const away = isRtl() ? "ArrowLeft" : "ArrowRight";
    if (e.key !== toward && e.key !== away) return;
    e.preventDefault();
    e.stopPropagation();
    setColWidth(k, colW[k] + (e.key === toward ? 8 : -8));
  }
  const dateFmt = $derived(new Intl.DateTimeFormat(locale(), { dateStyle: "short", timeStyle: "short" }));

  prefs.showHidden = readStore(HIDDEN_KEY) === "1";

  let entries = $state.raw<FileEntry[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let pathInput = $state("");
  let editingPath = $state(false);
  let pathInputEl: HTMLInputElement | undefined = $state();
  let filter = $state("");
  let appliedFilter = $state("");
  let filterTimer: ReturnType<typeof setTimeout> | undefined;
  let filterInputEl: HTMLInputElement | undefined = $state();
  let scrollEl: HTMLDivElement | undefined = $state();
  let scrollTop = $state(0);
  let viewportH = $state(600);
  const ROW_H = 24;
  const VIRTUAL_THRESHOLD = 200;
  const OVERSCAN = 20;

  $effect(() => {
    const q = filter;
    clearTimeout(filterTimer);
    if (!q || entries.length <= VIRTUAL_THRESHOLD) {
      appliedFilter = q;
      return;
    }
    filterTimer = setTimeout(() => {
      appliedFilter = q;
    }, 100);
    return () => clearTimeout(filterTimer);
  });
  const showHidden = $derived(prefs.showHidden);
  type SortKey = "name" | "ext" | "size" | "mtime" | "perms" | "owner";
  const sortStore = untrack(() => `xaxa.fm.sort.${side}`);
  const savedSort = readStore(sortStore)?.split(":") ?? [];
  const savedKey = (["name", "ext", "size", "mtime", "perms", "owner"] as const).find((k) => k === savedSort[0]);
  let sortKey = $state<SortKey>(savedKey ?? "name");
  let sortAsc = $state(!savedKey || savedSort[1] !== "desc");
  // Rows that resolve to the same path can be selected one by one but take no part in file operations.
  let ambiguous = $state.raw(new Set<string>());
  const rowKey = (e: FileEntry) => ambiguous.has(e.path) ? e : e.path;
  const selected = new SvelteSet<string | FileEntry>();
  let cursor = $state(-1);
  let anchor = -1;
  let table: HTMLTableElement | undefined = $state();
  let menu = $state<{ x: number; y: number; items: MenuItem[]; opener?: HTMLElement } | null>(null);
  let moreButton = $state<HTMLButtonElement>();
  let reqSeq = 0;
  /** Another folder is being opened: a background refresh of the shown one must not cancel that */
  let opening = false;

  const collator = $derived(new Intl.Collator(locale(), { numeric: true, sensitivity: "base" }));
  const view = $derived.by(() => {
    const match = nameMatcher(appliedFilter);
    const list = entries.filter(
      (e) => (showHidden || !e.name.startsWith(".")) && match(e.name),
    );
    const dir = sortAsc ? 1 : -1;
    return list.sort((a, b) => {
      const da = a.kind === "dir" ? 0 : 1;
      const db = b.kind === "dir" ? 0 : 1;
      if (da !== db) return da - db;
      let c = 0;
      if (sortKey === "size") c = a.size - b.size;
      else if (sortKey === "mtime") c = (a.mtime ?? 0) - (b.mtime ?? 0);
      else if (sortKey === "perms") c = (a.perms ?? 0) - (b.perms ?? 0);
      else if (sortKey === "owner") c = (a.uid ?? -1) - (b.uid ?? -1) || (a.gid ?? -1) - (b.gid ?? -1);
      else if (sortKey === "ext") c = collator.compare(extOf(a), extOf(b));
      return c * dir || collator.compare(a.name, b.name) * dir;
    });
  });
  const virtualized = $derived(view.length > VIRTUAL_THRESHOLD);
  const maxScroll = $derived(virtualized ? Math.max(0, view.length * ROW_H - viewportH) : 0);
  const clampedScroll = $derived(virtualized ? Math.min(scrollTop, maxScroll) : 0);
  const winStart = $derived(virtualized ? Math.max(0, Math.floor(clampedScroll / ROW_H) - OVERSCAN) : 0);
  const winEnd = $derived(
    virtualized ? Math.min(view.length, Math.ceil((clampedScroll + viewportH) / ROW_H) + OVERSCAN) : view.length,
  );
  const rendered = $derived(virtualized ? view.slice(winStart, winEnd) : view);
  const padTop = $derived(virtualized ? winStart * ROW_H : 0);
  const padBottom = $derived(virtualized ? Math.max(0, (view.length - winEnd) * ROW_H) : 0);
  $effect(() => {
    if (!virtualized || !scrollEl || scrollTop <= maxScroll) return;
    const limit = scrollEl.clientHeight ? scrollEl.scrollHeight - scrollEl.clientHeight : maxScroll;
    if (scrollTop > limit) {
      scrollTop = limit;
      scrollEl.scrollTop = limit;
    }
  });
  const selection = $derived(view.filter((e) => !ambiguous.has(e.path) && selected.has(e.path)));
  const selectedSize = $derived(selection.reduce((sum, e) => sum + (e.kind !== "dir" ? e.size : 0), 0));
  const hasSelectedFile = $derived(selection.some((e) => e.kind !== "dir"));
  const up = $derived(parentPath(path));
  const breadcrumbs = $derived.by(() => {
    if (!path) return [] as { label: string; path: string }[];
    if (isWinPath(path)) {
      const clean = path.replace(/[\\/]+$/, "");
      const out: { label: string; path: string }[] = [];
      if (clean.startsWith("\\\\")) {
        const parts = clean.slice(2).split(/[\\/]+/).filter(Boolean);
        if (parts.length >= 2) {
          const root = `\\\\${parts[0]}\\${parts[1]}`;
          out.push({ label: root, path: root });
          let acc = root;
          for (let i = 2; i < parts.length; i++) {
            acc = joinPath(acc, parts[i]);
            out.push({ label: parts[i], path: acc });
          }
        } else if (parts.length === 1) {
          const root = `\\\\${parts[0]}`;
          out.push({ label: root, path: root });
        }
        return out;
      }
      const parts = clean.split(/[\\/]+/).filter(Boolean);
      if (parts.length) {
        const root = parts[0] + "\\";
        out.push({ label: root, path: root });
        let acc = root;
        for (let i = 1; i < parts.length; i++) {
          acc = joinPath(acc, parts[i]);
          out.push({ label: parts[i], path: acc });
        }
      }
      return out;
    }
    const out: { label: string; path: string }[] = [];
    if (path.startsWith("/")) {
      out.push({ label: "/", path: "/" });
      const parts = path.split("/").filter(Boolean);
      let acc = "";
      for (const part of parts) {
        acc += "/" + part;
        out.push({ label: part, path: acc });
      }
    } else {
      out.push({ label: path, path });
    }
    return out;
  });

  // Narrow panes fold the middle of the path into "…" so the last segments stay readable
  const crumbFold = $derived(
    paneWidth ? crumbStart(breadcrumbs.map((c) => c.label), paneWidth - (compact ? 48 : 88)) : { start: 1, root: true },
  );
  const crumbFrom = $derived(crumbFold.start);
  // The rarely used toolbar actions move into a "…" menu only when the full row of 28px icons does not fit
  // Move to… is in the toolbar of the local pane only: one more remote icon would push New folder into "…" at the default size
  const barIcons = $derived(3 + (remote && caps.canRemoteFind ? 1 : 0) + 2 + (remote ? 0 : 1) + (onupload ? (caps.canFolderTransfer ? 2 : 1) : 0) + (remote && ontransfer ? 1 : 0));
  const wideBar = $derived(paneWidth === 0 || paneWidth >= barIcons * 1.75 * rem + 1.5 * rem);

  $effect(() => {
    onselect?.(selection.length);
  });

  function startEditPath() {
    pathInput = path;
    editingPath = true;
    void tick().then(() => {
      pathInputEl?.focus();
      pathInputEl?.select();
    });
  }

  function onSectionKeydown(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && (e.code === "KeyL" || (!e.code && e.key.toLowerCase() === "l"))) {
      e.preventDefault();
      startEditPath();
    }
  }

  export function toggleShowHidden() {
    prefs.showHidden = !prefs.showHidden;
    writeStore(HIDDEN_KEY, prefs.showHidden ? "1" : "0");
  }

  // The list and filter the cursor and anchor indexes belong to
  let listed: FileEntry[] = [];
  let listedFilter = "";
  /** Keeps the cursor and anchor on their files when the list changes (refresh, sorting, hidden files); a new filter
   * moves the cursor to its first match */
  function syncCursor() {
    if (listed === view) return;
    const follow = (i: number) => {
      const at = listed[i] ? view.findIndex((e) => rowKey(e) === rowKey(listed[i])) : -1;
      return at >= 0 ? at : Math.min(i, view.length - 1);
    };
    cursor = follow(cursor);
    anchor = follow(anchor);
    const q = appliedFilter.trim().toLowerCase();
    if (q && view.length && (cursor < 0 || appliedFilter !== listedFilter)) {
      const idx = Math.max(0, view.findIndex((e) => e.name.toLowerCase().startsWith(q)));
      if (cursor !== idx) {
        cursor = idx;
        scrollTo(idx);
      }
    }
    listed = view;
    listedFilter = appliedFilter;
  }
  $effect(() => {
    void view;
    untrack(syncCursor);
  });

  // Reload from scratch when connId changes (reconnect); the initial path is tried only on the first load
  let startPath = untrack(() => initialPath);
  $effect(() => {
    void connId;
    const p = startPath;
    startPath = undefined;
    untrack(() => (p ? restore(p) : goHome()));
  });

  async function restore(p: string) {
    const pending = navigate(p, { initial: true, quiet: true });
    const seq = reqSeq;
    if (!(await pending) && seq === reqSeq) await goHome();
  }

  let available = $state<number | null>(null);
  let used = $state<number | null>(null);
  const list = (p: string) => (remote ? rfs.list(p) : api.fsList(p));

  async function goHome() {
    const seq = ++reqSeq;
    loading = opening = true;
    try {
      const home = remote ? await rfs.home() : await api.fsHome();
      // Do not override another navigation started meanwhile (e.g. following the terminal)
      if (seq !== reqSeq) return;
      await navigate(home, { initial: true });
    } catch (e) {
      if (seq !== reqSeq) return;
      error = errorText(e);
      loading = opening = false;
      toast(t(remote ? "fm.remoteHomeFailed" : "fm.localHomeFailed", { error }), "error");
    }
  }

  /** false: could not list (a symlink is then treated as a file) */
  // Back/forward history of this pane (Alt+Left/Right, mouse back/forward buttons)
  const HISTORY_MAX = 50;
  let back: string[] = [];
  let forward: string[] = [];

  async function navigate(
    p: string,
    opts: { focus?: string; initial?: boolean; quiet?: boolean; mirrored?: boolean; history?: boolean } = {},
  ): Promise<boolean> {
    const seq = ++reqSeq;
    loading = true;
    opening = p !== path;
    // Cleared now, not when the listing arrives: text typed while it loads filters the new folder
    const typed = filter;
    if (p !== path) filter = "";
    try {
      const quota = (free: number | null, consumed: number | null) => {
        if (seq !== reqSeq) return;
        available = free;
        used = consumed;
      };
      quota(null, null);
      const result = remote ? await rfs.list(p) : await api.fsList(p);
      if (seq !== reqSeq) return false;
      if (remote && protocol === "sftp") {
        void api.sftpAvailable(connId, p).then((free) => quota(free, null)).catch(() => {});
      } else if (remote && protocol === "webdav") {
        void api.webdavQuota(connId, p).then((q) => quota(q.available, q.used)).catch(() => {});
      }
      const changed = p !== path;
      if (changed && path && !opts.history) {
        back = [...back.slice(1 - HISTORY_MAX), path];
        forward = [];
      }
      const paths = new Set<string>();
      const duplicates = new Set<string>();
      for (const e of result) {
        if (paths.has(e.path)) duplicates.add(e.path);
        paths.add(e.path);
      }
      if (ambiguous.size || duplicates.size) {
        for (const key of selected) if (typeof key !== "string" || duplicates.has(key)) selected.delete(key);
        if (renaming && duplicates.has(renaming.entry.path)) renaming = null;
        ambiguous = duplicates;
        for (const path of duplicates) toast(t("fm.invalidNameSkipped", { name: path }), "error");
      }
      entries = result;
      onentries?.(result);
      path = p;
      pathInput = p;
      error = null;
      if (changed) {
        renaming = null;
        selected.clear();
        cursor = anchor = -1;
        scrollTop = 0;
        if (scrollEl) scrollEl.scrollTop = 0;
        if (!opts.mirrored) onnavigate?.(p);
      }
      syncCursor();
      if (opts.focus) {
        const i = view.findIndex((e) => e.name === opts.focus);
        if (i >= 0) selectOnly(i);
      }
      return true;
    } catch (e) {
      if (seq !== reqSeq) return false;
      if (!filter) filter = typed;
      if (opts.quiet) return false;
      const msg = errorText(e);
      // Shown in the pane on a first load / refresh error, or if no folder has loaded yet
      if (opts.initial || p === path || path === "") error = msg;
      toast(`${p}: ${msg}`, "error");
      pathInput = path;
      return false;
    } finally {
      if (seq === reqSeq) loading = opening = false;
    }
  }

  export function refresh() {
    if (!opening) void navigate(path);
  }

  /** Refresh after a finished transfer: at once for a lone one, at most every 500 ms while a batch keeps finishing
   * (the last one always gets a trailing refresh), so N dropped files do not cost N listings. A slow listing (a big
   * folder, a distant server) waits longer while more files are on their way: it shares the line with them */
  const TRANSFER_REFRESH_MS = 500;
  let lastTransferRefresh = -Infinity;
  let listingMs = 0;
  let transferRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const moreComing = () =>
    transfers.some((x) => (x.status === "running" || x.status === "queued") &&
      (remote ? x.direction !== "download" && (x.dstConnId ?? x.connId) === connId : x.direction === "download"));
  export function refreshAfterTransfer() {
    clearTimeout(transferRefreshTimer);
    const run = () => {
      transferRefreshTimer = undefined;
      if (destroyed) return;
      // A listing slower than the interval would be thrown away by the next one, again and again: wait for it
      if (loading) {
        transferRefreshTimer = setTimeout(run, TRANSFER_REFRESH_MS);
        return;
      }
      const start = Date.now();
      lastTransferRefresh = start;
      if (!opening) void navigate(path).then(() => (listingMs = Date.now() - start));
    };
    const wait = lastTransferRefresh + Math.max(TRANSFER_REFRESH_MS, moreComing() ? 10 * listingMs : 0) - Date.now();
    if (wait <= 0) run();
    else transferRefreshTimer = setTimeout(run, wait);
  }

  // Local panes refresh silently when the window regains focus (files changed outside the app)
  function onWindowFocus() {
    if (!remote && !destroyed && !loading && path) void navigate(path, { quiet: true });
  }

  // An external-editor save landed in this pane's folder: show the new size/time
  function onRemoteSaved(e: Event) {
    const d = (e as CustomEvent<{ connId: string; dir: string }>).detail;
    if (remote && d.connId === connId && d.dir === path) refreshAfterTransfer();
  }
  /** A transfer ended in this pane's folder, or moved into a folder it shows a part of */
  function onTransferEnd(e: Event) {
    const { connId: conn, to } = (e as CustomEvent<TransferEnd>).detail;
    if (!path || conn !== (remote ? connId : null)) return;
    const sep = !remote && isWinPath(to) ? "\\" : "/";
    if (parentPath(to) === path || path === to || path.startsWith(to + sep)) refreshAfterTransfer();
  }
  $effect(() => {
    window.addEventListener("xaxa:remote-saved", onRemoteSaved);
    window.addEventListener(TRANSFER_END, onTransferEnd);
    return () => {
      window.removeEventListener("xaxa:remote-saved", onRemoteSaved);
      window.removeEventListener(TRANSFER_END, onTransferEnd);
    };
  });

  /** focus: name of an item to select and scroll to once listed */
  export function navigateTo(p: string, focus?: string) {
    return navigate(p, { mirrored: true, focus });
  }

  export function getSelected(): FileEntry[] {
    return selection;
  }

  async function onFilterKeydown(e: KeyboardEvent) {
    if (e.isComposing) return;
    if (e.key === "Enter" || e.key === "ArrowDown" || e.key === "ArrowUp") {
      // In a long list the typed filter may not be applied yet
      appliedFilter = filter;
      syncCursor();
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (filter) filter = "";
      else table?.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!view.length) return;
      e.preventDefault();
      const base = cursor >= 0 && cursor < view.length ? cursor : 0;
      const next = Math.max(0, Math.min(view.length - 1, base + (e.key === "ArrowDown" ? 1 : -1)));
      selectOnly(next);
    } else if (e.key === "Enter" && view.length) {
      e.preventDefault();
      // The previous folder is still listed while the next one loads
      if (loading) return;
      const target = view[cursor >= 0 && cursor < view.length ? cursor : 0];
      if (!target || ambiguous.has(target.path)) return;
      if (target.kind === "dir" || target.kind === "symlink") {
        const ok = await navigate(target.path, { quiet: target.kind === "symlink" });
        if (ok && !destroyed) filterInputEl?.focus();
        else if (target.kind === "symlink" && !destroyed) await openEntry(target);
      } else {
        void openEntry(target);
      }
    } else if (e.key === "Backspace" && !filter && up !== null && !loading) {
      e.preventDefault();
      const ok = await navigate(up);
      if (ok && !destroyed) filterInputEl?.focus();
    }
  }

  export function focusFilter() {
    filterInputEl?.focus();
    filterInputEl?.select();
  }

  /** Focuses the list; the cursor goes to the first row if it had none */
  /** Renames the selected item, if it is one */
  export function rename() {
    if (selection.length === 1) startRename(selection[0]);
  }

  export function newFolder() {
    if (path) openPrompt("mkdir");
  }

  export function focusList() {
    if (cursor < 0 && view.length) cursor = 0;
    table?.focus();
  }

  /** Selects exactly the visible items with these names */
  export function selectNames(names: Set<string>) {
    selected.clear();
    for (const en of view) if (names.has(en.name)) selected.add(rowKey(en));
  }

  /** Local pane: copies these items (OS drop) into dir, asking about name conflicts */
  export function copyIn(items: FileEntry[], dir = path) {
    return copyInto(items, dir, items.every((it) => parentPath(it.path) === dir));
  }

  async function goHistory(step: -1 | 1) {
    const target = (step < 0 ? back : forward).at(-1);
    if (target === undefined || loading) return;
    const from = path;
    if (!(await navigate(target, { history: true }))) return;
    if (step < 0) {
      back = back.slice(0, -1);
      forward = [...forward, from];
    } else {
      forward = forward.slice(0, -1);
      back = [...back, from];
    }
  }

  function goUp() {
    if (up === null) return;
    const win = isWinPath(path);
    const child = path.replace(win ? /[\\/]+$/ : /\/+$/, "").split(win ? /[\\/]/ : "/").pop();
    void navigate(up, { focus: child });
  }

  async function openEntry(e: FileEntry) {
    if (ambiguous.has(e.path)) return;
    if (e.kind === "dir") return void navigate(e.path);
    if (e.kind === "symlink" && (await navigate(e.path, { quiet: true }))) return;
    if (remote && caps.canReadBytes && imageMime(e.name)) void openPreview(e);
    else if (remote) openRemote(e);
    else if (!remote && e.kind === "file") {
      api.externalEditLocal(e.path, settings.externalEditor || null).catch((err) => toast(errorText(err), "error"));
    }
  }

  // --- Image preview ---
  const IMAGE_MIME: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    ico: "image/x-icon",
    svg: "image/svg+xml",
  };
  const imageMime = (name: string): string | undefined => IMAGE_MIME[name.split(".").pop()?.toLowerCase() ?? ""];
  let preview = $state<{ name: string; url: string | null } | null>(null);
  const IMAGE_MAX = 5 * 1024 * 1024; // the TEXT_LIMIT bound of SFTP, FTP and local reads on the Rust side

  async function openPreview(e: FileEntry) {
    const mime = imageMime(e.name);
    if (!mime || (remote && !rfs.readBytes)) return;
    if (e.kind === "file" && e.size > IMAGE_MAX) {
      toast(t("err.sftp.tooBig"), "error");
      return;
    }
    preview = { name: e.name, url: null };
    const current = preview;
    try {
      const b64 = await (remote ? rfs.readBytes!(e.path) : api.fsReadBytes(e.path));
      // SVG in <img> runs no scripts; the data URL is used only in this preview
      if (!destroyed && preview === current) preview.url = `data:${mime};base64,${b64}`;
    } catch (err) {
      if (!destroyed && preview === current) {
        preview = null;
        toast(errorText(err), "error");
      }
    }
  }

  // --- Quick look (Space): read-only text, or the image preview ---
  const QUICK_MAX = 512 * 1024;
  let quick = $state<{ name: string; path: string; text: string | null; error: string | null } | null>(null);
  let quickSeq = 0;

  async function quickLook(e: FileEntry) {
    if (ambiguous.has(e.path)) return;
    if (e.kind === "dir") return;
    if (imageMime(e.name) && (!remote || caps.canReadBytes)) return openPreview(e);
    const tooLarge = () => t("fm.quickTooLarge", { size: formatSize(QUICK_MAX, locale()) });
    if (e.kind === "file" && e.size > QUICK_MAX) {
      quick = { name: e.name, path: e.path, text: null, error: tooLarge() };
      return;
    }
    const seq = ++quickSeq;
    quick = { name: e.name, path: e.path, text: null, error: null };
    try {
      // Binary files are rejected by the backend (err.sftp.notText). A link's size is its target's: the backend
      // stats the target (reads stop at 5 MiB) and the cap is checked on what came back.
      const text = await (remote ? rfs.readText(e.path) : api.fsReadText(e.path));
      if (destroyed || seq !== quickSeq || quick?.path !== e.path) return;
      if (text.length > QUICK_MAX || new TextEncoder().encode(text).length > QUICK_MAX) quick.error = tooLarge();
      else quick.text = text;
    } catch (err) {
      if (!destroyed && seq === quickSeq && quick?.path === e.path) quick.error = errorText(err);
    }
  }

  // --- Remote search ---
  let findOpen = $state(false);

  function goToResult(p: string) {
    const dir = parentPath(p);
    if (dir !== null) void navigate(dir, { focus: p.split("/").pop() });
  }

  // --- Remote archiving ---
  const ARCHIVE_RE = /\.(zip|tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/i;
  let extractTarget = $state<FileEntry | null>(null);
  let extractBaseDir = "";

  async function compress(sel: FileEntry[]) {
    const dir = path;
    const base = sel.length === 1 ? sel[0].name : (dir.replace(/\/+$/, "").split("/").pop() || "archive");
    // tar replaces an existing file: names come from a fresh listing, the shown one may be stale
    const listed = await list(dir).catch(() => entries);
    const taken = new Set(listed.map((x) => x.name));
    let name = `${base}.tar.gz`;
    for (let i = 1; taken.has(name); i++) name = `${base}-${i}.tar.gz`; // do not overwrite an existing file
    const done = busyArchive(t("fm.compressing", { name }));
    try {
      await api.sshRemoteArchive(connId, dir, sel.map((x) => x.name), name);
      toast(t("fm.compressed", { name }), "success");
      // Compressing takes a while: a folder being opened or another selection made meanwhile is the user's
      const untouched = !opening && selection.length === sel.length && sel.every((x) => selected.has(rowKey(x)));
      if (path === dir) await (untouched ? navigate(dir, { focus: name, quiet: true }) : refresh());
    } catch (err) {
      toast(errorText(err), "error");
    } finally {
      done();
    }
  }

  /** Archive jobs running in this pane, shown in its status bar */
  const archiving = $state<{ id: number; label: string }[]>([]);
  let archiveSeq = 0;
  function busyArchive(label: string): () => void {
    const id = ++archiveSeq;
    archiving.push({ id, label });
    return () => {
      const i = archiving.findIndex((a) => a.id === id);
      if (i >= 0) archiving.splice(i, 1);
    };
  }

  /** Subfolder name derived from the archive name and not present in this folder (extraction must not overwrite any file) */
  const extractDir = $derived.by(() => {
    if (!extractTarget) return "";
    const base = extractTarget.name.replace(ARCHIVE_RE, "") || "archive";
    const taken = new Set(entries.map((x) => x.name));
    let name = base;
    for (let i = 1; taken.has(name); i++) name = `${base}-${i}`;
    return name;
  });

  async function extract(intoNewDir: boolean) {
    const target = extractTarget;
    const dir = extractDir;
    const baseDir = extractBaseDir || path;
    extractTarget = null;
    if (!target) return;
    const done = busyArchive(t("fm.extracting", { name: target.name }));
    try {
      const dest = intoNewDir ? joinPath(baseDir, dir) : baseDir;
      if (intoNewDir) await api.sftpMkdir(connId, dest);
      await api.sshRemoteExtract(connId, target.path, dest);
      toast(t("fm.extracted", { name: target.name }), "success");
      if (path === baseDir) refresh();
    } catch (err) {
      toast(errorText(err), "error");
    } finally {
      done();
    }
  }

  // --- Selection ---
  function selectOnly(i: number) {
    selected.clear();
    if (view[i]) selected.add(rowKey(view[i]));
    cursor = anchor = i;
    scrollTo(i);
  }

  function selectRange(i: number) {
    // The filter may have narrowed the list: an invisible anchor is ignored
    if (anchor < 0 || anchor >= view.length) anchor = i;
    selected.clear();
    for (let k = Math.min(anchor, i); k <= Math.max(anchor, i); k++) selected.add(rowKey(view[k]));
    cursor = i;
    scrollTo(i);
  }

  let typeAhead = "";
  let typeAheadTimer: ReturnType<typeof setTimeout> | undefined;

  function scrollTo(i: number) {
    if (virtualized && scrollEl) {
      // Row position accounts for the sticky header and error row so the row is not hidden under the header
      const headH = table?.tHead?.offsetHeight ?? 0;
      const first = document.getElementById(`${uid}-r${winStart}`);
      const base = first
        ? first.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop - winStart * ROW_H
        : headH;
      const top = base + i * ROW_H;
      const bottom = top + ROW_H;
      if (top - headH < scrollEl.scrollTop) scrollEl.scrollTop = Math.max(0, top - headH);
      else if (bottom > scrollEl.scrollTop + scrollEl.clientHeight) scrollEl.scrollTop = bottom - scrollEl.clientHeight;
      scrollTop = scrollEl.scrollTop;
      return;
    }
    requestAnimationFrame(() => document.getElementById(`${uid}-r${i}`)?.scrollIntoView({ block: "nearest" }));
  }

  function onRowClick(e: MouseEvent, i: number) {
    if (suppressClick) return;
    clearTimeout(renameTimer);
    // A slow second click on the name of the single selected item (not a double-click) renames it
    const en = view[i];
    if (!e.shiftKey && !e.ctrlKey && !e.metaKey && e.detail === 1 && cursor === i && selection.length === 1 && selected.has(en.path)
      && e.target instanceof Element && e.target.closest("[data-name]")) {
      renameTimer = setTimeout(() => startRename(en), 500);
      return;
    }
    if (e.shiftKey) selectRange(i);
    else if (e.ctrlKey || e.metaKey) {
      const p = rowKey(view[i]);
      if (selected.has(p)) selected.delete(p);
      else selected.add(p);
      cursor = anchor = i;
    } else selectOnly(i);
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.target !== table) return;
    const n = view.length;
    const mod = e.ctrlKey || e.metaKey;
    const move = (i: number) => {
      e.preventDefault();
      if (!n) return;
      i = Math.max(0, Math.min(n - 1, i));
      if (e.shiftKey) selectRange(i);
      else selectOnly(i);
    };
    if (e.altKey && !mod && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      return void goHistory(e.key === "ArrowLeft" ? -1 : 1);
    }
    if (e.key === "Tab" && onswitch && !mod && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      return onswitch();
    }
    if ((e.key === "F6" && !mod && !e.altKey) || (e.key === "Enter" && mod && !e.shiftKey && !e.altKey)) {
      e.preventDefault();
      if (selection.length) onsend?.(selection, e.key === "F6" && e.shiftKey);
      return;
    }
    if (e.code === "NumpadAdd" && !mod && !e.altKey) {
      e.preventDefault();
      return openPrompt("select");
    }
    switch (e.key) {
      case "ArrowDown":
        return move(cursor + 1);
      case "ArrowUp":
        return move(cursor < 0 ? 0 : cursor - 1);
      case "Home":
        return move(0);
      case "End":
        return move(n - 1);
      case "PageDown":
        return move(cursor + 10);
      case "PageUp":
        return move(cursor - 10);
      case "Enter":
        e.preventDefault();
        if (view[cursor]) void openEntry(view[cursor]);
        return;
      case "Backspace":
        e.preventDefault();
        return goUp();
      case "Delete":
        if (selection.length) {
          e.preventDefault();
          askDelete(selection, e.shiftKey);
        }
        return;
      case "F2":
        if (view[cursor]) {
          e.preventDefault();
          startRename(view[cursor]);
        }
        return;
      case "F5":
        e.preventDefault();
        return refresh();
      case "F7":
        e.preventDefault();
        if (path) openPrompt("mkdir");
        return;
      case "Insert": {
        e.preventDefault();
        const item = view[cursor];
        if (!item) return;
        if (selected.has(rowKey(item))) selected.delete(rowKey(item));
        else selected.add(rowKey(item));
        anchor = cursor = Math.min(n - 1, cursor + 1);
        return scrollTo(cursor);
      }
      case "ContextMenu":
        e.preventDefault();
        return openMenuAtCursor();
    }
    if (e.key === "F10" && e.shiftKey) {
      e.preventDefault();
      openMenuAtCursor();
    } else if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      for (const en of view) selected.add(rowKey(en));
    } else if (mod && !e.shiftKey && !e.altKey && (e.key.toLowerCase() === "x" || e.key.toLowerCase() === "c")) {
      if (!selection.length) return;
      e.preventDefault();
      clip(e.key.toLowerCase() === "x" ? "cut" : "copy");
    } else if (!mod && !e.altKey && (e.code === "Space" || e.key === " ") && !typeAhead) {
      // During type-ahead a space is part of the name ("my file")
      e.preventDefault();
      if (view[cursor]) void quickLook(view[cursor]);
    } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "v") {
      e.preventDefault();
      if (!e.repeat) void paste();
    } else if ((mod && e.key.toLowerCase() === "f") || (!mod && !e.altKey && e.key === "/")) {
      e.preventDefault();
      focusFilter();
    } else if (mod && (e.code === "Space" || e.key === " ")) {
      e.preventDefault();
      const item = view[cursor];
      if (item) {
        if (selected.has(rowKey(item))) selected.delete(rowKey(item));
        else selected.add(rowKey(item));
        anchor = cursor;
      }
    } else if (!mod && !e.altKey && e.key.length === 1 && (e.key.trim() || typeAhead) && n > 0) {
      clearTimeout(typeAheadTimer);
      typeAhead += e.key.toLowerCase();
      typeAheadTimer = setTimeout(() => (typeAhead = ""), 700);
      const start = Math.max(0, cursor);
      const after = view.findIndex((en, idx) => idx >= start && en.name.toLowerCase().startsWith(typeAhead));
      const hit = after !== -1 ? after : view.findIndex((en) => en.name.toLowerCase().startsWith(typeAhead));
      if (hit >= 0) {
        e.preventDefault();
        selectOnly(hit);
      }
    }
  }

  function clip(op: "cut" | "copy") {
    shared.clip = { op, items: [...selection], dir: path, pane: uid, side, conn: connId };
    // Protocols without server-side copy can only be pasted into the other pane
    if (op === "copy" && remote && !caps.canServerCopy) toast(t("fm.ftpCopyUnsupported"));
  }

  // --- Context menu ---
  function openMenuAtCursor() {
    const row = document.getElementById(`${uid}-r${cursor}`);
    const r = (row ?? table)?.getBoundingClientRect();
    if (r) showMenu(isRtl() ? r.right - 24 : r.left + 24, r.top + (row ? r.height : 8));
  }

  function onRowContext(e: MouseEvent, i: number) {
    e.preventDefault();
    e.stopPropagation();
    if (!selected.has(rowKey(view[i]))) selectOnly(i);
    else cursor = i;
    showMenu(e.clientX, e.clientY);
  }

  function onBlankContext(e: MouseEvent) {
    e.preventDefault();
    selected.clear();
    showMenu(e.clientX, e.clientY);
  }

  function showMenu(x: number, y: number) {
    const sel = selection;
    const one = sel.length === 1 ? sel[0] : null;
    const items: MenuItem[] = [];
    if (one && one.kind !== "dir")
      items.push({ label: t("fmMenu.preview"), icon: imageMime(one.name) ? "image" : "eye", keys: "Space", run: () => void quickLook(one) });
    if (remote) {
      if (caps.canSymlink && one?.kind === "symlink")
        items.push({
          label: t("fmMenu.showLinkTarget"),
          icon: "link",
          run: () => {
            void api
              .sftpReadlink(connId, one.path)
              .then((target) => toast(`${one.name} → ${target}`, "info"))
              .catch((e) => toast(errorText(e), "error"));
          },
        });
      if (one && one.kind !== "dir") {
        items.push({ label: t("fmMenu.edit"), icon: "edit", run: () => openEditor(one) });
        if (caps.canExternalEdit) {
          items.push({ label: t("fmMenu.openExternal"), icon: "file", run: () => openExternal(connId, one.path) });
          items.push({ label: t("fmEditor.reviewOpen"), icon: "eye", run: () => openExternal(connId, one.path, true) });
        }
      }
      if ((protocol === "sftp" || protocol === "ftp") && one?.kind === "file")
        items.push({ label: t("fm.checksum"), icon: "check", run: () => void compareChecksum(isFtp ? "ftp" : "sftp", connId, one.path) });
      if (oncd && (one?.kind === "dir" || !sel.length))
        items.push({ label: t("fmMenu.cdHere"), icon: "terminal", run: () => oncd(one?.path ?? path) });
      if (sel.length && ontransfer) items.push({ label: t("fmMenu.download"), icon: "download", keys: "F6", run: () => ontransfer(sel) });
      if (ondownloadto && sel.length) {
        items.push({ label: t("dnd.toDesktop"), icon: "download", run: () => ondownloadto(sel, true) });
        items.push({ label: t("dnd.toFolder"), icon: "download", run: () => ondownloadto(sel, false) });
      }
      if (ondesktop && canDragOut(sel)) {
        items.push({ label: t("dnd.desktopPrepare"), icon: "folder", run: () => ondesktop(sel) });
      }
      if (onupload) items.push({ label: t("fmMenu.uploadEllipsis"), icon: "upload", run: () => onupload(false) });
      if (one) items.push({ label: t("fmMenu.rename"), icon: "pencil", keys: "F2", run: () => openPrompt("rename", one) });
      if (sel.length) items.push({ label: t("dnd.moveTo"), icon: "folder", run: () => openMove(sel) });
      if (caps.canCompress && sel.length) items.push({ label: t("fmMenu.compress"), icon: "archive", sep: true, run: () => void compress(sel) });
      if (caps.canCompress && one?.kind === "file" && ARCHIVE_RE.test(one.name))
        items.push({
          label: t("fmMenu.extractHere"),
          icon: "archive",
          run: () => {
            extractBaseDir = path;
            extractTarget = one;
          },
        });
      if (sel.length) {
        // On FTP, permissions are offered only for Unix-style listings (when readable); without SITE CHMOD the server error is shown clearly
        const chmod = caps.canChmod && (protocol === "sftp" || sel.every((e) => e.perms !== null));
        if (chmod) items.push({ label: t("fmMenu.permissions"), icon: "lock", sep: true, run: () => openChmod(sel) });
        items.push({ label: t("fmMenu.delete"), icon: "trash", keys: "Delete", sep: !chmod, danger: true, run: () => askDelete(sel) });
      }
    } else {
      if (one?.kind === "file") items.push({ label: t("fmMenu.edit"), icon: "edit", run: () =>
        api.externalEditLocal(one.path, settings.externalEditor || null).catch((e) => toast(errorText(e), "error")) });
      if (sel.length && ontransfer) items.push({ label: t("fmMenu.upload"), icon: "upload", keys: "F6", run: () => ontransfer(sel) });
      if (one) items.push({ label: t("fmMenu.rename"), icon: "pencil", keys: "F2", run: () => openPrompt("rename", one) });
      if (sel.length) items.push({ label: t("dnd.moveTo"), icon: "folder", run: () => openMove(sel) });
      if (path && sel.length <= 1)
        items.push({
          label: t("fmMenu.reveal"),
          icon: "folder",
          run: () => api.fsReveal(one?.path ?? path).catch((e) => toast(errorText(e), "error")),
        });
      if (sel.length) items.push({ label: t("fmMenu.delete"), icon: "trash", keys: "Delete", sep: true, danger: true, run: () => askDelete(sel) });
    }
    if (sel.length && ontransfer) items.push({ label: t("fmMenu.queue"), icon: "plus", run: () => ontransfer(sel, true) });
    if (sel.length)
      items.push(
        { label: t("termMenu.copy"), icon: "copy", sep: true, keys: "Ctrl+C", run: () => clip("copy") },
        { label: t("fmMenu.cut"), icon: "scissors", keys: "Ctrl+X", run: () => clip("cut") },
      );
    if (shared.clip && path) items.push({ label: t("termMenu.paste"), icon: "clipboard", sep: !sel.length, keys: "Ctrl+V", run: () => void paste() });
    items.push({
      label: t("fmMenu.copyPath"),
      icon: "copy",
      sep: items.length > 0,
      run: () => copyText(sel.length ? sel.map((e) => e.path).join("\n") : path, t("fm.pathCopied"), "app"),
    });
    if (path && one?.kind === "dir")
      items.push({ label: t("fm.folderSize"), icon: "folder", run: () => void measureFolder(one) });
    if (path && sel.length > 1)
      items.push({ label: t("fm.renamePreview"), icon: "pencil", run: () => previewNames(sel) });
    if (path) {
      items.push({ label: t("fmMenu.newFile"), icon: "file", run: () => openPrompt("mkfile") });
      items.push({ label: t("fmMenu.newFolder"), icon: "folder-plus", keys: "F7", run: () => openPrompt("mkdir") });
    }
    items.push({ label: t("fmMenu.refresh"), icon: "refresh", keys: "F5", run: refresh });
    if (!sel.length) {
      items.push({ label: t("fm.selectPattern"), icon: "check", sep: true, keys: "Num+", run: () => openPrompt("select") });
      if (!compact) items.push({ label: t(showExt ? "fm.hideExtColumn" : "fm.showExtColumn"), icon: "sort-az", run: toggleExt });
    }
    menu = { x, y, items };
  }

  function openFind() {
    findOpen = true;
  }

  function openMoreMenu(e: MouseEvent) {
    if (closedByPress(e.currentTarget as HTMLElement)) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const items: MenuItem[] = [];
    if (remote && caps.canRemoteFind) items.push({ label: t("fm.remoteFind"), icon: "search", run: openFind });
    items.push({ label: t("fm.newFile"), icon: "file", sep: items.length > 0, run: () => openPrompt("mkfile") });
    items.push({ label: t("fm.newFolder"), icon: "folder-plus", keys: "F7", run: () => openPrompt("mkdir") });
    if (selection.length) items.push({ label: t("dnd.moveTo"), icon: "folder", run: () => openMove(selection) });
    if (onupload) {
      items.push({ label: t("fm.uploadFile"), icon: "upload", run: () => onupload(false) });
      if (caps.canFolderTransfer) items.push({ label: t("fm.uploadFolder"), icon: "folder", run: () => onupload(true) });
    }
    menu = { x: isRtl() ? r.right : r.left, y: r.bottom + 2, items, opener: e.currentTarget as HTMLElement };
  }

  function closeMenu() {
    menu = null;
    table?.focus();
  }

  // --- Create folder/file, move to, select by pattern ---
  type PromptMode = "mkdir" | "mkfile" | "move" | "select";
  const PROMPT_TITLE: Record<PromptMode, string> = { mkdir: "fm.newFolder", mkfile: "fm.newFile", move: "dnd.moveTitle", select: "fm.selectPattern" };
  let prompt = $state<{ mode: PromptMode; baseDir: string; value: string; error: string | null }>({
    mode: "mkdir",
    baseDir: "",
    value: "",
    error: null,
  });
  let promptOpen = $state(false);
  let promptBusy = $state(false);

  function openPrompt(mode: "mkdir" | "mkfile" | "select" | "rename", entry?: FileEntry) {
    if (mode === "rename") {
      if (entry) startRename(entry);
      return;
    }
    prompt = { mode, baseDir: path, value: mode === "select" ? "*" : "", error: null };
    promptOpen = true;
  }

  function invalidName(name: string, baseDir: string): string | null {
    if (!name) return t("fm.nameEmpty");
    if (name.includes("/")) return t("fm.nameSlash");
    if (name === "." || name === "..") return t("fm.nameInvalid");
    // On Windows "\" is a path separator: the name must not escape into a subfolder
    if (!remote && isWinPath(baseDir) && name.includes("\\")) return t("fm.nameInvalid");
    return null;
  }

  function validateName(name: string, baseDir: string, current?: string, listed = entries): string | null {
    const error = invalidName(name, baseDir);
    if (error) return error;
    // Windows/macOS names are case-insensitive; the entry being renamed itself may change case
    const fold = (n: string) => (!remote && caseInsensitiveLocal(baseDir) ? n.toLowerCase() : n);
    if (listed.some((e) => e.name !== current && fold(e.name) === fold(name))) return t("fm.nameExists");
    return null;
  }

  const MAX_FOLDERS = 512;
  const MAX_ITEMS = 50_000;
  let scan = $state<{ folder: string; files: number; bytes: number; busy: boolean; error: string | null } | null>(null);

  async function measureFolder(folder: FileEntry) {
    scan = { folder: folder.path, files: 0, bytes: 0, busy: true, error: null };
    const job = scan;
    const source = connId;
    const read = remote ? rfs.list : (dir: string) => api.fsList(dir, true);
    const pending = [folder.path];
    const limit = () => t("fm.scanLimit", { dirs: MAX_FOLDERS, items: MAX_ITEMS });
    let items = 0;
    try {
      for (const dir of pending) {
        const children = await read(dir);
        if (destroyed || scan !== job) return;
        if (source !== connId) throw t("fm.mirrorChanged");
        items += children.length;
        if (items > MAX_ITEMS) throw limit();
        let bytes = 0, files = 0;
        for (const child of children) {
          if (child.kind === "dir") {
            if (!isSafeName(child.name)) throw "err.fs.invalidPath";
            if (pending.length >= MAX_FOLDERS) throw limit();
            pending.push(joinPath(dir, child.name));
          } else if (child.kind === "file") {
            bytes += child.size;
            files++;
          }
        }
        job.files += files;
        job.bytes += bytes;
      }
    } catch (err) {
      job.error = errorText(err);
    } finally {
      job.busy = false;
    }
  }

  let batch = $state.raw<{ dir: string; names: string[]; existing: Set<string>; fold: (s: string) => string } | null>(null);
  let findText = $state("");
  let replacement = $state("");

  function previewNames(sel: FileEntry[]) {
    const limit = 500;
    if (sel.length > limit) return toast(t("fm.renamePreviewLimit", { limit }), "error");
    const insensitive = !remote && caseInsensitiveLocal(path);
    const fold = (s: string) => insensitive ? s.toLowerCase() : s;
    findText = replacement = "";
    batch = { dir: path, names: sel.map((e) => e.name), existing: new Set(entries.map((e) => fold(e.name))), fold };
  }

  const previewRows = $derived.by(() => {
    if (!batch) return [];
    const { dir, names, existing, fold } = batch;
    const targets = names.map((name) => name.replace(findText, () => replacement));
    const counts = new Map<string, number>();
    for (const key of targets.map(fold)) counts.set(key, (counts.get(key) ?? 0) + 1);
    return names.map((name, i) => {
      const target = targets[i];
      const key = fold(target);
      const conflict = (counts.get(key) ?? 0) > 1 || (key !== fold(name) && existing.has(key));
      return { name, target, error: invalidName(target, dir) ?? (conflict ? t("fm.nameExists") : null) };
    });
  });

  // --- Inline rename (F2 / slow second click on the selected name) ---
  let renaming = $state<{ entry: FileEntry; value: string; error: string | null } | null>(null);
  let renameTimer: ReturnType<typeof setTimeout> | undefined;

  function startRename(entry: FileEntry) {
    clearTimeout(renameTimer);
    if (ambiguous.has(entry.path)) return;
    const i = view.findIndex((en) => en.path === entry.path);
    if (i < 0) return;
    selectOnly(i);
    renaming = { entry, value: entry.name, error: null };
  }

  function renameInput(el: HTMLInputElement) {
    // The context menu focuses the table as it closes: take focus one frame later
    requestAnimationFrame(() => {
      el.focus();
      const dot = renaming?.entry.kind === "dir" ? -1 : el.value.lastIndexOf(".");
      el.setSelectionRange(0, dot > 0 ? dot : el.value.length);
    });
  }

  function endRename() {
    renaming = null;
    table?.focus();
  }

  /** keep: Enter (focus returns to the list); an invalid name or a failed rename keeps the box open with the error */
  async function commitRename(keep: boolean) {
    const r = renaming;
    if (!r) return;
    // Not typed in: a name with outer spaces stays as it is
    const name = r.value === r.entry.name ? r.value : r.value.trim();
    const baseDir = path;
    const error = name === r.entry.name ? null : validateName(name, baseDir, r.entry.name);
    if (error) {
      r.error = error;
      return;
    }
    if (keep) endRename();
    else renaming = null;
    if (name === r.entry.name) return;
    try {
      const to = joinPath(baseDir, name);
      if (remote) {
        // FTP/S3 renames replace an existing target: check a fresh listing, the shown one may be stale
        if (validateName(name, baseDir, r.entry.name, await list(baseDir))) throw "err.fs.exists";
        await renameRemote(r.entry, to);
      } else await api.fsRename(r.entry.path, to);
      if (!destroyed && path === baseDir) await navigate(baseDir, { focus: name });
    } catch (err) {
      if (destroyed || err === CANCELLED) return;
      // The typed name is not lost: the box opens again with the server's error
      if (path === baseDir && !renaming && view.some((en) => en.path === r.entry.path))
        renaming = { entry: r.entry, value: name, error: errorText(err) };
      else toast(`${r.entry.name}: ${errorText(err)}`, "error");
    }
  }

  /** An S3 folder is renamed by copying every object in it, which takes a while: with progress and Stop */
  async function renameRemote(entry: FileEntry, to: string): Promise<void> {
    const dir = entry.kind === "dir";
    if (protocol !== "s3" || !dir) return rfs.rename(entry.path, to, dir);
    opStarted("move", 1);
    try {
      await runOp("move", (id) => rfs.rename(entry.path, to, dir, id));
    } finally {
      opFinished("move", 1);
    }
  }

  // --- Cut / copy / paste ---
  const cutPaths = $derived(
    new Set(shared.clip?.op === "cut" && shared.clip.pane === uid ? shared.clip.items.map((en) => en.path) : []),
  );

  /** A free name in the target folder: "name (1).ext" (when pasting a copy into its own folder) */
  function freeName(name: string, isDir: boolean, taken: Set<string>, fold: (n: string) => string): string {
    const dot = isDir ? -1 : name.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    let n = name;
    for (let i = 1; taken.has(fold(n)); i++) n = `${stem} (${i})${ext}`;
    return n;
  }

  /** Cut items on their way: pasted again before their move started, they would be moved twice */
  let moving: object | null = null;
  async function paste() {
    const c = shared.clip;
    const dir = path;
    if (!c || !dir) return;
    // Remote paths mean nothing on another connection; a reconnect only gave this one a new id
    if ((remote || c.side !== side) && currentConn(c.conn) !== connId) return toast(t("fm.pasteOtherConnection"));
    // Copied in the other pane of this file manager: a transfer to this side
    if (c.side !== side) return onpastefrom?.(c.items, c.op === "cut");
    if (c.op === "cut") {
      if (dir === c.dir || moving === c.items) return;
      moving = c.items;
      return moveInto(c.items, dir).finally(() => (moving = null));
    }
    if (remote && !caps.canServerCopy) return toast(t("fm.ftpCopyUnsupported"));
    return copyInto(c.items, dir, c.dir === dir);
  }

  const foldFor = (dir: string) => (n: string) => (!remote && caseInsensitiveLocal(dir) ? n.toLowerCase() : n);

  type Planned = { it: FileEntry; name: string; replace: FileEntry | null };

  /** Target names for a move/copy into a folder: name conflicts go through the overwrite rule or question.
   * Replacing works for files only (a folder is never merged or deleted by a move). Conflicts it cannot resolve go to failed. */
  async function planNames(items: FileEntry[], existing: FileEntry[], fold: (n: string) => string, failed: string[]): Promise<Planned[]> {
    const byName = new Map(existing.map((en) => [fold(en.name), en]));
    const taken = new Set(byName.keys());
    const isTaken = { has: (n: string) => taken.has(fold(n)) };
    // The rule of the target's side: a local copy follows downloads, a copy on the server follows uploads
    const rule = remote ? settings.overwriteUpload : settings.overwriteDownload;
    // Resuming has no meaning for a move or copy here: that rule asks
    let all: Exclude<OverwritePolicy, "ask"> | null = rule === "ask" || rule === "resume" ? null : rule;
    const out: Planned[] = [];
    let skipped = 0;
    for (const [i, it] of items.entries()) {
      const dst = byName.get(fold(it.name));
      if (!dst) {
        taken.add(fold(it.name));
        out.push({ it, name: it.name, replace: null });
        continue;
      }
      let policy = all;
      if (policy === null) {
        if (!onconflict) {
          failed.push(t("dnd.moveExists", { name: it.name }));
          continue;
        }
        const remaining = items.slice(i + 1).filter((x) => byName.has(fold(x.name))).length;
        const r = await onconflict(it, dst, remaining);
        if (destroyed) return [];
        policy = r.policy;
        if (r.all) all = r.policy;
      }
      const d: Decision = policy === "resume" ? { action: "skip" } : decide(policy, it, dst, isTaken);
      if (d.action === "skip") {
        skipped++;
        continue;
      }
      if (fold(d.name) !== fold(it.name)) {
        taken.add(fold(d.name));
        out.push({ it, name: d.name, replace: null });
      } else if (it.kind === "dir" || dst.kind === "dir") {
        failed.push(t("dnd.moveExists", { name: it.name }));
      } else out.push({ it, name: d.name, replace: dst });
    }
    if (skipped) toast(t("fmTransfers.skipped", { count: skipped }), "info");
    return out;
  }

  const renameOne = (from: string, to: string, isDir: boolean) =>
    remote ? rfs.rename(from, to, isDir) : api.fsRename(from, to);

  /** Runs put, which creates the entry that replaces the file `old` in dir. `old` is only renamed until that worked:
   * put can fail (other file system, full disk), and through a link or another spelling of the folder `old` can be
   * the very file that is moved. */
  async function replaceFile(dir: string, old: FileEntry, put: () => Promise<void>) {
    // The connection of the start: the pane may go away in between, and its props then name the next one
    const fs = rfs;
    const rename = (from: string, to: string) => (remote ? fs.rename(from, to, false) : api.fsRename(from, to));
    // Cut by code points: 50 of them stay below the 255 bytes a file name may have
    const aside = joinPath(dir, `.${[...old.name].slice(0, 50).join("")}.xaxa-${crypto.randomUUID().slice(0, 8)}.bak`);
    const kept = () => toast(t("fm.oldKept", { name: old.name, path: aside }), "error");
    await rename(old.path, aside);
    try {
      await put();
    } catch (e) {
      try {
        // A failed put may still have delivered the new file (lost reply), and some servers rename over existing files
        if ((await (remote ? fs.list(dir) : api.fsList(dir))).some((en) => en.name === old.name)) throw e;
        await rename(aside, old.path);
      } catch {
        kept();
      }
      throw e;
    }
    await (remote ? fs.remove(aside, false) : api.fsRemove(aside, false)).catch(kept);
  }

  /** Copies items into dir on this side; a copy into its own folder gets a free name, other conflicts are asked */
  async function copyInto(items: FileEntry[], dir: string, sameDir: boolean) {
    if (!canMoveInto(items, dir)) return toast(t("dnd.moveIntoSelf"), "error");
    // Windows/macOS names are case-insensitive: a copied "README" must not replace "Readme"
    const fold = foldFor(dir);
    let existing: FileEntry[];
    try {
      // Even for the shown folder: a stale listing would let a server-side copy replace a file made since
      existing = await list(dir);
    } catch (e) {
      if (destroyed) stoppedEarly(items.length);
      else toast(`${dir}: ${errorText(e)}`, "error");
      return;
    }
    let plan: Planned[];
    const failed: string[] = [];
    if (sameDir) {
      const taken = new Set(existing.map((en) => fold(en.name)));
      plan = items.map((it) => {
        const name = freeName(it.name, it.kind === "dir", taken, fold);
        taken.add(fold(name));
        return { it, name, replace: null };
      });
    } else plan = await planNames(items, existing, fold, failed);
    if (destroyed) return stoppedEarly(items.length);
    opStarted("copy", plan.length);
    let copied = 0;
    for (const [i, { it, name, replace }] of plan.entries()) {
      if (destroyed || ops.copy.cancelled) {
        opFinished("copy", plan.length - i);
        if (!ops.copy.cancelled) stoppedEarly(plan.length - i);
        break;
      }
      const to = joinPath(dir, name);
      try {
        // A server-side copy replaces files only: it would write through a link, and a link deleted for it is lost if it fails
        if (replace && ((settings.preserveLinks && (it.kind === "symlink" || replace.kind === "symlink")) || (remote && replace.kind !== "file"))) {
          failed.push(t("dnd.moveExists", { name }));
          continue;
        }
        if (remote) {
          // A server-side copy goes through the transfer queue (progress and cancel live there)
          enqueue({ connId, dstConnId: connId, direction: "remote", from: it.path, to, name }, () => {
            if (!destroyed && path === dir) refreshAfterTransfer();
          });
          continue;
        }
        const copy = () => api.fsCopy(it.path, to, settings.preserveLinks);
        await (replace ? replaceFile(dir, replace, copy) : copy());
        copied++;
      } catch (err) {
        failed.push(`${it.name}: ${errorText(err)}`);
      } finally {
        opFinished("copy", 1);
      }
    }
    toastFailures(failed, items.length);
    // Server-side copies report in the transfer list; a single local item shows in the refreshed list
    if (!failed.length && copied > 1) toast(t("fm.copiedCount", { count: copied }), "success");
    if (!remote && !destroyed && path === dir) refresh();
  }

  let moveItems: FileEntry[] = [];
  function openMove(sel: FileEntry[]) {
    moveItems = [...sel];
    prompt = { mode: "move", baseDir: path, value: path, error: null };
    promptOpen = true;
  }

  async function submitPrompt(e: SubmitEvent) {
    e.preventDefault();
    if (promptBusy) return;
    const baseDir = prompt.baseDir || path;
    if (prompt.mode === "select") {
      const match = nameMatcher(prompt.value);
      for (const en of view) if (match(en.name)) selected.add(rowKey(en));
      promptOpen = false;
      return;
    }
    if (prompt.mode === "move") {
      const raw = prompt.value.trim();
      const win = !remote && isWinPath(raw);
      const dir = win ? raw.replace(/(.)[\\/]+$/, "$1").replace(/^([A-Za-z]:)$/, "$1\\") : raw.replace(/(.)\/+$/, "$1");
      if (!win && !dir.startsWith("/")) return void (prompt.error = t("dnd.moveInvalid"));
      if (!canMoveInto(moveItems, dir)) return void (prompt.error = t("dnd.moveIntoSelf"));
      promptOpen = false;
      if (dir !== baseDir) await moveInto(moveItems, dir);
      return;
    }
    const name = prompt.value.trim();
    prompt.error = validateName(name, baseDir);
    if (prompt.error) return;
    promptBusy = true;
    try {
      const targetPath = joinPath(baseDir, name);
      if (prompt.mode === "mkdir") {
        if (remote) await rfs.mkdir(targetPath);
        else await api.fsMkdir(targetPath);
      } else {
        // The shown listing may be stale (a file made in the terminal since): writing "" over it would empty it
        prompt.error = validateName(name, baseDir, undefined, await list(baseDir));
        if (prompt.error) return;
        if (remote) await rfs.writeText(targetPath, "");
        else await api.fsWriteText(targetPath, "");
      }
      promptOpen = false;
      if (path === baseDir) await navigate(baseDir, { focus: name });
    } catch (err) {
      prompt.error = errorText(err);
    } finally {
      promptBusy = false;
    }
  }

  function selectAll(el: HTMLInputElement) {
    requestAnimationFrame(() => el.select());
  }

  // --- Delete ---
  let deleteTargets = $state<FileEntry[]>([]);
  let deleteOpen = $state(false);
  /** Locally the default is the Recycle Bin; Shift+Delete and items that cannot be moved are deleted permanently (remote is always permanent) */
  let deletePermanent = $state(true);
  let trashFailed = $state(false);
  /** Items queued and finished so far per operation (all running ones of a kind together); Stop skips the items not started yet */
  type OpKind = "delete" | "copy" | "move" | "chmod";
  const OP_TEXT = {
    delete: ["fm.deletingProgress", "fm.deleteStop", "fm.deleteStopTitle"],
    copy: ["fm.copyingProgress", "fm.copyStop", "fm.copyStopTitle"],
    move: ["fm.movingProgress", "fm.moveStop", "fm.moveStopTitle"],
    chmod: ["fm.chmodProgress", "fm.chmodStop", "fm.chmodStop"],
  } as const;
  /** running: the item being worked on now, if the server side reports and stops it (see runOp) */
  const newOp = () => ({ total: 0, done: 0, cancelled: false, running: null as string | null });
  const ops = $state<Record<OpKind, ReturnType<typeof newOp>>>({ delete: newOp(), copy: newOp(), move: newOp(), chmod: newOp() });
  function opStarted(kind: OpKind, count: number) {
    if (!ops[kind].total) ops[kind].cancelled = false;
    ops[kind].total += count;
  }
  function opFinished(kind: OpKind, count: number) {
    const op = ops[kind];
    op.done += count;
    if (op.done >= op.total) op.total = op.done = 0;
  }
  /** One item of a long remote operation: `work` passes the id to its command, Stop ends it in the middle */
  async function runOp(kind: OpKind, work: (opId: string) => Promise<void>): Promise<void> {
    const id = beginOp();
    ops[kind].running = id;
    try {
      await work(id);
    } finally {
      endOp(id);
      if (ops[kind].running === id) ops[kind].running = null;
    }
  }
  /** Works through the items until Stop; on servers that answer several requests at once, files that need no order go
   * 8 at a time before the others, which go one by one */
  async function eachItem<T>(kind: OpKind, items: T[], free: (item: T) => boolean, work: (item: T) => Promise<void>): Promise<void> {
    let left = 0;
    async function run(queue: T[]) {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        if (destroyed || ops[kind].cancelled) {
          const count = queue.splice(0).length + 1;
          if (!ops[kind].cancelled) left += count;
          opFinished(kind, count);
        } else await work(item);
      }
    }
    const apart = (item: T) => remote && protocol !== "ftp" && free(item);
    const together = items.filter(apart);
    const rest = items.filter((item) => !apart(item));
    await Promise.all(Array.from({ length: 8 }, () => run(together)));
    await run(rest);
    if (left) stoppedEarly(left);
  }
  /** The pane went away (closed, switched, disconnected) before these items were worked on */
  const stoppedEarly = (count: number) => toast(t("fm.stoppedEarly", { count }), "error");
  function stopOp(kind: OpKind) {
    ops[kind].cancelled = true;
    const id = ops[kind].running;
    if (id) void api.opCancel(id).catch((e) => toast(errorText(e), "error"));
  }
  const deleteHasDir = $derived(deleteTargets.some((e) => e.kind === "dir"));

  function askDelete(sel: FileEntry[], permanent = false) {
    deleteTargets = [...sel];
    deletePermanent = remote || permanent;
    trashFailed = false;
    deleteOpen = true;
  }

  async function doDelete() {
    const targets = [...deleteTargets];
    const targetDir = path;
    deleteOpen = false;
    deleteTargets = [];
    if (!targets.length) return;
    opStarted("delete", targets.length);
    if (!deletePermanent) {
      try {
        await api.fsTrash(targets.map((en) => en.path));
      } catch (err) {
        toast(errorText(err), "error");
        // An item that cannot be moved stays in place; permanent delete happens only after a separate confirmation
        const left = await api.fsList(targetDir).then((l) => new Set(l.map((en) => en.path)), () => null);
        const failed = targets.filter((en) => !left || left.has(en.path));
        // A delete asked about meanwhile keeps its dialog: these are still in the list to delete again
        if (failed.length && !destroyed && !deleteOpen) {
          deleteTargets = failed;
          deletePermanent = trashFailed = true;
          deleteOpen = true;
        }
      } finally {
        opFinished("delete", targets.length);
      }
      if (!destroyed && path === targetDir) refresh();
      return;
    }
    const failed: string[] = [];
    let removed = 0;
    await eachItem("delete", targets, (en) => en.kind !== "dir", async (en) => {
      try {
        // A symlink is not deleted recursively: only the link is removed
        if (remote) await runOp("delete", (id) => rfs.remove(en.path, en.kind === "dir", id));
        else await api.fsRemove(en.path, en.kind === "dir");
        removed++;
      } catch (err) {
        if (err !== CANCELLED) failed.push(`${en.name}: ${errorText(err)}`);
      } finally {
        opFinished("delete", 1);
      }
    });
    toastFailures(failed, targets.length);
    // A single item needs no toast: the refreshed list shows it is gone
    if (!failed.length && removed > 1) toast(t("fm.deletedCount", { count: removed }), "success");
    if (!destroyed && path === targetDir) refresh();
  }

  // --- Permissions / editor ---
  let chmodTargets = $state<FileEntry[]>([]);
  let chmodOpen = $state(false);
  function openChmod(sel: FileEntry[]) {
    chmodTargets = [...sel];
    chmodOpen = true;
  }

  let editPath = $state("");
  let editEntry = $state<FileEntry | null>(null);
  let editOpen = $state(false);
  function openEditor(e: FileEntry) {
    editPath = e.path;
    editEntry = e;
    editOpen = true;
  }

  // Double-click / Enter on a remote file: the remoteOpenWith setting picks the editor
  let openWith = $state<FileEntry | null>(null);
  let openWithOpen = $state(false);
  function openRemote(e: FileEntry) {
    const how = settings.remoteOpenWith;
    if (how === "ask") {
      openWith = e;
      openWithOpen = true;
    } else if (how === "external" && caps.canExternalEdit) void openExternal(connId, e.path);
    else openEditor(e);
  }
  function chooseOpenWith(how: "internal" | "external", remember: boolean) {
    const e = openWith;
    openWith = null;
    if (!e) return;
    if (remember) settings.remoteOpenWith = how;
    if (how === "external" && caps.canExternalEdit) void openExternal(connId, e.path);
    else openEditor(e);
  }

  // --- Drag and drop (with pointer events) ---
  // No HTML5 DnD: Tauri's file drop support disables it on Windows (WebView2).
  // Dropping on the other pane: an "fmdrop" event is sent to the target pane, which calls its own ondropfrom.
  // Dropping on a folder in the same (remote) pane: the selection moves into that folder.
  const DRAG_THRESHOLD = 4;
  const DESKTOP_EDGE = 40;
  let press: { x: number; y: number; path: string; pointer: number; row: HTMLElement } | null = null;
  let desktopEdge: AbortController | null = null;
  let drag = $state<{ x: number; y: number; items: FileEntry[] } | null>(null);
  let suppressClick = false;

  /** S3 and WebDAV transfer single files only, so a folder cannot leave the window there */
  const canDragOut = (items: FileEntry[]) =>
    items.length > 0 && items.every((e) => e.kind === "file" || (e.kind === "dir" && caps.canFolderTransfer));

  /** If the folder is not one of the moved items or a subfolder of one */
  const canMoveInto = (items: FileEntry[], dir: string) => {
    const sep = !remote && isWinPath(dir) ? "\\" : "/";
    const fold = (p: string) => (!remote && caseInsensitiveLocal(dir) ? p.toLowerCase() : p);
    const d = fold(dir);
    return !items.some((it) => {
      const p = fold(it.path);
      return d === p || d.startsWith(p.replace(/[\\/]+$/, "") + sep);
    });
  };

  function onRowPointerDown(e: PointerEvent, i: number) {
    if (!ambiguous.has(view[i].path) && e.button === 0 && !e.shiftKey && !e.ctrlKey && !e.metaKey && e.currentTarget instanceof HTMLElement) {
      press = { x: e.clientX, y: e.clientY, path: view[i].path, pointer: e.pointerId, row: e.currentTarget };
    }
  }

  // On touch the event always goes to the pressed element: find it by position (jsdom has no elementFromPoint)
  const hit = (e: PointerEvent): Element | null =>
    document.elementFromPoint
      ? document.elementFromPoint(e.clientX, e.clientY)
      : e.target instanceof Element ? e.target : null;

  function dropTarget(el: Element | null, items: FileEntry[]): { pane: HTMLElement; dir: string | null } | null {
    const pane = el?.closest<HTMLElement>("[data-fm-pane]");
    if (!pane) return null;
    if (pane.dataset.fmPane === uid) {
      const dir = el?.closest<HTMLElement>("tr[data-dir]")?.dataset.dir ?? null;
      return dir && canMoveInto(items, dir) ? { pane, dir } : null;
    }
    const ok = pane.dataset.fmSide !== side && pane.dataset.fmConn === connId && pane.dataset.fmAccept === "1";
    return ok ? { pane, dir: el?.closest<HTMLElement>("tr[data-dir]")?.dataset.dir ?? null } : null;
  }

  function leaveDesktopEdge() {
    desktopEdge?.abort();
    desktopEdge = null;
  }

  function endDrag() {
    leaveDesktopEdge();
    if (press?.row.hasPointerCapture?.(press.pointer)) press.row.releasePointerCapture(press.pointer);
    press = null;
    drag = null;
    dnd.over = dnd.overDir = null;
  }

  // The visible height updates on resize, not just on scroll (so a tall pane has no empty bottom)
  $effect(() => {
    const el = scrollEl;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (el.clientHeight) viewportH = el.clientHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  });

  let destroyed = false;
  onDestroy(() => {
    destroyed = true;
    reqSeq++;
    clearTimeout(typeAheadTimer);
    clearTimeout(renameTimer);
    clearTimeout(transferRefreshTimer);
    if (press) endDrag();
  });

  function onWindowPointerMove(e: PointerEvent) {
    if (!press || e.pointerId !== press.pointer) return;
    if (e.pointerType === "mouse" && !(e.buttons & 1)) return endDrag();
    if (!drag) {
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_THRESHOLD) return;
      const i = view.findIndex((en) => en.path === press!.path);
      if (i < 0 || ambiguous.has(press.path)) return endDrag();
      if (!selected.has(press.path)) selectOnly(i);
      drag = { x: e.clientX, y: e.clientY, items: [...selection] };
      if (ondesktopdrag && e.pointerType === "mouse") press.row.setPointerCapture?.(press.pointer);
    }
    drag.x = e.clientX;
    drag.y = e.clientY;
    const target = dropTarget(hit(e), drag.items);
    dnd.over = target?.pane.dataset.fmPane ?? null;
    dnd.overDir = target?.dir ?? null;
    const viewportEdge = Math.min(e.clientX, e.clientY, window.innerWidth - e.clientX, window.innerHeight - e.clientY);
    if (target || viewportEdge > DESKTOP_EDGE) {
      leaveDesktopEdge();
    } else if (ondesktopdrag && e.pointerType === "mouse" && (e.buttons & 1) && !desktopEdge
      && canDragOut(drag.items)) {
      desktopEdge = new AbortController();
      ondesktopdrag(drag.items, desktopEdge.signal);
    }
  }

  function onWindowPointerUp(e: PointerEvent) {
    if (!press || e.pointerId !== press.pointer) return;
    const d = drag;
    const target = d ? dropTarget(hit(e), d.items) : null;
    endDrag();
    if (!d) return;
    // The click that follows the drop must not reduce the selection to one item
    suppressClick = true;
    setTimeout(() => (suppressClick = false));
    if (target?.dir && target.pane.dataset.fmPane === uid) void moveInto(d.items, target.dir);
    else target?.pane.dispatchEvent(new CustomEvent("fmdrop", { detail: { from: side, dir: target.dir } }));
  }

  function onWindowKeydown(e: KeyboardEvent) {
    if (e.key !== "Escape" || !press) return;
    const dragging = !!drag;
    endDrag();
    if (dragging) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function paneAttachment(el: HTMLElement) {
    const onDrop = (e: Event) => {
      const { from, dir } = (e as CustomEvent<{ from: Side; dir: string | null }>).detail;
      if (from !== side) ondropfrom?.(from, dir);
    };
    // Mouse back/forward buttons; default prevented so the webview itself does not navigate
    const onMouseNav = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      if (e.type === "mouseup") void goHistory(e.button === 3 ? -1 : 1);
    };
    el.addEventListener("mousedown", onMouseNav);
    el.addEventListener("mouseup", onMouseNav);
    el.addEventListener("fmdrop", onDrop);
    el.addEventListener("keydown", onSectionKeydown);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => (paneWidth = el.clientWidth));
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      el.removeEventListener("mousedown", onMouseNav);
      el.removeEventListener("mouseup", onMouseNav);
      el.removeEventListener("fmdrop", onDrop);
      el.removeEventListener("keydown", onSectionKeydown);
    };
  }

  /** Screen reader announcement of a finished move (the drop itself gives no other feedback) */
  let announce = $state("");

  /** Moves items into a folder; name conflicts go through the overwrite rule or question (files only are replaced) */
  async function moveInto(items: FileEntry[], dir: string) {
    if (!canMoveInto(items, dir)) return toast(t("dnd.moveIntoSelf"), "error");
    // Windows/macOS names are case-insensitive: "README" would replace "Readme"
    const fold = foldFor(dir);
    let existing: FileEntry[];
    try {
      existing = await list(dir);
    } catch (e) {
      if (destroyed) stoppedEarly(items.length);
      else toast(`${dir}: ${errorText(e)}`, "error");
      return;
    }
    const failed: string[] = [];
    const plan = await planNames(items, existing, fold, failed);
    if (destroyed) return stoppedEarly(items.length);
    if (plan.length) endCut(items);
    opStarted("move", plan.length);
    let moved = 0;
    await eachItem("move", plan, ({ it, replace }) => it.kind !== "dir" && !replace, async ({ it, name, replace }) => {
      const to = joinPath(dir, name);
      try {
        // The link may point to the file it would replace
        if (replace && it.kind === "symlink" && replace.kind !== "symlink") {
          failed.push(t("dnd.moveExists", { name }));
          return;
        }
        const move = () =>
          remote ? runOp("move", (id) => rfs.rename(it.path, to, it.kind === "dir", id)) : renameOne(it.path, to, it.kind === "dir");
        // An S3 rename replaces the target in one step
        await (replace && !(remote && protocol === "s3") ? replaceFile(dir, replace, move) : move());
        moved++;
      } catch (e) {
        if (e !== CANCELLED) failed.push(`${it.name}: ${errorText(e)}`);
      } finally {
        opFinished("move", 1);
      }
    });
    toastFailures(failed, items.length);
    if (destroyed) return;
    if (moved) announce = t("fm.movedCount", { count: moved, dir });
    refresh();
  }

  function kindChar(e: FileEntry) {
    return e.kind === "dir" ? "d" : e.kind === "symlink" ? "l" : "-";
  }

  function sortBy(k: typeof sortKey) {
    if (sortKey === k) sortAsc = !sortAsc;
    else {
      sortKey = k;
      sortAsc = true;
    }
    writeStore(sortStore, `${sortKey}:${sortAsc ? "asc" : "desc"}`);
  }

  const ariaSort = (k: typeof sortKey) => (sortKey === k ? (sortAsc ? "ascending" : "descending") : "none");
</script>

{#snippet th(k: typeof sortKey, label: string, cls: string, col?: ColKey)}
  <th
    class="sticky top-0 z-[1] h-7 bg-surface px-2 font-medium shadow-[inset_0_-1px_0_var(--line)] {cls || 'text-start'}"
    style:width={col ? `${colW[col]}px` : undefined}
    aria-sort={ariaSort(k)}
    aria-label={col ? label : undefined}
  >
    {#if col}
      <!-- Column resize handle on the edge toward Name: drag, or arrow keys while focused (a focusable separator is a widget) -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <span
        role="separator"
        tabindex="0"
        aria-orientation="vertical"
        aria-label={t("fm.resizeColumn", { name: label })}
        aria-valuenow={colW[col]}
        aria-valuemin={32}
        aria-valuemax={480}
        class="absolute inset-y-0 start-0 w-1.5 cursor-col-resize outline-none hover:bg-primary-500/40 focus-visible:bg-primary-500/60"
        onpointerdown={(e) => startResize(e, col)}
        onkeydown={(e) => resizeKey(e, col)}
      ></span>
    {/if}
    <button
      type="button"
      class="inline-flex items-center gap-1 rounded hover:text-fg {sortKey === k ? 'text-fg-2' : ''}"
      onclick={() => sortBy(k)}
    >
      {label}
      {#if sortKey === k}<Icon name="arrow-up" size={12} class={sortAsc ? "" : "rotate-180"} />{/if}
    </button>
  </th>
{/snippet}

<svelte:window
  onpointermove={onWindowPointerMove}
  onpointerup={onWindowPointerUp}
  onpointercancel={endDrag}
  onblur={endDrag}
  onfocus={onWindowFocus}
  onkeydowncapture={onWindowKeydown}
/>

<section
  class="flex h-full min-h-0 min-w-0 flex-col bg-surface {dnd.over === uid && !dnd.overDir ? 'ring-2 ring-primary-500 ring-inset' : ''}"
  aria-label={t(remote ? "fm.remoteFiles" : "fm.localFiles")}
  data-fm-pane={uid}
  data-fm-side={side}
  data-fm-conn={connId}
  data-fm-accept={ondropfrom ? "1" : "0"}
  {@attach paneAttachment}
>
  <!-- Path bar -->
  <div class="flex h-9 shrink-0 items-center gap-2 border-b border-line px-2">
    {#if !compact}
      <span class="eyebrow shrink-0">{t(remote ? "fm.remote" : "fm.local")}</span>
    {/if}
    {#if !editingPath}
      <nav
        aria-label={t("fm.breadcrumbs")}
        dir="ltr"
        class="field field-sm flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden font-mono text-xs"
      >
        {#if breadcrumbs.length}
          {#each breadcrumbs as seg, i (seg.path)}
            {#if i === crumbFrom && i > 1}
              {#if crumbFold.root}<Icon name="chevron-right" size={11} class="shrink-0 text-muted" />{/if}
              <button
                type="button"
                class="shrink-0 rounded px-1 py-0.5 text-fg-2 hover:bg-wash hover:text-fg-strong"
                title={breadcrumbs[i - 1].path}
                aria-label={breadcrumbs[i - 1].path}
                onclick={() => void navigate(breadcrumbs[i - 1].path)}
              >
                …
              </button>
            {/if}
            {#if i === 0 ? crumbFold.root : i >= crumbFrom}
              {#if i > 0}
                <Icon name="chevron-right" size={11} class="shrink-0 text-muted" />
              {/if}
              <button
                type="button"
                class="{i === 0 ? 'shrink-0' : 'min-w-0 truncate'} rounded px-1 py-0.5 hover:bg-wash hover:text-fg-strong {i === breadcrumbs.length - 1 ? 'font-medium text-fg-strong' : 'text-fg-2'}"
                title={seg.path}
                aria-current={i === breadcrumbs.length - 1 ? "location" : undefined}
                onclick={() => void navigate(seg.path)}
              >
                {seg.label}
              </button>
            {/if}
          {/each}
        {:else}
          <span class="px-1 text-muted">{remote ? "/" : t("fm.drives")}</span>
        {/if}
        <button
          type="button"
          class="h-full min-w-4 flex-1 cursor-text focus-visible:-outline-offset-2"
          aria-label={t("fm.editPath")}
          title={keyHint(t("fm.editPath"), "Ctrl+L")}
          onclick={startEditPath}
        ></button>
      </nav>
    {/if}
    <input
      bind:this={pathInputEl}
      class={editingPath ? "field field-sm min-w-0 flex-1 font-mono" : "sr-only"}
      tabindex={editingPath ? 0 : -1}
      aria-label={t(remote ? "fm.remotePath" : "fm.localPath")}
      placeholder={remote ? "/" : t("fm.drives")}
      dir="ltr"
      spellcheck="false"
      bind:value={pathInput}
      onfocus={() => (editingPath = true)}
      onblur={() => {
        editingPath = false;
        pathInput = path;
      }}
      onkeydown={(e) => {
        if (e.isComposing) return;
        if (e.key === "Enter") {
          editingPath = false;
          const target = pathInput.trim();
          if (target) void navigate(target);
          else pathInput = path;
          table?.focus();
        } else if (e.key === "Escape") {
          pathInput = path;
          editingPath = false;
          table?.focus();
        }
      }}
    />
    {@render pathActions?.()}
  </div>

  <!-- Toolbar: one fixed-height row of actions, then the filter row; the same in both panes so their lists align -->
  <div class="flex h-9 shrink-0 items-center overflow-hidden border-b border-line px-1.5">
    <button type="button" class="btn-icon" aria-label={t("fm.up")} title={t("fm.upTitle")} disabled={up === null || loading} onclick={goUp}>
      <Icon name="arrow-up" />
    </button>
    <button type="button" class="btn-icon" aria-label={t("fm.home")} title={t("fm.home")} disabled={loading} onclick={goHome}>
      <Icon name="home" />
    </button>
    <button type="button" class="btn-icon" aria-label={t("fm.refresh")} title={t("fm.refreshTitle")} onclick={refresh}>
      <Icon name="refresh" class={loading ? "animate-spin" : ""} />
    </button>
    {#if wideBar}
      {#if remote && caps.canRemoteFind}
        <button type="button" class="btn-icon" aria-label={t("fm.remoteFind")} title={t("fm.remoteFindTitle")} onclick={openFind}>
          <Icon name="search" />
        </button>
      {/if}
      <span class="toolbar-sep mx-0.5" aria-hidden="true"></span>
      <button type="button" class="btn-icon" aria-label={t("fm.newFile")} title={t("fm.newFile")} disabled={!path} onclick={() => openPrompt("mkfile")}>
        <Icon name="file" />
      </button>
      <button type="button" class="btn-icon" aria-label={t("fm.newFolder")} title={t("fm.newFolderTitle")} disabled={!path} onclick={() => openPrompt("mkdir")}>
        <Icon name="folder-plus" />
      </button>
      {#if !remote}
        <button type="button" class="btn-icon" aria-label={t("dnd.moveTo")} title={t("dnd.moveTo")} disabled={!selection.length} onclick={() => openMove(selection)}>
          <Icon name="folder" />
        </button>
      {/if}
      {#if onupload}
        <button type="button" class="btn-icon" aria-label={t("fm.uploadFile")} title={t("fm.uploadFile")} onclick={() => onupload(false)}>
          <Icon name="upload" />
        </button>
        {#if caps.canFolderTransfer}
          <button type="button" class="btn-icon" aria-label={t("fm.uploadFolder")} title={t("fm.uploadFolder")} onclick={() => onupload(true)}>
            <Icon name="folder" />
          </button>
        {/if}
      {/if}
    {:else}
      <button
        bind:this={moreButton}
        type="button"
        class="btn-icon"
        aria-label={t("sidebar.more")}
        title={t("sidebar.more")}
        aria-haspopup="menu"
        aria-expanded={menu?.opener === moreButton}
        onclick={openMoreMenu}
      >
        <Icon name="more" />
      </button>
    {/if}
    {#if remote && ontransfer}
      <button
        type="button"
        class="btn-icon"
        aria-label={t("fm.downloadSelected")}
        title={t("fm.downloadSelected")}
        disabled={!selection.length}
        onclick={() => ontransfer(selection)}
      >
        <Icon name="download" />
      </button>
    {/if}
  </div>
  <div class="flex h-9 shrink-0 items-center gap-1 border-b border-line px-1.5">
    <div class="relative min-w-0 flex-1">
      <Icon name="search" size={12} class="pointer-events-none absolute start-2 top-1/2 -translate-y-1/2 text-muted" />
      <input
        bind:this={filterInputEl}
        class="field field-sm ps-6 pe-6"
        placeholder={t("fm.filter")}
        title={keyHint(t("fm.filterGlobHint"), "Ctrl+F")}
        aria-label={t("fm.filterLabel")}
        bind:value={filter}
        onkeydown={(e) => void onFilterKeydown(e)}
      />
      {#if filter}
        <button
          type="button"
          class="absolute end-1 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted hover:text-fg"
          aria-label={t("fm.clearFilter")}
          title={t("fm.clearFilter")}
          onclick={() => {
            filter = "";
            filterInputEl?.focus();
          }}
        >
          <Icon name="x" size={12} />
        </button>
      {/if}
    </div>
    <button
      type="button"
      class="btn-icon"
      aria-label={t("fm.showHidden")}
      aria-pressed={showHidden}
      title={keyHint(t("fm.hiddenFiles"), actionKeys("hiddenFiles"))}
      onclick={toggleShowHidden}
    >
      <Icon name={showHidden ? "eye" : "eye-off"} />
    </button>
  </div>

  <!-- List -->
  <div
    bind:this={scrollEl}
    class="min-h-0 flex-1 overflow-auto scroll-pt-7"
    role="presentation"
    onscroll={(e) => {
      scrollTop = e.currentTarget.scrollTop;
      if (e.currentTarget.clientHeight) viewportH = e.currentTarget.clientHeight;
    }}
    oncontextmenu={onBlankContext}
    onclick={(e) => {
      if (e.target === e.currentTarget) selected.clear();
    }}
  >
    {#if error && !entries.length}
      <div class="empty" role="alert">
        <Icon name="alert" class="text-danger" />
        <p class="break-all text-danger">{error}</p>
        <button type="button" class="btn btn-sm mt-1" onclick={() => (path ? refresh() : goHome())}>{t("fm.retry")}</button>
      </div>
    {:else}
      <table
        bind:this={table}
        class="w-full table-fixed border-collapse text-xs outline-none select-none focus-visible:ring-2 focus-visible:ring-primary-500/40 focus-visible:ring-inset"
        role="grid"
        aria-multiselectable="true"
        aria-label={t(remote ? "fm.remoteList" : "fm.localList")}
        aria-busy={loading}
        aria-activedescendant={cursor >= 0 && cursor < view.length ? `${uid}-r${cursor}` : undefined}
        tabindex="0"
        onkeydown={onKeydown}
      >
        <thead class="text-start text-muted">
          <tr>
            {@render th("name", t("fm.colName"), "")}
            {#each extraCols as c (c)}
              {@render th(c, t(COL_LABEL[c]), c === "size" ? "text-end" : "", c)}
            {/each}
          </tr>
        </thead>
        <tbody>
          {#if error}
            <tr><td colspan={cols} class="bg-danger-soft px-2 py-1 text-danger">{error}</td></tr>
          {/if}
          {#if padTop > 0}
            <tr aria-hidden="true"><td colspan={cols} style:height="{padTop}px" class="p-0"></td></tr>
          {/if}
          {#each rendered as e, offset (rowKey(e))}
            {@const i = winStart + offset}
            {@const sel = selected.has(rowKey(e))}
            {@const mark = compared?.get(e.name)}
            {@const dropHere = (dnd.over === uid && dnd.overDir === e.path) || (osdropdir !== null && osdropdir === e.path)}
            <tr
              id="{uid}-r{i}"
              aria-selected={sel}
              data-dir={e.kind === "dir" && !ambiguous.has(e.path) ? e.path : undefined}
              class="h-6 cursor-default {cutPaths.has(e.path) ? 'opacity-60' : ''} {sel ? 'bg-accent-soft text-fg-strong' : 'text-fg-2 hover:bg-wash'} {i === cursor
                ? 'outline-1 -outline-offset-1 outline-primary-500/60'
                : ''} {dropHere ? 'bg-accent-soft outline-2 -outline-offset-2 outline-primary-500' : ''}"
              onpointerdown={(ev) => onRowPointerDown(ev, i)}
              onclick={(ev) => onRowClick(ev, i)}
              ondblclick={() => {
                clearTimeout(renameTimer);
                void openEntry(e);
              }}
              oncontextmenu={(ev) => onRowContext(ev, i)}
            >
              <td class="truncate px-2" title={e.target ? `${e.name} → ${e.target}` : e.name}>
                <span class="inline-flex max-w-full items-center gap-1.5 align-middle">
                  <Icon
                    name={e.kind === "dir" ? "folder" : e.kind === "symlink" ? "link" : "file"}
                    size={14}
                    class={e.kind === "dir" ? "text-primary-500" : "text-muted"}
                  />
                  {#if renaming && renaming.entry.path === e.path}
                    <input
                      class="field field-sm h-5 min-w-0 flex-1 px-1 py-0 {renaming.error ? 'border-danger' : ''}"
                      aria-label={t("fm.rename")}
                      aria-invalid={!!renaming.error}
                      aria-describedby={renaming.error ? `${uid}-rename-err` : undefined}
                      spellcheck="false"
                      dir="auto"
                      bind:value={renaming.value}
                      {@attach renameInput}
                      oninput={() => renaming && (renaming.error = null)}
                      onpointerdown={(ev) => ev.stopPropagation()}
                      onclick={(ev) => ev.stopPropagation()}
                      ondblclick={(ev) => ev.stopPropagation()}
                      onkeydown={(ev) => {
                        // Enter/Escape during an IME composition (CJK input) belong to the composition
                        if (ev.isComposing) return;
                        if (ev.key === "Enter") {
                          ev.preventDefault();
                          void commitRename(true);
                        } else if (ev.key === "Escape") {
                          ev.preventDefault();
                          ev.stopPropagation();
                          endRename();
                        }
                      }}
                      onblur={() => void commitRename(false)}
                    />
                    {#if renaming.error}
                      <span id="{uid}-rename-err" class="min-w-0 shrink truncate text-[11px] text-danger" role="alert" title={renaming.error}>{renaming.error}</span>
                    {/if}
                  {:else}
                    <span class="truncate" dir="auto" data-name>{e.name}</span>
                    {#if e.target}
                      <span class="min-w-0 shrink truncate text-[11px] text-muted" dir="auto">→ {e.target}</span>
                    {/if}
                  {/if}
                  {#if mark}
                    <span
                      class="shrink-0 text-[11px] font-medium {mark === 'different' ? 'text-danger' : mark === 'older' ? 'text-warning' : 'text-success'}"
                      title={t(MARK_LABEL[mark])}
                    ><span aria-hidden="true">{t(MARK_TEXT[mark])}</span><span class="sr-only">{t(MARK_LABEL[mark])}</span></span>
                  {/if}
                </span>
              </td>
              {#each extraCols as c (c)}
                {#if c === "ext"}
                  <td class="truncate px-2 text-muted">{extOf(e)}</td>
                {:else if c === "size"}
                  <td class="px-2 text-end whitespace-nowrap text-muted tabular-nums">
                    {#if e.kind !== "dir"}<span dir="ltr">{formatSize(e.size, locale())}</span>{/if}
                  </td>
                {:else if c === "mtime"}
                  <td class="truncate px-2 text-muted tabular-nums">{e.mtime ? dateFmt.format(e.mtime * 1000) : ""}</td>
                {:else if c === "perms"}
                  <td class="truncate px-2 font-mono text-[11px] text-muted" dir="ltr">{e.perms !== null ? kindChar(e) + rwx(e.perms) : ""}</td>
                {:else}
                  <td class="truncate px-2 font-mono text-[11px] text-muted" dir="ltr">{e.uid != null ? `${e.uid}:${e.gid ?? "?"}` : ""}</td>
                {/if}
              {/each}
            </tr>
          {/each}
          {#if padBottom > 0}
            <tr aria-hidden="true"><td colspan={cols} style:height="{padBottom}px" class="p-0"></td></tr>
          {/if}
        </tbody>
      </table>
      {#if !view.length && !loading && (entries.length || !error)}
        <p class="empty">{t(entries.length ? "fm.noMatch" : "fm.emptyFolder")}</p>
      {:else if loading && !entries.length}
        <p class="empty" role="status"><Icon name="refresh" size={14} class="animate-spin" />{t("common.loading")}</p>
      {/if}
    {/if}
  </div>

  <div class="flex h-6 shrink-0 items-center gap-2 border-t border-line px-2 text-[11px] text-muted tabular-nums">
    <span class="min-w-0 truncate" aria-live="polite">
      {t("fm.itemCount", { count: view.length })}{#if selection.length}{` · ${t("fm.selectedCount", { count: selection.length })}`}{#if hasSelectedFile}{" · "}<bdi dir="ltr">{formatSize(selectedSize, locale())}</bdi>{/if}{/if}
    </span>
    {#if available != null || used != null}
      <span class="ms-auto truncate">
        {#if available != null}{t("fm.spaceFree", { size: formatSize(available, locale()) })}{/if}
        {#if used != null}{available != null ? " · " : ""}{t("fm.spaceUsed", { size: formatSize(used, locale()) })}{/if}
      </span>
    {/if}
    <span class="sr-only" role="status">{announce}</span>
    {#each archiving as job (job.id)}
      <span class="ms-auto inline-flex min-w-0 shrink items-center gap-1 text-fg-2" role="status">
        <Icon name="archive" size={11} class="shrink-0 animate-pulse" />
        <span class="truncate">{job.label}</span>
      </span>
    {/each}
    {#each Object.entries(OP_TEXT) as [kind, [progress, stop, stopTitle]] (kind)}
      {@const op = ops[kind as OpKind]}
      {#if op.total > 0}
        <span class="ms-auto inline-flex shrink-0 items-center gap-1 text-fg-2" role="status">
          <Icon name="refresh" size={11} class="animate-spin" />
          {t(progress, { done: op.done, count: op.total })}
        </span>
        <!-- Changes several times a second: outside the live region -->
        {#if opDone(op.running)}<span class="shrink-0 text-fg-2" aria-hidden="true">· {t("fm.itemCount", { count: opDone(op.running) })}</span>{/if}
        <button type="button" class="btn-icon size-5 shrink-0" aria-label={t(stop)} title={t(op.running ? stop : stopTitle)} onclick={() => stopOp(kind as OpKind)}>
          <Icon name="x" size={11} />
        </button>
      {/if}
    {/each}
  </div>
</section>

{#if menu}
  <ContextMenu x={menu.x} y={menu.y} items={menu.items} button={menu.opener} onclose={closeMenu} />
{/if}

{#if drag}
  <DragChip x={drag.x} y={drag.y} text={t("dnd.items", { count: drag.items.length })} />
{/if}

{#if scan}
  <Modal open title={t("fm.folderSize")} onclose={() => (scan = null)}>
    <p class="break-all font-mono text-xs" dir="ltr">{scan.folder}</p>
    {#if scan.error}
      <p class="field-error" role="alert">{scan.error}</p>
    {:else}
      <p class="my-3 text-sm tabular-nums" role="status">
        {t(scan.busy ? "fm.scanning" : "fmTransfers.files", { count: scan.files })} · <bdi dir="ltr">{formatSize(scan.bytes, locale())}</bdi>
      </p>
    {/if}
    <p class="help">{t("fm.folderSizeHelp")}</p>
    {#snippet footer()}
      <button type="button" class="btn" onclick={() => (scan = null)}>{t(scan?.busy ? "common.cancel" : "common.close")}</button>
    {/snippet}
  </Modal>
{/if}

{#if batch}
  <Modal open title={t("fm.renamePreview")} width="max-w-xl" onclose={() => (batch = null)}>
    <div class="grid gap-2 sm:grid-cols-2">
      <label class="label">{t("fm.findText")}<input class="field" dir="auto" maxlength="255" bind:value={findText} /></label>
      <label class="label">{t("fm.replaceText")}<input class="field" dir="auto" maxlength="255" bind:value={replacement} /></label>
    </div>
    <p class="help">{t("fm.renamePreviewHelp")}</p>
    <ul class="mt-3 max-h-72 divide-y divide-line overflow-y-auto text-xs">
      {#each previewRows as item}
        <li class="grid grid-cols-[1fr_auto_1fr] items-center gap-2 break-all py-1.5">
          <bdi>{item.name}</bdi><Icon name="chevron-right" size={12} class="rtl:-scale-x-100" />
          <span><bdi>{item.target}</bdi>{#if item.error}<span class="block text-danger">{item.error}</span>{/if}</span>
        </li>
      {/each}
    </ul>
  </Modal>
{/if}

<!-- Create / rename / delete are used in the local pane too -->
<Modal
    bind:open={promptOpen}
    title={t(PROMPT_TITLE[prompt.mode])}
  >
    <form id="{uid}-prompt" onsubmit={submitPrompt}>
      <label class="label" for="{uid}-name">{t(prompt.mode === "move" ? "dnd.moveTarget" : prompt.mode === "select" ? "fm.selectPatternLabel" : "fm.colName")}</label>
      <input
        id="{uid}-name"
        class="field {prompt.mode === 'move' || prompt.mode === 'select' ? 'font-mono' : ''}"
        spellcheck="false"
        dir={prompt.mode === "move" ? "ltr" : "auto"}
        bind:value={prompt.value}
        aria-invalid={!!prompt.error}
        aria-describedby="{uid}-name-err"
        {@attach selectAll}
      />
      <p id="{uid}-name-err" class="field-error min-h-4" role="alert">{prompt.error ?? ""}</p>
      {#if prompt.mode === "select"}<p class="help">{t("fm.selectPatternHelp")}</p>{/if}
    </form>
    {#snippet footer()}
      <button type="button" class="btn" onclick={() => (promptOpen = false)} disabled={promptBusy}>{t("common.cancel")}</button>
      <button type="submit" form="{uid}-prompt" class="btn btn-primary" disabled={promptBusy}>
        {t(prompt.mode === "move" ? "dnd.move" : prompt.mode === "select" ? "fm.select" : "fm.create")}
      </button>
    {/snippet}
  </Modal>

  <ConfirmDialog
    bind:open={deleteOpen}
    title={t(deletePermanent ? "fm.deleteTitle" : "fm.trashTitle")}
    action={!deletePermanent
      ? t("fm.trashConfirm")
      : remote
        ? t("fm.deleteCount", { count: deleteTargets.length })
        : t("fm.deletePermanent")}
    icon="trash"
    onconfirm={doDelete}
  >
    <p class="mb-3 text-fg-2">
      {#if !deletePermanent}
        {t("fm.trashWarning")}
      {:else}
        {#if trashFailed}<strong class="text-danger">{t("fm.trashFailed")}</strong>{/if}
        {#if deleteHasDir}
          <strong class="text-danger">{t("fm.deleteDirsWarning")}</strong>
        {:else}
          {t("fm.deleteWarning")}
        {/if}
        {t("fm.cannotUndo")}
      {/if}
    </p>
    <ul class="max-h-48 space-y-0.5 overflow-auto rounded-lg border border-line bg-wash p-2 font-mono text-xs text-fg-2">
      {#each deleteTargets.slice(0, 50) as en (en.path)}
        <li class="flex items-center gap-1.5 truncate">
          <Icon name={en.kind === "dir" ? "folder" : en.kind === "symlink" ? "link" : "file"} size={12} class="text-muted" />
          <span class="truncate" dir="auto">{en.name}{en.kind === "dir" ? "/" : ""}</span>{en.kind === "dir"
            ? ` ${t("fm.recursive")}`
            : ""}
        </li>
      {/each}
      {#if deleteTargets.length > 50}<li class="text-muted">{t("fm.andMore", { count: deleteTargets.length - 50 })}</li>{/if}
    </ul>
  </ConfirmDialog>

<Modal open={!!quick} title={quick?.name ?? ""} width="max-w-4xl" onclose={() => (quick = null)}>
  {#if quick?.error}
    <p class="empty text-danger" role="alert">{quick.error}</p>
  {:else if quick?.text != null}
    <!-- Focusable so the scrollable text can be scrolled with the keyboard -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <pre
      class="max-h-[70vh] overflow-auto rounded-lg border border-line bg-wash p-3 font-mono text-xs whitespace-pre-wrap break-all text-fg-2"
      dir="auto"
      tabindex="0"
      aria-label={t("fm.quickLabel", { name: quick.name })}>{quick.text}</pre>
  {:else}
    <p class="empty" role="status"><Icon name="refresh" size={14} class="animate-spin" />{t("common.loading")}</p>
  {/if}
</Modal>

{#if remote && caps.canChmod}
  <ChmodDialog
    bind:open={chmodOpen}
    {connId}
    ftp={isFtp}
    entries={chmodTargets}
    onstart={(count) => opStarted("chmod", count)}
    run={async (work) => {
      try {
        if (ops.chmod.cancelled) throw CANCELLED;
        await runOp("chmod", work);
      } finally {
        opFinished("chmod", 1);
      }
    }}
    ondone={refresh}
  />
{/if}
<Modal open={!!preview} title={preview?.name ?? ""} width="max-w-4xl" onclose={() => (preview = null)}>
  {#if preview?.url}
    <img src={preview.url} alt={preview.name} class="mx-auto max-h-[70vh] max-w-full object-contain" />
  {:else}
    <p class="empty" role="status"><Icon name="refresh" size={14} class="animate-spin" />{t("common.loading")}</p>
  {/if}
</Modal>
{#if remote && (caps.canRemoteFind || caps.canCompress)}

  <RemoteFind bind:open={findOpen} {connId} {path} formId="{uid}-find" {ontransfer} ongo={goToResult} />

  <Modal open={!!extractTarget} title={t("fm.extractTitle")} onclose={() => (extractTarget = null)}>
    <p class="text-fg-2">{t("fm.extractConfirm", { name: extractTarget?.name ?? "", dir: extractDir })}</p>
    <p class="help">{t("fm.extractOverwriteWarning")}</p>
    {#snippet footer()}
      <button type="button" class="btn" onclick={() => (extractTarget = null)}>{t("common.cancel")}</button>
      <button type="button" class="btn btn-danger" onclick={() => extract(false)}>{t("fm.extractOverwrite")}</button>
      <button type="button" class="btn btn-primary" onclick={() => extract(true)}>
        <Icon name="archive" size={14} />{t("fm.extractToFolder", { dir: extractDir })}
      </button>
    {/snippet}
  </Modal>
{/if}
{#if remote}
  <OpenWithDialog bind:open={openWithOpen} name={openWith?.name ?? ""} onchoose={chooseOpenWith} />
  <TextEditor
    bind:open={editOpen}
    {connId}
    {protocol}
    path={editPath}
    onsaved={refresh}
    onOpenExternal={caps.canExternalEdit ? () => openExternal(connId, editPath) : undefined}
    onDownload={ontransfer && editEntry ? () => ontransfer([editEntry!]) : undefined}
    scope={editScope}
    onrestore={(p) => {
      editPath = p;
      editEntry = null;
      editOpen = true;
    }}
  />
{/if}
