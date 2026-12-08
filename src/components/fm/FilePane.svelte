<script lang="ts" module>
  const HIDDEN_KEY = "xaxa.fm.showHidden";
  /** Pointer drag highlight: shared between panes (target pane id and folder) */
  const dnd = $state<{ over: string | null; overDir: string | null }>({ over: null, overDir: null });
  /** Hidden file visibility: shared by all FilePane instances in the dual view */
  const prefs = $state({ showHidden: localStorage.getItem(HIDDEN_KEY) === "1" });
</script>

<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { api, type FileEntry } from "../../lib/api";
  import { openExternal } from "../../lib/externalEdits.svelte";
  import { isRtl, locale, t } from "../../lib/i18n.svelte";
  import { settings } from "../../lib/settings.svelte";
  import { errorText, toast } from "../../lib/toast.svelte";
  import { enqueue } from "../../lib/transfers.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";
  import ChmodDialog from "./ChmodDialog.svelte";
  import ContextMenu, { type MenuItem } from "../ContextMenu.svelte";
  import TextEditor from "./TextEditor.svelte";
  import { caseInsensitiveLocal, crumbStart, formatSize, isWinPath, joinPath, parentPath, rwx } from "./util";

  type Side = "local" | "remote";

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
    ondropfrom,
    oncd,
    editScope = "",
  }: {
    side: Side;
    connId: string;
    protocol?: "sftp" | "ftp";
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
    /** Drag and drop from the other pane */
    ondropfrom?: (from: Side) => void;
    /** Remote: cd to this folder in the terminal */
    oncd?: ((path: string) => void) | null;
    /** Remote: the server's identity across reconnects; unsaved editor text survives a dropped connection under it */
    editScope?: string;
  } = $props();

  const uid = $props.id();
  const remote = $derived(side === "remote");
  const isFtp = $derived(remote && protocol === "ftp");
  const isSftp = $derived(remote && protocol !== "ftp");
  // Visible columns from the pane width (22rem: Modified, 28rem: Permissions). Rows, spacers and headers all use the
  // same count: WebKit's table-fixed treats a 0-wide hidden column as auto and splits Name's width with it
  let paneWidth = $state(0);
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const cols = $derived(compact ? 2 : paneWidth >= 28 * rem ? 4 : paneWidth >= 22 * rem ? 3 : 2);
  const dateFmt = $derived(new Intl.DateTimeFormat(locale(), { dateStyle: "short", timeStyle: "short" }));

  prefs.showHidden = localStorage.getItem(HIDDEN_KEY) === "1";

  let entries = $state<FileEntry[]>([]);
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
  type SortKey = "name" | "size" | "mtime" | "perms";
  const sortStore = untrack(() => `xaxa.fm.sort.${side}`);
  const savedSort = localStorage.getItem(sortStore)?.split(":") ?? [];
  const savedKey = (["name", "size", "mtime", "perms"] as const).find((k) => k === savedSort[0]);
  let sortKey = $state<SortKey>(savedKey ?? "name");
  let sortAsc = $state(!savedKey || savedSort[1] !== "desc");
  const selected = new SvelteSet<string>();
  let cursor = $state(-1);
  let anchor = -1;
  let table: HTMLTableElement | undefined = $state();
  let menu = $state<{ x: number; y: number; items: MenuItem[] } | null>(null);
  let reqSeq = 0;

  const collator = $derived(new Intl.Collator(locale(), { numeric: true, sensitivity: "base" }));
  const view = $derived.by(() => {
    const q = appliedFilter.trim().toLowerCase();
    const list = entries.filter(
      (e) => (showHidden || !e.name.startsWith(".")) && (!q || e.name.toLowerCase().includes(q)),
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
      return c * dir || collator.compare(a.name, b.name) * dir;
    });
  });
  const virtualized = $derived(view.length > VIRTUAL_THRESHOLD);
  const winStart = $derived(virtualized ? Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN) : 0);
  const winEnd = $derived(
    virtualized ? Math.min(view.length, Math.ceil((scrollTop + viewportH) / ROW_H) + OVERSCAN) : view.length,
  );
  const rendered = $derived(virtualized ? view.slice(winStart, winEnd) : view);
  const padTop = $derived(virtualized ? winStart * ROW_H : 0);
  const padBottom = $derived(virtualized ? Math.max(0, (view.length - winEnd) * ROW_H) : 0);
  const selection = $derived(view.filter((e) => selected.has(e.path)));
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
  const barIcons = $derived(3 + (isSftp ? 1 : 0) + 2 + (onupload ? 2 : 0) + (ontransfer ? 1 : 0));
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

  function toggleShowHidden() {
    prefs.showHidden = !prefs.showHidden;
    localStorage.setItem(HIDDEN_KEY, prefs.showHidden ? "1" : "0");
  }

  $effect(() => {
    const len = view.length;
    if (len === 0) {
      if (cursor !== -1) cursor = -1;
    } else if (cursor >= len) {
      cursor = len - 1;
    }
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
    if (!(await navigate(p, { initial: true, quiet: true }))) await goHome();
  }

  const list = (p: string) => (isFtp ? api.ftpList(connId, p) : remote ? api.sftpList(connId, p) : api.fsList(p));

  async function goHome() {
    const seq = reqSeq;
    loading = true;
    try {
      const home = isFtp ? await api.ftpHome(connId) : remote ? await api.sftpHome(connId) : await api.fsHome();
      // Do not override another navigation started meanwhile (e.g. following the terminal)
      if (seq !== reqSeq) return;
      await navigate(home, { initial: true });
    } catch (e) {
      if (seq !== reqSeq) return;
      error = errorText(e);
      loading = false;
      toast(t(remote ? "fm.remoteHomeFailed" : "fm.localHomeFailed", { error }), "error");
    }
  }

  /** false: could not list (a symlink is then treated as a file) */
  async function navigate(p: string, opts: { focus?: string; initial?: boolean; quiet?: boolean; mirrored?: boolean } = {}): Promise<boolean> {
    const seq = ++reqSeq;
    loading = true;
    try {
      const result = await list(p);
      if (seq !== reqSeq) return false;
      const changed = p !== path;
      entries = result;
      onentries?.(result);
      path = p;
      pathInput = p;
      error = null;
      if (changed) {
        filter = "";
        renaming = null;
        selected.clear();
        cursor = anchor = -1;
        if (!opts.mirrored) onnavigate?.(p);
      }
      if (opts.focus) {
        const i = view.findIndex((e) => e.name === opts.focus);
        if (i >= 0) selectOnly(i);
      } else if (cursor >= view.length) cursor = view.length - 1;
      return true;
    } catch (e) {
      if (seq !== reqSeq) return false;
      if (opts.quiet) return false;
      const msg = errorText(e);
      // Shown in the pane on a first load / refresh error, or if no folder has loaded yet
      if (opts.initial || p === path || path === "") error = msg;
      toast(`${p}: ${msg}`, "error");
      pathInput = path;
      return false;
    } finally {
      if (seq === reqSeq) loading = false;
    }
  }

  export function refresh() {
    void navigate(path);
  }

  /** Refresh after a finished transfer: at once for a lone one, at most every 500 ms while a batch keeps finishing
   * (the last one always gets a trailing refresh), so N dropped files do not cost N listings */
  const TRANSFER_REFRESH_MS = 500;
  let lastTransferRefresh = -Infinity;
  let transferRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  export function refreshAfterTransfer() {
    if (transferRefreshTimer) return;
    const run = () => {
      transferRefreshTimer = undefined;
      lastTransferRefresh = Date.now();
      if (!destroyed) refresh();
    };
    const wait = lastTransferRefresh + TRANSFER_REFRESH_MS - Date.now();
    if (wait <= 0) run();
    else transferRefreshTimer = setTimeout(run, wait);
  }

  /** focus: name of an item to select and scroll to once listed */
  export function navigateTo(p: string, focus?: string) {
    return navigate(p, { mirrored: true, focus });
  }

  export function getSelected(): FileEntry[] {
    return selection;
  }

  export function focusFilter() {
    filterInputEl?.focus();
    filterInputEl?.select();
  }

  function goUp() {
    if (up === null) return;
    const win = isWinPath(path);
    const child = path.replace(win ? /[\\/]+$/ : /\/+$/, "").split(win ? /[\\/]/ : "/").pop();
    void navigate(up, { focus: child });
  }

  async function openEntry(e: FileEntry) {
    if (e.kind === "dir") return void navigate(e.path);
    if (e.kind === "symlink" && (await navigate(e.path, { quiet: true }))) return;
    if (isSftp && imageMime(e.name)) void openPreview(e);
    else if (remote && !(isFtp && imageMime(e.name))) openEditor(e);
    else if (!remote && e.kind === "file") {
      api.externalEditLocal(e.path, settings.externalEditor || null).catch((err) => toast(errorText(err), "error"));
    }
  }

  // --- Image preview (remote) ---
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
  let preview = $state<{ name: string; path: string; url: string | null } | null>(null);
  let previewSeq = 0;

  async function openPreview(e: FileEntry) {
    if (!isSftp) return;
    const mime = imageMime(e.name);
    if (!mime) return;
    const seq = ++previewSeq;
    preview = { name: e.name, path: e.path, url: null };
    try {
      const b64 = await api.sftpReadBytes(connId, e.path);
      // SVG in <img> runs no scripts; the data URL is used only in this preview
      if (seq === previewSeq && preview?.path === e.path) preview.url = `data:${mime};base64,${b64}`;
    } catch (err) {
      if (seq === previewSeq) {
        preview = null;
        toast(errorText(err), "error");
      }
    }
  }

  // --- Remote search ---
  let findOpen = $state(false);
  let findQuery = $state("");
  let findBusy = $state(false);
  let findResults = $state<string[] | null>(null);

  async function runFind(ev: SubmitEvent) {
    ev.preventDefault();
    const q = findQuery.trim();
    if (!q || findBusy) return;
    findBusy = true;
    try {
      findResults = await api.sshRemoteFind(connId, path, q);
    } catch (err) {
      toast(errorText(err), "error");
    } finally {
      findBusy = false;
    }
  }

  function goToResult(p: string) {
    findOpen = false;
    const dir = parentPath(p);
    if (dir !== null) void navigate(dir, { focus: p.split("/").pop() });
  }

  // --- Remote archiving ---
  const ARCHIVE_RE = /\.(zip|tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/i;
  let extractTarget = $state<FileEntry | null>(null);
  let extractBaseDir = "";

  async function compress(sel: FileEntry[]) {
    const base = sel.length === 1 ? sel[0].name : (path.replace(/\/+$/, "").split("/").pop() || "archive");
    const taken = new Set(entries.map((x) => x.name));
    let name = `${base}.tar.gz`;
    for (let i = 1; taken.has(name); i++) name = `${base}-${i}.tar.gz`; // do not overwrite an existing file
    toast(t("fm.compressing", { name }));
    try {
      await api.sshRemoteArchive(connId, path, sel.map((x) => x.name), name);
      toast(t("fm.compressed", { name }), "success");
      await navigate(path, { focus: name, quiet: true });
    } catch (err) {
      toast(errorText(err), "error");
    }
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
    toast(t("fm.extracting", { name: target.name }));
    try {
      const dest = intoNewDir ? joinPath(baseDir, dir) : baseDir;
      if (intoNewDir) await api.sftpMkdir(connId, dest);
      await api.sshRemoteExtract(connId, target.path, dest);
      toast(t("fm.extracted", { name: target.name }), "success");
      if (path === baseDir) refresh();
    } catch (err) {
      toast(errorText(err), "error");
    }
  }

  // --- Selection ---
  function selectOnly(i: number) {
    selected.clear();
    if (view[i]) selected.add(view[i].path);
    cursor = anchor = i;
    scrollTo(i);
  }

  function selectRange(i: number) {
    // The filter may have narrowed the list: an invisible anchor is ignored
    if (anchor < 0 || anchor >= view.length) anchor = i;
    selected.clear();
    for (let k = Math.min(anchor, i); k <= Math.max(anchor, i); k++) selected.add(view[k].path);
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
      const p = view[i].path;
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
      case "ContextMenu":
        e.preventDefault();
        return openMenuAtCursor();
    }
    if (e.key === "F10" && e.shiftKey) {
      e.preventDefault();
      openMenuAtCursor();
    } else if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      for (const en of view) selected.add(en.path);
    } else if (mod && !e.shiftKey && !e.altKey && (e.key.toLowerCase() === "x" || (e.key.toLowerCase() === "c" && !isFtp))) {
      if (!selection.length) return;
      e.preventDefault();
      clip = { op: e.key.toLowerCase() === "x" ? "cut" : "copy", items: [...selection], dir: path };
    } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "v") {
      e.preventDefault();
      void paste();
    } else if ((mod && e.key.toLowerCase() === "f") || (!mod && !e.altKey && e.key === "/")) {
      e.preventDefault();
      focusFilter();
    } else if (mod && (e.code === "Space" || e.key === " ")) {
      e.preventDefault();
      const item = view[cursor];
      if (item) {
        if (selected.has(item.path)) selected.delete(item.path);
        else selected.add(item.path);
        anchor = cursor;
      }
    } else if (!mod && !e.altKey && e.key.length === 1 && e.key.trim() && n > 0) {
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

  // --- Context menu ---
  function openMenuAtCursor() {
    const row = document.getElementById(`${uid}-r${cursor}`);
    const r = (row ?? table)?.getBoundingClientRect();
    if (r) showMenu(isRtl() ? r.right - 24 : r.left + 24, r.top + (row ? r.height : 8));
  }

  function onRowContext(e: MouseEvent, i: number) {
    e.preventDefault();
    e.stopPropagation();
    if (!selected.has(view[i].path)) selectOnly(i);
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
    if (remote) {
      if (isSftp && one?.kind === "symlink")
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
      if (isSftp && one && one.kind !== "dir" && imageMime(one.name))
        items.push({ label: t("fmMenu.preview"), icon: "image", run: () => void openPreview(one) });
      if (one && one.kind !== "dir") {
        items.push({ label: t("fmMenu.edit"), icon: "edit", run: () => openEditor(one) });
        if (isSftp) {
          items.push({ label: t("fmMenu.openExternal"), icon: "file", run: () => openExternal(connId, one.path) });
          items.push({ label: t("fmEditor.reviewOpen"), icon: "eye", run: () => openExternal(connId, one.path, true) });
        }
      }
      if (oncd && (one?.kind === "dir" || !sel.length))
        items.push({ label: t("fmMenu.cdHere"), icon: "terminal", run: () => oncd(one?.path ?? path) });
      if (sel.length && ontransfer) items.push({ label: t("fmMenu.download"), icon: "download", run: () => ontransfer(sel) });
      if (ondesktop && sel.length && sel.every((entry) => entry.kind === "file" || entry.kind === "dir")) {
        items.push({ label: t("dnd.desktopPrepare"), icon: "folder", run: () => ondesktop(sel) });
      }
      if (onupload) items.push({ label: t("fmMenu.uploadEllipsis"), icon: "upload", run: () => onupload(false) });
      if (one) items.push({ label: t("fmMenu.rename"), icon: "pencil", run: () => openPrompt("rename", one) });
      if (sel.length) items.push({ label: t("dnd.moveTo"), icon: "folder", run: () => openMove(sel) });
      if (isSftp && sel.length) items.push({ label: t("fmMenu.compress"), icon: "archive", sep: true, run: () => void compress(sel) });
      if (isSftp && one?.kind === "file" && ARCHIVE_RE.test(one.name))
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
        const chmod = isSftp || sel.every((e) => e.perms !== null);
        if (chmod) items.push({ label: t("fmMenu.permissions"), icon: "lock", sep: true, run: () => openChmod(sel) });
        items.push({ label: t("fmMenu.delete"), icon: "trash", sep: !chmod, danger: true, run: () => askDelete(sel) });
      }
    } else {
      if (one?.kind === "file") items.push({ label: t("fmMenu.edit"), icon: "edit", run: () =>
        api.externalEditLocal(one.path, settings.externalEditor || null).catch((e) => toast(errorText(e), "error")) });
      if (sel.length && ontransfer) items.push({ label: t("fmMenu.upload"), icon: "upload", run: () => ontransfer(sel) });
      if (one) items.push({ label: t("fmMenu.rename"), icon: "pencil", run: () => openPrompt("rename", one) });
      if (sel.length) items.push({ label: t("fmMenu.delete"), icon: "trash", sep: true, danger: true, run: () => askDelete(sel) });
    }
    if (sel.length && ontransfer) items.push({ label: t("fmMenu.queue"), icon: "plus", run: () => ontransfer(sel, true) });
    items.push({
      label: t("fmMenu.copyPath"),
      icon: "copy",
      sep: items.length > 0,
      run: () => copyPath(sel.length ? sel.map((e) => e.path).join("\n") : path),
    });
    if (path) {
      items.push({ label: t("fmMenu.newFile"), icon: "file", run: () => openPrompt("mkfile") });
      items.push({ label: t("fmMenu.newFolder"), icon: "folder-plus", run: () => openPrompt("mkdir") });
    }
    items.push({ label: t("fmMenu.refresh"), icon: "refresh", run: refresh });
    menu = { x, y, items };
  }

  function openFind() {
    findResults = null;
    findOpen = true;
  }

  function openMoreMenu(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const items: MenuItem[] = [];
    if (isSftp) items.push({ label: t("fm.remoteFind"), icon: "search", run: openFind });
    items.push({ label: t("fm.newFile"), icon: "file", sep: items.length > 0, run: () => openPrompt("mkfile") });
    items.push({ label: t("fm.newFolder"), icon: "folder-plus", run: () => openPrompt("mkdir") });
    if (onupload) {
      items.push({ label: t("fm.uploadFile"), icon: "upload", run: () => onupload(false) });
      items.push({ label: t("fm.uploadFolder"), icon: "folder", run: () => onupload(true) });
    }
    menu = { x: isRtl() ? r.right : r.left, y: r.bottom + 2, items };
  }

  function closeMenu() {
    menu = null;
    table?.focus();
  }

  async function copyPath(p: string) {
    try {
      await navigator.clipboard.writeText(p);
      toast(t("fm.pathCopied"), "success");
    } catch (e) {
      toast(t("fm.copyFailed", { error: errorText(e) }), "error");
    }
  }

  // --- Remote actions: create folder/file / rename ---
  let prompt = $state<{ mode: "mkdir" | "mkfile" | "move"; baseDir: string; value: string; error: string | null }>({
    mode: "mkdir",
    baseDir: "",
    value: "",
    error: null,
  });
  let promptOpen = $state(false);
  let promptBusy = $state(false);

  function openPrompt(mode: "mkdir" | "mkfile" | "rename", entry?: FileEntry) {
    if (mode === "rename") {
      if (entry) startRename(entry);
      return;
    }
    prompt = { mode, baseDir: path, value: "", error: null };
    promptOpen = true;
  }

  function validateName(name: string, baseDir: string, current?: string): string | null {
    if (!name) return t("fm.nameEmpty");
    if (name.includes("/")) return t("fm.nameSlash");
    if (name === "." || name === "..") return t("fm.nameInvalid");
    // On Windows "\" is a path separator: the name must not escape into a subfolder
    if (!remote && isWinPath(baseDir) && name.includes("\\")) return t("fm.nameInvalid");
    // Windows/macOS names are case-insensitive; the entry being renamed itself may change case
    const fold = (n: string) => (!remote && caseInsensitiveLocal(baseDir) ? n.toLowerCase() : n);
    if (entries.some((e) => e.name !== current && fold(e.name) === fold(name))) return t("fm.nameExists");
    return null;
  }

  // --- Inline rename (F2 / slow second click on the selected name) ---
  let renaming = $state<{ entry: FileEntry; value: string } | null>(null);
  let renameTimer: ReturnType<typeof setTimeout> | undefined;

  function startRename(entry: FileEntry) {
    clearTimeout(renameTimer);
    const i = view.findIndex((en) => en.path === entry.path);
    if (i < 0) return;
    selectOnly(i);
    renaming = { entry, value: entry.name };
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

  /** keep: with an invalid name the box stays open (Enter); losing focus cancels */
  async function commitRename(keep: boolean) {
    const r = renaming;
    if (!r) return;
    const name = r.value.trim();
    const baseDir = path;
    const error = name === r.entry.name ? null : validateName(name, baseDir, r.entry.name);
    if (error) {
      toast(error, "error");
      if (!keep) renaming = null;
      return;
    }
    if (keep) endRename();
    else renaming = null;
    if (name === r.entry.name) return;
    try {
      const to = joinPath(baseDir, name);
      if (isFtp) await api.ftpRename(connId, r.entry.path, to);
      else if (remote) await api.sftpRename(connId, r.entry.path, to);
      else await api.fsRename(r.entry.path, to);
      if (!destroyed && path === baseDir) await navigate(baseDir, { focus: name });
    } catch (err) {
      if (!destroyed) toast(`${r.entry.name}: ${errorText(err)}`, "error");
    }
  }

  // --- Cut / copy / paste (same pane) ---
  let clip = $state<{ op: "cut" | "copy"; items: FileEntry[]; dir: string } | null>(null);
  const cutPaths = $derived(new Set(clip?.op === "cut" ? clip.items.map((en) => en.path) : []));

  /** A free name in the target folder: "name (1).ext" (also when pasting a copy into its own folder) */
  function freeName(name: string, isDir: boolean, taken: Set<string>, fold: (n: string) => string): string {
    const dot = isDir ? -1 : name.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    let n = name;
    for (let i = 1; taken.has(fold(n)); i++) n = `${stem} (${i})${ext}`;
    return n;
  }

  async function paste() {
    const c = clip;
    const dir = path;
    if (!c || !dir) return;
    if (c.op === "cut") {
      if (dir === c.dir) return;
      clip = null;
      return moveInto(c.items, dir);
    }
    if (!canMoveInto(c.items, dir)) return toast(t("dnd.moveIntoSelf"), "error");
    // Windows/macOS names are case-insensitive: a copied "README" must not replace "Readme"
    const fold = (n: string) => (!remote && caseInsensitiveLocal(dir) ? n.toLowerCase() : n);
    const taken = new Set(entries.map((en) => fold(en.name)));
    for (const it of c.items) {
      if (destroyed) return;
      const name = freeName(it.name, it.kind === "dir", taken, fold);
      taken.add(fold(name));
      const to = joinPath(dir, name);
      if (remote) {
        // A server-side copy goes through the transfer queue (progress and cancel live there)
        enqueue({ connId, dstConnId: connId, direction: "remote", from: it.path, to, name }, () => {
          if (!destroyed && path === dir) refreshAfterTransfer();
        });
        continue;
      }
      try {
        await api.fsCopy(it.path, to);
      } catch (err) {
        if (!destroyed) toast(`${it.name}: ${errorText(err)}`, "error");
      }
    }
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
    if (prompt.mode === "move") {
      const dir = prompt.value.trim().replace(/(.)\/+$/, "$1");
      if (!dir.startsWith("/")) return void (prompt.error = t("dnd.moveInvalid"));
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
        if (isFtp) await api.ftpMkdir(connId, targetPath);
        else if (remote) await api.sftpMkdir(connId, targetPath);
        else await api.fsMkdir(targetPath);
      } else {
        if (isFtp) await api.ftpWriteText(connId, targetPath, "");
        else if (remote) await api.sftpWriteText(connId, targetPath, "");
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
  let deletingCount = $state(0);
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
    deletingCount += targets.length;
    if (!deletePermanent) {
      try {
        await api.fsTrash(targets.map((en) => en.path));
      } catch (err) {
        toast(errorText(err), "error");
        // An item that cannot be moved stays in place; permanent delete happens only after a separate confirmation
        const left = await api.fsList(targetDir).then((l) => new Set(l.map((en) => en.path)), () => null);
        const failed = targets.filter((en) => !left || left.has(en.path));
        if (failed.length && !destroyed) {
          deleteTargets = failed;
          deletePermanent = trashFailed = true;
          deleteOpen = true;
        }
      } finally {
        deletingCount = Math.max(0, deletingCount - targets.length);
      }
      if (!destroyed && path === targetDir) refresh();
      return;
    }
    for (const en of targets) {
      try {
        // A symlink is not deleted recursively: only the link is removed
        if (isFtp) await api.ftpRemove(connId, en.path, en.kind === "dir");
        else if (remote) await api.sftpRemove(connId, en.path, en.kind === "dir");
        else await api.fsRemove(en.path, en.kind === "dir");
      } catch (err) {
        toast(`${en.name}: ${errorText(err)}`, "error");
      } finally {
        deletingCount = Math.max(0, deletingCount - 1);
      }
    }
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

  // --- Drag and drop (with pointer events) ---
  // No HTML5 DnD: Tauri's file drop support disables it on Windows (WebView2).
  // Dropping on the other pane: an "fmdrop" event is sent to the target pane, which calls its own ondropfrom.
  // Dropping on a folder in the same (remote) pane: the selection moves into that folder.
  const DRAG_THRESHOLD = 4;
  const DESKTOP_EDGE = 40;
  let press: { x: number; y: number; i: number; pointer: number; row: HTMLElement } | null = null;
  let desktopEdge: AbortController | null = null;
  let drag = $state<{ x: number; y: number; items: FileEntry[] } | null>(null);
  let suppressClick = false;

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
    if (e.button === 0 && !e.shiftKey && !e.ctrlKey && !e.metaKey && e.currentTarget instanceof HTMLElement) {
      press = { x: e.clientX, y: e.clientY, i, pointer: e.pointerId, row: e.currentTarget };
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
    return ok ? { pane, dir: null } : null;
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
      if (!view[press.i]) return endDrag();
      if (!selected.has(view[press.i].path)) selectOnly(press.i);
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
      && drag.items.length && drag.items.every((entry) => entry.kind === "file" || entry.kind === "dir")) {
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
    if (target?.dir) void moveInto(d.items, target.dir);
    else target?.pane.dispatchEvent(new CustomEvent("fmdrop", { detail: side }));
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
      const from = (e as CustomEvent<Side>).detail;
      if (from !== side) ondropfrom?.(from);
    };
    el.addEventListener("fmdrop", onDrop);
    el.addEventListener("keydown", onSectionKeydown);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => (paneWidth = el.clientWidth));
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      el.removeEventListener("fmdrop", onDrop);
      el.removeEventListener("keydown", onSectionKeydown);
    };
  }

  /** Moves items into a folder; an item whose name already exists in the target is skipped (not overwritten) */
  async function moveInto(items: FileEntry[], dir: string) {
    if (!canMoveInto(items, dir)) return toast(t("dnd.moveIntoSelf"), "error");
    // Windows/macOS names are case-insensitive: "README" would replace "Readme"
    const fold = (n: string) => (!remote && caseInsensitiveLocal(dir) ? n.toLowerCase() : n);
    let names: Set<string>;
    try {
      names = new Set((await list(dir)).map((e) => fold(e.name)));
    } catch (e) {
      if (!destroyed) toast(`${dir}: ${errorText(e)}`, "error");
      return;
    }
    if (destroyed) return;
    for (const it of items) {
      if (destroyed) return;
      if (names.has(fold(it.name))) {
        toast(t("dnd.moveExists", { name: it.name }), "error");
        continue;
      }
      try {
        if (isFtp) await api.ftpRename(connId, it.path, joinPath(dir, it.name));
        else if (remote) await api.sftpRename(connId, it.path, joinPath(dir, it.name));
        else await api.fsRename(it.path, joinPath(dir, it.name));
      } catch (e) {
        if (!destroyed) toast(`${it.name}: ${errorText(e)}`, "error");
      }
    }
    if (!destroyed) refresh();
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
    localStorage.setItem(sortStore, `${sortKey}:${sortAsc ? "asc" : "desc"}`);
  }

  const ariaSort = (k: typeof sortKey) => (sortKey === k ? (sortAsc ? "ascending" : "descending") : "none");
