<script lang="ts">
  import {
    app,
    closeOtherTabs,
    closeTab,
    closeTabsAfter,
    connectTab,
    duplicateTab,
    moveTab,
    openForwards,
    openLocal,
    setMultiExec,
    tabStatus,
    type Tab,
    type TabKind,
  } from "../lib/app.svelte";
  import { isRtl, t } from "../lib/i18n.svelte";
  import ContextMenu, { type MenuItem } from "./fm/ContextMenu.svelte";
  import Icon, { type IconName } from "./Icon.svelte";

  const ICON: Record<TabKind, IconName> = { local: "terminal", ssh: "server", sftp: "folder", forwards: "network" };
  const DOT = { connecting: "bg-warning animate-pulse", connected: "bg-success", closed: "bg-muted" };

  const ordered = $derived(app.order.map((id) => app.tabs.find((t) => t.id === id)).filter((t) => t !== undefined));
  let dragFrom = -1;
  let dropAt = $state(-1);
  let strip: HTMLDivElement | undefined = $state();
  let menu = $state<{ x: number; y: number; items: MenuItem[]; opener: HTMLElement } | null>(null);

  function openMenu(tab: Tab, x: number, y: number, opener: HTMLElement): void {
    const items: MenuItem[] = [{ label: t("tabMenu.close"), icon: "x", run: () => closeTab(tab.id) }];
    if (app.order.length > 1) items.push({ label: t("tabMenu.closeOthers"), icon: "x", run: () => closeOtherTabs(tab.id) });
    if (app.order.indexOf(tab.id) < app.order.length - 1)
      items.push({ label: t("tabMenu.closeAfter"), icon: "x", run: () => closeTabsAfter(tab.id) });
    if (tab.kind !== "forwards") items.push({ label: t("tabMenu.duplicate"), icon: "copy", sep: true, run: () => duplicateTab(tab) });
    if ((tab.kind === "ssh" || tab.kind === "sftp") && tab.req && tabStatus(tab) === "closed")
      items.push({ label: t("tabMenu.reconnect"), icon: "refresh", run: () => void connectTab(tab) });
    menu = { x, y, items, opener };
  }

  function menuAtElement(tab: Tab, el: HTMLElement): void {
    const r = el.getBoundingClientRect();
    openMenu(tab, isRtl() ? r.right : r.left, r.bottom, el);
  }

  // Etkin sekme taşma alanındaysa görünür yere kaydır (ör. Ctrl+Tab ile geçişte)
  $effect(() => {
    const id = app.activeId;
    strip?.querySelector(`[data-tab="${CSS.escape(id ?? "")}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
</script>

<header class="flex h-10 shrink-0 items-stretch border-b border-line bg-page">
  <div class="flex items-center px-1.5">
    <button
      type="button"
      class="btn-icon aria-pressed:bg-transparent aria-pressed:text-fg aria-pressed:hover:bg-wash"
      aria-label={t("tabs.toggleSidebar")}
      aria-pressed={app.sidebarOpen}
      title={t("tabs.sidebarShortcut", { keys: "Ctrl+B" })}
      onclick={() => (app.sidebarOpen = !app.sidebarOpen)}
    >
      <Icon name="panel-left" class="rtl:-scale-x-100" />
    </button>
  </div>

  <!-- Taşmada sekmeler önce daralır, sonra yatay kayar (tekerlek de yatay kaydırır) -->
  <div
    bind:this={strip}
    class="-mb-px flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    onwheel={(e) => {
      if (e.deltaY && !e.deltaX) e.currentTarget.scrollLeft += isRtl() ? -e.deltaY : e.deltaY;
    }}
  >
    {#each ordered as tab, i (tab.id)}
      {@const active = tab.id === app.activeId}
      {@const st = tabStatus(tab)}
      <div
        data-tab={tab.id}
        class="group relative flex w-48 max-w-56 min-w-28 shrink items-center border-e border-line text-sm transition-colors {active
          ? 'bg-surface text-fg-strong'
          : 'text-subtle hover:bg-wash hover:text-fg'} {i === 0 ? 'border-s' : ''}"
        draggable="true"
        role="group"
        aria-label={tab.title}
        ondragstart={(e) => {
          dragFrom = i;
          e.dataTransfer?.setData("text/plain", tab.id);
        }}
        ondragover={(e) => {
          e.preventDefault();
          dropAt = i;
        }}
        ondragleave={() => (dropAt = -1)}
        ondrop={(e) => {
          e.preventDefault();
          if (dragFrom >= 0 && dragFrom !== i) moveTab(dragFrom, i);
          dragFrom = dropAt = -1;
        }}
        ondragend={() => (dragFrom = dropAt = -1)}
      >
        {#if active}<span class="absolute inset-x-0 top-0 h-0.5 bg-primary-500"></span>{/if}
        {#if dropAt === i}<span class="absolute inset-y-1 -start-px w-0.5 rounded-full bg-primary-500"></span>{/if}
        <button
          type="button"
          class="flex h-full min-w-0 flex-1 items-center gap-2 pe-1 ps-3 focus-visible:-outline-offset-2"
          aria-current={active ? "page" : undefined}
          title={tab.title}
          onclick={() => (app.activeId = tab.id)}
          oncontextmenu={(e) => {
            e.preventDefault();
            openMenu(tab, e.clientX, e.clientY, e.currentTarget);
          }}
          onkeydown={(e) => {
            if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
              e.preventDefault();
              menuAtElement(tab, e.currentTarget);
            }
          }}
          onmousedown={(e) => e.button === 1 && e.preventDefault()}
          onauxclick={(e) => e.button === 1 && closeTab(tab.id)}
        >
          <Icon name={ICON[tab.kind]} size={14} class={active ? "text-link" : "text-muted"} />
          <span class="truncate {active ? 'font-medium' : ''}">{tab.title}</span>
          {#if st}
            <span class="size-1.5 shrink-0 rounded-full {DOT[st]}" title={t(`tabs.status.${st}`)}></span>
            <span class="sr-only">({t(`tabs.status.${st}`)})</span>
          {/if}
        </button>
        <button
          type="button"
          class="btn-icon me-1 size-6 {active ? '' : 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100'}"
          aria-label={t("tabs.closeTab", { title: tab.title })}
          title={t("tabs.closeShortcut", { keys: "Ctrl+Shift+W" })}
          onclick={() => closeTab(tab.id)}
        >
          <Icon name="x" size={14} />
        </button>
      </div>
    {/each}
  </div>
  <div class="flex items-center px-1">
    <button
      type="button"
      class="btn-icon"
      aria-label={t("tabs.newLocal")}
      title={t("tabs.newLocalShortcut", { keys: "Ctrl+Shift+T" })}
      onclick={() => openLocal(null)}
    >
      <Icon name="plus" />
    </button>
  </div>
  <div class="flex-1"></div>

  <div class="flex items-center gap-1 px-2">
    <button
      type="button"
      class="btn btn-sm {app.multiExec ? 'btn-primary' : 'btn-ghost text-subtle'}"
      aria-pressed={app.multiExec}
      title={t("tabs.multiExecHelp")}
      onclick={() => setMultiExec(!app.multiExec)}
    >
      <Icon name="broadcast" size={14} />
      {t("tabs.multiExec")}
    </button>
    <button type="button" class="btn-icon" aria-label={t("tabs.forwards")} title={t("tabs.forwards")} onclick={openForwards}>
      <Icon name="network" />
    </button>
  </div>
</header>

{#if menu}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    items={menu.items}
    onclose={() => {
      const el = menu?.opener;
      menu = null;
      if (el?.isConnected) el.focus();
    }}
  />
{/if}
