<script lang="ts">
  import { untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { api, type FileEntry } from "../../lib/api";
  import { openExternal } from "../../lib/externalEdits.svelte";
  import { errorText, toast } from "../../lib/toast.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";
  import ChmodDialog from "./ChmodDialog.svelte";
  import ContextMenu, { type MenuItem } from "./ContextMenu.svelte";
  import TextEditor from "./TextEditor.svelte";
  import { formatSize, joinPath, parentPath, rwx } from "./util";

  type Side = "local" | "remote";

  let {
    side,
    connId,
    compact = false,
    path = $bindable(""),
    ontransfer,
    onupload,
    ondropfrom,
    oncd,
  }: {
    side: Side;
    connId: string;
    /** dar yan panel: yalnızca ad + boyut */
    compact?: boolean;
    path?: string;
    /** Seçimi diğer tarafa gönder (uzak: İndir, yerel: Yükle) */
    ontransfer?: (entries: FileEntry[]) => void;
    /** Yerel dosya/klasör seçip bu (uzak) dizine yükle */
    onupload?: (directory: boolean) => void;
    /** Diğer panelden sürükle-bırak */
    ondropfrom?: (from: Side) => void;
    /** Uzak: terminalde bu dizine geç */
    oncd?: ((path: string) => void) | null;
  } = $props();

  const uid = $props.id();
  const remote = $derived(side === "remote");
  const DRAG_MIME = "application/x-xaxa-fm-";
  const HIDDEN_KEY = "xaxa.fm.showHidden";
  const dateFmt = new Intl.DateTimeFormat("tr-TR", { dateStyle: "short", timeStyle: "short" });

  let entries = $state<FileEntry[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let pathInput = $state("");
  let filter = $state("");
  let showHidden = $state(localStorage.getItem(HIDDEN_KEY) === "1");
  let sortKey = $state<"name" | "size" | "mtime" | "perms">("name");
  let sortAsc = $state(true);
  const selected = new SvelteSet<string>();
  let cursor = $state(-1);
  let anchor = -1;
  let dropActive = $state(false);
  let table: HTMLTableElement | undefined = $state();
  let menu = $state<{ x: number; y: number; items: MenuItem[] } | null>(null);
  let reqSeq = 0;

  const collator = new Intl.Collator("tr", { numeric: true, sensitivity: "base" });
  const view = $derived.by(() => {
    const q = filter.trim().toLowerCase();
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
  const selection = $derived(view.filter((e) => selected.has(e.path)));
  const up = $derived(parentPath(path));

  $effect(() => localStorage.setItem(HIDDEN_KEY, showHidden ? "1" : "0"));

  // connId değişince (yeniden bağlanma) baştan yükle
  $effect(() => {
    void connId;
    untrack(goHome);
  });

  const list = (p: string) => (remote ? api.sftpList(connId, p) : api.fsList(p));

  async function goHome() {
    const seq = reqSeq;
    loading = true;
    try {
      const home = remote ? await api.sftpHome(connId) : await api.fsHome();
      // Bu arada başka bir gezinme (ör. terminali izleme) başladıysa onu ezme
      if (seq !== reqSeq) return;
      await navigate(home, { initial: true });
    } catch (e) {
      if (seq !== reqSeq) return;
      error = errorText(e);
      loading = false;
      toast(`${remote ? "Uzak" : "Yerel"} ana dizin alınamadı: ${error}`, "error");
    }
  }

  /** false: listelenemedi (sembolik bağ ise dosya olarak ele alınır) */
  async function navigate(p: string, opts: { focus?: string; initial?: boolean; quiet?: boolean } = {}): Promise<boolean> {
    const seq = ++reqSeq;
    loading = true;
    try {
      const result = await list(p);
      if (seq !== reqSeq) return true;
      const changed = p !== path;
      entries = result;
      path = p;
      pathInput = p;
      error = null;
      if (changed) {
        filter = "";
        selected.clear();
        cursor = anchor = -1;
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
      // İlk yükleme / yenileme hatası panelde gösterilir; gezinme hatasında mevcut liste korunur
      if (opts.initial || p === path) error = msg;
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

  export function navigateTo(p: string) {
    void navigate(p);
  }

  export function getSelected(): FileEntry[] {
    return selection;
  }

  function goUp() {
    if (up === null) return;
    const child = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
    void navigate(up, { focus: child });
  }

  async function openEntry(e: FileEntry) {
    if (e.kind === "dir") return void navigate(e.path);
    if (e.kind === "symlink" && (await navigate(e.path, { quiet: true }))) return;
    if (remote) openEditor(e);
  }

  // --- Seçim ---
  function selectOnly(i: number) {
    selected.clear();
    if (view[i]) selected.add(view[i].path);
    cursor = anchor = i;
    scrollTo(i);
  }

  function selectRange(i: number) {
    // Süzgeç listeyi daraltmış olabilir: görünmeyen çapa yok sayılır
    if (anchor < 0 || anchor >= view.length) anchor = i;
    selected.clear();
    for (let k = Math.min(anchor, i); k <= Math.max(anchor, i); k++) selected.add(view[k].path);
    cursor = i;
    scrollTo(i);
  }

  function scrollTo(i: number) {
    requestAnimationFrame(() => document.getElementById(`${uid}-r${i}`)?.scrollIntoView({ block: "nearest" }));
  }

  function onRowClick(e: MouseEvent, i: number) {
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
        if (remote && selection.length) {
          e.preventDefault();
          askDelete(selection);
        }
        return;
      case "F2":
        if (remote && view[cursor]) {
          e.preventDefault();
          openPrompt("rename", view[cursor]);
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
    }
  }

  // --- Bağlam menüsü ---
  function openMenuAtCursor() {
    const row = document.getElementById(`${uid}-r${cursor}`);
    const r = (row ?? table)?.getBoundingClientRect();
    if (r) showMenu(r.left + 24, r.top + (row ? r.height : 8));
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
      if (one && one.kind !== "dir") {
        items.push({ label: "Düzenle", icon: "edit", run: () => openEditor(one) });
        items.push({ label: "Harici editörde aç", icon: "file", run: () => openExternal(connId, one.path) });
      }
      if (oncd && (one?.kind === "dir" || !sel.length))
        items.push({ label: "Terminalde buraya git", icon: "terminal", run: () => oncd(one?.path ?? path) });
      if (sel.length && ontransfer) items.push({ label: "İndir", icon: "download", run: () => ontransfer(sel) });
      if (onupload) items.push({ label: "Yükle…", icon: "upload", run: () => onupload(false) });
      if (one) items.push({ label: "Yeniden adlandır", icon: "pencil", run: () => openPrompt("rename", one) });
      if (sel.length) {
        items.push({ label: "İzinler…", icon: "lock", run: () => openChmod(sel) });
        items.push({ label: "Sil", icon: "trash", danger: true, run: () => askDelete(sel) });
      }
    } else if (sel.length && ontransfer) {
      items.push({ label: "Yükle", icon: "upload", run: () => ontransfer(sel) });
    }
    items.push({ label: "Yolu kopyala", icon: "copy", sep: items.length > 0, run: () => copyPath(one?.path ?? path) });
    if (remote) items.push({ label: "Yeni klasör", icon: "folder-plus", run: () => openPrompt("mkdir") });
    items.push({ label: "Yenile", icon: "refresh", run: refresh });
    menu = { x, y, items };
  }

  function closeMenu() {
    menu = null;
    table?.focus();
  }

  async function copyPath(p: string) {
    try {
      await navigator.clipboard.writeText(p);
      toast("Yol kopyalandı", "success");
    } catch (e) {
      toast(`Kopyalanamadı: ${errorText(e)}`, "error");
    }
  }

  // --- Uzak işlemler: klasör oluştur / yeniden adlandır ---
  let prompt = $state<{ mode: "mkdir" | "rename"; entry?: FileEntry; value: string; error: string | null }>({
    mode: "mkdir",
    value: "",
    error: null,
  });
  let promptOpen = $state(false);

  function openPrompt(mode: "mkdir" | "rename", entry?: FileEntry) {
    prompt = { mode, entry, value: entry?.name ?? "", error: null };
    promptOpen = true;
  }

  function validateName(name: string): string | null {
    if (!name) return "Ad boş olamaz.";
    if (name.includes("/")) return "Ad “/” içeremez.";
    if (name === "." || name === "..") return "Geçersiz ad.";
    if (name !== prompt.entry?.name && entries.some((e) => e.name === name)) return "Bu adda bir öğe zaten var.";
    return null;
  }

  async function submitPrompt(e: SubmitEvent) {
    e.preventDefault();
    const name = prompt.value.trim();
    prompt.error = validateName(name);
    if (prompt.error) return;
    try {
      if (prompt.mode === "mkdir") await api.sftpMkdir(connId, joinPath(path, name));
      else if (prompt.entry && name !== prompt.entry.name)
        await api.sftpRename(connId, prompt.entry.path, joinPath(path, name));
      promptOpen = false;
      await navigate(path, { focus: name });
    } catch (err) {
      prompt.error = errorText(err);
    }
  }

  function selectStem(el: HTMLInputElement) {
    requestAnimationFrame(() => {
      el.focus();
      const dot = el.value.lastIndexOf(".");
      el.setSelectionRange(0, dot > 0 ? dot : el.value.length);
    });
  }

  // --- Silme ---
  let deleteTargets = $state<FileEntry[]>([]);
  let deleteOpen = $state(false);
  let deleting = $state(false);
  const deleteHasDir = $derived(deleteTargets.some((e) => e.kind === "dir"));

  function askDelete(sel: FileEntry[]) {
    deleteTargets = [...sel];
    deleteOpen = true;
  }

  async function doDelete() {
    deleting = true;
    for (const en of deleteTargets) {
      try {
        // Sembolik bağ özyinelemeli silinmez: yalnızca bağ kaldırılır
        await api.sftpRemove(connId, en.path, en.kind === "dir");
      } catch (err) {
        toast(`${en.name}: ${errorText(err)}`, "error");
      }
    }
    deleting = false;
    deleteOpen = false;
    refresh();
  }

  // --- İzinler / düzenleyici ---
  let chmodTargets = $state<FileEntry[]>([]);
  let chmodOpen = $state(false);
  function openChmod(sel: FileEntry[]) {
    chmodTargets = [...sel];
    chmodOpen = true;
  }

  let editPath = $state("");
  let editOpen = $state(false);
  function openEditor(e: FileEntry) {
    editPath = e.path;
    editOpen = true;
  }

  // --- Sürükle-bırak (çift panel) ---
  const other: Side = $derived(remote ? "local" : "remote");

  function onDragStart(e: DragEvent, i: number) {
    if (!selected.has(view[i].path)) selectOnly(i);
    e.dataTransfer?.setData(DRAG_MIME + side, side);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = "copy";
  }

  function acceptsDrag(e: DragEvent) {
    return !!ondropfrom && !!e.dataTransfer?.types.includes(DRAG_MIME + other);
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
  }

  const ariaSort = (k: typeof sortKey) => (sortKey === k ? (sortAsc ? "ascending" : "descending") : "none");
</script>

{#snippet th(k: typeof sortKey, label: string, cls: string)}
  <th
    class="sticky top-0 z-[1] h-7 bg-surface px-2 font-medium shadow-[inset_0_-1px_0_var(--line)] {cls}"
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

<section
  class="flex h-full min-h-0 min-w-0 flex-col bg-surface {dropActive ? 'ring-2 ring-primary-500 ring-inset' : ''}"
  aria-label={remote ? "Uzak dosyalar" : "Yerel dosyalar"}
  ondragover={(e) => {
    if (!acceptsDrag(e)) return;
    e.preventDefault();
    dropActive = true;
  }}
  ondragleave={(e) => {
    if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) dropActive = false;
  }}
  ondrop={(e) => {
    dropActive = false;
    if (!acceptsDrag(e)) return;
    e.preventDefault();
    ondropfrom?.(other);
  }}
>
  <!-- Yol çubuğu -->
  <div class="flex h-9 shrink-0 items-center gap-2 border-b border-line px-2">
    {#if !compact}
      <span class="eyebrow shrink-0">{remote ? "Uzak" : "Yerel"}</span>
    {/if}
    <input
      class="field field-sm min-w-0 flex-1 font-mono"
      aria-label="{remote ? 'Uzak' : 'Yerel'} yol"
      placeholder={remote ? "/" : "Sürücüler"}
      spellcheck="false"
      bind:value={pathInput}
      onkeydown={(e) => {
        if (e.key === "Enter") void navigate(pathInput.trim());
        else if (e.key === "Escape") pathInput = path;
      }}
    />
  </div>

  <!-- Araç çubuğu + süzgeç (dar panelde süzgeç alt satıra iner) -->
  <div class="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-line px-1.5 py-1">
    <button type="button" class="btn-icon" aria-label="Yukarı" title="Yukarı (Backspace)" disabled={up === null} onclick={goUp}>
      <Icon name="arrow-up" />
    </button>
    <button type="button" class="btn-icon" aria-label="Ana dizin" title="Ana dizin" onclick={goHome}>
      <Icon name="home" />
    </button>
    <button type="button" class="btn-icon" aria-label="Yenile" title="Yenile (F5)" onclick={refresh}>
      <Icon name="refresh" class={loading ? "animate-spin" : ""} />
    </button>
    {#if remote}
      <span class="toolbar-sep mx-0.5" aria-hidden="true"></span>
      <button type="button" class="btn-icon" aria-label="Yeni klasör" title="Yeni klasör" onclick={() => openPrompt("mkdir")}>
        <Icon name="folder-plus" />
      </button>
      {#if onupload}
        <button type="button" class="btn-icon" aria-label="Dosya yükle" title="Dosya yükle" onclick={() => onupload(false)}>
          <Icon name="upload" />
        </button>
        <button type="button" class="btn-icon" aria-label="Klasör yükle" title="Klasör yükle" onclick={() => onupload(true)}>
          <Icon name="folder" />
        </button>
      {/if}
      {#if ontransfer}
        <button
          type="button"
          class="btn-icon"
          aria-label="Seçilenleri indir"
          title="Seçilenleri indir"
          disabled={!selection.length}
          onclick={() => ontransfer(selection)}
        >
          <Icon name="download" />
        </button>
      {/if}
    {/if}
    <div class="ml-auto flex min-w-36 flex-1 items-center gap-0.5 pl-1">
      <div class="relative min-w-0 flex-1">
        <Icon name="search" size={12} class="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted" />
        <input class="field field-sm pl-6" placeholder="Süz…" aria-label="Dosya adına göre süz" bind:value={filter} />
      </div>
      <button
        type="button"
        class="btn-icon"
        aria-label="Gizli dosyaları göster"
        aria-pressed={showHidden}
        title="Gizli dosyalar"
        onclick={() => (showHidden = !showHidden)}
      >
        <Icon name={showHidden ? "eye" : "eye-off"} />
      </button>
    </div>
  </div>

  <!-- Liste -->
  <div
    class="min-h-0 flex-1 overflow-auto"
    role="presentation"
    oncontextmenu={onBlankContext}
    onclick={(e) => {
      if (e.target === e.currentTarget) selected.clear();
    }}
  >
    {#if error && !entries.length}
      <div class="empty" role="alert">
        <Icon name="alert" class="text-danger" />
        <p class="break-all text-danger">{error}</p>
        <button type="button" class="btn btn-sm mt-1" onclick={() => (path ? refresh() : goHome())}>Tekrar dene</button>
      </div>
    {:else}
      <table
        bind:this={table}
        class="w-full table-fixed border-collapse text-xs outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40 focus-visible:ring-inset"
        role="grid"
        aria-multiselectable="true"
        aria-label="{remote ? 'Uzak' : 'Yerel'} dosya listesi"
        aria-busy={loading}
        aria-activedescendant={cursor >= 0 ? `${uid}-r${cursor}` : undefined}
        tabindex="0"
        onkeydown={onKeydown}
      >
        <thead class="text-left text-muted">
          <tr>
            {@render th("name", "Ad", "")}
            {@render th("size", "Boyut", "w-20 text-right")}
            {#if !compact}
              {@render th("mtime", "Değiştirilme", "w-32")}
              {@render th("perms", "İzinler", "w-24")}
            {/if}
          </tr>
        </thead>
        <tbody>
          {#if error}
            <tr><td colspan="4" class="bg-danger-soft px-2 py-1 text-danger">{error}</td></tr>
          {/if}
          {#each view as e, i (e.path)}
            {@const sel = selected.has(e.path)}
            <tr
              id="{uid}-r{i}"
              aria-selected={sel}
              draggable={!!ondropfrom}
              class="h-6 cursor-default {sel ? 'bg-accent-soft text-fg-strong' : 'text-fg-2 hover:bg-wash'} {i === cursor
                ? 'outline-1 -outline-offset-1 outline-primary-500/60'
                : ''}"
              onclick={(ev) => onRowClick(ev, i)}
              ondblclick={() => openEntry(e)}
              oncontextmenu={(ev) => onRowContext(ev, i)}
              ondragstart={(ev) => onDragStart(ev, i)}
            >
              <td class="truncate px-2" title={e.name}>
                <span class="inline-flex max-w-full items-center gap-1.5 align-middle">
                  <Icon
                    name={e.kind === "dir" ? "folder" : e.kind === "symlink" ? "link" : "file"}
                    size={14}
                    class={e.kind === "dir" ? "text-primary-500" : "text-muted"}
                  />
                  <span class="truncate">{e.name}</span>
                </span>
              </td>
              <td class="px-2 text-right whitespace-nowrap text-muted tabular-nums">
                {e.kind === "dir" ? "" : formatSize(e.size)}
              </td>
              {#if !compact}
                <td class="truncate px-2 text-muted tabular-nums">{e.mtime ? dateFmt.format(e.mtime * 1000) : ""}</td>
                <td class="px-2 font-mono text-[11px] text-muted">{e.perms !== null ? kindChar(e) + rwx(e.perms) : ""}</td>
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
      {#if !view.length && !loading && (entries.length || !error)}
        <p class="empty">{entries.length ? "Eşleşen öğe yok." : "Klasör boş."}</p>
      {:else if loading && !entries.length}
        <p class="empty"><Icon name="refresh" size={14} class="animate-spin" />Yükleniyor…</p>
      {/if}
    {/if}
  </div>

  <div class="flex h-6 shrink-0 items-center border-t border-line px-2 text-[11px] text-muted tabular-nums" aria-live="polite">
    {view.length} öğe{selection.length ? ` · ${selection.length} seçili` : ""}
  </div>
</section>

{#if menu}
  <ContextMenu x={menu.x} y={menu.y} items={menu.items} onclose={closeMenu} />
{/if}

{#if remote}
  <Modal bind:open={promptOpen} title={prompt.mode === "mkdir" ? "Yeni klasör" : "Yeniden adlandır"}>
    <form id="{uid}-prompt" onsubmit={submitPrompt}>
      <label class="label" for="{uid}-name">Ad</label>
      <input
        id="{uid}-name"
        class="field"
        spellcheck="false"
        bind:value={prompt.value}
        aria-invalid={!!prompt.error}
        aria-describedby="{uid}-name-err"
        {@attach selectStem}
      />
      <p id="{uid}-name-err" class="field-error min-h-4" role="alert">{prompt.error ?? ""}</p>
    </form>
    {#snippet footer()}
      <button type="button" class="btn" onclick={() => (promptOpen = false)}>Vazgeç</button>
      <button type="submit" form="{uid}-prompt" class="btn btn-primary">
        {prompt.mode === "mkdir" ? "Oluştur" : "Yeniden adlandır"}
      </button>
    {/snippet}
  </Modal>

  <Modal bind:open={deleteOpen} title="Silmeyi onayla">
    <p class="mb-3 text-fg-2">
      {#if deleteHasDir}
        <strong class="text-danger">Klasörler tüm içerikleriyle birlikte kalıcı olarak silinecek.</strong>
      {:else}
        Aşağıdaki öğeler kalıcı olarak silinecek.
      {/if}
      Bu işlem geri alınamaz.
    </p>
    <ul class="max-h-48 space-y-0.5 overflow-auto rounded-lg border border-line bg-wash p-2 font-mono text-xs text-fg-2">
      {#each deleteTargets.slice(0, 50) as en (en.path)}
        <li class="flex items-center gap-1.5 truncate">
          <Icon name={en.kind === "dir" ? "folder" : en.kind === "symlink" ? "link" : "file"} size={12} class="text-muted" />
          {en.name}{en.kind === "dir" ? "/ (özyinelemeli)" : ""}
        </li>
      {/each}
      {#if deleteTargets.length > 50}<li class="text-muted">… ve {deleteTargets.length - 50} öğe daha</li>{/if}
    </ul>
    {#snippet footer()}
      <button type="button" class="btn" onclick={() => (deleteOpen = false)} disabled={deleting}>Vazgeç</button>
      <button type="button" class="btn btn-danger" onclick={doDelete} disabled={deleting}>
        <Icon name="trash" size={14} />
        {deleteTargets.length} öğeyi sil
      </button>
    {/snippet}
  </Modal>

  <ChmodDialog bind:open={chmodOpen} {connId} entries={chmodTargets} ondone={refresh} />
  <TextEditor bind:open={editOpen} {connId} path={editPath} onsaved={refresh} />
{/if}
