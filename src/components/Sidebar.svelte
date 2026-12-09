<script lang="ts">
  import { onDestroy } from "svelte";
  import {
    api,
    SERIAL_DATA_BITS,
    SERIAL_DEFAULTS,
    SERIAL_FLOW_CONTROLS,
    SERIAL_PARITIES,
    SERIAL_STOP_BITS,
    type Profile,
    type SerialSettings,
  } from "../lib/api";
  import { shortcut } from "../lib/settings.svelte";
  import {
    app,
    COLOR_CLASS,
    forgetRecent,
    loadProfiles,
    openLocal,
    openProfile,
    openSerial,
    profileTarget,
    quickConnect,
    readStore,
    runSnippet,
    toggleFavorite,
    writeStore,
  } from "../lib/app.svelte";
  import { fold } from "../lib/fold";
  import { isRtl, locale, rich, t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import ContextMenu, { type MenuItem } from "./ContextMenu.svelte";
  import GroupPicker from "./GroupPicker.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import SnippetsPanel from "./SnippetsPanel.svelte";
  import SshConfigImport from "./SshConfigImport.svelte";

  const COLLAPSED_KEY = "xaxa.sidebarCollapsed";
  const SHELLS_KEY = "xaxa.shellsOpen";
  const SNIPPETS_KEY = "xaxa.snippetsOpen";
  const WIDTH_KEY = "xaxa.sidebarWidth";
  const SORT_KEY = "xaxa.sidebarSort";
  const MIN_WIDTH = 200;
  const MAX_WIDTH = 420;
  const DEFAULT_WIDTH = 256;

  function loadCollapsed(): Record<string, boolean> {
    try {
      const v = JSON.parse(readStore(COLLAPSED_KEY) ?? "{}");
      if (!v || typeof v !== "object" || Array.isArray(v)) return {};
      const out: Record<string, boolean> = {};
      for (const [k, val] of Object.entries(v)) if (typeof val === "boolean") out[k] = val;
      return out;
    } catch {
      return {};
    }
  }

  function loadWidth(): number {
    const raw = readStore(WIDTH_KEY);
    const n = raw !== null ? Number(raw) : NaN;
    return Number.isFinite(n) ? Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(n))) : DEFAULT_WIDTH;
  }

  let search = $state("");
  let quick = $state("");
  let quickError = $state(false);
  let collapsed = $state<Record<string, boolean>>(loadCollapsed());
  let shellsOpen = $state(readStore(SHELLS_KEY) !== "0");
  let snippetsOpen = $state(readStore(SNIPPETS_KEY) !== "0");
  /** Multi-selection; the range anchor is the last clicked row button */
  let selectedIds = $state<string[]>([]);
  let anchor: HTMLElement | null = null;
  let width = $state(loadWidth());
  let resizing = $state(false);
  let importOpen = $state(false);
  let sortBy = $state<"name" | "recent">(readStore(SORT_KEY) === "recent" ? "recent" : "name");

  const searching = $derived(search.trim().length > 0);

  function setSort(next: "name" | "recent"): void {
    sortBy = next;
    writeStore(SORT_KEY, next);
  }

  function toggleGroup(group: string): void {
    collapsed[group] = !collapsed[group];
    writeStore(COLLAPSED_KEY, JSON.stringify(collapsed));
  }

  function toggleShells(): void {
    shellsOpen = !shellsOpen;
    writeStore(SHELLS_KEY, shellsOpen ? "1" : "0");
  }

  function toggleSnippets(): void {
    snippetsOpen = !snippetsOpen;
    writeStore(SNIPPETS_KEY, snippetsOpen ? "1" : "0");
  }

  function profileStatus(id: string): "connected" | "connecting" | null {
    const conns = Object.values(app.connections);
    if (conns.some((c) => c.profileId === id && c.status === "connected")) return "connected";
    if (
      conns.some((c) => c.profileId === id && c.status === "connecting") ||
      app.tabs.some((tab) => (tab.req?.profileId === id || tab.ftpReq?.profileId === id) && tab.connecting)
    ) {
      return "connecting";
    }
    return null;
  }

  const isSshProfile = (p: Profile): boolean => !p.protocol || p.protocol === "ssh";
  const isFtpProfile = (p: Profile): boolean =>
    p.protocol === "ftp" || p.protocol === "ftps" || p.protocol === "ftpes";

  function jumpTitle(jumpId: string): string {
    const target = app.profiles.find((x) => x.id === jumpId)?.name;
    if (target) {
      return t("sidebar.jumpVia", { name: target });
    }
    return t("sidebar.jumpBadge");
  }

  let cancelResize: (() => void) | null = null;
  onDestroy(() => cancelResize?.());

  function startResize(e: PointerEvent): void {
    e.preventDefault();
    cancelResize?.();
    resizing = true;
    const startX = e.clientX;
    const startW = width;
    const dir = isRtl() ? -1 : 1;
    const onMove = (ev: PointerEvent) => {
      width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(startW + (ev.clientX - startX) * dir)));
    };
    const cleanup = () => {
      resizing = false;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("blur", onUp);
      cancelResize = null;
    };
    const onUp = () => {
      cleanup();
      writeStore(WIDTH_KEY, String(width));
    };
    cancelResize = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    // Alt+Tab mid-drag: the pointerup goes to another window
    window.addEventListener("blur", onUp);
  }

  function resizeKey(e: KeyboardEvent): void {
    const step = 16;
    const dir = isRtl() ? -1 : 1;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width + step * dir));
      writeStore(WIDTH_KEY, String(width));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width - step * dir));
      writeStore(WIDTH_KEY, String(width));
    }
  }
  let menu = $state<{ x: number; y: number; items: MenuItem[]; trigger: HTMLElement | null } | null>(null);
  let deleting = $state<Profile[] | null>(null);
  let moving = $state<Profile[] | null>(null);
  let moveTarget = $state("");
  let renaming = $state<{ from: string; to: string } | null>(null);
  let removingGroup = $state<string | null>(null);

  // A lock empties app.profiles: menus, dialogs and selections holding profile data close with it
  $effect(() => {
    if (app.vault !== "locked" && app.vault !== "setup") return;
    menu = null;
    deleting = null;
    moving = null;
    renaming = null;
    removingGroup = null;
    selectedIds = [];
    importOpen = false;
  });

  const UNGROUPED = "";
  /** Favorites are also listed as a separate group at the top (the profile stays in its own group too) */
  const FAVORITES = "\u0000favorites";

  /** "/" separates nested groups ("Staging/DB"); the data model stays plain text */
  const groupPath = (p: Profile): string =>
    (p.group ?? "")
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean)
      .join("/");
  /** The group itself and all its subgroups */
  const underGroup = (path: string, g: string): boolean => path === g || path.startsWith(`${g}/`);
  /** Paths of the parent groups ("a/b/c" → "a", "a/b") */
  const ancestors = (path: string): string[] =>
    path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));
  const cmpPath = (a: string, b: string): number => {
    const x = a.split("/");
    const y = b.split("/");
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const c = x[i].localeCompare(y[i], locale());
      if (c) return c;
    }
    return x.length - y.length;
  };

  const groups = $derived.by(() => {
    const q = fold(search.trim());
    const map = new Map<string, Profile[]>();
    const favs: Profile[] = [];
    for (const p of app.profiles) {
      const hay = fold(`${p.name} ${p.protocol ?? "ssh"} ${p.username}@${p.host} ${p.group ?? ""}`);
      if (q && !hay.includes(q)) continue;
      const g = groupPath(p) || UNGROUPED;
      map.set(g, [...(map.get(g) ?? []), p]);
      // Parent groups without direct profiles also show as headers
      for (const a of ancestors(g)) if (!map.has(a)) map.set(a, []);
      if (p.favorite) favs.push(p);
    }
    const byName = (a: Profile, b: Profile) => a.name.localeCompare(b.name, locale());
    const rank = (p: Profile) => {
      const i = app.recent.indexOf(p.id);
      return i < 0 ? Infinity : i;
    };
    // Recently used: recent ones first, the rest by name (Infinity - Infinity = NaN → by name)
    const order = sortBy === "recent" ? (a: Profile, b: Profile) => rank(a) - rank(b) || byName(a, b) : byName;
    for (const list of [...map.values(), favs]) list.sort(order);
    // Subgroups right below their parent; ungrouped profiles last
    const paths = [...map.keys()].sort((a, b) => (a === UNGROUPED ? 1 : b === UNGROUPED ? -1 : cmpPath(a, b)));
    const sections = paths.map((path) => ({
      path,
      depth: ancestors(path).length,
      list: map.get(path)!,
      total:
        path === UNGROUPED
          ? map.get(path)!.length
          : paths.filter((o) => underGroup(o, path)).reduce((n, o) => n + map.get(o)!.length, 0),
    }));
    return favs.length && !q ? [{ path: FAVORITES, depth: 0, list: favs, total: favs.length }, ...sections] : sections;
  });

  // Bulk actions apply only to visible (search-matching) selected rows, so a hidden profile is not deleted by mistake
  const visibleIds = $derived(new Set(groups.flatMap((s) => s.list.map((p) => p.id))));
  const selectedProfiles = $derived(app.profiles.filter((p) => selectedIds.includes(p.id) && visibleIds.has(p.id)));
  const inGroup = (g: string) => app.profiles.filter((p) => underGroup(groupPath(p), g));
  const rowsOf = (el: HTMLElement) => [...(el.closest("nav")?.querySelectorAll<HTMLElement>("[data-row]") ?? [])];

  function selectRow(e: MouseEvent | KeyboardEvent, row: HTMLElement): void {
    const id = row.dataset.id ?? "";
    if (e.shiftKey) {
      // The range follows visible order; duplicate rows in Favorites count once
      const rows = rowsOf(row);
      const b = rows.indexOf(row);
      const a = anchor && rows.includes(anchor) ? rows.indexOf(anchor) : b;
      selectedIds = [...new Set(rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => r.dataset.id ?? ""))];
      if (a === b) anchor = row;
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      selectedIds = selectedIds.includes(id) ? selectedIds.filter((x) => x !== id) : [...selectedIds, id];
    } else {
      selectedIds = [id];
    }
    anchor = row;
  }

  /** Changes the profiles' group (leaves vault passwords alone); saves one by one, then refreshes the list once */
  async function setGroup(list: Profile[], group: string | ((p: Profile) => string), done?: string): Promise<void> {
    const target = (p: Profile) => (typeof group === "string" ? group : group(p)).trim() || null;
    const todo = list.filter((p) => (p.group?.trim() || null) !== target(p));
    if (!todo.length) return;
    try {
      for (const p of todo) {
        const { hasSecret: _, hasTotp: __, ...rest } = p;
        await api.profileSave({ ...rest, group: target(p) });
      }
      toast(done ?? t("sidebar.moved", { count: todo.length }), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
    await loadProfiles();
  }

  function submitMove(e: SubmitEvent): void {
    e.preventDefault();
    if (!moving) return;
    const list = moving;
    moving = null;
    void setGroup(list, moveTarget);
  }

  function submitRename(e: SubmitEvent): void {
    e.preventDefault();
    if (!renaming?.to.trim()) return;
    const { from, to } = renaming;
    renaming = null;
    // Subgroups move to the new prefix too ("Staging/DB" → "Test/DB")
    void setGroup(inGroup(from), (p) => to.trim() + groupPath(p).slice(from.length), t("sidebar.groupRenamed", { name: to.trim() }));
  }

  function removeGroup(): void {
    if (removingGroup === null) return;
    const g = removingGroup;
    removingGroup = null;
    void setGroup(inGroup(g), "", t("sidebar.groupRemoved", { name: g }));
  }

  // ---- Drag and drop: dropping a row (or the selection) on a group header changes its group ----
  // No HTML5 DnD: Tauri's file drop support disables it on Windows (WebView2) (see FilePane)
  const DRAG_THRESHOLD = 4;
  let press: { x: number; y: number; pointer: number; id: string } | null = null;
  let drag = $state<{ x: number; y: number; list: Profile[] } | null>(null);
  let dropGroup = $state<string | null>(null);
  let suppressClick = false;

  // jsdom has no elementFromPoint: fall back to the event target
  function groupAt(e: PointerEvent): string | null {
    const el = document.elementFromPoint
      ? document.elementFromPoint(e.clientX, e.clientY)
      : e.target instanceof Element ? e.target : null;
    return el?.closest<HTMLElement>("[data-drop-group]")?.dataset.dropGroup ?? null;
  }

  function endDrag(): void {
    press = null;
    drag = null;
    dropGroup = null;
  }

  function onWindowPointerMove(e: PointerEvent): void {
    if (!press || e.pointerId !== press.pointer) return;
    if (e.pointerType === "mouse" && !(e.buttons & 1)) return endDrag();
    if (!drag) {
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_THRESHOLD) return;
      const id = press.id;
      const list = selectedIds.includes(id) ? selectedProfiles : app.profiles.filter((p) => p.id === id);
      if (!list.length) return endDrag();
      drag = { x: e.clientX, y: e.clientY, list };
    }
    drag.x = e.clientX;
    drag.y = e.clientY;
    dropGroup = groupAt(e);
  }

  function onWindowPointerUp(e: PointerEvent): void {
    if (!press || e.pointerId !== press.pointer) return;
    const d = drag;
    const target = d ? groupAt(e) : null;
    endDrag();
    if (!d) return;
    // The click that follows the drop must not change the selection
    suppressClick = true;
    setTimeout(() => (suppressClick = false));
    if (target !== null) void setGroup(d.list, target);
  }

  function onWindowKeydown(e: KeyboardEvent): void {
    if (e.key !== "Escape" || !drag) return;
    e.preventDefault();
    e.stopPropagation();
    endDrag();
  }

  // ---- Serial port ----
  const BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
  let serialOpen = $state(false);
  let serialPorts = $state<string[]>([]);
  let serialPort = $state("");
  let serialBaud = $state(115200);
  const serialLine = $state<SerialSettings>({ ...SERIAL_DEFAULTS });
  let serialLoading = $state(false);

  async function loadSerialPorts(): Promise<void> {
    serialLoading = true;
    try {
      serialPorts = await api.serialPorts();
      if (!serialPorts.includes(serialPort)) serialPort = serialPorts[0] ?? "";
    } catch (e) {
      serialPorts = [];
      toast(errorText(e), "error");
    } finally {
      serialLoading = false;
    }
  }

  function showSerial(): void {
    serialOpen = true;
    void loadSerialPorts();
  }

  function connectSerial(e: SubmitEvent): void {
    e.preventDefault();
    if (!serialPort.trim()) return;
    openSerial(serialPort.trim(), serialBaud, { ...serialLine });
    serialOpen = false;
  }

  function submitQuick(e: SubmitEvent): void {
    e.preventDefault();
    if (!quick.trim()) return;
    quickError = !quickConnect(quick);
    if (!quickError) quick = "";
  }

  function openMenu(p: Profile, x: number, y: number, trigger: HTMLElement | null = null): void {
    const list = selectedProfiles.length > 1 && selectedIds.includes(p.id) ? selectedProfiles : [p];
    const groupItems: MenuItem[] = [
      { icon: "arrow-right", label: t("sidebar.moveToGroup"), run: () => { moveTarget = ""; moving = list; } },
      ...(list.some((q) => q.group?.trim())
        ? [{ icon: "x", label: t("sidebar.removeFromGroup"), run: () => void setGroup(list, "") } satisfies MenuItem]
        : []),
    ];
    if (list.length > 1) {
      menu = {
        x,
        y,
        trigger,
        items: [
          ...groupItems,
          { icon: "trash", label: t("sidebar.deleteCount", { count: list.length }), danger: true, sep: true, run: () => (deleting = list) },
        ],
      };
      return;
    }
    const connectItems: MenuItem[] = isSshProfile(p)
      ? [
          { icon: "terminal", label: t("sidebar.sshTerminal"), run: () => openProfile(p, "ssh") },
          { icon: "sftp", label: "SFTP", run: () => openProfile(p, "sftp") },
        ]
      : isFtpProfile(p)
        ? [{ icon: "sftp", label: (p.protocol ?? "ftp").toUpperCase(), run: () => openProfile(p, "ssh") }]
        : [{ icon: "terminal", label: "Telnet", run: () => openProfile(p, "ssh") }];
    menu = {
      x,
      y,
      trigger,
      items: [
        ...connectItems,
        { icon: "pencil", label: t("sidebar.edit"), run: () => { app.editor = { profile: p }; } },
        { icon: "copy", label: t("sidebar.duplicate"), run: () => duplicate(p) },
        {
          icon: "star",
          label: t(p.favorite ? "sidebar.unfavorite" : "sidebar.favorite"),
          run: () => void toggleFavorite(p),
        },
        ...groupItems,
        { icon: "trash", label: t("common.delete"), danger: true, sep: true, run: () => (deleting = [p]) },
      ],
    };
  }

  function openGroupMenu(group: string, x: number, y: number, trigger: HTMLElement | null = null): void {
    menu = {
      x,
      y,
      trigger,
      items: [
        { icon: "pencil", label: t("sidebar.renameGroup"), run: () => (renaming = { from: group, to: group }) },
        { icon: "trash", label: t("sidebar.removeGroup"), danger: true, sep: true, run: () => (removingGroup = group) },
      ],
    };
  }

  function closeMenu(): void {
    menu?.trigger?.focus();
    menu = null;
  }

  /** The copy opens unsaved in the editor: the vault password/TOTP is not copied, so the user can enter it */
  function duplicate(p: Profile): void {
    const { id: _, hasSecret, hasTotp, hasProxySecret, ...rest } = p;
    app.editor = { profile: null, draft: { ...rest, name: t("sidebar.copyName", { name: p.name }).slice(0, 100) } };
    if (hasSecret || hasTotp || hasProxySecret) toast(t("sidebar.duplicateNoSecret"), "info");
  }

  async function remove(): Promise<void> {
    if (!deleting) return;
    const list = deleting;
    deleting = null;
    // The backend deletes the password/TOTP with the profile; not deleted separately (so a rejected jump host keeps its password).
    // In bulk delete, a jump host is deleted after the profiles that use it.
    const order: Profile[] = [];
    let rest = list;
    while (rest.length) {
      const free = rest.filter((p) => !rest.some((o) => o.jumpProfileId === p.id));
      // The backend prevents cycles; if one happens anyway, the rest are tried in turn
      const next = free.length ? free : rest;
      order.push(...next);
      rest = rest.filter((p) => !next.includes(p));
    }
    try {
      for (const p of order) {
        await api.profileDelete(p.id);
        forgetRecent(p.id);
      }
      toast(
        list.length > 1 ? t("sidebar.deletedMany", { count: list.length }) : t("sidebar.deleted", { name: list[0].name }),
        "success",
      );
      await loadProfiles();
    } catch (e) {
      toast(errorText(e), "error");
      // If a bulk delete stopped halfway, drop the deleted ones from the list
      if (list.length > 1) await loadProfiles();
    }
  }

</script>

<aside
  class="relative flex shrink-0 flex-col border-e border-line bg-surface"
  style="width: {width}px"
  aria-label={t("sidebar.sessions")}
>
  <div class="flex h-10 shrink-0 items-center gap-0.5 border-b border-line pe-1.5 ps-3">
    <h2 class="eyebrow flex-1">{t("sidebar.sessions")}</h2>
    <!-- A single button that toggles between the two modes, to save space in the narrow sidebar -->
    <button
      type="button"
      class="btn-icon"
      aria-label="{t('sidebar.sort')}: {t(sortBy === 'recent' ? 'sidebar.sortRecent' : 'sidebar.sortName')}"
      title="{t('sidebar.sort')}: {t(sortBy === 'recent' ? 'sidebar.sortRecent' : 'sidebar.sortName')}"
      onclick={() => setSort(sortBy === "recent" ? "name" : "recent")}
    >
      <Icon name={sortBy === "recent" ? "clock" : "sort-az"} />
    </button>
    <button
      type="button"
      class="btn-icon"
      aria-label={t("sidebar.importSshConfig")}
      title={t("sidebar.importSshConfig")}
      onclick={() => (importOpen = true)}
    >
      <Icon name="import" />
    </button>
    <button
      type="button"
      class="btn-icon"
      aria-label={t("sidebar.newSession")}
      title={t("sidebar.newSession")}
      onclick={() => (app.editor = { profile: null })}
    >
      <Icon name="plus" />
    </button>
  </div>

  <div class="space-y-2 border-b border-line p-2">
    <div class="relative">
      <Icon name="search" size={14} class="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
      <input class="field ps-8" type="search" placeholder={t("sidebar.search")} aria-label={t("sidebar.searchSessions")} bind:value={search} />
    </div>
    <form onsubmit={submitQuick}>
      <div class="relative">
        <Icon name="zap" size={14} class="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
        <input
          class="field ps-8 font-mono text-xs"
          dir="ltr"
          placeholder={t("sidebar.quickPlaceholder")}
          aria-label={t("sidebar.quickLabel")}
          aria-invalid={quickError}
          aria-describedby={quickError ? "quick-error" : undefined}
          title={t("sidebar.quickHelp")}
          spellcheck="false"
          autocomplete="off"
          bind:value={quick}
          oninput={() => (quickError = false)}
        />
      </div>
      {#if quickError}
        <p id="quick-error" class="field-error">{t("sidebar.quickFormat")}</p>
      {/if}
    </form>
  </div>

  <div aria-live="polite">
    {#if selectedProfiles.length > 1}
      <div class="flex h-8 items-center gap-1 border-b border-line pe-1.5 ps-3 text-xs text-subtle">
        <span class="flex-1 truncate">{t("sidebar.selectedCount", { count: selectedProfiles.length })}</span>
        <button
          type="button"
          class="btn-icon size-6"
          aria-label={t("sidebar.clearSelection")}
          title={t("sidebar.clearSelection")}
          onclick={() => (selectedIds = [])}
        >
          <Icon name="x" size={14} />
        </button>
      </div>
    {/if}
  </div>

  <nav class="min-h-0 flex-1 overflow-y-auto p-1.5 text-sm {drag ? 'cursor-grabbing select-none' : ''}" aria-label={t("sidebar.sessionList")}>
    {#each groups as { path: group, depth, list, total } (group)}
      {@const showHeader = groups.length > 1 || group !== UNGROUPED}
      {@const isExpanded = searching || !collapsed[group]}
      {@const editable = group !== FAVORITES && group !== UNGROUPED}
      <!-- Subgroups of a collapsed parent group are hidden -->
      {#if searching || !ancestors(group).some((a) => collapsed[a])}
      {#if showHeader}
        <button
          type="button"
          class="flex h-7 w-full items-center gap-1 rounded-md px-1.5 text-xs font-medium focus-visible:-outline-offset-2 {dropGroup === group
            ? 'bg-accent-soft text-fg ring-1 ring-primary-500 ring-inset'
            : 'text-subtle hover:bg-wash hover:text-fg'}"
          style={depth ? `padding-inline-start: ${0.375 + depth * 0.75}rem` : undefined}
          title={depth ? group : undefined}
          aria-expanded={isExpanded}
          data-drop-group={group === FAVORITES ? undefined : group}
          onclick={() => toggleGroup(group)}
          oncontextmenu={(e) => {
            if (!editable) return;
            e.preventDefault();
            openGroupMenu(group, e.clientX, e.clientY);
          }}
          onkeydown={(e) => {
            if (editable && (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey))) {
              e.preventDefault();
              const r = e.currentTarget.getBoundingClientRect();
              openGroupMenu(group, isRtl() ? r.right - 24 : r.left + 24, r.bottom, e.currentTarget);
            }
          }}
        >
          <Icon name={isExpanded ? "chevron-down" : "chevron-right"} size={14} class="text-muted rtl:-scale-x-100" />
          {#if group === FAVORITES}<Icon name="star" size={12} class="text-warning" />{/if}
          <span class="truncate">{group === FAVORITES ? t("sidebar.favorites") : group.split("/").at(-1) || t("sidebar.ungrouped")}</span>
          <span class="ms-auto tabular-nums text-muted">{total}</span>
        </button>
      {/if}
      {#if (isExpanded || !showHeader) && list.length}
        <ul class="mb-1">
          {#each list as p (p.id)}
            {@const status = profileStatus(p.id)}
            {@const selected = selectedIds.includes(p.id)}
            {@const isSsh = isSshProfile(p)}
            {@const isFtp = isFtpProfile(p)}
            <li
              class="group relative flex items-center rounded-md {selected ? 'bg-accent-soft' : 'hover:bg-wash'}"
              data-selected={selected || undefined}
              data-color={p.color || undefined}
              oncontextmenu={(e) => {
                e.preventDefault();
                if (!selected) selectedIds = [p.id];
                openMenu(p, e.clientX, e.clientY);
              }}
            >
              <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 pe-2 focus-visible:-outline-offset-2 {showHeader ? 'ps-6' : 'ps-2'}"
                style={depth ? `padding-inline-start: ${1.5 + depth * 0.75}rem` : undefined}
                title={t("sidebar.rowHelp", { name: p.name })}
                data-row
                data-id={p.id}
                onclick={(e) => {
                  if (!suppressClick) selectRow(e, e.currentTarget);
                }}
                ondblclick={() => openProfile(p, "ssh")}
                onpointerdown={(e) => {
                  if (e.button === 0 && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
                    press = { x: e.clientX, y: e.clientY, pointer: e.pointerId, id: p.id };
                  }
                }}
                onkeydown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    openProfile(p, "ssh");
                  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    // Arrow keys move between rows (each row's buttons stay on Tab); Shift extends the selection
                    e.preventDefault();
                    const rows = rowsOf(e.currentTarget);
                    const next = rows[rows.indexOf(e.currentTarget) + (e.key === "ArrowDown" ? 1 : -1)];
                    if (!next) return;
                    if (e.shiftKey && (!anchor || !rows.includes(anchor))) anchor = e.currentTarget;
                    if (e.shiftKey) selectRow(e, next);
                    next.focus();
                  } else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyA") {
                    e.preventDefault();
                    selectedIds = [...new Set(rowsOf(e.currentTarget).map((r) => r.dataset.id ?? ""))];
                  } else if (e.key === "Escape" && selectedIds.length > 1) {
                    e.preventDefault();
                    selectedIds = [];
                  } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                    e.preventDefault();
                    const r = e.currentTarget.getBoundingClientRect();
                    openMenu(p, isRtl() ? r.right - 24 : r.left + 24, r.bottom, e.currentTarget);
                  }
                }}
              >
                {#if p.color}
                  <span class="absolute inset-y-1.5 start-1 w-1 rounded-full {COLOR_CLASS[p.color]}" aria-hidden="true"></span>
                  <span class="sr-only">{t(`profile.color_${p.color}`)}</span>
                {/if}
                <span class="relative shrink-0">
                  <Icon name="server" size={14} class="text-muted" />
                  {#if status}
                    <span
                      class="absolute -end-0.5 -bottom-0.5 size-2 rounded-full ring-1 ring-surface {status === 'connected'
                        ? 'bg-success-border'
                        : 'bg-warning-border animate-pulse'}"
                      data-status={status}
                      title={status === "connected"
                        ? t("sidebar.statusConnected")
                        : t("sidebar.statusConnecting")}
                    ></span>
                  {/if}
                </span>
                <span class="min-w-0 flex-1 text-start">
                  <span class="flex items-center gap-1.5">
                    <span class="block truncate leading-5 text-fg">{p.name}</span>
                    {#if p.protocol && p.protocol !== "ssh"}
                      <span
                        class="inline-flex shrink-0 items-center rounded bg-wash px-1 text-[10px] leading-4 font-medium uppercase text-muted"
                      >
                        {p.protocol}
                      </span>
                    {/if}
                    {#if p.jumpProfileId}
                      <span
                        class="inline-flex shrink-0 items-center rounded bg-wash px-1 text-[10px] leading-4 font-medium text-muted"
                        title={jumpTitle(p.jumpProfileId)}
                      >
                        {t("sidebar.jumpBadge")}
                      </span>
                    {/if}
                  </span>
                  <span class="block truncate font-mono text-[11px] leading-4 text-muted" dir="ltr">{profileTarget(p)}</span>
                </span>
              </button>
              <!-- Background matches the row color (surface + selection/hover tint); the left edge fades with a mask -->
              <div
                class="pointer-events-none absolute inset-y-0 inset-e-1 flex items-center ps-6 opacity-0 transition-opacity [mask-image:linear-gradient(to_left,#000_calc(100%-1.5rem),transparent)] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 rtl:[mask-image:linear-gradient(to_right,#000_calc(100%-1.5rem),transparent)] {selected
                  ? 'bg-[linear-gradient(var(--accent-soft),var(--accent-soft)),linear-gradient(var(--surface),var(--surface))]'
                  : 'bg-[linear-gradient(var(--wash),var(--wash)),linear-gradient(var(--surface),var(--surface))]'}"
              >
                <button
                  type="button"
                  class="btn-icon size-6"
                  aria-label={isFtp ? `${(p.protocol ?? "ftp").toUpperCase()}: ${p.name}` : isSsh ? t("sidebar.sshTerminalFor", { name: p.name }) : `Telnet: ${p.name}`}
                  title={isFtp ? (p.protocol ?? "ftp").toUpperCase() : isSsh ? t("sidebar.sshTerminal") : "Telnet"}
                  onclick={() => openProfile(p, "ssh")}
                >
                  <Icon name={isFtp ? "sftp" : "terminal"} size={14} />
                </button>
                {#if isSsh}
                  <button type="button" class="btn-icon size-6" aria-label="SFTP: {p.name}" title="SFTP" onclick={() => openProfile(p, "sftp")}>
                    <Icon name="sftp" size={14} />
                  </button>
                {/if}
                <button
                  type="button"
                  class="btn-icon size-6"
                  aria-label={t("sidebar.moreFor", { name: p.name })}
                  aria-haspopup="menu"
                  title={t("sidebar.more")}
                  onclick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    openMenu(p, isRtl() ? r.right : r.left, r.bottom + 4, e.currentTarget);
                  }}
                >
                  <Icon name="more" size={14} />
                </button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}
      {/if}
    {:else}
      <p class="empty">
        {t(search ? "sidebar.noMatch" : "sidebar.empty")}
      </p>
    {/each}
  </nav>

  <!-- Bottom sections scroll together so they never squeeze the session list out on short windows -->
  <div class="max-h-[40vh] shrink-0 overflow-y-auto">
  <div class="border-t border-line p-1.5 text-sm">
    <button
      type="button"
      class="flex h-7 w-full items-center gap-1 rounded-md px-1.5 hover:bg-wash focus-visible:-outline-offset-2"
      aria-expanded={snippetsOpen}
      onclick={toggleSnippets}
    >
      <Icon name={snippetsOpen ? "chevron-down" : "chevron-right"} size={14} class="text-muted rtl:-scale-x-100" />
      <span class="eyebrow">{t("sidebar.snippets")}</span>
    </button>
    {#if snippetsOpen}
      <div>
        <SnippetsPanel onRun={runSnippet} />
      </div>
    {/if}
  </div>

  <div class="border-t border-line p-1.5 text-sm">
    <div class="flex items-center">
      <button
        type="button"
        class="flex h-7 flex-1 items-center gap-1 rounded-md px-1.5 hover:bg-wash focus-visible:-outline-offset-2"
        aria-expanded={shellsOpen}
        onclick={toggleShells}
      >
        <Icon name={shellsOpen ? "chevron-down" : "chevron-right"} size={14} class="text-muted rtl:-scale-x-100" />
        <span class="eyebrow">{t("sidebar.localTerminal")}</span>
      </button>
      <button
        type="button"
        class="btn-icon size-6"
        aria-label={t("sidebar.serialPort")}
        title={t("sidebar.serialPort")}
        onclick={showSerial}
      >
        <Icon name="usb" size={14} />
      </button>
      <button
        type="button"
        class="btn-icon size-6"
        aria-label={t("sidebar.openDefaultShell")}
        title={t("sidebar.localTerminalShortcut", { keys: shortcut("newTab") })}
        onclick={() => openLocal(null)}
      >
        <Icon name="plus" size={14} />
      </button>
    </div>
    {#if shellsOpen}
      <ul>
        {#each app.shells as s (s.id)}
          <li>
            <button
              type="button"
              class="flex h-7 w-full items-center gap-2 rounded-md pe-2 ps-6 text-fg-2 hover:bg-wash focus-visible:-outline-offset-2"
              title={[s.path, ...s.args].join(" ")}
              onclick={() => openLocal(s)}
            >
              <Icon name="terminal" size={14} class="text-muted" />
              <span class="truncate">{s.name}</span>
            </button>
          </li>
        {:else}
          <li class="py-1 ps-6 text-xs text-muted">{t("sidebar.noShells")}</li>
        {/each}
      </ul>
    {/if}
  </div>
  </div>

  <!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_no_noninteractive_tabindex -->
  <div
    role="separator"
    aria-orientation="vertical"
    aria-label={t("sidebar.resize")}
    aria-valuenow={width}
    aria-valuemin={MIN_WIDTH}
    aria-valuemax={MAX_WIDTH}
    tabindex="0"
    class="absolute inset-y-0 -end-1 z-10 w-2 cursor-col-resize transition-colors hover:bg-primary-500/30 focus-visible:bg-primary-500/40 {resizing ? 'bg-primary-500/40' : ''}"
    onpointerdown={startResize}
    ondblclick={() => {
      width = DEFAULT_WIDTH;
      writeStore(WIDTH_KEY, String(width));
    }}
    onkeydown={resizeKey}
  ></div>
</aside>

{#if menu}
  <ContextMenu x={menu.x} y={menu.y} items={menu.items} onclose={closeMenu} />
{/if}

<svelte:window
  onpointermove={onWindowPointerMove}
  onpointerup={onWindowPointerUp}
  onpointercancel={endDrag}
  onkeydown={onWindowKeydown}
/>

{#if drag}
  <div
    class="pointer-events-none fixed z-50 rounded-md bg-primary-700 px-2 py-0.5 text-[11px] font-medium text-on-accent shadow-lg {isRtl()
      ? '-translate-x-full'
      : ''}"
    style="left: {drag.x + (isRtl() ? -12 : 12)}px; top: {drag.y + 12}px"
    aria-hidden="true"
  >
    {t("dnd.items", { count: drag.list.length })}
  </div>
{/if}

<SshConfigImport bind:open={importOpen} onImported={loadProfiles} />

<Modal bind:open={serialOpen} title={t("sidebar.serialTitle")}>
  <form id="serial-form" class="space-y-3" onsubmit={connectSerial}>
    <div>
      <label class="label" for="serial-port">{t("sidebar.serialDevice")}</label>
      <div class="flex gap-2">
        <input
          id="serial-port"
          class="field font-mono text-xs"
          dir="ltr"
          list="serial-ports"
          bind:value={serialPort}
          placeholder="/dev/ttyUSB0 · COM3"
          spellcheck="false"
          autocomplete="off"
        />
        <datalist id="serial-ports">
          {#each serialPorts as sp (sp)}<option value={sp}></option>{/each}
        </datalist>
        <button
          type="button"
          class="btn-icon shrink-0"
          aria-label={t("sidebar.serialRefresh")}
          title={t("sidebar.serialRefresh")}
          disabled={serialLoading}
          onclick={loadSerialPorts}
        >
          <Icon name="refresh" size={14} class={serialLoading ? "animate-spin" : ""} />
        </button>
      </div>
      <p class="help">{serialPorts.length ? t("sidebar.serialFound", { count: serialPorts.length }) : t("sidebar.serialNone")}</p>
    </div>
    <div>
      <label class="label" for="serial-baud">{t("sidebar.serialBaud")}</label>
      <select id="serial-baud" class="field" bind:value={serialBaud}>
        {#each BAUDS as b (b)}<option value={b}>{b}</option>{/each}
      </select>
    </div>
    <div class="grid grid-cols-2 gap-3">
      <div>
        <label class="label" for="serial-data-bits">{t("sidebar.serialDataBits")}</label>
        <select id="serial-data-bits" class="field" bind:value={serialLine.dataBits}>
          {#each SERIAL_DATA_BITS as b (b)}<option value={b}>{b}</option>{/each}
        </select>
      </div>
      <div>
        <label class="label" for="serial-parity">{t("sidebar.serialParity")}</label>
        <select id="serial-parity" class="field" bind:value={serialLine.parity}>
          {#each SERIAL_PARITIES as p (p)}<option value={p}>{t(`sidebar.serialParity_${p}`)}</option>{/each}
        </select>
      </div>
      <div>
        <label class="label" for="serial-stop-bits">{t("sidebar.serialStopBits")}</label>
        <select id="serial-stop-bits" class="field" bind:value={serialLine.stopBits}>
          {#each SERIAL_STOP_BITS as b (b)}<option value={b}>{b}</option>{/each}
        </select>
      </div>
      <div>
        <label class="label" for="serial-flow">{t("sidebar.serialFlow")}</label>
        <select id="serial-flow" class="field" bind:value={serialLine.flowControl}>
          {#each SERIAL_FLOW_CONTROLS as f (f)}<option value={f}>{t(`sidebar.serialFlow_${f}`)}</option>{/each}
        </select>
      </div>
    </div>
  </form>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (serialOpen = false)}>{t("common.cancel")}</button>
    <button type="submit" form="serial-form" class="btn btn-primary" disabled={!serialPort.trim()}>
      <Icon name="plug" size={14} />{t("sidebar.serialConnect")}
    </button>
  {/snippet}
</Modal>

<Modal
  open={!!deleting}
  title={t((deleting?.length ?? 0) > 1 ? "sidebar.deleteManyTitle" : "sidebar.deleteTitle")}
  onclose={() => (deleting = null)}
>
  <p class="text-fg-2">
    {#each (deleting?.length ?? 0) > 1
      ? rich("sidebar.deleteManyConfirm", { count: deleting?.length ?? 0 })
      : rich("sidebar.deleteConfirm", { name: deleting?.[0]?.name ?? "" }) as s, i (i)}{#if s.tag}<strong class="text-fg-strong">{s.text}</strong>{:else}{s.text}{/if}{/each}
  </p>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (deleting = null)}>{t("common.dismiss")}</button>
    <button type="button" class="btn btn-danger" onclick={remove}>
      <Icon name="trash" size={14} />
      {t("common.delete")}
    </button>
  {/snippet}
</Modal>

<Modal open={!!moving} title={t("sidebar.moveTitle")} onclose={() => (moving = null)}>
  <form id="move-form" onsubmit={submitMove}>
    <label class="label" for="move-group">{t("profile.group")}</label>
    <GroupPicker id="move-group" bind:value={moveTarget} placeholder={t("profile.noGroup")} />
    <p class="help">{t("sidebar.moveHelp", { count: moving?.length ?? 0 })}</p>
  </form>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (moving = null)}>{t("common.cancel")}</button>
    <button type="submit" form="move-form" class="btn btn-primary">{t("sidebar.move")}</button>
  {/snippet}
</Modal>

<Modal open={!!renaming} title={t("sidebar.renameGroup")} onclose={() => (renaming = null)}>
  {#if renaming}
    <form id="rename-group-form" onsubmit={submitRename}>
      <label class="label" for="rename-group">{t("sidebar.groupName")}</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="rename-group"
        class="field"
        bind:value={renaming.to}
        maxlength="100"
        autofocus
        spellcheck="false"
        autocomplete="off"
        aria-invalid={!renaming.to.trim()}
        aria-describedby={renaming.to.trim() ? undefined : "rename-group-err"}
      />
      {#if !renaming.to.trim()}<p id="rename-group-err" class="field-error">{t("sidebar.groupNameRequired")}</p>{/if}
    </form>
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (renaming = null)}>{t("common.cancel")}</button>
    <button type="submit" form="rename-group-form" class="btn btn-primary" disabled={!renaming?.to.trim()}>
      {t("common.save")}
    </button>
  {/snippet}
</Modal>

<Modal open={removingGroup !== null} title={t("sidebar.removeGroup")} onclose={() => (removingGroup = null)}>
  <p class="text-fg-2">
    {#each rich("sidebar.removeGroupConfirm", { name: removingGroup ?? "" }) as s, i (i)}{#if s.tag}<strong class="text-fg-strong">{s.text}</strong>{:else}{s.text}{/if}{/each}
  </p>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (removingGroup = null)}>{t("common.dismiss")}</button>
    <button type="button" class="btn btn-danger" onclick={removeGroup}>{t("sidebar.removeGroup")}</button>
  {/snippet}
</Modal>