</script>

{#snippet th(k: typeof sortKey, label: string, cls: string)}
  <th
    class="sticky top-0 z-[1] h-7 bg-surface px-2 font-medium shadow-[inset_0_-1px_0_var(--line)] {cls || 'text-start'}"
    aria-sort={ariaSort(k)}
  >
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
          class="h-full min-w-4 flex-1 cursor-text"
          aria-label={t("fm.editPath")}
          title={t("fm.editPath")}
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
  </div>

  <!-- Toolbar: one fixed-height row of actions, then the filter row; the same in both panes so their lists align -->
  <div class="flex h-9 shrink-0 items-center overflow-hidden border-b border-line px-1.5">
    <button type="button" class="btn-icon" aria-label={t("fm.up")} title={t("fm.upTitle")} disabled={up === null} onclick={goUp}>
      <Icon name="arrow-up" />
    </button>
    <button type="button" class="btn-icon" aria-label={t("fm.home")} title={t("fm.home")} onclick={goHome}>
      <Icon name="home" />
    </button>
    <button type="button" class="btn-icon" aria-label={t("fm.refresh")} title={t("fm.refreshTitle")} onclick={refresh}>
      <Icon name="refresh" class={loading ? "animate-spin" : ""} />
    </button>
    {#if remote}
      {#if wideBar}
        {#if isSftp}
          <button type="button" class="btn-icon" aria-label={t("fm.remoteFind")} title={t("fm.remoteFindTitle")} onclick={openFind}>
            <Icon name="search" />
          </button>
        {/if}
        <span class="toolbar-sep mx-0.5" aria-hidden="true"></span>
        <button type="button" class="btn-icon" aria-label={t("fm.newFile")} title={t("fm.newFile")} onclick={() => openPrompt("mkfile")}>
          <Icon name="file" />
        </button>
        <button type="button" class="btn-icon" aria-label={t("fm.newFolder")} title={t("fm.newFolder")} onclick={() => openPrompt("mkdir")}>
          <Icon name="folder-plus" />
        </button>
        {#if onupload}
          <button type="button" class="btn-icon" aria-label={t("fm.uploadFile")} title={t("fm.uploadFile")} onclick={() => onupload(false)}>
            <Icon name="upload" />
          </button>
          <button type="button" class="btn-icon" aria-label={t("fm.uploadFolder")} title={t("fm.uploadFolder")} onclick={() => onupload(true)}>
            <Icon name="folder" />
          </button>
        {/if}
      {:else}
        <button type="button" class="btn-icon" aria-label={t("sidebar.more")} title={t("sidebar.more")} aria-haspopup="menu" onclick={openMoreMenu}>
          <Icon name="more" />
        </button>
      {/if}
      {#if ontransfer}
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
    {/if}
  </div>
  <div class="flex h-9 shrink-0 items-center gap-1 border-b border-line px-1.5">
    <div class="relative min-w-0 flex-1">
      <Icon name="search" size={12} class="pointer-events-none absolute start-2 top-1/2 -translate-y-1/2 text-muted" />
      <input
        bind:this={filterInputEl}
        class="field field-sm ps-6 pe-6"
        placeholder={t("fm.filter")}
        aria-label={t("fm.filterLabel")}
        bind:value={filter}
        onkeydown={(e) => {
          if (e.key === "Escape" && filter) {
            e.preventDefault();
            e.stopPropagation();
            filter = "";
          }
        }}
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
      title={t("fm.hiddenFiles")}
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
            {@render th("size", t("fm.colSize"), "w-20 text-end")}
            {#if cols >= 3}{@render th("mtime", t("fm.colModified"), "w-32")}{/if}
            {#if cols >= 4}{@render th("perms", t("fm.colPerms"), "w-24")}{/if}
          </tr>
        </thead>
        <tbody>
          {#if error}
            <tr><td colspan={cols} class="bg-danger-soft px-2 py-1 text-danger">{error}</td></tr>
          {/if}
          {#if padTop > 0}
            <tr aria-hidden="true"><td colspan={cols} style:height="{padTop}px" class="p-0"></td></tr>
          {/if}
          {#each rendered as e, offset (e.path)}
            {@const i = winStart + offset}
            {@const sel = selected.has(e.path)}
            <tr
              id="{uid}-r{i}"
              aria-selected={sel}
              data-dir={e.kind === "dir" ? e.path : undefined}
              class="h-6 cursor-default {cutPaths.has(e.path) ? 'opacity-60' : ''} {sel ? 'bg-accent-soft text-fg-strong' : 'text-fg-2 hover:bg-wash'} {i === cursor
                ? 'outline-1 -outline-offset-1 outline-primary-500/60'
                : ''} {dnd.over === uid && dnd.overDir === e.path ? 'bg-accent-soft outline-2 -outline-offset-2 outline-primary-500' : ''}"
              onpointerdown={(ev) => onRowPointerDown(ev, i)}
              onclick={(ev) => onRowClick(ev, i)}
              ondblclick={() => {
                clearTimeout(renameTimer);
                void openEntry(e);
              }}
              oncontextmenu={(ev) => onRowContext(ev, i)}
            >
              <td class="truncate px-2" title={e.name}>
                <span class="inline-flex max-w-full items-center gap-1.5 align-middle">
                  <Icon
                    name={e.kind === "dir" ? "folder" : e.kind === "symlink" ? "link" : "file"}
                    size={14}
                    class={e.kind === "dir" ? "text-primary-500" : "text-muted"}
                  />
                  {#if renaming && renaming.entry.path === e.path}
                    <input
                      class="field field-sm h-5 min-w-0 flex-1 px-1 py-0"
                      aria-label={t("fm.rename")}
                      spellcheck="false"
                      dir="auto"
                      bind:value={renaming.value}
                      {@attach renameInput}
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
                  {:else}
                    <span class="truncate" dir="auto" data-name>{e.name}</span>
                  {/if}
                  {#if compared?.get(e.name) === "only"}
                    <span class="shrink-0 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">{t("fm.onlyHere")}</span>
                  {:else if compared?.get(e.name) === "newer"}
                    <span class="shrink-0 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">{t("fm.newer")}</span>
                  {:else if compared?.get(e.name) === "older"}
                    <span class="shrink-0 text-[11px] text-muted">{t("fm.older")}</span>
                  {:else if compared?.get(e.name) === "different"}
                    <span class="shrink-0 text-[11px] font-medium text-danger">{t("fm.different")}</span>
                  {/if}
                </span>
              </td>
              <td class="px-2 text-end whitespace-nowrap text-muted tabular-nums">
                {#if e.kind !== "dir"}<span dir="ltr">{formatSize(e.size, locale())}</span>{/if}
              </td>
              {#if cols >= 3}
                <td class="truncate px-2 text-muted tabular-nums">{e.mtime ? dateFmt.format(e.mtime * 1000) : ""}</td>
              {/if}
              {#if cols >= 4}
                <td class="px-2 font-mono text-[11px] text-muted" dir="ltr">{e.perms !== null ? kindChar(e) + rwx(e.perms) : ""}</td>
              {/if}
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
        <p class="empty"><Icon name="refresh" size={14} class="animate-spin" />{t("fm.loading")}</p>
      {/if}
    {/if}
  </div>

  <div class="flex h-6 shrink-0 items-center gap-2 border-t border-line px-2 text-[11px] text-muted tabular-nums">
    <span class="min-w-0 truncate" aria-live="polite">
      {t("fm.itemCount", { count: view.length })}{#if selection.length}{` · ${t("fm.selectedCount", { count: selection.length })}`}{#if hasSelectedFile}{" · "}<bdi dir="ltr">{formatSize(selectedSize, locale())}</bdi>{/if}{/if}
    </span>
    {#if deletingCount > 0}
      <span class="ms-auto inline-flex shrink-0 items-center gap-1 text-fg-2">
        <Icon name="refresh" size={11} class="animate-spin" />
        {t("fm.deletingCount", { count: deletingCount })}
      </span>
    {/if}
  </div>
</section>

{#if menu}
  <ContextMenu x={menu.x} y={menu.y} items={menu.items} onclose={closeMenu} />
{/if}

{#if drag}
  <div
    class="pointer-events-none fixed z-50 rounded-md bg-primary-700 px-2 py-0.5 text-[11px] font-medium text-on-accent shadow-lg {isRtl()
      ? '-translate-x-full'
      : ''}"
    style="left: {drag.x + (isRtl() ? -12 : 12)}px; top: {drag.y + 12}px"
    aria-hidden="true"
  >
    {t("dnd.items", { count: drag.items.length })}
  </div>
{/if}

<!-- Create / rename / delete are used in the local pane too -->
<Modal
    bind:open={promptOpen}
    title={prompt.mode === "mkdir" ? t("fm.newFolder") : prompt.mode === "mkfile" ? t("fm.newFile") : t("dnd.moveTitle")}
  >
    <form id="{uid}-prompt" onsubmit={submitPrompt}>
      <label class="label" for="{uid}-name">{t(prompt.mode === "move" ? "dnd.moveTarget" : "fm.colName")}</label>
      <input
        id="{uid}-name"
        class="field {prompt.mode === 'move' ? 'font-mono' : ''}"
        spellcheck="false"
        dir={prompt.mode === "move" ? "ltr" : "auto"}
        bind:value={prompt.value}
        aria-invalid={!!prompt.error}
        aria-describedby="{uid}-name-err"
        {@attach selectAll}
      />
      <p id="{uid}-name-err" class="field-error min-h-4" role="alert">{prompt.error ?? ""}</p>
    </form>
    {#snippet footer()}
      <button type="button" class="btn" onclick={() => (promptOpen = false)} disabled={promptBusy}>{t("fm.cancel")}</button>
      <button type="submit" form="{uid}-prompt" class="btn btn-primary" disabled={promptBusy}>
        {t(prompt.mode === "move" ? "dnd.move" : "fm.create")}
      </button>
    {/snippet}
  </Modal>

  <Modal bind:open={deleteOpen} title={t(deletePermanent ? "fm.deleteTitle" : "fm.trashTitle")}>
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
    {#snippet footer()}
      <button type="button" class="btn" onclick={() => (deleteOpen = false)}>{t("fm.cancel")}</button>
      <button type="button" class="btn btn-danger" onclick={doDelete}>
        <Icon name="trash" size={14} />
        {#if !deletePermanent}
          {t("fm.trashConfirm")}
        {:else if remote}
          {t("fm.deleteCount", { count: deleteTargets.length })}
        {:else}
          {t("fm.deletePermanent")}
        {/if}
      </button>
    {/snippet}
  </Modal>

{#if remote}
  <ChmodDialog bind:open={chmodOpen} {connId} ftp={isFtp} entries={chmodTargets} ondone={refresh} />
{/if}
{#if isSftp}

  <Modal open={!!preview} title={preview?.name ?? ""} width="max-w-4xl" onclose={() => (preview = null)}>
    {#if preview?.url}
      <img src={preview.url} alt={preview.name} class="mx-auto max-h-[70vh] max-w-full object-contain" />
    {:else}
      <p class="empty"><Icon name="refresh" size={14} class="animate-spin" />{t("fm.loading")}</p>
    {/if}
  </Modal>

  <Modal bind:open={findOpen} title={t("fm.remoteFind")} width="max-w-xl">
    <form id="{uid}-find" class="flex gap-2" onsubmit={runFind}>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        class="field"
        bind:value={findQuery}
        aria-label={t("fm.remoteFindQuery")}
        placeholder={t("fm.remoteFindPlaceholder")}
        spellcheck="false"
        autocomplete="off"
        autofocus
      />
      <button type="submit" class="btn btn-primary shrink-0" disabled={findBusy || !findQuery.trim()}>
        <Icon name={findBusy ? "refresh" : "search"} size={14} class={findBusy ? "animate-spin" : ""} />{t("fm.remoteFindRun")}
      </button>
    </form>
    <p class="help">{t("fm.remoteFindHelp", { path })}</p>
    {#if findResults}
      {#if findResults.length}
        <ul class="mt-3 max-h-80 overflow-y-auto rounded-lg border border-line text-xs">
          {#each findResults as r (r)}
            <li>
              <button type="button" class="block w-full truncate px-3 py-1.5 text-start font-mono hover:bg-wash" dir="ltr" title={r} onclick={() => goToResult(r)}>
                {r}
              </button>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty">{t("fm.remoteFindNone")}</p>
      {/if}
    {/if}
  </Modal>

  <Modal open={!!extractTarget} title={t("fm.extractTitle")} onclose={() => (extractTarget = null)}>
    <p class="text-fg-2">{t("fm.extractConfirm", { name: extractTarget?.name ?? "", dir: extractDir })}</p>
    <p class="help">{t("fm.extractOverwriteWarning")}</p>
    {#snippet footer()}
      <button type="button" class="btn" onclick={() => (extractTarget = null)}>{t("fm.cancel")}</button>
      <button type="button" class="btn btn-danger" onclick={() => extract(false)}>{t("fm.extractOverwrite")}</button>
      <button type="button" class="btn btn-primary" onclick={() => extract(true)}>
        <Icon name="archive" size={14} />{t("fm.extractToFolder", { dir: extractDir })}
      </button>
    {/snippet}
  </Modal>
{/if}
{#if remote}
  <TextEditor
    bind:open={editOpen}
    {connId}
    {protocol}
    path={editPath}
    onsaved={refresh}
    onOpenExternal={isSftp ? () => openExternal(connId, editPath) : undefined}
    onDownload={ontransfer && editEntry ? () => ontransfer([editEntry!]) : undefined}
    scope={editScope}
    onrestore={(p) => {
      editPath = p;
      editEntry = null;
      editOpen = true;
    }}
  />
{/if}
