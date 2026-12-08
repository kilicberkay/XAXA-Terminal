<script lang="ts" module>
  import type { FileEntry } from "../lib/api";
  import type { OverwritePolicy } from "../lib/settings.svelte";

  export type CompareMark = "only" | "different" | "newer" | "older";
  export type CompareMode = "size" | "time";

  function differences(entries: FileEntry[], others: FileEntry[], mode: CompareMode) {
    const byName = new Map(others.map((entry) => [entry.name, entry]));
    const result = new Map<string, CompareMark>();
    for (const entry of entries) {
      const other = byName.get(entry.name);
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

  /** Transfer source; conflict rules use size/date/type when known */
  export type Source = { path: string; name: string } & Partial<Pick<FileEntry, "kind" | "size" | "mtime">>;
  export type Decision = { action: "skip" } | { action: "write"; name: string; resume: boolean };

  /** "Resume" only makes sense when the target is a file smaller than the source */
  export const canResume = (src: Source, dst: FileEntry): boolean =>
    dst.kind === "file" && src.kind !== "dir" && src.size != null && dst.size < src.size;

  /** "name (1).ext", "name (2).ext"…; appended at the end for folders and names without an extension; a dotfile's leading dot is not an extension */
  export function uniqueName(name: string, taken: Pick<Set<string>, "has">, isDir: boolean): string {
    const dot = isDir ? -1 : name.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    for (let i = 1; ; i++) {
      const n = `${stem} (${i})${ext}`;
      if (!taken.has(n)) return n;
    }
  }

  /** Decision by rule when the target has an item with the same name (dst) ("ask" never arrives here: the user is asked first) */
  export function decide(policy: Exclude<OverwritePolicy, "ask">, src: Source, dst: FileEntry, taken: Pick<Set<string>, "has">): Decision {
    switch (policy) {
      case "overwrite":
        return { action: "write", name: src.name, resume: false };
      case "newer":
        return src.mtime != null && dst.mtime != null && src.mtime > dst.mtime
          ? { action: "write", name: src.name, resume: false }
          : { action: "skip" };
      case "resume":
        return canResume(src, dst) ? { action: "write", name: src.name, resume: true } : { action: "skip" };
      case "rename":
        return { action: "write", name: uniqueName(src.name, taken, src.kind === "dir"), resume: false };
      case "skip":
        return { action: "skip" };
    }
  }
</script>

<script lang="ts">
  import { isTauri } from "@tauri-apps/api/core";
  import { getCurrentWebview } from "@tauri-apps/api/webview";
  import { open as openDialog } from "@tauri-apps/plugin-dialog";
  import { onDestroy, onMount, untrack } from "svelte";
  import { api, onDragOutFetch, type FolderPolicy } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { fmtDate, locale, rich, t } from "../lib/i18n.svelte";
  import { settings } from "../lib/settings.svelte";

  import { errorText, toast } from "../lib/toast.svelte";
  import { enqueue, transfers, type Transfer, type TransferDirection } from "../lib/transfers.svelte";
  import ExternalEditList from "./fm/ExternalEditList.svelte";
  import FilePane from "./fm/FilePane.svelte";
  import TransferList from "./fm/TransferList.svelte";
  import { baseName, caseInsensitiveLocal, formatSize, isSafeName, isWinPath, joinPath, parentPath, relativeParts } from "./fm/util";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let {
    connId,
    protocol = "sftp",
    layout,
    followPath = null,
    bookmarkScope = "",
    onCd = null,
    initialPaths = null,
    onpath,
  }: {
    connId: string;
    protocol?: "sftp" | "ftp";
    layout: "dual" | "single";
    bookmarkScope?: string;
    /** Terminal's current directory: the remote panel follows it (manual navigation does not block the next change) */
    followPath?: string | null;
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

  let localPane: ReturnType<typeof FilePane> | undefined = $state();
  let remotePane: ReturnType<typeof FilePane> | undefined = $state();
  let localPath = $state("");
  let remotePath = $state("");
  let localSelectedCount = $state(0);
  let remoteSelectedCount = $state(0);
  let remoteBox: HTMLElement | undefined = $state();
  let root: HTMLElement | undefined = $state();

  // Ctrl+F (also Ctrl+Shift+F): opens the active tab's filter even if the list is not focused; ignored when the terminal or another field has focus
  function onFindKey(e: KeyboardEvent): void {
    if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey || e.code !== "KeyF") return;
    if (!root || root.closest("[inert]")) return;
    const active = document.activeElement;
    const inside = !!active && root.contains(active);
    if (!inside && active && active !== document.body) return;
    e.preventDefault();
    const pane = inside && localPane && !remoteBox?.contains(active) ? localPane : remotePane;
    pane?.focusFilter();
  }
  let osDragOver = $state(false);

  let localEntries = $state<FileEntry[]>([]);
  let remoteEntries = $state<FileEntry[]>([]);
  let comparing = $state(false);
  let compareBy = $state<CompareMode>("size");
  const localDiff = $derived(comparing ? differences(localEntries, remoteEntries, compareBy) : undefined);
  const remoteDiff = $derived(comparing ? differences(remoteEntries, localEntries, compareBy) : undefined);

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
  const editScope = $derived(`${protocol}|${bookmarkScope || app.connections[connId]?.label || connId}`);
  const bookmarkKey = $derived(`xaxa.fm.bookmarks.${bookmarkScope || connId}`);
  let bookmarks = $derived.by((): Paths[] => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(bookmarkKey) ?? "[]");
      return Array.isArray(saved) ? saved.filter((item) =>
        item && typeof item.local === "string" && typeof item.remote === "string") : [];
    } catch {
      return [];
    }
  });
  let bookmarkIndex = $state(-1);
  $effect(() => {
    void bookmarkKey;
    bookmarkIndex = -1;
  });
  const currentBookmarked = $derived(
    layout === "dual"
      ? bookmarks.some((item) => item.local === localPath && item.remote === remotePath)
      : bookmarks.some((item) => item.remote === remotePath),
  );

  function saveBookmarks(next: Paths[]) {
    try {
      localStorage.setItem(bookmarkKey, JSON.stringify(next));
      bookmarks = next;
      bookmarkIndex = -1;
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function openBookmark(index = bookmarkIndex) {
    const item = bookmarks[index];
    if (!item) return;
    syncRequest++;
    syncRoots = null;
    if (layout === "dual" && item.local) void localPane?.navigateTo(item.local);
    if (item.remote) void remotePane?.navigateTo(item.remote);
  }


  $effect(() => {
    const p = followPath;
    if (!remotePane || !p?.startsWith("/")) return;
    if (p !== untrack(() => remotePath)) {
      const pane = remotePane;
      void pane.navigateTo(p).then((ok) => {
        if (ok) void mirror("remote", p);
      });
    }
  });

  // --- Middle-click and drag-and-drop transfer confirmation ---
  type ConfirmTransfer = {
    direction: TransferDirection;
    entries: Source[];
    sourceDir: string | null;
    targetDir: string;
    dontAsk: boolean;
  };
  let confirm = $state<ConfirmTransfer | null>(null);
  let confirmOpen = $state(false);

  function requestTransfer(direction: TransferDirection) {
    const entries = (direction === "upload" ? localPane : remotePane)?.getSelected() ?? [];
    if (!entries.length) return;
    const sourceDir = direction === "upload" ? localPath : remotePath;
    const targetDir = direction === "upload" ? remotePath : localPath;
    if (!targetDir) return toast(t("fm.noTargetDir"), "error");
    if (!settings.confirmTransfer) {
      void transfer(direction, entries, targetDir);
      return;
    }
    confirm = { direction, entries, sourceDir, targetDir, dontAsk: false };
    confirmOpen = true;
  }

  async function requestOsUpload(paths: string[]) {
    if (!paths.length) return;
    if (!remotePath) return toast(t("fm.noTargetDir"), "error");
    const targetDir = remotePath;
    const raw = paths.map((path) => ({ path, name: baseName(path) }));
    if (!settings.confirmTransfer) {
      void transfer("upload", raw, targetDir);
      return;
    }
    const entries = await withLocalMeta(raw);
    if (destroyed) return;
    const parents = [...new Set(paths.map((p) => parentPath(p)).filter((d): d is string => d !== null))];
    confirm = {
      direction: "upload",
      entries,
      sourceDir: parents.length === 1 ? parents[0] : null,
      targetDir,
      dontAsk: false,
    };
    confirmOpen = true;
  }

  function closeConfirm() {
    confirm = null;
    confirmOpen = false;
  }

  function submitConfirm() {
    const cur = confirm;
    closeConfirm();
    if (!cur) return;
    if (cur.dontAsk) settings.confirmTransfer = false;
    void transfer(cur.direction, cur.entries, cur.targetDir);
  }

  // --- Overwrite prompt ---
  type Ask = {
    src: Source;
    dst: FileEntry;
    /** Conflicts still ahead in this transfer ("apply to all" covers them) */
    remaining: number;
    all: boolean;
    resolve: (r: { policy: Exclude<OverwritePolicy, "ask">; all: boolean }) => void;
  };
  let ow = $state<Ask | null>(null);
  let owOpen = $state(false);

  function askOverwrite(src: Source, dst: FileEntry, remaining: number) {
    return new Promise<{ policy: Exclude<OverwritePolicy, "ask">; all: boolean }>((resolve) => {
      ow = { src, dst, remaining, all: false, resolve };
      owOpen = true;
    });
  }

  /** Comparison hints for one side of a conflict; the newer badge follows the "If newer" rule (strictly later) */
  function hints(a: Source, b: Source): string[] {
    if ([a.kind, b.kind].some((k) => k === "dir" || k === "other")) return [];
    const out: string[] = [];
    if (a.mtime != null && b.mtime != null && a.mtime > b.mtime) out.push(t("overwrite.badgeNewer"));
    if (a.size != null && b.size != null && a.size !== b.size) out.push(t(a.size > b.size ? "overwrite.badgeLarger" : "overwrite.badgeSmaller"));
    return out;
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

  function transfer(direction: TransferDirection, sources: Source[], targetDir: string, held = false) {
    pending = pending.then(() => prepareTransfer(direction, sources, targetDir, held))
      .catch((e) => { if (!destroyed) toast(errorText(e), "error"); });
    return pending;
  }

  async function prepareTransfer(direction: TransferDirection, sources: Source[], targetDir: string, held: boolean) {
    if (destroyed || !sources.length) return;
    if (isFtp && direction === "remote") return;
    if (!targetDir) return toast(t("fm.noTargetDir"), "error");
    // Windows/macOS file names are case-insensitive: "Config.yml" collides with "config.yml" in a local target folder
    const fold = direction === "download" && caseInsensitiveLocal(targetDir) ? (name: string) => name.toLowerCase() : (name: string) => name;
    let existing: Map<string, FileEntry>;
    try {
      const list =
        direction === "upload"
          ? await (isFtp ? api.ftpList(connId, targetDir) : api.sftpList(connId, targetDir))
          : await api.fsList(targetDir);
      existing = new Map(list.map((e) => [fold(e.name), e]));
    } catch (e) {
      return toast(`${targetDir}: ${errorText(e)}`, "error");
    }
    if (direction === "upload") sources = await withLocalMeta(sources);
    // Renamed items count as taken too, so two "a (1).txt" in one transfer do not collide
    const taken = new Set(existing.keys());
    const isTaken = { has: (name: string) => taken.has(fold(name)) };
    const reserved = new Set(transfers.filter((job) =>
      job.direction === direction && (direction === "download" || job.connId === connId) &&
      (job.status === "queued" || job.status === "running" || job.status === "paused") &&
      joinPath(targetDir, baseName(job.to)) === job.to,
    ).map((job) => fold(baseName(job.to))));
    for (const name of reserved) taken.add(name);
    let all: Exclude<OverwritePolicy, "ask"> | null = settings.overwritePolicy === "ask" ? null : settings.overwritePolicy;
    const conflicts = (name: string) => reserved.has(fold(name)) || existing.has(fold(name));
    // Items the conflict rule skipped are reported on the batch's first job (a batch with no job reports nothing)
    let skipped = 0;
    let batchJob: Transfer | undefined;
    for (const [i, s] of sources.entries()) {
      if (destroyed) return;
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
        let policy = all;
        if (policy === null) {
          const remaining = sources.slice(i + 1).filter((x) => isSafeName(x.name) && conflicts(x.name)).length;
          const r = await askOverwrite(s, dst, remaining);
          policy = r.policy;
          if (r.all) all = r.policy;
        }
        if (s.kind === "dir" && dst.kind === "dir" && policy !== "rename") {
          inner = policy === "resume" ? "overwrite" : policy;
          d = { action: "write", name: s.name, resume: policy === "resume" };
        } else d = decide(policy, s, dst, isTaken);
      }
      if (destroyed) return;
      if (d.action === "skip") {
        skipped++;
        if (batchJob) batchJob.skippedByPolicy = skipped;
        continue;
      }
      taken.add(fold(d.name));
      reserved.add(fold(d.name));
      const destPath = joinPath(targetDir, d.name);
      const job = enqueue(
        {
          connId,
          direction,
          from: s.path,
          to: destPath,
          name: d.name,
          resume: d.resume,
          ...(isFtp ? { ftp: true, policy: inner ?? "overwrite" } : { policy: inner }),
          ...(skipped > 0 && !batchJob && { skippedByPolicy: skipped }),
        },
        () => {
          if (!destroyed) (direction === "upload" ? remotePane : localPane)?.refreshAfterTransfer();
        },
        held,
      );
      batchJob ??= job;
    }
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
          return { source, transfer: enqueue({ connId, direction: "download", from: path, to: joinPath(dir, name), name, ...(isFtp && { ftp: true }) }) };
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

  // Windows: like WinSCP/FileZilla the drag leaves the window at once; Explorer asks for the items after the drop
  // (drag-out-fetch) and waits while they download through the queue. Elsewhere the items download first.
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
      if (!(await api.dragOutStart(id, entries.map(({ name }) => name)))) dropped.delete(id);
    } catch (e) {
      dropped.delete(id);
      toast(errorText(e), "error");
    } finally {
      draggingOut = false;
    }
  }

  function answerFetch(id: string, ok: boolean) {
    api.dragOutDone(id, ok).catch((e) => toast(errorText(e), "error"));
  }

  async function fetchDropped(id: string) {
    const entries = dropped.get(id);
    if (!entries) return;
    dropped.delete(id);
    try {
      const dir = await api.sftpDragPrepare(id, entries.map(({ name }) => name));
      fetching.push({
        id,
        transfers: entries.map(({ path, name }) =>
          enqueue({ connId, direction: "download", from: path, to: joinPath(dir, name), name, ...(isFtp && { ftp: true }) })),
      });
    } catch (e) {
      toast(errorText(e), "error");
      answerFetch(id, false);
    }
  }

  // Explorer gets the items once every download has ended; a failed or cancelled one cancels the drop
  $effect(() => {
    const ended = fetching.filter((f) => f.transfers.every((t) => t.status === "done" || t.status === "error" || t.status === "cancelled"));
    if (!ended.length) return;
    fetching = fetching.filter((f) => !ended.includes(f));
    for (const f of ended) answerFetch(f.id, f.transfers.every((t) => t.status === "done"));
  });

  onMount(() => {
    if (!virtualDrag) return;
    let unlisten: (() => void) | undefined;
    let gone = false;
    onDragOutFetch((id) => void fetchDropped(id)).then(
      (fn) => (gone ? fn() : (unlisten = fn)),
      (e) => console.error("Failed to listen for drag-out-fetch:", e),
    );
    return () => {
      gone = true;
      unlisten?.();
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

  async function downloadIntoFolder(sources: Source[], held = false) {
    try {
      const dest = await openDialog({ directory: true, title: t("fm.pickDownloadDir") });
      if (dest) await transfer("download", sources, dest, held);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function pickUpload(directory: boolean) {
    try {
      const picked = directory
        ? await openDialog({ directory: true, title: t("fm.pickUploadDir") })
        : await openDialog({ multiple: true, title: t("fm.pickUploadFiles") });
      const paths = picked === null ? [] : Array.isArray(picked) ? picked : [picked];
      await upload(paths.map((p) => ({ path: p, name: baseName(p) })));
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function onDropFrom(from: "local" | "remote") {
    requestTransfer(from === "local" ? "upload" : "download");
  }

  function isOverRemoteBox(position?: { toLogical: (dpr: number) => { x: number; y: number } }): boolean {
    if (!remoteBox || !position) return false;
    // A drop behind an open modal (settings, overwrite question…) is not meant for the panel
    if (document.querySelector("dialog[open]")) return false;
    if (getComputedStyle(remoteBox).visibility === "hidden") return false;
    const r = remoteBox.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const { x, y } = position.toLogical(window.devicePixelRatio);
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }

  // Dropping files from the OS onto the remote panel (Tauri only)
  onMount(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let destroyed = false;
    getCurrentWebview()
      .onDragDropEvent(({ payload: p }) => {
        if (p.type === "enter" || p.type === "over") {
          osDragOver = isOverRemoteBox(p.position);
          return;
        }
        if (p.type === "leave") {
          osDragOver = false;
          return;
        }
        if (p.type === "drop") {
          osDragOver = false;
          if (!p.paths.length) return;
          if (isOverRemoteBox(p.position)) void requestOsUpload(p.paths);
        }
      })
      .then(
        (fn) => (destroyed ? fn() : (unlisten = fn)),
        (e) => console.error("Failed to listen for drag-and-drop:", e),
      );
    return () => {
      destroyed = true;
      osDragOver = false;
      unlisten?.();
    };
  });
</script>

<svelte:window onkeydown={onFindKey} />

<!-- Busy cursor while a held drag waits for the download: releasing now would not drop anything -->
<div class="flex h-full min-h-0 flex-col bg-page {desktopGesture ? '**:cursor-progress' : ''}" bind:this={root}>
  <div class="flex shrink-0 flex-wrap items-center gap-1 border-b border-line bg-surface p-1">
    {#if layout === "dual"}
      <button type="button" class="btn btn-xs" aria-pressed={comparing} onclick={() => (comparing = !comparing)}>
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
      {/if}
      <button type="button" class="btn btn-xs" aria-pressed={!!syncRoots} disabled={!localPath || !remotePath} onclick={toggleSync}>
        {t("fm.sync")}
      </button>
    {/if}
    <!-- Bookmark controls wrap as one group, never split across lines -->
    <div class="flex min-w-0 max-w-full flex-[1_1_20rem] items-center gap-1">
      <select
        class="field field-sm min-w-24 flex-1"
        aria-label={t("fm.bookmarks")}
        bind:value={bookmarkIndex}
        onchange={() => {
          if (bookmarkIndex >= 0) openBookmark(bookmarkIndex);
        }}
      >
        <option value={-1}>{t("fm.bookmarks")}</option>
        {#each bookmarks as item, index}
          <option value={index}>{layout === "dual" && item.local ? `${item.local} ↔ ${item.remote}` : item.remote}</option>
        {/each}
      </select>
      <button type="button" class="btn btn-xs shrink-0" disabled={bookmarkIndex < 0} onclick={() => openBookmark()}>{t("fm.bookmarkOpen")}</button>
      <button
        type="button"
        class="btn btn-xs shrink-0"
        disabled={layout === "dual" ? (!localPath || !remotePath || currentBookmarked) : (!remotePath || currentBookmarked)}
        onclick={() => saveBookmarks([...bookmarks, { local: layout === "dual" ? localPath : "", remote: remotePath }])}
      >{t("fm.bookmarkAdd")}</button>
      <button
        type="button"
        class="btn btn-xs shrink-0"
        disabled={bookmarkIndex < 0}
        onclick={() => saveBookmarks(bookmarks.filter((_, index) => index !== bookmarkIndex))}
      >{t("fm.bookmarkRemove")}</button>
    </div>
  </div>
  <!-- The remote pane keeps its place in both layouts, so switching layouts does not remount it (path, selection, editor) -->
  <div class="flex min-h-0 flex-1 gap-px bg-line">
    {#if layout === "dual"}
      <div class="min-w-0 flex-1">
        <FilePane bind:this={localPane} bind:path={localPath} initialPath={localPath || startPaths?.local} side="local" {connId} ontransfer={upload} ondropfrom={onDropFrom}
          onentries={(entries) => (localEntries = entries)} onnavigate={(path) => mirror("local", path)}
          onselect={(count) => (localSelectedCount = count)} compared={localDiff} />
      </div>
      <div class="flex w-11 shrink-0 flex-col items-center justify-center gap-2 bg-surface px-1.5">
        <button
          type="button"
          class="btn relative size-8 p-0"
          aria-label={t("fm.upload")}
          title={t("fm.uploadSelectionTitle")}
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
          title={t("fm.downloadSelectionTitle")}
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
    <div class="relative min-w-0 flex-1" bind:this={remoteBox}>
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
        ondesktopdrag={virtualDrag ? startVirtualDrag : prepareDesktop}
        ondropfrom={layout === "dual" ? onDropFrom : undefined}
        onentries={layout === "dual" ? (entries) => (remoteEntries = entries) : undefined}
        onnavigate={layout === "dual" ? (path) => mirror("remote", path) : undefined}
        onselect={layout === "dual" ? (count) => (remoteSelectedCount = count) : undefined}
        compared={layout === "dual" ? remoteDiff : undefined}
        oncd={onCd}
        {editScope}
      />
      {#if osDragOver}
        <div
          class="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 rounded border-2 border-dashed border-primary-500 bg-primary-500/10 backdrop-blur-[1px]"
          role="status"
        >
          <Icon name="upload" size={24} class="text-primary-500" />
          <span class="rounded bg-surface/90 px-2.5 py-1 text-xs font-medium text-fg-strong shadow-sm">
            {t("fm.dropToUpload")}
          </span>
        </div>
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
      <button type="button" class="btn-icon size-6 ms-auto" aria-label={t("dnd.desktopHide")} title={t("dnd.desktopHide")}
        disabled={preparingDesktop} onclick={() => (desktopBatch = null)}>
        <Icon name="x" size={14} />
      </button>
    </div>
  {/if}
  {#if !isFtp}<ExternalEditList {connId} />{/if}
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
    <label class="check mt-3">
      <input type="checkbox" bind:checked={confirm.dontAsk} />
      {t("fm.confirmDontAsk")}
    </label>
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={closeConfirm}>{t("fm.cancel")}</button>
    {#if confirm}
      <button type="button" class="btn btn-primary" onclick={submitConfirm}>
        <Icon name={confirm.direction === "upload" ? "upload" : "download"} size={14} />
        {t(confirm.direction === "upload" ? "fm.uploadCount" : "fm.downloadCount", { count: confirm.entries.length })}
      </button>
    {/if}
  {/snippet}
</Modal>

<Modal bind:open={owOpen} title={t("fm.overwriteTitle")} onclose={() => ow && answer("skip")}>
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
    <p class="mb-3 text-fg-2">
      {#each rich("fm.overwriteText", { name: ow.src.name }) as s}{#if s.tag === "b"}<strong
            class="font-mono font-medium break-all text-fg-strong"
            dir="auto">{s.text}</strong
          >{:else}{s.text}{/if}{/each}
    </p>
    <dl class="mb-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg bg-wash px-3 py-2 text-xs">
      <dt class="text-muted">{t("overwrite.source")}</dt>
      <dd class="tabular-nums" dir="auto">{@render info(ow.src)}{@render badges(ow.src, ow.dst)}</dd>
      <dt class="text-muted">{t("overwrite.target")}</dt>
      <dd class="tabular-nums" dir="auto">{@render info(ow.dst)}{@render badges(ow.dst, ow.src)}</dd>
    </dl>
    {#if ow.src.kind === "dir" && ow.dst.kind === "dir"}
      <p class="help mb-2">{t("overwrite.folderMerge")}</p>
    {/if}
    <label class="check">
      <input type="checkbox" bind:checked={ow.all} />
      {ow.remaining > 0 ? t("overwrite.applyRemaining", { count: ow.remaining }) : t("fm.overwriteApplyAll")}
    </label>
  {/if}
  {#snippet footer()}
    <!-- svelte-ignore a11y_autofocus -->
    <button type="button" class="btn" autofocus onclick={() => answer("skip")}>{t("fm.skip")}</button>
    <button type="button" class="btn" onclick={() => answer("rename")}>{t("overwrite.rename")}</button>
    <!-- FTP cannot check that a smaller target is the source's beginning: it continues only parts it kept itself (pause/retry) -->
    <button
      type="button"
      class="btn"
      disabled={isFtp || !ow || !canResume(ow.src, ow.dst)}
      title={t("overwrite.resumeHelp")}
      onclick={() => answer("resume")}>{t("overwrite.resume")}</button
    >
    <button type="button" class="btn" onclick={() => answer("newer")}>{t("overwrite.newer")}</button>
    <button type="button" class="btn btn-danger" onclick={() => answer("overwrite")}>{t("fm.overwrite")}</button>
  {/snippet}
</Modal>
