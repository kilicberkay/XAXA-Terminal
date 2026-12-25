<script lang="ts">
  import { onMount, tick } from "svelte";
  import {
    app,
    capacity,
    requestCloseUnpinned,
    closedTabCount,
    inProjects,
    tabStrip,
    COLOR_CLASS,
    closeTab,
    confirmCloseTabs,
    duplicateTab,
    focusedPane,
    hasTerminal,
    moveBlocker,
    moveTab,
    openForwards,
    openLocal,
    reconnectState,
    requestReconnect,
    renameTab,
    reopenClosedTab,
    setMultiExec,
    setTabColor,
    tabColor,
    tabDropIndex,
    tabStatus,
    toggleTabPin,
    type Tab,
    type TabKind,
  } from "../lib/app.svelte";
  import { PROFILE_COLORS } from "../lib/api";
  import { tabAgentState } from "../lib/agentStatus";
  import { isRtl, t } from "../lib/i18n.svelte";
  import DragChip from "./DragChip.svelte";
  import { tabKindIcon } from "../lib/protocols";
  import { toggleWatch, watching, type WatchKind } from "../lib/notify";
  import { tabDisplayTitle, tabProjectColor } from "../lib/projects.svelte";
  import { actionKeys, type ActionId } from "../lib/leaderKeys";
  import { keyHint, shortcut } from "../lib/settings.svelte";
  import { moveTabToWindow } from "../lib/tabWindows.svelte";
  import { MAIN_WINDOW, tabWindow } from "../lib/windowRole";
  import { addViewItems, viewItem, type ActionItem } from "./actions";
  import ContextMenu, { closedByPress, type MenuItem } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import StatusDot from "./StatusDot.svelte";

  const DOT = { connecting: "bg-warning-border animate-pulse", connected: "bg-success-border", closed: "bg-muted" };
  /** Tabs that are connected while they exist: their green dot says nothing (and looked like an agent's "done") */
  const ALWAYS_UP = new Set<string>(["local", "serial", "telnet"]);

  const ordered = $derived(tabStrip().tabs);
  const projects = $derived(tabStrip().projects);
  const projectCount = $derived(projects.reduce((n, tab) => n + tab.panes.length, 0));
  /** Into the active tab: its terminal, file list or remote screen */
  let { onenter }: { onenter: () => void } = $props();
  function enter(tab: Tab): void {
    activate(tab);
    onenter();
  }
  function activate(tab: Tab): void {
    app.activeId = tab.id;
    if (inProjects(tab)) {
      app.sidebarView = "projects";
      app.sidebarOpen = true;
    }
  }
  const orderIndex = (index: number) => {
    const tab = ordered[index];
    return tab ? app.order.indexOf(inProjects(tab) ? projects[0].id : tab.id) : -1;
  };
  const DRAG_THRESHOLD = 4;
  /** A tab dropped this far below the tab bar (or outside the window) moves to a new window */
  const DETACH_DISTANCE = 120;
  const movable = (kind: TabKind): boolean => hasTerminal(kind) || kind === "rdp" || kind === "vnc";
  /** Another window can take it: a terminal or desktop tab, and not the only tab of a tab window */
  const detachable = (tab: Tab): boolean => movable(tab.kind) && (!tabWindow || app.order.length > 1);
  /** By id: tabs may open or close during the drag */
  let press: { x: number; y: number; tab: string; pointer: number } | null = null;
  let dragging = $state(false);
  let dropAt = $state(-1);
  /** Pointer position while a release would move the dragged tab to a new window (the hint follows it) */
  let detachAt = $state<{ x: number; y: number } | null>(null);
  let suppressClick = false;
  let strip: HTMLDivElement | undefined = $state();
  /** tab: the one the menu is for (none for the tab list) */
  let menu = $state.raw<{ x: number; y: number; items: MenuItem[]; opener: HTMLElement; tab?: Tab } | null>(null);
  $effect(() => {
    if (menu?.tab && !app.tabs.includes(menu.tab)) menu = null;
  });
  let tabListBtn = $state<HTMLButtonElement | undefined>(undefined);
  let editingId = $state<string | null>(null);
  let editTitle = $state("");
  let editInput = $state<HTMLInputElement>();

  async function startRename(tab: Tab): Promise<void> {
    fromApp = false;
    editingId = tab.id;
    editTitle = tab.renamed ? tab.title : tabDisplayTitle(tab);
    await tick();
    editInput?.focus();
    editInput?.select();
  }

  function focusTabButton(id: string): void {
    void tick().then(() => {
      strip?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(id)}"] button`)?.focus();
    });
  }

  /** The rename came from a key or the palette: the focus goes back into the tab, not to its button */
  let fromApp = false;
  function afterRename(id: string): void {
    if (fromApp && id === app.activeId) onenter?.();
    else focusTabButton(id);
  }

  /** byKey false: ended by a click elsewhere, which keeps its focus */
  function commitRename(byKey: boolean): void {
    if (!editingId) return;
    const id = editingId;
    const next = editTitle;
    editingId = null;
    renameTab(id, next);
    if (byKey) afterRename(id);
  }

  function cancelRename(): void {
    if (!editingId) return;
    const id = editingId;
    editingId = null;
    afterRename(id);
  }

  function tabIndexAt(e: PointerEvent): number {
    const el = document.elementFromPoint
      ? document.elementFromPoint(e.clientX, e.clientY)
      : e.target instanceof Element ? e.target : null;
    const tabEl = el?.closest<HTMLElement>("[data-tab-index]");
    if (!tabEl || !strip?.contains(tabEl)) return -1;
    const idx = Number(tabEl.dataset.tabIndex);
    return Number.isInteger(idx) ? idx : -1;
  }

  function onTabPointerDown(e: PointerEvent, tab: Tab): void {
    if (e.button !== 0) return;
    if ((e.target as Element | null)?.closest("[data-tab-close]")) return;
    press = { x: e.clientX, y: e.clientY, tab: tab.id, pointer: e.pointerId };
  }

  function endDrag(): void {
    press = null;
    dragging = false;
    dropAt = -1;
    detachAt = null;
  }

  const pressedIndex = (): number => ordered.findIndex((tab) => tab.id === press?.tab);

  function onWindowKeydown(e: KeyboardEvent): void {
    if (e.key !== "Escape" || !dragging) return;
    e.preventDefault();
    e.stopPropagation();
    endDrag();
  }

  /** Released here, off the tabs, the dragged tab would move to a new window */
  function detachesAt(e: PointerEvent, from: number): boolean {
    const dragged = ordered[from];
    const bottom = strip?.getBoundingClientRect().bottom ?? 0;
    const outside = e.clientY < 0 || e.clientX < 0 || e.clientX > innerWidth || e.clientY > Math.min(innerHeight, bottom + DETACH_DISTANCE);
    return outside && !!dragged && detachable(dragged) && !moveBlocker(dragged);
  }

  function onWindowPointerMove(e: PointerEvent): void {
    if (!press || e.pointerId !== press.pointer) return;
    if (e.pointerType === "mouse" && !(e.buttons & 1)) return endDrag();
    const from = pressedIndex();
    if (from < 0) return endDrag();
    if (!dragging) {
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_THRESHOLD) return;
      dragging = true;
    }
    const hit = tabIndexAt(e);
    const target = hit < 0 ? -1 : tabDropIndex(orderIndex(from), orderIndex(hit));
    dropAt = target < 0 ? -1 : ordered.findIndex((_, i) => orderIndex(i) === target);
    detachAt = dropAt < 0 && detachesAt(e, from) ? { x: e.clientX, y: e.clientY } : null;
  }

  function onWindowPointerUp(e: PointerEvent): void {
    if (!press || e.pointerId !== press.pointer) return;
    const from = pressedIndex();
    const wasDragging = dragging;
    const hit = wasDragging ? tabIndexAt(e) : -1;
    const target = hit >= 0 ? hit : dropAt;
    endDrag();
    if (!wasDragging) return;
    suppressClick = true;
    setTimeout(() => (suppressClick = false));
    if (from < 0) return;
    if (hit < 0 && detachesAt(e, from)) void moveTabToWindow(ordered[from]);
    else if (target >= 0 && target !== from) moveTab(orderIndex(from), orderIndex(target));
  }

  /** Arrow keys, Home and End move between tabs, the Projects tab included; Enter and Down go into the tab */
  function arrowKey(e: KeyboardEvent, i: number): void {
    // Ctrl+Alt+Home, for one, releases a remote screen
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    if ((e.key === "Enter" || e.key === "ArrowDown") && !e.repeat) {
      e.preventDefault();
      return enter(ordered[i]);
    }
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const delta = (e.key === "ArrowRight" ? 1 : -1) * (isRtl() ? -1 : 1);
    const index = e.key === "Home" ? 0 : e.key === "End" ? ordered.length - 1 : (i + delta + ordered.length) % ordered.length;
    const next = ordered[index];
    if (next) {
      activate(next);
      strip?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(next.id)}"] button`)?.focus();
    }
  }

  async function requestClose(tab: Tab): Promise<void> {
    if (await confirmCloseTabs([tab])) closeTab(tab.id);
  }
  // Bulk close leaves pinned tabs open. The tab of an open menu may have closed: it has no others and none after it
  const othersOf = (tab: Tab) => (app.tabs.includes(tab) ? ordered.filter((t) => t.id !== tab.id && !t.pinned && !inProjects(t)) : []);
  function afterOf(tab: Tab): Tab[] {
    if (!app.tabs.includes(tab)) return [];
    const ids = new Set(app.order.slice(app.order.indexOf(tab.id) + 1));
    return ordered.filter((t) => ids.has(t.id) && !t.pinned && !inProjects(t));
  }
  function openMenu(tab: Tab, x: number, y: number, opener: HTMLElement): void {
    // The keys act on the active tab
    const keys = (id: ActionId) => (tab.id === app.activeId ? actionKeys(id) : undefined);
    const items: MenuItem[] = [{ label: t("tabMenu.close"), icon: "x", keys: keys("closeTab"), run: () => void requestClose(tab) }];
    if (tab.kind === "local" && !tabWindow && !tab.pinned && tab.panes.some((pane) => pane.localCwd)) {
      items.push({
        label: t("sidebar.moveToProjectTab"), icon: "folder",
        run: () => {
          tab.projectSpace = true;
          activate(tab);
        },
      });
    }
    if (othersOf(tab).length) items.push({ label: t("tabMenu.closeOthers"), icon: "x", run: () => void requestCloseUnpinned(othersOf(tab)) });
    if (afterOf(tab).length) items.push({ label: t("tabMenu.closeAfter"), icon: "x", run: () => void requestCloseUnpinned(afterOf(tab)) });
    if (ordered.length > 1 && ordered.some((t) => !t.pinned && !inProjects(t)))
      items.push({ label: t("tabMenu.closeAll"), icon: "x", run: () => void requestCloseUnpinned(app.tabs) });
    items.push({ label: t("palette.reopenTab"), icon: "refresh", keys: actionKeys("reopenTab"), disabled: !closedTabCount(), run: reopenClosedTab });
    items.push({ label: t("tabMenu.rename"), icon: "pencil", sep: true, keys: keys("renameTab"), run: () => void startRename(tab) });
    items.push({ label: t(tab.pinned ? "tabMenu.unpin" : "tabMenu.pin"), icon: "pin", keys: keys("pinTab"), run: () => toggleTabPin(tab.id) });
    if (tab.kind !== "forwards" && tab.kind !== "serial")
      items.push({ label: t("tabMenu.duplicate"), icon: "copy", keys: keys("duplicateTab"), run: () => duplicateTab(tab) });
    if (detachable(tab)) items.push({ label: t("tabMenu.moveToWindow"), icon: "maximize", run: () => void moveTabToWindow(tab) });
    if (tabWindow && movable(tab.kind))
      items.push({ label: t("tabMenu.moveToMain"), icon: "monitor", run: () => void moveTabToWindow(tab, MAIN_WINDOW) });
    // A live session offers no plain Reconnect; SSH can still be forced onto a new connection
    const reconnect = reconnectState(tab);
    if (reconnect) {
      const terminalOnly = tab.kind === "local" || tab.kind === "telnet" || tab.kind === "serial";
      const label = terminalOnly ? "tabMenu.restart" : reconnect === "force" ? "tabMenu.reconnectForce" : "tabMenu.reconnect";
      items.push({ label: t(label), icon: "refresh", keys: keys("reconnect"), run: () => void requestReconnect(tab) });
    }
    if (hasTerminal(tab.kind)) {
      const watch = (kind: WatchKind, label: string, icon: MenuItem["icon"]): MenuItem => ({
        label: t(label),
        icon,
        toggle: true,
        checked: watching(tab.id, kind),
        run: () => toggleWatch(tab.id, kind),
      });
      items.push({
        label: t("tabMenu.notify"),
        icon: "activity",
        sep: true,
        children: [
          watch("activity", "tabMenu.notifyActivity", "activity"),
          watch("silence", "tabMenu.notifySilence", "clock"),
          watch("command", "tabMenu.notifyCommand", "list-checks"),
        ],
      });
    }
    if (tab.kind !== "forwards") {
      const current = tab.color ?? null;
      items.push({
        label: t("profile.color"),
        icon: "palette",
        sep: true,
        children: [
          { label: t("tabMenu.colorDefault"), icon: "x", checked: current === null, run: () => setTabColor(tab, null) },
          ...PROFILE_COLORS.map((c): MenuItem => ({
            label: t(`profile.color_${c}`),
            icon: "dot",
            swatch: COLOR_CLASS[c],
            checked: current === c,
            run: () => setTabColor(tab, c),
          })),
        ],
      });
    }
    menu = { x, y, items, opener, tab };
  }

  function menuAtElement(tab: Tab, el: HTMLElement, opener = el): void {
    const r = el.getBoundingClientRect();
    openMenu(tab, isRtl() ? r.right : r.left, r.bottom, opener);
  }

  // If the tabs do not fit, a list of all tabs opens at the end
  let overflow = $state(false);
  $effect(() => {
    const el = strip;
    void ordered.length;
    if (!el || typeof ResizeObserver === "undefined") return;
    const check = () => {
      overflow = el.scrollWidth > el.clientWidth + 1;
      // Keep the active tab visible when the window shrinks
      if (overflow) el.querySelector("[aria-current]")?.closest("[data-tab]")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  });

  /** opener: where the focus goes back; not the list's own button when the list was opened by its keys */
  function openTabList(el: HTMLElement, opener = el): void {
    if (closedByPress(el)) return;
    const r = el.getBoundingClientRect();
    menu = {
      x: isRtl() ? r.left : r.right,
      y: r.bottom,
      opener,
      items: ordered.map((tab) => ({
        label: inProjects(tab) ? t("sidebar.projects") : tabDisplayTitle(tab),
        icon: inProjects(tab) ? "folder" : tabKindIcon(tab.kind),
        checked: tab.id === app.activeId,
        run: () => enter(tab),
      })),
    };
  }

  /** The tab list and the active tab's menu, for the palette and the key menu */
  function tabItems(): ActionItem[] {
    const tab = ordered.find((x) => x.id === app.activeId);
    if (!tab || !strip) return [];
    const opener = () => (document.activeElement instanceof HTMLElement ? document.activeElement : strip!);
    const button = () => strip!.querySelector<HTMLElement>(`[data-tab="${CSS.escape(tab.id)}"] button`);
    return [
      viewItem(t("palette.groupTabs"), "chevron-down", t("tabs.allTabs"), () => openTabList(tabListBtn ?? strip!, opener()), "allTabs"),
      ...(inProjects(tab)
        ? []
        : [
            viewItem(t("palette.groupTabs"), "more", t("tabMenu.open"), () => {
              const el = button();
              if (el) menuAtElement(tab, el, opener());
            }, "tabMenu"),
          ]),
    ];
  }
  onMount(() => addViewItems(tabItems));

  // Rename from the command palette
  $effect(() => {
    const id = app.renameId;
    if (!id) return;
    app.renameId = null;
    const tab = app.tabs.find((x) => x.id === id);
    if (tab) {
      if (inProjects(tab)) tab.projectSpace = false;
      void startRename(tab);
      fromApp = true;
    }
  });

  // Scroll the active tab into view if it is in the overflow area (e.g. when switching with Ctrl+Tab)
  $effect(() => {
    const id = app.activeId;
    strip?.querySelector(`[data-tab="${CSS.escape(id ?? "")}"]`)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  });
</script>

<svelte:window
  onkeydowncapture={onWindowKeydown}
  onpointermove={onWindowPointerMove}
  onpointerup={onWindowPointerUp}
  onpointercancel={endDrag}
  onblur={endDrag}
/>

{#if detachAt}
  <!-- Past the threshold a release opens a new window: said before it happens, so it is not a surprise -->
  <DragChip x={detachAt.x} y={detachAt.y} text={t("tabs.releaseToDetach")} live data-detach-hint="" />
{/if}

<!-- data-tab-bar: a terminal dragged from the Projects view and dropped here moves to a new tab -->
<!-- A narrow content area (the sidebar takes most of a narrow window): Multi-exec shows only its icon, then Forwards goes -->
<header data-tab-bar class="@container flex h-10 shrink-0 items-stretch border-b border-line bg-page">
  <!-- Tab windows have no sidebar -->
  {#if !tabWindow}
    <div class="flex items-center px-1.5">
      <button
        type="button"
        class="btn-icon aria-pressed:bg-transparent aria-pressed:text-fg aria-pressed:hover:bg-wash"
        aria-label={t("tabs.toggleSidebar")}
        aria-pressed={app.sidebarOpen}
        title={keyHint(t("tabs.sidebarShortcut"), shortcut("toggleSidebar"))}
        onclick={() => (app.sidebarOpen = !app.sidebarOpen)}
      >
        <Icon name="panel-left" class="rtl:-scale-x-100" />
      </button>
    </div>
  {/if}

  <!-- On overflow, tabs shrink first, then scroll horizontally (the wheel scrolls horizontally too) -->
  <div
    bind:this={strip}
    class="flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    onwheel={(e) => {
      if (e.deltaY && !e.deltaX) e.currentTarget.scrollLeft += isRtl() ? -e.deltaY : e.deltaY;
    }}
  >
    {#each ordered as tab, i (tab.id)}
      {@const active = tab.id === app.activeId}
      {#if inProjects(tab)}
        <div role="group" aria-label={t("sidebar.projects")} data-tab={tab.id} data-tab-index={i}
          class="relative flex min-w-32 shrink-0 border-e border-line {active ? 'bg-surface text-fg-strong' : 'text-subtle hover:bg-wash'}">
          {#if active}<span class="absolute inset-x-0 top-0 h-0.5 bg-primary-500"></span>{/if}
          <button type="button" class="flex items-center gap-2 px-4 text-sm focus-visible:-outline-offset-2"
            aria-current={active ? "page" : undefined} onclick={() => activate(tab)} onkeydown={(e) => arrowKey(e, i)}>
            <Icon name="folder" size={15} class={active ? "text-link" : "text-muted"} />
            {t("sidebar.projects")}
            <span class="rounded bg-wash-2 px-1.5 text-xs tabular-nums text-subtle">{projectCount}</span>
            {#if projects.some((item) => item.panes.some((p) => p.agent?.state === "blocked"))}
              <StatusDot state="blocked" />
            {/if}
          </button>
        </div>
      {:else}
      {@const st = tabStatus(tab)}
      {@const agentState = tabAgentState(tab)}
      {@const agent = agentState && agentState !== "idle" ? tab.panes.find((p) => p.agent?.state === agentState)?.agent : null}
      {@const broadcasting =
        app.multiExec && tab.panes.slice(0, capacity(tab.layout)).some((p) => p.joined && (!tab.zoomed || p.id === tab.zoomed))}
      {@const color = tabColor(tab) ?? tabProjectColor(tab)}
      {@const title = tabDisplayTitle(tab)}
      {@const program = focusedPane(tab)?.termTitle}
      {@const progress = (focusedPane(tab)?.progress ?? tab.panes.find((p) => p.progress)?.progress) || null}
      <div
        data-tab={tab.id}
        data-tab-index={i}
        class="group relative flex w-52 max-w-64 min-w-32 shrink items-center border-e border-line text-sm transition-colors {active
          ? 'bg-surface text-fg-strong'
          : 'text-subtle hover:bg-wash hover:text-fg'} {i === 0 ? 'border-s' : ''}"
        role="group"
        aria-label={title}
        onpointerdown={(e) => editingId !== tab.id && onTabPointerDown(e, tab)}
      >
        {#if active}<span class="absolute inset-x-0 top-0 h-0.5 bg-primary-500"></span>{/if}
        {#if color}<span class="absolute inset-x-0 bottom-0 h-[3px] {COLOR_CLASS[color]}" data-tab-color={color} aria-hidden="true"></span>{/if}
        {#if dropAt === i}<span class="absolute inset-y-1 -start-px w-0.5 rounded-full bg-primary-500"></span>{/if}
        {#if editingId === tab.id}
          <div class="flex h-full min-w-0 flex-1 items-center gap-1.5 pe-1 ps-3">
            <Icon name={tabKindIcon(tab.kind)} size={14} class={active ? "text-link" : "text-muted"} />
            <input
              bind:this={editInput}
              bind:value={editTitle}
              type="text"
              class="field h-6 min-w-0 flex-1 px-1.5 text-xs"
              aria-label={t("tabMenu.rename")}
              onblur={() => commitRename(false)}
              onkeydown={(e) => {
                if (e.isComposing) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitRename(true);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  cancelRename();
                }
              }}
            />
          </div>
        {:else}
          <button
            type="button"
            class="flex h-full min-w-0 flex-1 items-center gap-2 pe-1 ps-3 focus-visible:-outline-offset-2"
            aria-current={active ? "page" : undefined}
            title={program && program !== title ? `${title} — ${program}` : title}
            onclick={() => {
              if (!suppressClick) {
                app.activeId = tab.id;
                app.focusSeq++;
              }
            }}
            ondblclick={() => void startRename(tab)}
            oncontextmenu={(e) => {
              e.preventDefault();
              openMenu(tab, e.clientX, e.clientY, e.currentTarget);
            }}
            onkeydown={(e) => {
              if (e.key === "F2") {
                e.preventDefault();
                void startRename(tab);
              } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                e.preventDefault();
                menuAtElement(tab, e.currentTarget);
              } else arrowKey(e, i);
            }}
            onmousedown={(e) => e.button === 1 && e.preventDefault()}
            onauxclick={(e) => e.button === 1 && void requestClose(tab)}
          >
            <Icon name={tab.pinned ? "pin" : tabKindIcon(tab.kind)} size={14} class={active ? "text-link" : "text-muted"} />
            <span class="truncate {active ? 'font-medium' : ''}" dir="auto">{title}</span>
            {#if tab.pinned}<span class="sr-only">({t("tabMenu.pinned")})</span>{/if}
            {#if color}<span class="sr-only">({t(`profile.color_${color}`)})</span>{/if}
            {#if broadcasting}
              <span class="shrink-0 text-warning" data-broadcast-badge title={t("tabs.broadcasting")}>
                <Icon name="broadcast" size={12} />
              </span>
              <span class="sr-only">({t("tabs.broadcasting")})</span>
            {/if}
            <!-- The most urgent agent's dot replaces the bell and connection dots; idle shows none -->
            {#if agent}
              <StatusDot state={agent.state} size={8} source={agent.source} kind={agent.kind} />
            {:else if tab.bell && !active}
              <!-- Steady: a pulse means only an agent waiting for input -->
              <span class="size-1.5 shrink-0 rounded-full bg-primary-500" data-bell-dot title={t("tabs.activity")}></span>
              <span class="sr-only">({t("tabs.activity")})</span>
            {/if}
            {#if st && !agent && !(st === "connected" && ALWAYS_UP.has(tab.kind))}
              <span class="size-1.5 shrink-0 rounded-full {DOT[st]}" title={t(`tabs.status.${st}`)}></span>
              <span class="sr-only">({t(`tabs.status.${st}`)})</span>
            {/if}
            {#if progress}
              <!-- OSC 9;4 from the program: a thin bar along the bottom of the tab -->
              <span
                class="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden"
                role="progressbar"
                aria-label={t("tabs.progress")}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress.state === 3 ? undefined : progress.value}
                data-progress={progress.state}
              >
                <span
                  class="block h-full {progress.state === 2 ? 'bg-danger-border' : progress.state === 4 ? 'bg-warning' : 'bg-primary-500'} {progress.state === 3 ? 'w-1/3 animate-pulse' : ''}"
                  style:width={progress.state === 3 ? undefined : `${progress.value}%`}
                ></span>
              </span>
            {/if}
          </button>
        {/if}
        <button
          type="button"
          data-tab-close
          class="btn-icon size-6 {active
            ? 'me-1'
            : 'absolute inset-e-1 top-1/2 -translate-y-1/2 bg-wash opacity-0 group-focus-within:opacity-100 group-hover:opacity-100'}"
          aria-label={t("tabs.closeTab", { title })}
          title={keyHint(t("tabs.closeShortcut"), shortcut("closeTab"))}
          onclick={() => void requestClose(tab)}
        >
          <Icon name="x" size={14} />
        </button>
      </div>
      {/if}
    {/each}
  </div>
  {#if overflow}
    <div class="flex items-center ps-1">
      <button
        bind:this={tabListBtn}
        type="button"
        class="btn-icon"
        aria-label={t("tabs.allTabs")}
        title={keyHint(t("tabs.allTabs"), actionKeys("allTabs"))}
        aria-haspopup="menu"
        aria-expanded={menu?.opener === tabListBtn}
        onclick={(e) => openTabList(e.currentTarget)}
      >
        <Icon name="chevron-down" />
      </button>
    </div>
  {/if}
  <div class="flex items-center px-1">
    <button
      type="button"
      class="btn-icon"
      aria-label={t("tabs.newLocal")}
      title={keyHint(t("tabs.newLocalShortcut"), shortcut("newTab"))}
      onclick={() => openLocal(null)}
    >
      <Icon name="plus" />
    </button>
  </div>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="flex-1" data-tab-spacer ondblclick={() => openLocal(null)}></div>

  <div class="flex items-center gap-1 px-2">
    <button
      type="button"
      class="btn btn-sm {app.multiExec ? 'border-warn-line bg-warn-soft text-warning hover:bg-warn-soft' : 'btn-ghost text-subtle'}"
      aria-pressed={app.multiExec}
      title={keyHint(t("tabs.multiExecHelp"), actionKeys("toggleBroadcast"))}
      onclick={() => setMultiExec(!app.multiExec)}
    >
      <Icon name="broadcast" size={14} />
      <span class="@max-sm:sr-only">{t("tabs.multiExec")}</span>
    </button>
    {#if !tabWindow}
      <button type="button" class="btn-icon @max-3xs:hidden" aria-label={t("tabs.forwards")} title={keyHint(t("tabs.forwards"), actionKeys("forwards"))} onclick={openForwards}>
        <Icon name="network" />
      </button>
    {/if}
  </div>
</header>

{#if menu}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    items={menu.items}
    button={menu.opener === tabListBtn ? tabListBtn : undefined}
    onclose={() => {
      const el = menu?.opener;
      menu = null;
      if (!editingId && el?.isConnected) el.focus();
    }}
  />
{/if}
