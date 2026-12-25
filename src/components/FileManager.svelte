<script lang="ts" module>
  import type { FileEntry } from "../lib/api";
  import type { OverwritePolicy } from "../lib/settings.svelte";

  export type CompareMark = "only" | "different" | "newer" | "older";
  export type CompareMode = "size" | "time";

  const BOOKMARK_PREFIX = "xaxa.fm.bookmarks.";
  /** Counts bookmark changes: every open file manager (and other windows) of a server shows and edits the same stored list */
  const bookmarkChanges = $state({ count: 0 });
  addEventListener("storage", (e) => {
    if (e.key === null || e.key.startsWith(BOOKMARK_PREFIX)) bookmarkChanges.count++;
  });

  /** fold: name key (lower case when the local folder is case-insensitive, so "A.txt" pairs with "a.txt") */
  function differences(entries: FileEntry[], others: FileEntry[], mode: CompareMode, fold: (name: string) => string) {
    const byName = new Map(others.map((entry) => [fold(entry.name), entry]));
    const result = new Map<string, CompareMark>();
    for (const entry of entries) {
      const other = byName.get(fold(entry.name));
      if (!other) {
        result.set(entry.name, "only");
      } else if (entry.kind !== other.kind) {
        result.set(entry.name, "different");
      } else if (entry.kind !== "dir") {
        if (mode === "size") {
          if (entry.size !== other.size) result.set(entry.name, "different");
        } else if (entry.mtime !== null && other.mtime !== null && Math.abs(entry.mtime - other.mtime) > 2) {
          result.set(entry.name, entry.mtime > other.mtime ? "newer" : "older");
        } else if (entry.size !== other.size) {
          result.set(entry.name, "different");
        }
      }
    }
    return result;
  }

  import { canResume, decide, type Decision, type Source, isSafeName, isWinPath, joinPath, caseInsensitiveLocal, excludeMatcher } from "./fm/util";

  type MirrorRow = { action: "mkdir" | "copy" | "delete" | "skip"; from: string; to: string; src?: FileEntry; dst?: FileEntry; etag?: string;
    /** copy: the file it would replace is newer than the source; skipped unless the user includes these */
    newer?: boolean;
    /** skip: the name cannot be stored or addressed safely on both sides */
    badName?: boolean };
  type Listing = (path: string, onEtags?: (byName: Record<string, string>) => void) => Promise<FileEntry[]>;

  /** Last exclude mask of each connection's sync preview, for this app run only */
  const mirrorMasks = new Map<string, string>();

  /** exclude: names matching this mask (excludeMatcher) are neither copied nor deleted; an excluded folder is not entered */
  export async function mirrorPlan(local: string, remote: string, upload: boolean, mode: CompareMode,
    readLocal: Listing, readRemote: Listing, cancelled: () => boolean, exclude = "", lanes = 1): Promise<MirrorRow[]> {
    let count = 0;
    let failed = false;
    // Folders are listed `lanes` at a time; the rows keep the order of the names
    let free = lanes;
    const queue: (() => void)[] = [];
    async function lane<T>(list: () => Promise<T>): Promise<T> {
      if (free > 0) free--;
      else await new Promise<void>((resolve) => queue.push(resolve));
      try {
        if (failed || cancelled()) throw "err.fs.invalidPath";
        return await list();
      } catch (e) {
        failed = true;
        throw e;
      } finally {
        const next = queue.shift();
        if (next) next();
        else free++;
      }
    }
    const excluded = excludeMatcher(exclude);
    const fold = (name: string) => caseInsensitiveLocal(local) ? name.normalize().toLowerCase() : name;
    const index = (items: FileEntry[]) => {
      const entries = new Map<string, FileEntry>();
      // Names that must not be used, or that stand for two entries: shown as skipped, on both sides
      const bad = new Map<string, FileEntry>();
      for (const entry of items) {
        const name = entry.name;
        if (excluded(name)) continue;
        const key = fold(name);
        if (!isSafeName(name) || name.includes("�") || entries.has(key) ||
          (isWinPath(local) && (/[<>:"|?*]|[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name))))
          bad.set(key, entry);
        else entries.set(key, entry);
      }
      return { entries, bad };
    };
    // Extra folders that keep something (excluded or skipped): deleting them would fail and end the run
    const notEmptied = new Set<string>();
    const source = upload ? readLocal : readRemote;
    const target = upload ? readRemote : readLocal;
    async function walk(from: string, to: string, hasSource: boolean, hasTarget: boolean, depth: number): Promise<MirrorRow[]> {
      if (cancelled() || depth > 100 || count > 50000) throw "err.fs.invalidPath";
      let etags: Record<string, string> = {};
      const [sources, targets] = await lane(() => Promise.all([
        hasSource ? source(from) : [],
        hasTarget ? target(to, (tags) => { etags = tags; }) : [],
      ]));
      const { entries: src, bad: badSrc } = index(sources);
      const { entries: dst, bad: badDst } = index(targets);
      if (targets.some((e) => excluded(e.name))) notEmptied.add(to);
      const rows: (MirrorRow | Promise<MirrorRow[]>)[] = [];
      const changed = differences([...src.values()], [...dst.values()], mode, fold);
      for (const key of [...new Set([...src.keys(), ...dst.keys(), ...badSrc.keys(), ...badDst.keys()])].sort()) {
        if (cancelled() || count++ >= 50000) throw "err.fs.invalidPath";
        const unusable = badSrc.get(key) ?? badDst.get(key);
        if (unusable) {
          rows.push({ action: "skip", from: joinPath(from, unusable.name), to: joinPath(to, unusable.name), badName: true });
          continue;
        }
        const a = src.get(key), b = dst.get(key);
        const left = joinPath(from, (a ?? b)!.name), right = joinPath(to, (b ?? a)!.name);
        const row = { from: left, to: right, src: a, dst: b };
        if ((a && b && a.kind !== b.kind) || [a,b].some((e) => e && e.kind !== "file" && e.kind !== "dir")) {
          rows.push({ ...row, action: "skip" });
          continue;
        }
        if ((a ?? b)!.kind === "dir") {
          if (!b) rows.push({ ...row, action: "mkdir" });
          const inside = walk(left, right, !!a, !!b, depth + 1).then((found) => {
            if (a) return found;
            if (!notEmptied.has(right) && found.every((r) => r.action === "delete")) return [...found, { ...row, action: "delete" as const }];
            notEmptied.add(to);
            return found;
          });
          // This loop may throw before it is awaited
          inside.catch(() => (failed = true));
          rows.push(inside);
        } else if (a && changed.has(a.name)) {
          const newer = b?.mtime != null && a.mtime !== null && b.mtime - a.mtime > 2;
          rows.push({ ...row, action: "copy", etag: b ? etags[b.name] : "", ...(newer && { newer }) });
        } else if (!a) rows.push({ ...row, action: "delete" });
      }
      return (await Promise.all(rows)).flat();
    }
    if (!local || !remote) throw "err.fs.invalidPath";
    return await walk(upload ? local : remote, upload ? remote : local, true, true, 0);
  }
</script>

<script lang="ts">
  import { isTauri } from "@tauri-apps/api/core";
  import { desktopDir } from "@tauri-apps/api/path";
import { getCurrentWebview } from "@tauri-apps/api/webview";
  import { ask, open as openDialog } from "@tauri-apps/plugin-dialog";
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { api, onDragOutEnd, onDragOutFetch, type DragOutEntry, type FolderPolicy } from "../lib/api";
  import { app, readStore, writeStore } from "../lib/app.svelte";
  import { fmtDate, fmtNumber, locale, t } from "../lib/i18n.svelte";
  import Rich from "./Rich.svelte";
  import { actionKeys, actionLabel, type ActionId } from "../lib/leaderKeys";
  import { keyHint, settings } from "../lib/settings.svelte";

  import { errorText, failuresText, toast, toasts, UNDO_MS } from "../lib/toast.svelte";
  import { cancelTransfer, enqueue, mirrorBlocked, transfers, type Transfer, type TransferDirection } from "../lib/transfers.svelte";
  import ExternalEditList from "./fm/ExternalEditList.svelte";
  import FilePane, { endCut, showsHidden } from "./fm/FilePane.svelte";
  import TransferList from "./fm/TransferList.svelte";
  import { fileCapabilities, remoteFs, type FileProtocol } from "./fm/capabilities";
  import { baseName, formatSize, parentPath, relativeParts } from "./fm/util";
  import { addViewItems, viewItem, type ActionItem } from "./actions";
  import Icon, { type IconName } from "./Icon.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import Modal from "./Modal.svelte";
  import { movedFiles, snapshot, type Snapshot } from "./fm/moveSource";
  import { dropPoint } from "../lib/dropPosition";
  import { windowLabel } from "../lib/windowRole";

  let {
    connId,
    protocol = "sftp",
    layout,
    followPath = null,
    goTo = null,
    onwent,
    bookmarkScope = "",
    onCd = null,
    initialPaths = null,
    onpath,
  }: {
    connId: string;
    protocol?: FileProtocol;
    layout: "dual" | "single";
    bookmarkScope?: string;
    /** Terminal's current directory: the remote panel follows it (manual navigation does not block the next change) */
    followPath?: string | null;
    /** Folder the remote panel shows once, over followPath; onwent takes the request back */
    goTo?: string | null;
    onwent?: () => void;
    /** If given, the remote context menu shows "Go here in terminal" */
    onCd?: ((path: string) => void) | null;
    /** Folders the panels return to after reconnecting */
    initialPaths?: { local?: string; remote?: string } | null;
    onpath?: (side: "local" | "remote", path: string) => void;
  } = $props();

  const startPaths = untrack(() => initialPaths);
  $effect(() => {
    const p = localPath;
    if (p) untrack(() => onpath?.("local", p));
  });
  $effect(() => {
    const p = remotePath;
    if (p) untrack(() => onpath?.("remote", p));
  });

  const isFtp = $derived(protocol === "ftp");
  const caps = $derived(fileCapabilities(protocol));
  const rfs = $derived(remoteFs(protocol, connId));
  // This panel's connection. Once the panel is gone the props already name the next one, and a move that is still
  // running must not delete its sources there
  const own = untrack(() => ({ connId, protocol, rfs }));

  let localPane: ReturnType<typeof FilePane> | undefined = $state();
  let remotePane: ReturnType<typeof FilePane> | undefined = $state();
  let localPath = $state("");
  let remotePath = $state("");
  let localSelectedCount = $state(0);
  let remoteSelectedCount = $state(0);
  let remoteBox: HTMLElement | undefined = $state();
  let localBox: HTMLElement | undefined = $state();
  let root: HTMLElement | undefined = $state();
  /** Pane focused last (Tab switches; "Copy differences" copies from it) */
  let activeSide = $state<"local" | "remote">("remote");

  // Ctrl+F (also Ctrl+Shift+F): opens the active tab's filter even if the list is not focused.
  // Ctrl+D adds a bookmark only with focus inside the file manager. Ignored when the terminal or another field has focus
  function onWindowKey(e: KeyboardEvent): void {
    if (e.isComposing || e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey || (e.code !== "KeyF" && e.code !== "KeyD")) return;
    if (!root || root.closest("[inert]")) return;
    const active = document.activeElement;
    const inside = !!active && root.contains(active);
    if (!inside && active && active !== document.body) return;
    if (e.code === "KeyD" && !inside) return;
    e.preventDefault();
    if (e.code === "KeyD") return openAddBookmark();
    const pane = inside && localPane && !remoteBox?.contains(active) ? localPane : remotePane;
    pane?.focusFilter();
  }
  /** The file commands of the palette and the key menu, for the pane focused last; only of the file manager in view */
  function fileItems(): ActionItem[] {
    const tab = root?.closest<HTMLElement>("[data-tab-panel]")?.dataset.tabPanel;
    if (!root || (tab && tab !== app.activeId)) return [];
    const dual = layout === "dual";
    const local = dual && activeSide === "local";
    const pane = local ? localPane : remotePane;
    const selection = pane?.getSelected() ?? [];
    const item = (action: ActionId, icon: IconName, run: () => void): ActionItem =>
      viewItem(t("palette.groupFiles"), icon, actionLabel(action), run, action);
    const send = (move: boolean) => () => requestTransfer(local ? "upload" : "download", selection, move);
    return [
      item("fileFocus", "folder", () => {
        const inside = (local ? localBox : remoteBox)?.contains(document.activeElement);
        (dual && inside ? (local ? remotePane : localPane) : pane)?.focusList();
      }),
      ...(selection.length ? [item("fileCopy", local ? "upload" : "download", send(false)), item("fileMove", "folder", send(true))] : []),
      item("newFolder", "folder-plus", () => pane?.newFolder()),
      ...(selection.length === 1 ? [item("fileRename", "pencil", () => pane?.rename())] : []),
      item("hiddenFiles", "eye", () => pane?.toggleShowHidden()),
      ...(dual ? [item("fileCompare", "check", () => (comparing = !comparing))] : []),
      item("fileFilter", "search", () => pane?.focusFilter()),
    ];
  }
  onMount(() => addViewItems(fileItems));

  /** OS drag over a pane: the side and the folder a drop would go to */
  let osDrop = $state<{ side: "local" | "remote"; dir: string; row: boolean } | null>(null);

  let localEntries = $state.raw<FileEntry[]>([]);
  let remoteEntries = $state.raw<FileEntry[]>([]);
  let comparing = $state(false);
  let compareBy = $state<CompareMode>("size");
  const compareFold = $derived(caseInsensitiveLocal(localPath) ? (n: string) => n.toLowerCase() : (n: string) => n);
  const localDiff = $derived(comparing ? differences(localEntries, remoteEntries, compareBy, compareFold) : undefined);
  const remoteDiff = $derived(comparing ? differences(remoteEntries, localEntries, compareBy, compareFold) : undefined);

  type Paths = { local: string; remote: string };
  let syncRoots = $state<Paths | null>(null);
  let syncRequest = 0;

  function toggleSync() {
    syncRequest++;
    syncRoots = syncRoots ? null : { local: localPath, remote: remotePath };
  }

  async function mirror(side: keyof Paths, path: string) {
    const roots = syncRoots;
    if (layout !== "dual" || !roots) return;
    const seq = ++syncRequest;
    const other = side === "local" ? "remote" : "local";
    const parts = relativeParts(roots[side], path);
    const pane = other === "local" ? localPane : remotePane;
    if (parts && await pane?.navigateTo(parts.reduce(joinPath, roots[other]))) return;
    if (seq !== syncRequest) return;
    syncRoots = null;
    toast(t("fm.syncStopped"), "error");
  }

  $effect(() => {
    if (layout === "single") syncRoots = null;
  });

  // Stable across reconnects (connId changes): the profile or host, else the connection's label
  const stableScope = $derived(bookmarkScope || app.connections[connId]?.label || connId);
  const editScope = $derived(`${protocol}|${stableScope}`);
  const bookmarkKey = $derived(BOOKMARK_PREFIX + stableScope);
  type Bookmark = Paths & { name?: string };
  const bookmarks = $derived.by((): Bookmark[] => {
    void bookmarkChanges.count;
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(bookmarkKey) ?? "[]");
      return Array.isArray(saved)
        ? saved
            .filter((item) => item && typeof item.local === "string" && typeof item.remote === "string")
            .map((item): Bookmark => ({ local: item.local, remote: item.remote, ...(typeof item.name === "string" && item.name && { name: item.name }) }))
        : [];
    } catch {
      return [];
    }
  });
  const currentBookmarked = $derived(
    layout === "dual"
      ? bookmarks.some((item) => item.local === localPath && item.remote === remotePath)
      : bookmarks.some((item) => item.remote === remotePath),
  );
  const canBookmark = $derived(!currentBookmarked && !!remotePath && (layout !== "dual" || !!localPath));
  const bookmarkLabel = (item: Bookmark) =>
    item.name || (layout === "dual" && item.local ? `${item.local} ↔ ${item.remote}` : item.remote);

  function saveBookmarks(next: Bookmark[]) {
    try {
      localStorage.setItem(bookmarkKey, JSON.stringify(next));
      bookmarkChanges.count++;
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function removeBookmark(index: number) {
    const item = bookmarks[index];
    saveBookmarks(bookmarks.filter((_, i) => i !== index));
    toast(t("fm.bookmarkRemoved", { name: bookmarkLabel(item) }), "info", UNDO_MS, {
      label: t("common.undo"),
      run: () => {
        if (!bookmarks.some((b) => b.local === item.local && b.remote === item.remote)) saveBookmarks([...bookmarks.slice(0, index), item, ...bookmarks.slice(index)]);
      },
    });
  }

  function openBookmark(item: Bookmark) {
    bookmarksOpen = false;
    syncRequest++;
    syncRoots = null;
    if (layout === "dual" && item.local) void localPane?.navigateTo(item.local);
    if (item.remote) void remotePane?.navigateTo(item.remote);
  }

  function moveBookmark(index: number, delta: -1 | 1) {
    const next = [...bookmarks];
    const to = index + delta;
    if (to < 0 || to >= next.length) return;
    [next[index], next[to]] = [next[to], next[index]];
    saveBookmarks(next);
  }

  let bookmarksOpen = $state(false);
  let addBookmarkOpen = $state(false);
  let bookmarkName = $state("");

  /** The star in the path bar: bookmarks the current folders, or removes their bookmark */
  function toggleBookmark() {
    if (!currentBookmarked) return openAddBookmark();
    saveBookmarks(
      bookmarks.filter((item) => (layout === "dual" ? item.local !== localPath || item.remote !== remotePath : item.remote !== remotePath)),
    );
  }

  function openAddBookmark() {
    if (!canBookmark) {
      if (currentBookmarked) toast(t("fm.bookmarkExists"));
      return;
    }
    bookmarkName = "";
    addBookmarkOpen = true;
  }

  function submitBookmark(e: SubmitEvent) {
    e.preventDefault();
    addBookmarkOpen = false;
    if (!canBookmark) return;
    const name = bookmarkName.trim();
    saveBookmarks([...bookmarks, { local: layout === "dual" ? localPath : "", remote: remotePath, ...(name && { name }) }]);
  }


  $effect(() => {
    const p = followPath;
    if (!remotePane || !p?.startsWith("/")) return;
    if (p !== untrack(() => remotePath)) {
      const pane = remotePane;
      // navigateTo reads the pane's path: tracked, a later navigation would be taken back
      void untrack(() => pane.navigateTo(p)).then((ok) => {
        if (ok) void mirror("remote", p);
      });
    }
  });

  // After the follow effect: when the panel opens for the request, this navigation wins
  $effect(() => {
    const p = goTo;
    if (!remotePane || !p) return;
    const pane = remotePane;
    untrack(() => {
      onwent?.();
      void pane.navigateTo(p).then((ok) => {
        if (ok) void mirror("remote", p);
      });
    });
  });

  // --- Middle-click and drag-and-drop transfer confirmation ---
  type ConfirmTransfer = {
    direction: TransferDirection;
    entries: Source[];
    sourceDir: string | null;
    targetDir: string;
    dontAsk: boolean;
    /** The sources are deleted once each has transferred */
    move: boolean;
  };
  let confirm = $state<ConfirmTransfer | null>(null);
  let confirmOpen = $state(false);

  function requestTransfer(
    direction: TransferDirection,
    entries: Source[] = (direction === "upload" ? localPane : remotePane)?.getSelected() ?? [],
    move = false,
    /** A folder of the target pane the items were dropped on, instead of the one it shows */
    into: string | null = null,
  ) {
    if (!entries.length) return;
    if (direction === "download" && layout !== "dual") return void downloadIntoFolder(entries, false, move);
    const sourceDir = direction === "upload" ? localPath : remotePath;
    const targetDir = into ?? (direction === "upload" ? remotePath : localPath);
    if (!targetDir) return toast(t("fm.noTargetDir"), "error");
    if (!settings.confirmTransfer) {
      void transfer(direction, entries, targetDir, false, move);
      return;
    }
    confirm = { direction, entries, sourceDir, targetDir, dontAsk: false, move };
    confirmOpen = true;
  }

  function requestOsUpload(paths: string[], targetDir = remotePath) {
    if (!paths.length) return;
    if (!targetDir) return toast(t("fm.noTargetDir"), "error");
    const raw = paths.map((path) => ({ path, name: baseName(path) }));
    if (!settings.confirmTransfer) {
      void transfer("upload", raw, targetDir);
      return;
    }
    const parents = [...new Set(paths.map((p) => parentPath(p)).filter((d): d is string => d !== null))];
    confirm = {
      direction: "upload",
      entries: raw,
      sourceDir: parents.length === 1 ? parents[0] : null,
      targetDir,
      dontAsk: false,
      move: false,
    };
    confirmOpen = true;
    // The question is shown at once; a slow folder fills in the sizes later
    const shown = confirm;
    void withLocalMeta(raw).then((entries) => {
      shown.entries = entries;
    });
  }

  /** OS drop on the local pane: copies into the folder, conflicts asked like a paste */
  async function copyOsDrop(paths: string[], dir: string) {
    const sources = await withLocalMeta(paths.map((path) => ({ path, name: baseName(path) })));
    if (destroyed) return;
    await localPane?.copyIn(
      sources.map((s) => ({ name: s.name, path: s.path, kind: s.kind ?? "file", size: s.size ?? 0, mtime: s.mtime ?? null, perms: null })),
      dir,
    );
  }

  function closeConfirm() {
    confirm = null;
    confirmOpen = false;
  }

  function submitConfirm() {
    const cur = confirm;
    closeConfirm();
    if (!cur) return;
    if (cur.dontAsk) {
      settings.confirmTransfer = false;
      toast(t("fm.confirmOffHint"));
    }
    void transfer(cur.direction, cur.entries, cur.targetDir, false, cur.move);
  }

  // --- Overwrite prompt ---
  type Ask = {
    src: Source;
    dst: FileEntry;
    /** Conflicts still ahead in this transfer ("apply to all" covers them) */
    remaining: number;
    all: boolean;
    /** A move or copy within one side: there is no partial file to resume */
    noResume: boolean;
    /** The name belongs to a transfer that is still in the queue: nothing is known about the target yet */
    queued: boolean;
    resolve: (r: { policy: Exclude<OverwritePolicy, "ask">; all: boolean }) => void;
  };
  let ow = $state<Ask | null>(null);
  let owOpen = $state(false);
  // One question at a time: a pane's move may ask while a transfer is asking
  let asking: Promise<unknown> = Promise.resolve();

  function askOverwrite(src: Source, dst: FileEntry, remaining: number, { noResume = false, queued = false } = {}) {
    const next = asking.then(
      () =>
        new Promise<{ policy: Exclude<OverwritePolicy, "ask">; all: boolean }>((resolve) => {
          if (destroyed) return resolve({ policy: "skip", all: true });
          ow = { src, dst, remaining, all: false, noResume, queued, resolve };
        }),
    );
    asking = next;
    return next;
  }

  // Shown only while this tab is visible: over another tab it would take the keys typed there
  let owText: HTMLElement | undefined = $state();
  $effect(() => {
    void app.activeId;
    void app.vault;
    if (!ow || root?.closest("[inert]")) return;
    owOpen = true;
    // Not on a button or the checkbox: an Enter or Space already on its way must not answer
    void tick().then(() => owText?.focus());
  });
  /** A move or copy within one side never merges folders */
  const owNoMerge = $derived(!!ow?.noResume && (ow.src.kind === "dir" || ow.dst.kind === "dir"));

  /** Comparison hints for one side of a conflict; the newer badge follows the "If newer" rule (strictly later) */
  function hints(a: Source, b: Source): string[] {
    if ([a.kind, b.kind].some((k) => k === "dir" || k === "other")) return [];
    const out: string[] = [];
    if (a.mtime != null && b.mtime != null && a.mtime > b.mtime) out.push(t("overwrite.badgeNewer"));
    if (a.size != null && b.size != null && a.size !== b.size) out.push(t(a.size > b.size ? "overwrite.badgeLarger" : "overwrite.badgeSmaller"));
    return out;
  }

  /** Closing the question (Esc, X) skips this and every remaining conflict of the batch instead of asking item by item */
  function skipAllConflicts() {
    if (!ow) return;
    ow.all = true;
    answer("skip");
  }

  function answer(policy: Exclude<OverwritePolicy, "ask">) {
    const cur = ow;
    ow = null;
    owOpen = false;
    cur?.resolve({ policy, all: cur.all });
  }

  /** Size/date of local sources from the OS or the file picker (from the parent folder listing) */
  async function withLocalMeta(sources: Source[]): Promise<Source[]> {
    const dirs = new Map<string, Promise<FileEntry[]>>();
    return Promise.all(
      sources.map(async (s) => {
        const dir = s.size === undefined ? parentPath(s.path) : null;
        if (dir === null) return s;
        if (!dirs.has(dir)) dirs.set(dir, api.fsList(dir).catch(() => []));
        const e = (await dirs.get(dir)!).find((x) => x.name === s.name);
        return e ? { ...s, kind: e.kind, size: e.size, mtime: e.mtime } : s;
      }),
    );
  }

  let pending = Promise.resolve();
  let destroyed = false;
  onDestroy(() => {
    destroyed = true;
    if (ow) answer("skip");
  });

  /** The panel went away (closed, or rebuilt by a reconnect) before the items were queued */
  const GONE = Symbol("gone");
  /** What the current batch is: shown while listing, measuring and checking take longer than a moment */
  let preparing = $state("");
  const PREPARING_AFTER_MS = 400;

  const namesOf = (list: Source[]) => (list.length > 1 ? `${list[0].name} +${fmtNumber(list.length - 1)}` : list[0].name);

  type Batch = { items: Source[]; next: number; skipped: number };

  /** outside: dropped on another window, which is in front of this one */
  function transfer(direction: TransferDirection, sources: Source[], targetDir: string, held = false, move = false, outside = false) {
    pending = pending.then(async () => {
      if (!sources.length) return;
      const shown = setTimeout(() => (preparing = namesOf(sources)), PREPARING_AFTER_MS);
      /** From `next` on nothing was queued or answered yet */
      const batch: Batch = { items: sources, next: 0, skipped: 0 };
      try {
        await prepareTransfer(direction, sources, targetDir, held, move, outside, batch);
      } catch (e) {
        if (e === GONE) toast(t("fm.transferDropped", { name: namesOf(batch.items.slice(batch.next)) }), "error");
        else if (!destroyed) toast(errorText(e), "error");
      } finally {
        clearTimeout(shown);
        preparing = "";
        if (batch.skipped) toast(t("fmTransfers.skipped", { count: batch.skipped }), "info");
      }
    });
    return pending;
  }

  /** SFTP: whether none of the names exists in the folder, asked without listing it (which takes long for a big one) */
  async function nothingInTheWay(sources: Source[], dir: string): Promise<boolean> {
    if (protocol !== "sftp" || sources.length > 100) return false;
    const names = sources.map((s) => s.name).filter(isSafeName);
    const found = await api.sftpStat(connId, [dir, ...names.map((name) => joinPath(dir, name))], true).catch(() => []);
    return found.length === 1 && found[0].path === dir;
  }

  async function prepareTransfer(direction: TransferDirection, sources: Source[], targetDir: string, held: boolean, move: boolean, outside: boolean, batch: Batch) {
    if (destroyed) throw GONE;
    const picked = sources;
    if (!caps.canServerCopy && direction === "remote") return;
    if (!targetDir) return toast(t("fm.noTargetDir"), "error");
    // Windows/macOS file names are case-insensitive: "Config.yml" collides with "config.yml" in a local target folder
    const fold = direction === "download" && caseInsensitiveLocal(targetDir) ? (name: string) => name.toLowerCase() : (name: string) => name;
    let existing: Map<string, FileEntry>;
    let etags: Record<string, string> = {};
    const space = direction !== "upload" ? null
      : protocol === "sftp" ? api.sftpAvailable(connId, targetDir).catch(() => null)
      : protocol === "webdav" ? api.webdavQuota(connId, targetDir).then((q) => q.available).catch(() => null)
      : null;
    try {
      const list =
        direction === "upload"
          ? await nothingInTheWay(sources, targetDir) ? [] : await rfs.list(targetDir, (tags) => { etags = tags; })
          : await api.fsList(targetDir);
      existing = new Map(list.map((e) => [fold(e.name), e]));
    } catch (e) {
      return toast(`${targetDir}: ${errorText(e)}`, "error");
    }
    if (direction === "upload") sources = await withLocalMeta(sources);
    if (!caps.canFolderTransfer) {
      const folders = sources.filter((s) => s.kind === "dir").length;
      if (folders) {
        toast(t("fm.foldersSkipped", { count: folders }), "info");
        sources = sources.filter((s) => s.kind !== "dir");
        if (!sources.length) return;
      }
    }
    if (direction === "upload") {
      const available = await space;
      if (available != null && !destroyed) {
        const total = sources.some((s) => s.kind === "dir" || s.size == null)
          // An unreadable subfolder: the size is only a warning's, the upload itself reports what it had to skip
          ? await api.fsUploadSize(sources.map((s) => s.path)).catch(() => 0)
          : sources.reduce((sum, s) => sum + (s.size ?? 0), 0);
        if (total > available && !destroyed) {
          const message = t("fm.lowSpace", { size: formatSize(total, locale()), free: formatSize(available, locale()) });
          if (!await ask(message, { title: t("fm.confirmUploadTitle"), kind: "warning" })) return;
        }
      }
    }
    // Renamed items count as taken too, so two "a (1).txt" in one transfer do not collide
    const taken = new Set(existing.keys());
    const isTaken = { has: (name: string) => taken.has(fold(name)) };
    const reserved = new Set(transfers.filter((job) =>
      job.direction === direction && (direction === "download" || job.connId === connId) &&
      (job.status === "queued" || job.status === "running" || job.status === "paused") &&
      joinPath(targetDir, baseName(job.to)) === job.to,
    ).map((job) => fold(baseName(job.to))));
    for (const name of reserved) taken.add(name);
    const rule = direction === "download" ? settings.overwriteDownload : settings.overwriteUpload;
    // S3/WebDAV cannot continue a partial target: a "Resume" rule there asks instead of silently overwriting or skipping
    let all: Exclude<OverwritePolicy, "ask"> | null = rule === "ask" || (rule === "resume" && !caps.canPause) ? null : rule;
    // An "apply to all" answer in this batch also answers the items that must always be asked about
    let answeredAll = false;
    const conflicts = (name: string) => reserved.has(fold(name)) || existing.has(fold(name));
    // Items the conflict rule skipped are also counted on the batch's first job
    let batchJob: Transfer | undefined;
    // Before the jobs start: a moved file is deleted only if it is still the same afterwards
    const files = move ? await fileStates(direction, sources.filter((s) => s.kind !== "dir").map((s) => s.path)).catch(() => null) : null;
    batch.items = sources;
    for (const [i, s] of sources.entries()) {
      batch.next = i;
      if (destroyed) throw GONE;
      // The server-provided name is appended to the local path: names like "../" are rejected
      if (!isSafeName(s.name)) {
        toast(t("fm.invalidNameSkipped", { name: s.name }), "error");
        continue;
      }
      const dst: FileEntry | undefined = reserved.has(fold(s.name))
        ? { name: s.name, path: joinPath(targetDir, s.name), kind: "other", size: 0, mtime: null, perms: null }
        : existing.get(fold(s.name));
      let d: Decision = { action: "write", name: s.name, resume: false };
      // Folder onto an existing folder: merged, the rule applies to every file inside (except "Rename")
      let inner: FolderPolicy | undefined;
      if (dst) {
        let policy = s.askOverwrite && !answeredAll ? null : all;
        if (policy === null) {
          const remaining = sources.slice(i + 1).filter((x) => isSafeName(x.name) && conflicts(x.name)).length;
          // Dropped outside: the target's window is in front and would hide the question
          if (outside) await api.tabWindowFocus(windowLabel()).catch(() => {});
          const r = await askOverwrite(s, dst, remaining, { queued: reserved.has(fold(s.name)) });
          policy = r.policy;
          if (r.all) {
            all = r.policy;
            answeredAll = true;
          }
        }
        if (s.kind === "dir" && dst.kind === "dir" && policy !== "rename") {
          inner = policy === "resume" ? "overwrite" : policy;
          d = { action: "write", name: s.name, resume: policy === "resume" };
        } else d = decide(policy, s, dst, isTaken);
      }
      if (destroyed) throw GONE;
      if (d.action === "skip") {
        batch.skipped++;
        // Added up: a folder job counts the files it left out here as well
        if (batchJob) batchJob.skippedByPolicy = (batchJob.skippedByPolicy ?? 0) + 1;
        continue;
      }
      // Before the job starts: only what was there now may be deleted once it is done
      const list = direction === "upload" ? (path: string) => api.fsList(path, true) : (path: string) => rfs.list(path);
      const whole = inner === undefined || inner === "overwrite";
      // null: not fully readable, so the source stays
      const before = !move || !whole ? null : s.kind === "dir" ? await snapshot(s.path, list).catch(() => null) : (files?.get(s.path) ?? null);
      if (destroyed) throw GONE;
      taken.add(fold(d.name));
      reserved.add(fold(d.name));
      const destPath = joinPath(targetDir, d.name);
      let keptShown = false;
      const job = enqueue(
        {
          connId,
          direction,
          from: s.path,
          to: destPath,
          name: d.name,
          resume: d.resume,
          // The known size counts toward overall progress while the job waits; a folder's stays unknown
          ...(s.kind === "file" && s.size != null && { total: s.size }),
          ...((protocol === "webdav" || protocol === "s3") && direction === "upload" && { etag: dst && d.name === s.name ? etags[dst.name] : "" }),
          protocol,
          policy: isFtp ? inner ?? "overwrite" : inner,
          ...(batch.skipped > 0 && !batchJob && { skippedByPolicy: batch.skipped }),
        },
        () => {
          // A move deletes the source once it is fully copied; a folder merged under a rule that may skip files or split retries is kept
          if (move && job.status === "done" && direction === "download" && job.connId !== own.connId) {
            // Finished over a new connection after a reconnect: this one is gone, and another may be another server
            if (!keptShown) sourceKept(moveBurstNow(), s.name, true);
            keptShown = true;
          } else if (move && job.status === "done" && !job.retried && before !== null) {
            if (typeof before !== "string") void removeSource(direction, s, before);
            else {
              movedFilesLeft.push({ direction, s, before });
              void removeMovedFiles();
            }
          }
          // Skipped or failed entries (links, special files, no access): the source stays, said once
          else if (move && (job.status === "error" ? job.retryAt === null : job.status === "done" && before === null) && !keptShown) {
            keptShown = true;
            sourceKept(moveBurstNow(), s.name);
          }
        },
        held,
      );
      batchJob ??= job;
      if (move) endCut(picked);
    }
  }

  /** A move's jobs end one by one: their source results within this window share one toast per kind */
  const MOVE_BURST_MS = 3_000;
  type MoveBurst = { until: number; tried: number; failed: string[]; kept: string[]; reconnected?: boolean; shown: Partial<Record<"error" | "info", string>> };
  let moveBurst: MoveBurst = { until: 0, tried: 0, failed: [], kept: [], shown: {} };
  function moveBurstNow(): MoveBurst {
    const now = Date.now();
    if (now >= moveBurst.until) moveBurst = { until: 0, tried: 0, failed: [], kept: [], shown: {} };
    moveBurst.until = now + MOVE_BURST_MS;
    return moveBurst;
  }
  /** The burst's toast of this kind is rewritten in place, so History keeps one alert instead of one per item */
  function showMoveBurst(b: MoveBurst, kind: "error" | "info", text: string) {
    const old = toasts.find((x) => x.kind === kind && x.message === b.shown[kind]);
    b.shown[kind] = text;
    if (old) old.message = text;
    else toast(text, kind);
  }

  function sourceKept(b: MoveBurst, name: string, reconnected = false) {
    b.kept.push(name);
    b.reconnected ||= reconnected;
    const key = b.reconnected ? "fm.moveSourceReconnected" : "fm.moveSourceKept";
    showMoveBurst(b, "info", b.kept.length === 1 ? t(key, { name }) : t(`${key}Many`, { count: b.kept.length }));
  }

  /** Size and date of files as they are now, by path; one that does not exist is left out */
  async function fileStates(direction: TransferDirection, paths: string[]): Promise<Map<string, string>> {
    const states = new Map<string, string>();
    const add = (path: string, e: FileEntry) => states.set(path, `${e.kind}|${e.size}|${e.mtime}`);
    if (direction === "download" && own.protocol === "sftp") {
      for (let i = 0; i < paths.length; i += 100)
        for (const e of await api.sftpStat(own.connId, paths.slice(i, i + 100), true)) add(e.path, e);
      return states;
    }
    // The other protocols and the local side tell it only by listing the folder
    const folders = new Map<string, Map<string, FileEntry>>();
    for (const path of paths) {
      const dir = parentPath(path) ?? path;
      let entries = folders.get(dir);
      if (!entries) {
        const list = direction === "upload" ? await api.fsList(dir) : await own.rfs.list(dir);
        folders.set(dir, (entries = new Map(list.filter((e) => e.kind !== "dir").map((e) => [e.name, e]))));
      }
      const e = entries.get(baseName(path));
      if (e) add(path, e);
    }
    return states;
  }

  /** Transferred files of a move whose source is still to be deleted */
  const movedFilesLeft: { direction: TransferDirection; s: Source; before: string }[] = [];
  let removingMoved = false;
  /** In groups, so a folder is not listed again for every single file of a big selection */
  async function removeMovedFiles() {
    if (removingMoved) return;
    removingMoved = true;
    while (movedFilesLeft.length) {
      const { direction } = movedFilesLeft[0];
      const end = movedFilesLeft.findIndex((x, i) => i === 50 || x.direction !== direction);
      const group = movedFilesLeft.splice(0, end < 0 ? movedFilesLeft.length : end);
      const now = await fileStates(direction, group.map(({ s }) => s.path)).catch(() => null);
      await Promise.all(group.map(async ({ s, before }) => {
        // Already gone: nothing is left to delete
        if (now && !now.has(s.path)) return;
        if (now?.get(s.path) === before) await removeSource(direction, s);
        else sourceKept(moveBurstNow(), s.name);
      }));
    }
    removingMoved = false;
  }

  /**
   * Deletes a moved item's source (the local one after an upload, the remote one after a download). Of a folder only
   * what it held `before` the transfer and is unchanged: files that appeared or changed meanwhile were not transferred.
   */
  async function removeSource(direction: TransferDirection, s: Source, before?: Snapshot) {
    const b = moveBurstNow();
    b.tried++;
    try {
      if (before) {
        const upload = direction === "upload";
        const now = await snapshot(s.path, upload ? (path) => api.fsList(path, true) : (path) => own.rfs.list(path));
        const files = movedFiles(before, now);
        const gone = upload ? await api.fsRemoveMoved(s.path, files, before.dirs)
          : own.protocol === "ftp" ? await api.ftpRemoveMoved(own.connId, s.path, files, before.dirs)
          : await api.sftpRemoveMoved(own.connId, s.path, files, before.dirs);
        if (!gone) sourceKept(b, s.name);
      } else if (direction === "upload") await api.fsRemove(s.path, false);
      else await own.rfs.remove(s.path, false);
    } catch (e) {
      b.failed.push(`${s.name}: ${errorText(e)}`);
      showMoveBurst(b, "error", failuresText(b.failed, b.tried));
    }
    if (!destroyed) (direction === "upload" ? localPane : remotePane)?.refreshAfterTransfer();
  }

  /** Shows one end of a transfer in the pane of its side: the parent folder, with the item selected */
  function reveal(x: Transfer, end: "from" | "to") {
    const path = x[end];
    // Both ends of a server-to-server copy are remote, the target on the destination connection
    const side = x.direction === "remote" || (x.direction === "upload") === (end === "to") ? "remote" : "local";
    const conn = x.direction === "remote" && end === "to" ? x.dstConnId : x.connId;
    if (side === "remote" && conn !== connId) return;
    const pane = side === "remote" ? remotePane : localPane;
    const dir = parentPath(path);
    if (!pane || dir === null) return;
    void pane.navigateTo(dir, baseName(path)).then((ok) => {
      if (ok) void mirror(side, dir);
    });
  }

  type DesktopBatch = { id: string; items: { source: FileEntry; transfer: Transfer }[] };
  let preparingDesktop = $state(false);
  let desktopBatch = $state<DesktopBatch | null>(null);
  let desktopGesture = $state<{ id: string; signal: AbortSignal } | null>(null);
  let stagedEntries: FileEntry[] | null = null;
  let stagedId: string | null = null;
  const readyDesktop = $derived(desktopBatch?.items.every((item) => item.transfer.status === "done") ?? false);
  const failedDesktop = $derived(desktopBatch?.items.some((item) => item.transfer.status === "error" || item.transfer.status === "cancelled") ?? false);

  function followDesktopGesture(id: string, signal: AbortSignal) {
    if (signal.aborted) return;
    desktopGesture = { id, signal };
    signal.addEventListener("abort", () => {
      if (desktopGesture?.signal === signal) desktopGesture = null;
    }, { once: true });
  }

  async function prepareDesktop(entries: FileEntry[], signal?: AbortSignal) {
    if (!entries.length) return;
    if (signal && stagedId && stagedEntries === entries && (preparingDesktop || (desktopBatch?.id === stagedId && !failedDesktop))) {
      followDesktopGesture(stagedId, signal);
      return;
    }
    if (preparingDesktop) return;
    const id = crypto.randomUUID();
    stagedEntries = entries;
    stagedId = id;
    preparingDesktop = true;
    if (signal) followDesktopGesture(id, signal);
    try {
      const dir = await api.sftpDragPrepare(id, entries.map(({ name }) => name));
      if (destroyed) return;
      desktopBatch = {
        id,
        items: entries.map((source) => {
          const { path, name } = source;
          return { source, transfer: enqueue({ connId, direction: "download", from: path, to: joinPath(dir, name), name, protocol }) };
        }),
      };
    } catch (e) {
      if (desktopGesture?.id === id) desktopGesture = null;
      toast(errorText(e), "error");
    } finally {
      preparingDesktop = false;
    }
  }

  async function beginDesktopDrag(batch: DesktopBatch) {
    try {
      await api.sftpDragStart(batch.id, batch.items.map(({ source }) => source.name));
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  $effect(() => {
    if (!desktopBatch || !desktopGesture || desktopGesture.id !== desktopBatch.id ||
      desktopGesture.signal.aborted || !readyDesktop) return;
    desktopGesture = null;
    void beginDesktopDrag(desktopBatch);
  });

  // Windows: the drag leaves the window at once. Dropped on a plain folder, the items download straight into it; any
  // other target (another app, a zip folder) asks for them (drag-out-fetch), gets their listing and reads each file
  // while it downloads through the queue. Elsewhere the items download first.
  const virtualDrag = isTauri() && /Windows/i.test(navigator.userAgent);
  /** Dropped items the target has not asked for yet, by drag id */
  const dropped = new Map<string, FileEntry[]>();
  let fetching = $state<{ id: string; transfers: Transfer[] }[]>([]);
  let draggingOut = false;

  async function startVirtualDrag(entries: FileEntry[]) {
    if (draggingOut || !entries.length) return;
    draggingOut = true;
    const id = crypto.randomUUID();
    dropped.set(id, entries);
    try {
      const drop = await api.dragOutStart(id, entries.map(({ name }) => name));
      if (drop.status !== "fetching") dropped.delete(id);
      // Not awaited: the next drag need not wait for this one's questions
      if (drop.status === "dropped") void transfer("download", entries, drop.dir, false, false, true);
    } catch (e) {
      dropped.delete(id);
      toast(errorText(e), "error");
    } finally {
      draggingOut = false;
    }
  }

  // KDE tells where the items were dropped, so they download straight there; the other desktops need the staged copies
  let directDrag = isTauri() && /Linux/i.test(navigator.userAgent);

  async function startDesktopEdgeDrag(entries: FileEntry[], signal: AbortSignal) {
    if (!directDrag) return prepareDesktop(entries, signal);
    if (draggingOut || !entries.length) return;
    draggingOut = true;
    try {
      const drop = await api.dragOutDirect();
      if (drop.status === "dropped") void transfer("download", entries, drop.dir, false, false, true);
      else if (drop.status === "unsupported") {
        directDrag = false;
        if (!signal.aborted) void prepareDesktop(entries, signal);
      }
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      draggingOut = false;
    }
  }

  /** Staged copies are only good for dragging: drop them and download into a folder the user picks */
  function saveStagedTo(batch: DesktopBatch) {
    void downloadIntoFolder(batch.items.map(({ source }) => source), false, false, () => {
      if (desktopBatch === batch) desktopBatch = null;
      stopDownloads(batch.items.map(({ transfer }) => transfer));
    });
  }

  function answerFetch(id: string, ok: boolean) {
    api.dragOutDone(id, ok).catch((e) => toast(errorText(e), "error"));
  }

  /** Order the backend downloads in: small files, mid-size ones, big ones (sftp.rs: FOLDER_SMALL_MAX, FOLDER_MID_MAX) */
  const sizeGroup = (size = 0) => (size <= 1024 * 1024 ? 0 : size <= 16 * 1024 * 1024 ? 1 : 2);

  /**
   * Everything a drop holds, folders first (each before its contents); a selected link is a folder if it can be listed.
   * Explorer reads the files in this order, so it is the order they are downloaded in: it never waits for the last one.
   */
  async function dropListing(entries: FileEntry[]) {
    type Found = { entry: FileEntry; path: string[] };
    const dirs: DragOutEntry[] = [];
    const files: DragOutEntry[] = [];
    for (const top of entries) {
      const inside: Found[] = [];
      let level: Found[] = [{ entry: top, path: [top.name] }];
      // The back end rejects more than this; stop listing there
      while (level.length && dirs.length + files.length + inside.length <= 100_000) {
        const next: Found[] = [];
        const waiting = level.values();
        const lane = async () => {
          for (const found of waiting) {
            const { entry, path } = found;
            const children = entry.kind === "dir" ? await rfs.list(entry.path)
              : entry.kind !== "file" && path.length === 1 ? await rfs.list(entry.path).catch(() => null) : null;
            if (!children) {
              inside.push(found);
              continue;
            }
            dirs.push({ path, dir: true, mtime: entry.mtime });
            // Folder downloads skip links and special files inside
            for (const child of children)
              if (child.kind === "file") inside.push({ entry: child, path: [...path, child.name] });
              else if (child.kind === "dir") next.push({ entry: child, path: [...path, child.name] });
          }
        };
        await Promise.all(Array.from({ length: 8 }, lane));
        level = next;
      }
      const key = (x: Found) => x.path.join("/");
      inside.sort((a, b) => sizeGroup(a.entry.size) - sizeGroup(b.entry.size) || (key(a) < key(b) ? -1 : 1));
      for (const { entry, path } of inside)
        files.push({ path, dir: false, ...(entry.kind === "file" && { size: entry.size }), mtime: entry.mtime });
    }
    return [...dirs, ...files];
  }

  async function fetchDropped(id: string) {
    const entries = dropped.get(id);
    if (!entries) return;
    dropped.delete(id);
    try {
      const listing = await dropListing(entries);
      const dir = await api.sftpDragPrepare(id, entries.map(({ name }) => name));
      if (destroyed) return answerFetch(id, false);
      if (!(await api.dragOutReady(id, listing))) return;
      fetching.push({
        id,
        transfers: entries.map(({ path, name }) =>
          enqueue({ connId, direction: "download", from: path, to: joinPath(dir, name), name, protocol })),
      });
    } catch (e) {
      toast(errorText(e), "error");
      answerFetch(id, false);
    }
  }

  // Explorer reads the files while they download; a failed, cancelled or paused download (a pause by the user or a
  // dropped connection would leave Explorer waiting with no way out) fails the reads still waiting
  const failed = (t: Transfer) => t.status === "cancelled" || t.status === "paused" || (t.status === "error" && t.retryAt === null);
  $effect(() => {
    const ended = fetching.filter((f) => f.transfers.some(failed) || f.transfers.every((t) => t.status === "done"));
    if (!ended.length) return;
    fetching = fetching.filter((f) => !ended.includes(f));
    for (const f of ended) {
      const ok = !f.transfers.some(failed);
      answerFetch(f.id, ok);
      // The drop's cache folder goes with it: the other downloads would only fill it again
      if (!ok) stopDownloads(f.transfers);
    }
  });

  const stopDownloads = (list: Transfer[]) => {
    for (const t of list) if (t.status !== "done" && t.status !== "cancelled") void cancelTransfer(t.id);
  };

  /** The drop target let go of the drop (Explorer cancelled the copy): its downloads have nowhere to go */
  function endDrop(id: string) {
    dropped.delete(id);
    const f = fetching.find((x) => x.id === id);
    if (!f) return;
    fetching = fetching.filter((x) => x !== f);
    stopDownloads(f.transfers);
  }

  onMount(() => {
    if (!virtualDrag) return;
    const unlisten: (() => void)[] = [];
    let gone = false;
    for (const listening of [onDragOutFetch((id) => void fetchDropped(id)), onDragOutEnd(endDrop)])
      listening.then(
        (fn) => (gone ? fn() : unlisten.push(fn)),
        (e) => console.error("Failed to listen for drag-out events:", e),
      );
    return () => {
      gone = true;
      for (const fn of unlisten) fn();
      // Explorer would otherwise wait for these forever
      for (const id of dropped.keys()) answerFetch(id, false);
      for (const f of fetching) answerFetch(f.id, false);
    };
  });

  function startDesktopDrag(e: PointerEvent) {
    if (e.button !== 0 || e.pointerType === "touch" || !readyDesktop || !desktopBatch) return;
    e.preventDefault();
    void beginDesktopDrag(desktopBatch);
  }

  const upload = (sources: Source[], held = false) => transfer("upload", sources, remotePath, held);

  async function download(sources: Source[], held = false) {
    if (layout === "dual") return transfer("download", sources, localPath, held);
    await downloadIntoFolder(sources, held);
  }

  const LAST_DOWNLOAD_DIR = "xaxa.fm.lastDownloadDir";

  async function downloadIntoFolder(sources: Source[], held = false, move = false, onpicked = () => {}) {
    try {
      const last = readStore(LAST_DOWNLOAD_DIR);
      const dest = await openDialog({ directory: true, title: t("fm.pickDownloadDir"), ...(last && { defaultPath: last }) });
      if (!dest) return;
      onpicked();
      writeStore(LAST_DOWNLOAD_DIR, dest);
      await transfer("download", sources, dest, held, move);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  /** Straight to the desktop, or to a folder the user picks (context menu) */
  async function downloadTo(sources: Source[], desktop: boolean) {
    if (!desktop) return downloadIntoFolder(sources);
    try {
      await transfer("download", sources, await desktopDir());
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function pickUpload(directory: boolean) {
    // The folder shown now: the pane may follow the terminal elsewhere while the picker is open
    const dir = remotePath;
    try {
      const picked = directory
        ? await openDialog({ directory: true, title: t("fm.pickUploadDir") })
        : await openDialog({ multiple: true, title: t("fm.pickUploadFiles") });
      const paths = picked === null ? [] : Array.isArray(picked) ? picked : [picked];
      await transfer("upload", paths.map((p) => ({ path: p, name: baseName(p) })), dir);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function onDropFrom(from: "local" | "remote", dir: string | null) {
    requestTransfer(from === "local" ? "upload" : "download", undefined, false, dir);
  }

  /** Where an OS drop at this point goes: the pane under it, and the folder row under it (else the pane's folder) */
  function osDropAt(position?: Parameters<typeof dropPoint>[0], behindDialog = false): { side: "local" | "remote"; dir: string; row: boolean } | null {
    if (!position) return null;
    // A drop behind an open modal (settings, overwrite question…) is not meant for the panel
    if (!behindDialog && document.querySelector("dialog[open]")) return null;
    const { x, y } = dropPoint(position);
    for (const [side, box, dir] of [["remote", remoteBox, remotePath], ["local", layout === "dual" ? localBox : undefined, localPath]] as const) {
      if (!box || !dir || getComputedStyle(box).visibility === "hidden") continue;
      const r = box.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      // jsdom has no elementFromPoint
      const hit = document.elementFromPoint?.(x, y);
      const row = hit && box.contains(hit) ? hit.closest<HTMLElement>("tr[data-dir]")?.dataset.dir : undefined;
      return row ? { side, dir: row, row: true } : { side, dir, row: false };
    }
    return null;
  }

  // Dropping files from the OS: onto the remote panel uploads, onto the local panel copies (Tauri only)
  onMount(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let destroyed = false;
    getCurrentWebview()
      .onDragDropEvent(({ payload: p }) => {
        if (p.type === "enter" || p.type === "over") {
          osDrop = osDropAt(p.position);
          return;
        }
        if (p.type === "leave") {
          osDrop = null;
          return;
        }
        if (p.type === "drop") {
          osDrop = null;
          if (!p.paths.length) return;
          const target = osDropAt(p.position);
          if (target?.side === "remote") void requestOsUpload(p.paths, target.dir);
          else if (target) void copyOsDrop(p.paths, target.dir);
          else if (osDropAt(p.position, true)) toast(t("fm.dropBehindDialog"));
        }
      })
      .then(
        (fn) => (destroyed ? fn() : (unlisten = fn)),
        (e) => console.error("Failed to listen for drag-and-drop:", e),
      );
    return () => {
      destroyed = true;
      osDrop = null;
      unlisten?.();
    };
  });

  function selectDifferences() {
    localPane?.selectNames(new Set(localDiff?.keys()));
    remotePane?.selectNames(new Set(remoteDiff?.keys()));
  }

  /** Copies the active pane's items that are missing, newer or different on the other side */
  function copyDifferences() {
    const fromLocal = activeSide === "local";
    const diff = fromLocal ? localDiff : remoteDiff;
    const targets = new Map((fromLocal ? remoteEntries : localEntries).map((e) => [compareFold(e.name), e]));
    // Compared by size, a "different" file may be older than the target: that overwrite is always asked about
    const items = (fromLocal ? localEntries : remoteEntries).flatMap((e) => {
      const mark = diff?.get(e.name);
      // Only what the pane shows, like "Select differences"
      if (mark === undefined || mark === "older" || (e.name.startsWith(".") && !showsHidden())) return [];
      const dst = targets.get(compareFold(e.name));
      const newerTarget = mark === "different" && dst?.mtime != null && e.mtime != null && dst.mtime - e.mtime > 2;
      return [newerTarget ? { ...e, askOverwrite: true } : e];
    });
    if (!items.length) return toast(t("fm.noDifferences"));
    requestTransfer(fromLocal ? "upload" : "download", items);
  }
  let mirrorOpen = $state(false);
  let mirrorBusy = $state(false);
  let mirrorUpload = $state(true);
  let mirrorDelete = $state(false);
  let mirrorRows = $state.raw<MirrorRow[]>([]);
  let mirrorExclude = $state(untrack(() => mirrorMasks.get(connId) ?? ""));
  let mirrorError = $state("");
  let mirrorGeneration = 0;
  /** Also replace files that are newer at the destination */
  let mirrorNewer = $state(false);
  const newerRows = $derived(mirrorRows.filter((r) => r.newer));
  const copies = (r: MirrorRow) => r.action === "mkdir" || (r.action === "copy" && (!r.newer || mirrorNewer));
  const copyRows = $derived(mirrorRows.filter(copies));
  const extraRows = $derived(mirrorRows.filter((r) => r.action === "delete"));
  const canDelete = $derived(protocol === "sftp" && !mirrorRows.some((r) => r.action === "skip") &&
    !copyRows.length && extraRows.length > 0 && !mirrorBlocked(connId));
  const scan = (generation: number) => mirrorPlan(localPath, remotePath, mirrorUpload, compareBy,
    (path) => api.fsList(path, true), rfs.list, () => destroyed || !mirrorOpen || generation !== mirrorGeneration, mirrorExclude,
    // One FTP connection answers one listing at a time
    isFtp ? 1 : 8);

  async function previewMirror(upload: boolean) {
    const generation = ++mirrorGeneration;
    mirrorOpen = true;
    mirrorUpload = upload;
    mirrorDelete = false;
    mirrorNewer = false;
    mirrorRows = [];
    mirrorBusy = true;
    mirrorError = "";
    try {
      const result = await scan(generation);
      if (generation === mirrorGeneration) mirrorRows = result;
    } catch (e) {
      if (generation === mirrorGeneration) mirrorError = errorText(e);
    } finally {
      if (generation === mirrorGeneration) mirrorBusy = false;
    }
  }

  let mirrorDeleteOpen = $state(false);
  let mirrorDeleteAnswer: ((ok: boolean) => void) | null = null;
  /** Asks before the mirror deletes the extra items at the destination, listing them */
  const confirmMirrorDelete = () =>
    new Promise<boolean>((resolve) => {
      mirrorDeleteAnswer = resolve;
      mirrorDeleteOpen = true;
    });
  function answerMirrorDelete(ok: boolean) {
    const resolve = mirrorDeleteAnswer;
    mirrorDeleteAnswer = null;
    mirrorDeleteOpen = false;
    resolve?.(ok);
  }

  async function applyMirror() {
    const generation = mirrorGeneration;
    const remove = mirrorDelete && canDelete;
    if (mirrorBusy || (!remove && !copyRows.length)) return;
    mirrorBusy = true;
    try {
      if (remove && !await confirmMirrorDelete()) return;
      if (mirrorUpload && !remove) {
        const bytes = copyRows.reduce((sum, r) => sum + (r.action === "copy" ? r.src!.size : 0), 0);
        const free = protocol === "sftp" ? await api.sftpAvailable(connId, remotePath).catch(() => null) : null;
        if (free != null && bytes > free && !await ask(t("fm.lowSpace", { size: formatSize(bytes, locale()), free: formatSize(free, locale()) }), { kind: "warning" })) return;
      }
      if (JSON.stringify(await scan(generation)) !== JSON.stringify(mirrorRows) || (remove && !canDelete)) {
        mirrorError = t("fm.mirrorChanged");
        return;
      }
      const destination = mirrorUpload ? remotePane : localPane;
      const refresh = () => { if (!destroyed) destination?.refreshAfterTransfer(); };
      try {
        for (const row of remove ? extraRows : copyRows) {
          if (destroyed || generation !== mirrorGeneration || !mirrorOpen) return;
          if (remove) {
            if (!canDelete) {
              mirrorError = t("fm.mirrorChanged");
              return;
            }
            if (mirrorUpload) await rfs.remove(row.to, false);
            else await api.fsRemove(row.to, false);
          } else if (row.action === "mkdir") {
            if (mirrorUpload) await rfs.mkdir(row.to);
            else await api.fsMkdir(row.to);
          } else {
            enqueue({ connId, protocol, direction: mirrorUpload ? "upload" : "download", from: row.from,
              to: row.to, name: baseName(row.to), ...(row.src?.kind === "file" && { total: row.src.size }),
              ...(mirrorUpload && (protocol === "webdav" || protocol === "s3") && { etag: row.etag }) }, refresh);
          }
        }
      } finally {
        // Also after a stop or an error: part of it may be done
        refresh();
      }
      mirrorOpen = false;
    } catch (e) {
      mirrorError = errorText(e);
    } finally {
      mirrorBusy = false;
    }
  }

</script>

<svelte:window onkeydown={onWindowKey} />

{#snippet dropOverlay(key: string, target: { dir: string; row: boolean })}
  <!-- Over a folder row only the row is highlighted (by the pane) and the label names it -->
  <div
    class="pointer-events-none absolute inset-0 z-20 flex flex-col items-center gap-2 rounded {target.row
      ? 'justify-end pb-3'
      : 'justify-center border-2 border-dashed border-primary-500 bg-primary-500/10 backdrop-blur-[1px]'}"
    role="status"
  >
    {#if !target.row}<Icon name="upload" size={24} class="text-primary-500" />{/if}
    <span class="max-w-[90%] truncate rounded bg-surface/90 px-2.5 py-1 text-xs font-medium text-fg-strong shadow-sm">
      {t(key, { dir: target.dir })}
    </span>
  </div>
{/snippet}

{#snippet bookmarkActions()}
  <span class="flex shrink-0 items-center">
    <button
      type="button"
      class="btn-icon size-7"
      aria-label={t("fm.bookmarkThis")}
      title={t(currentBookmarked ? "fm.bookmarkRemoveCurrent" : "fm.bookmarkAddTitle")}
      aria-pressed={currentBookmarked}
      disabled={!currentBookmarked && !canBookmark}
      onclick={toggleBookmark}
    >
      <Icon name="star" size={14} class={currentBookmarked ? "fill-current text-warning" : ""} />
    </button>
    <button
      type="button"
      class="btn-icon size-7"
      aria-haspopup="dialog"
      aria-expanded={bookmarksOpen}
      aria-label="{t('fm.bookmarks')}{bookmarks.length ? ` (${bookmarks.length})` : ''}"
      title={t("fm.bookmarks")}
      onclick={() => (bookmarksOpen = true)}
    >
      <Icon name="chevron-down" size={14} />
    </button>
  </span>
{/snippet}

<!-- Busy cursor while a held drag waits for the download: releasing now would not drop anything -->
<div class="flex h-full min-h-0 flex-col bg-page {desktopGesture ? '**:cursor-progress' : ''}" bind:this={root}>
  {#if layout === "dual"}
    <div class="flex shrink-0 flex-wrap items-center gap-1 border-b border-line bg-surface p-1">
      <button type="button" class="btn btn-xs" title={keyHint(t("fm.compare"), actionKeys("fileCompare"))} aria-pressed={comparing} onclick={() => (comparing = !comparing)}>
        {t("fm.compare")}
      </button>
      {#if comparing}
        <div class="inline-flex overflow-hidden rounded-md border border-line" role="group" aria-label={t("fm.compare")}>
          <button
            type="button"
            class="px-1.5 py-0.5 text-[11px] {compareBy === 'size' ? 'bg-accent-soft text-link font-medium' : 'bg-surface text-muted hover:text-fg'}"
            aria-pressed={compareBy === "size"}
            onclick={() => (compareBy = "size")}
          >
            {t("fm.compareBySize")}
          </button>
          <button
            type="button"
            class="border-s border-line px-1.5 py-0.5 text-[11px] {compareBy === 'time' ? 'bg-accent-soft text-link font-medium' : 'bg-surface text-muted hover:text-fg'}"
            aria-pressed={compareBy === "time"}
            onclick={() => (compareBy = "time")}
          >
            {t("fm.compareByTime")}
          </button>
        </div>
        <button type="button" class="btn btn-xs" disabled={!localPath || !remotePath} onclick={() => previewMirror(activeSide === "local")}>{t("fm.mirror")}</button>
        <button type="button" class="btn btn-xs" onclick={selectDifferences}>{t("fm.selectDifferences")}</button>
        <button type="button" class="btn btn-xs" title={t("fm.copyDifferencesTitle")} onclick={copyDifferences}>
          {t(activeSide === "local" ? "fm.copyDifferencesToRemote" : "fm.copyDifferencesToLocal")}
        </button>
      {/if}
      <button type="button" class="btn btn-xs" aria-pressed={!!syncRoots} disabled={!localPath || !remotePath} onclick={toggleSync}>
        {t("fm.sync")}
      </button>
    </div>
  {/if}
  <!-- The remote pane keeps its place in both layouts, so switching layouts does not remount it (path, selection, editor) -->
  <div class="flex min-h-0 flex-1 gap-px bg-line">
    {#if layout === "dual"}
      <div class="relative min-w-0 flex-1" bind:this={localBox} onfocusin={() => (activeSide = "local")}>
        <FilePane bind:this={localPane} bind:path={localPath} initialPath={localPath || startPaths?.local} side="local" {connId} ontransfer={upload} ondropfrom={onDropFrom}
          onentries={(entries) => (localEntries = entries)} onnavigate={(path) => mirror("local", path)}
          onselect={(count) => (localSelectedCount = count)} compared={localDiff}
          onsend={(entries, move) => requestTransfer("upload", entries, move)}
          onswitch={() => remotePane?.focusList()}
          onpastefrom={(entries, move) => requestTransfer("download", entries, move)}
          onconflict={(src, dst, remaining) => askOverwrite(src, dst, remaining, { noResume: true })}
          osdropdir={osDrop?.side === "local" && osDrop.row ? osDrop.dir : null} />
        {#if osDrop?.side === "local"}
          {@render dropOverlay("fm.dropToCopyInto", osDrop)}
        {/if}
      </div>
      <div class="flex w-11 shrink-0 flex-col items-center justify-center gap-2 bg-surface px-1.5">
        <button
          type="button"
          class="btn relative size-8 p-0"
          aria-label={t("fm.upload")}
          title={keyHint(t("fm.uploadSelectionTitle"), "F6")}
          disabled={localSelectedCount === 0}
          onclick={() => requestTransfer("upload")}
        >
          <Icon name="arrow-right" class="rtl:-scale-x-100" />
          {#if localSelectedCount > 0}
            <span
              aria-hidden="true"
              class="absolute -end-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary-700 px-1 text-[10px] font-medium text-on-accent tabular-nums"
            >{localSelectedCount}</span>
          {/if}
        </button>
        <button
          type="button"
          class="btn relative size-8 p-0"
          aria-label={t("fm.download")}
          title={keyHint(t("fm.downloadSelectionTitle"), "F6")}
          disabled={remoteSelectedCount === 0}
          onclick={() => requestTransfer("download")}
        >
          <Icon name="arrow-left" class="rtl:-scale-x-100" />
          {#if remoteSelectedCount > 0}
            <span
              aria-hidden="true"
              class="absolute -end-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary-700 px-1 text-[10px] font-medium text-on-accent tabular-nums"
            >{remoteSelectedCount}</span>
          {/if}
        </button>
      </div>
    {/if}
    <div class="relative min-w-0 flex-1" bind:this={remoteBox} onfocusin={() => (activeSide = "remote")}>
      <FilePane
        bind:this={remotePane}
        bind:path={remotePath}
        initialPath={startPaths?.remote}
        side="remote"
        {connId}
        {protocol}
        compact={layout !== "dual"}
        ontransfer={download}
        onupload={pickUpload}
        ondesktop={prepareDesktop}
        ondesktopdrag={virtualDrag ? startVirtualDrag : startDesktopEdgeDrag}
        ondownloadto={downloadTo}
        ondropfrom={layout === "dual" ? onDropFrom : undefined}
        onentries={(entries) => (remoteEntries = entries)}
        onnavigate={layout === "dual" ? (path) => mirror("remote", path) : undefined}
        onselect={layout === "dual" ? (count) => (remoteSelectedCount = count) : undefined}
        compared={layout === "dual" ? remoteDiff : undefined}
        oncd={onCd}
        {editScope}
        onsend={(entries, move) => requestTransfer("download", entries, move)}
        onpastefrom={layout === "dual" ? (entries, move) => requestTransfer("upload", entries, move) : undefined}
        pathActions={bookmarkActions}
        onconflict={(src, dst, remaining) => askOverwrite(src, dst, remaining, { noResume: true })}
        osdropdir={osDrop?.side === "remote" && osDrop.row ? osDrop.dir : null}
      />
      {#if osDrop?.side === "remote"}
        {@render dropOverlay("fm.dropToUploadInto", osDrop)}
      {/if}
    </div>
  </div>
  {#if desktopBatch || preparingDesktop}
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-t border-line bg-surface px-2 py-1">
      {#if !preparingDesktop && readyDesktop && desktopBatch}
        <button type="button" class="btn btn-xs cursor-grab" onpointerdown={startDesktopDrag}
          onclick={(event) => {
            if ((event.detail === 0 || (event instanceof PointerEvent && event.pointerType === "touch")) && desktopBatch)
              void downloadIntoFolder(desktopBatch.items.map(({ source }) => source));
          }}>
          <Icon name="download" size={14} />
          {t("dnd.desktopDrag")}
        </button>
      {:else}
        <span class="text-xs text-muted" role="status">{t(failedDesktop ? "dnd.desktopFailed" : desktopGesture ? "dnd.desktopHold" : "dnd.desktopPreparing")}</span>
      {/if}
      {#if desktopBatch && !desktopGesture}
        {@const batch = desktopBatch}
        <button type="button" class="btn btn-xs" onclick={() => saveStagedTo(batch)}>
          <Icon name="folder" size={14} />{t("dnd.saveToFolder")}
        </button>
      {/if}
      <button type="button" class="btn-icon size-6 ms-auto" aria-label={t("dnd.desktopHide")} title={t("dnd.desktopHide")}
        disabled={preparingDesktop} onclick={() => (desktopBatch = null)}>
        <Icon name="x" size={14} />
      </button>
    </div>
  {/if}
  {#if caps.canExternalEdit}<ExternalEditList {connId} />{/if}
  {#if preparing && !owOpen}
    <p class="flex shrink-0 items-center gap-1.5 border-t border-line bg-surface px-2 py-1 text-xs text-muted" role="status">
      <Icon name="refresh" size={12} class="shrink-0 animate-spin motion-reduce:animate-none" />
      <span class="truncate">{t("fm.preparing", { name: preparing })}</span>
    </p>
  {/if}
  <TransferList {connId} onreveal={reveal} />
</div>

<Modal
  bind:open={confirmOpen}
  title={confirm ? t(confirm.direction === "upload" ? "fm.confirmUploadTitle" : "fm.confirmDownloadTitle") : ""}
  onclose={closeConfirm}
>
  {#if confirm}
    <p class="mb-3 text-fg-2">
      {t(confirm.direction === "upload" ? "fm.confirmUploadText" : "fm.confirmDownloadText", { count: confirm.entries.length })}
    </p>
    <dl class="mb-3 grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1.5 rounded-lg bg-wash px-3 py-2 text-xs">
      <dt class="text-muted">{t("fm.transferFrom")}</dt>
      <dd class="flex min-w-0 items-baseline gap-1.5">
        {#if confirm.sourceDir !== null}
          <span class="shrink-0 font-medium text-fg-2">{t(confirm.direction === "upload" ? "fm.local" : "fm.remote")}:</span>
          <span class="min-w-0 break-all font-mono text-fg-strong" dir="ltr">{confirm.sourceDir || t("fm.drives")}</span>
        {:else}
          <span class="font-medium text-fg-2">{t("fm.localSystem")}</span>
        {/if}
      </dd>
      <dt class="text-muted">{t("fm.transferTo")}</dt>
      <dd class="flex min-w-0 items-baseline gap-1.5">
        <span class="shrink-0 font-medium text-fg-2">{t(confirm.direction === "upload" ? "fm.remote" : "fm.local")}:</span>
        <span class="min-w-0 break-all font-mono text-fg-strong" dir="ltr">{confirm.targetDir}</span>
      </dd>
    </dl>
    <p class="mb-1.5 text-xs font-medium text-muted">{t("fm.transferItems")}</p>
    <ul class="max-h-48 space-y-0.5 overflow-auto rounded-lg border border-line bg-wash p-2 font-mono text-xs text-fg-2">
      {#each confirm.entries.slice(0, 50) as en (en.path)}
        <li class="flex items-center gap-1.5">
          <Icon name={en.kind === "dir" ? "folder" : en.kind === "symlink" ? "link" : "file"} size={12} class="shrink-0 text-muted" />
          <span class="min-w-0 flex-1 truncate" dir="auto">{en.name}{en.kind === "dir" ? "/" : ""}</span>
          {#if en.kind === "file" && en.size != null}
            <span class="shrink-0 text-muted tabular-nums" dir="ltr">{formatSize(en.size, locale())}</span>
          {/if}
        </li>
      {/each}
      {#if confirm.entries.length > 50}
        <li class="text-muted">{t("fm.andMore", { count: confirm.entries.length - 50 })}</li>
      {/if}
    </ul>
    {#if confirm.move}
      <p class="help mt-2">{t("fm.confirmMoveNote")}</p>
    {/if}
    <label class="check mt-3">
      <input type="checkbox" bind:checked={confirm.dontAsk} />
      {t("fm.confirmDontAsk")}
    </label>
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={closeConfirm}>{t("common.cancel")}</button>
    {#if confirm}
      <!-- svelte-ignore a11y_autofocus -->
      <button type="button" class="btn btn-primary" autofocus onclick={submitConfirm}>
        <Icon name={confirm.direction === "upload" ? "upload" : "download"} size={14} />
        {t(confirm.direction === "upload" ? "fm.uploadCount" : "fm.downloadCount", { count: confirm.entries.length })}
      </button>
    {/if}
  {/snippet}
</Modal>

<Modal bind:open={owOpen} title={t("fm.overwriteTitle")} onclose={skipAllConflicts}>
  {#if ow}
    {#snippet info(e: Source)}
      {#if e.kind === "dir"}
        {t("overwrite.folder")}
      {:else if e.size != null || e.mtime}
        {#if e.size != null}<bdi dir="ltr">{formatSize(e.size, locale())}</bdi>{/if}{#if e.size != null && e.mtime}{" · "}{/if}{#if e.mtime}{fmtDate(e.mtime * 1000, { dateStyle: "medium", timeStyle: "short" })}{/if}
      {:else}
        {t("overwrite.unknown")}
      {/if}
    {/snippet}
    {#snippet badges(a: Source, b: Source)}
      {#each hints(a, b) as hint}<span class="badge ms-1.5 align-middle">{hint}</span>{/each}
    {/snippet}
    <p bind:this={owText} tabindex="-1" class="mb-3 text-fg-2 outline-none">
      <Rich key="fm.overwriteText" params={{ name: ow.src.name }} tagClass="font-mono font-medium break-all text-fg-strong" dir="auto" />
    </p>
    <dl class="mb-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg bg-wash px-3 py-2 text-xs">
      <dt class="text-muted">{t("overwrite.source")}</dt>
      <dd class="tabular-nums" dir="auto">{@render info(ow.src)}{@render badges(ow.src, ow.dst)}</dd>
      <dt class="text-muted">{t("overwrite.target")}</dt>
      <dd class="tabular-nums" dir="auto">{#if ow.queued}{t("overwrite.queued")}{:else}{@render info(ow.dst)}{@render badges(ow.dst, ow.src)}{/if}</dd>
      <dd class="col-start-2 break-all font-mono text-fg-strong" dir="ltr">{ow.dst.path}</dd>
    </dl>
    {#if ow.src.kind === "dir" && ow.dst.kind === "dir" && !owNoMerge}
      <p class="help mb-2">{t("overwrite.folderMerge")}</p>
    {/if}
    {#if ow.remaining > 0}
      <label class="check">
        <input type="checkbox" bind:checked={ow.all} />
        {t("overwrite.applyRemaining", { count: ow.remaining })}
      </label>
      <p class="help mt-1">{t("overwrite.closeSkipsAll")}</p>
    {/if}
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => answer("skip")}>{t("fm.skip")}</button>
    <button type="button" class="btn" onclick={() => answer("rename")}>{t("overwrite.rename")}</button>
    <!-- FTP cannot check that a smaller target is the source's beginning: it continues only parts it kept itself (pause/retry) -->
    <button
      type="button"
      class="btn"
      disabled={!caps.canResume || !ow || ow.noResume || !canResume(ow.src, ow.dst)}
      title={t("overwrite.resumeHelp")}
      onclick={() => answer("resume")}>{t("overwrite.resume")}</button
    >
    <button type="button" class="btn" disabled={owNoMerge} onclick={() => answer("newer")}>{t("overwrite.newer")}</button>
    <button type="button" class="btn" disabled={owNoMerge} onclick={() => answer("size")}>{t("overwrite.size")}</button>
    <button type="button" class="btn" disabled={owNoMerge} onclick={() => answer("sizeOrNewer")}>{t("overwrite.sizeOrNewer")}</button>
    <button type="button" class="btn btn-danger" disabled={owNoMerge} onclick={() => answer("overwrite")}>{t("fm.overwrite")}</button>
  {/snippet}
</Modal>

<Modal bind:open={bookmarksOpen} title={t("fm.bookmarks")}>
  {#if bookmarks.length}
    <ul class="max-h-80 space-y-1 overflow-y-auto">
      {#each bookmarks as item, index (index)}
        {@const label = bookmarkLabel(item)}
        <li class="flex items-center gap-1 rounded-lg border border-line px-1 py-0.5">
          <button
            type="button"
            class="flex min-w-0 flex-1 flex-col items-start rounded px-2 py-1 text-start hover:bg-wash"
            title={t("fm.bookmarkOpenTitle")}
            onclick={() => openBookmark(item)}
          >
            <span class="w-full truncate text-sm text-fg-strong" dir="auto">{label}</span>
            {#if item.name}
              <span class="w-full truncate font-mono text-[11px] text-muted" dir="ltr"
                >{layout === "dual" && item.local ? `${item.local} ↔ ${item.remote}` : item.remote}</span
              >
            {/if}
          </button>
          <button type="button" class="btn-icon size-7" aria-label={t("fm.bookmarkUp", { name: label })} title={t("fm.bookmarkUp", { name: label })}
            disabled={index === 0} onclick={() => moveBookmark(index, -1)}><Icon name="arrow-up" size={14} /></button>
          <button type="button" class="btn-icon size-7" aria-label={t("fm.bookmarkDown", { name: label })} title={t("fm.bookmarkDown", { name: label })}
            disabled={index === bookmarks.length - 1} onclick={() => moveBookmark(index, 1)}><Icon name="arrow-down" size={14} /></button>
          <button type="button" class="btn-icon size-7 text-danger" aria-label={t("fm.bookmarkRemoveNamed", { name: label })}
            title={t("fm.bookmarkRemoveNamed", { name: label })} onclick={() => removeBookmark(index)}><Icon name="trash" size={14} /></button>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="empty">{t("fm.bookmarksEmpty")}</p>
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (bookmarksOpen = false)}>{t("common.close")}</button>
    <button type="button" class="btn btn-primary" disabled={!canBookmark} onclick={() => { bookmarksOpen = false; openAddBookmark(); }}>
      {t("fm.bookmarkAdd")}
    </button>
  {/snippet}
</Modal>

<Modal bind:open={addBookmarkOpen} title={t("fm.bookmarkAdd")}>
  <form id="fm-bookmark-form" onsubmit={submitBookmark}>
    <label class="label" for="fm-bookmark-name">{t("fm.bookmarkName")}</label>
    <!-- svelte-ignore a11y_autofocus -->
    <input id="fm-bookmark-name" class="field" bind:value={bookmarkName} placeholder={layout === "dual" ? `${localPath} ↔ ${remotePath}` : remotePath}
      autocomplete="off" spellcheck="false" autofocus />
    <p class="help">{t("fm.bookmarkNameHelp")}</p>
  </form>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (addBookmarkOpen = false)}>{t("common.cancel")}</button>
    <button type="submit" form="fm-bookmark-form" class="btn btn-primary">{t("fm.bookmarkSave")}</button>
  {/snippet}
</Modal>

<Modal bind:open={mirrorOpen} title={t("fm.mirror")} width="max-w-3xl" onBeforeClose={() => !mirrorBusy || !mirrorRows.length}>
  <div class="flex flex-wrap gap-2">
    {#each [true,false] as upload}
      <button type="button" class="btn btn-sm" disabled={mirrorBusy} aria-pressed={mirrorUpload === upload}
        onclick={() => previewMirror(upload)}>{t(upload ? "fm.copyDifferencesToRemote" : "fm.copyDifferencesToLocal")}</button>
    {/each}
    <button type="button" class="btn btn-sm" disabled={mirrorBusy} onclick={() => previewMirror(mirrorUpload)}>{t("fm.refresh")}</button>
  </div>
  <label class="label mt-3" for="fm-mirror-exclude">{t("fm.mirrorExclude")}</label>
  <input id="fm-mirror-exclude" class="field font-mono text-xs" dir="ltr" spellcheck="false" autocomplete="off"
    placeholder="*.log, node_modules" aria-describedby="fm-mirror-exclude-help" disabled={mirrorBusy} bind:value={mirrorExclude}
    onchange={() => { mirrorMasks.set(connId, mirrorExclude); void previewMirror(mirrorUpload); }} />
  <p id="fm-mirror-exclude-help" class="help">{t("fm.mirrorExcludeHelp")}</p>
  <p class="my-2 break-all font-mono text-xs" dir="ltr">{mirrorUpload ? localPath : remotePath} → {mirrorUpload ? remotePath : localPath}</p>
  {#if mirrorBusy}<p role="status">{t("common.loading")}</p>{/if}
  {#if mirrorError}<p role="alert" class="field-error">{mirrorError}</p>
  {:else if !mirrorBusy && !mirrorRows.length}<p>{t("fm.noDifferences")}</p>{/if}
  <ul class="max-h-72 overflow-y-auto text-xs">
    {#each mirrorRows as row}
      <li class="flex items-baseline gap-3 border-b border-line py-1">
        <span class="shrink-0 font-medium" class:text-warning={row.action === "delete" && mirrorDelete || copies(row) && !!row.dst}>
          {t(row.action === "mkdir" ? "fm.newFolder" : copies(row) ? row.dst ? "fm.overwrite" : mirrorUpload ? "fm.upload" : "fm.download" :
            row.action === "delete" && mirrorDelete ? "fm.deletePermanent" : "fm.skip")}
        </span>
        <bdi class="break-all font-mono">{row.to}</bdi>
        {#if row.newer || row.badName}
          <span class="ms-auto shrink-0 text-muted">{t(row.newer ? "fm.mirrorTargetNewer" : "fm.mirrorBadName")}</span>
        {/if}
      </li>
    {/each}
  </ul>
  {#if newerRows.length}
    <label class="check mt-3"><input type="checkbox" disabled={mirrorBusy} bind:checked={mirrorNewer} />
      {t("fm.mirrorOverwriteNewer", { count: newerRows.length })}</label>
  {/if}
  {#if mirrorUpload && compareBy === "time" && (protocol === "s3" || protocol === "ftp")}
    <p class="help mt-2">{t("fm.mirrorDatesNotKept")}</p>
  {/if}
  {#if extraRows.length && protocol === "sftp"}
    <label class="check mt-3"><input type="checkbox" disabled={!canDelete || mirrorBusy} bind:checked={mirrorDelete} />
      {t("fm.mirrorDelete")} ({extraRows.length})</label>
    {#if !canDelete}<p class="help">{t(mirrorRows.some((r) => r.badName) ? "fm.mirrorBadNames" : "fm.mirrorRescan", { exclude: t("fm.mirrorExclude") })}</p>{/if}
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" disabled={mirrorBusy && !!mirrorRows.length} onclick={() => (mirrorOpen = false)}>{t("common.cancel")}</button>
    <button type="button" class="btn btn-primary" disabled={mirrorBusy || !!mirrorError || (!copyRows.length && !(canDelete && mirrorDelete))}
      onclick={applyMirror}>{mirrorDelete && canDelete ? t("fm.deletePermanent") : t(mirrorUpload ? "fm.upload" : "fm.download")} ({mirrorDelete && canDelete ? extraRows.length : copyRows.length})</button>
  {/snippet}
</Modal>

<ConfirmDialog bind:open={mirrorDeleteOpen} title={t("fm.deleteTitle")} action={t("fm.deletePermanent")} icon="trash"
  onconfirm={() => answerMirrorDelete(true)} onclose={() => answerMirrorDelete(false)}>
  <p class="mb-3 text-fg-2">{t("fm.mirrorDeleteCount", { count: extraRows.length })} {t("fm.cannotUndo")}</p>
  <ul class="max-h-48 space-y-0.5 overflow-auto rounded-lg border border-line bg-wash p-2 font-mono text-xs text-fg-2">
    {#each extraRows.slice(0, 50) as row (row.to)}
      <li class="flex items-center gap-1.5">
        <Icon name={row.dst?.kind === "dir" ? "folder" : "file"} size={12} class="shrink-0 text-muted" />
        <span class="min-w-0 flex-1 truncate" dir="ltr" title={row.to}>{row.to}</span>
      </li>
    {/each}
    {#if extraRows.length > 50}
      <li class="text-muted">{t("fm.andMore", { count: extraRows.length - 50 })}</li>
    {/if}
  </ul>
</ConfirmDialog>
