<script lang="ts">
  import {
    app,
    cdFocusedPane,
    dismissSaveOffer,
    enableCwdReport,
    focusedPane,
    openSearch,
    saveTabAsProfile,
    splitPane,
    startSessionLog,
    stopSessionLog,
    tabStatus,
    toggleFollow,
    toggleSidePanel,
    type Pane,
    type Tab,
  } from "../lib/app.svelte";
  import { settings } from "../lib/settings.svelte";
  import ContextMenu, { type MenuItem } from "./fm/ContextMenu.svelte";
  import FileManager from "./FileManager.svelte";
  import Icon from "./Icon.svelte";
  import ServerStats from "./ServerStats.svelte";
  import TerminalPane from "./TerminalPane.svelte";

  let { tab }: { tab: Tab } = $props();

  let body: HTMLDivElement;
  /** "Oturumu kaydet" biçim menüsü */
  let logMenu = $state<{ x: number; y: number; items: MenuItem[] } | null>(null);

  // Bölme menü açıldığı anda sabitlenir (menü kapanınca odak değişse de aynı bölme kaydedilir)
  function openLogMenu(el: HTMLElement, pane: Pane): void {
    const r = el.getBoundingClientRect();
    logMenu = {
      x: r.left,
      y: r.bottom + 4,
      items: [
        { label: "Düz metin (renk kodları olmadan)", icon: "file", run: () => startSessionLog(tab, pane, true) },
        { label: "Ham (renk kodlarıyla)", icon: "terminal", run: () => startSessionLog(tab, pane, false) },
      ],
    };
  }
  const status = $derived(tabStatus(tab));
  const focused = $derived(focusedPane(tab));
  const followPath = $derived(tab.follow ? (focused?.cwd ?? null) : null);
  const target = $derived(tab.req ? `${tab.req.username}@${tab.req.host}:${tab.req.port}` : (tab.shell ?? "varsayılan kabuk"));

  const setWidth = (w: number) =>
    (settings.sidePanelWidth = Math.round(Math.max(220, Math.min(body.clientWidth * 0.6, w))));

  function startResize(e: PointerEvent): void {
    const el = e.currentTarget as HTMLElement;
    const startX = e.clientX;
    const startW = settings.sidePanelWidth;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => setWidth(startW + ev.clientX - startX);
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  }
</script>

<div class="flex h-full flex-col">
  <div class="toolbar">
    {#if tab.kind === "ssh"}
      <button
        type="button"
        class="btn-icon"
        aria-label="Dosya panelini aç/kapat"
        aria-pressed={tab.sidePanel}
        title="Dosya paneli"
        onclick={() => toggleSidePanel(tab)}
      >
        <Icon name="panel-left" />
      </button>
      <button
        type="button"
        class="btn-icon"
        aria-label="Klasörü takip et"
        aria-pressed={tab.follow}
        title="Klasörü takip et: dosya paneli terminalin klasörüne gider"
        onclick={() => toggleFollow(tab)}
      >
        <Icon name="locate" />
      </button>
      {#if tab.follow && status === "connected" && focused?.termId && !focused.cwd}
        <button
          type="button"
          class="btn btn-ghost btn-xs text-link"
          title="Kabuğa klasör bildirimi (OSC 7) ekleyen tek satırlık komutu bu terminale yazar"
          onclick={() => enableCwdReport(tab)}
        >
          Takibi etkinleştir
        </button>
      {/if}
      <span class="toolbar-sep" aria-hidden="true"></span>
    {/if}
    <span class="min-w-0 flex-1 truncate px-1 font-mono text-xs text-muted" title={target}>{target}</span>
    {#if tab.offerSave && status === "connected"}
      <div class="flex shrink-0 items-center gap-1 rounded-lg border border-line bg-wash py-0.5 pr-0.5 pl-2" role="status">
        <button type="button" class="btn btn-primary btn-xs" onclick={() => saveTabAsProfile(tab)}>
          <Icon name="save" size={12} />
          Bu oturumu kaydet
        </button>
        <button
          type="button"
          class="btn-icon size-6"
          aria-label="Kaydetme önerisini kapat"
          title="Kapat"
          onclick={() => dismissSaveOffer(tab)}
        >
          <Icon name="x" size={12} />
        </button>
      </div>
      <span class="toolbar-sep" aria-hidden="true"></span>
    {/if}
    <button
      type="button"
      class="btn-icon"
      aria-label="Terminalde ara"
      title="Ara (Ctrl+Shift+F)"
      disabled={!focused}
      onclick={() => focused && openSearch(focused)}
    >
      <Icon name="search" />
    </button>
    {#if focused?.logging}
      <button
        type="button"
        class="btn-icon text-danger"
        aria-label="Oturum kaydını durdur"
        title="Kaydı durdur"
        onclick={() => stopSessionLog(focused)}
      >
        <Icon name="stop" />
      </button>
    {:else}
      <button
        type="button"
        class="btn-icon"
        aria-label="Oturumu kaydet…"
        aria-haspopup="menu"
        aria-expanded={!!logMenu}
        title="Oturumu kaydet…"
        disabled={!focused?.termId}
        onclick={(e) => focused && openLogMenu(e.currentTarget, focused)}
      >
        <Icon name="record" />
      </button>
    {/if}
    <span class="toolbar-sep" aria-hidden="true"></span>
    <button
      type="button"
      class="btn-icon"
      aria-label="Yan yana böl"
      title="Yan yana böl (Ctrl+Shift+D)"
      onclick={() => splitPane(tab, "row")}
    >
      <Icon name="split-h" />
    </button>
    <button type="button" class="btn-icon" aria-label="Alt alta böl" title="Alt alta böl" onclick={() => splitPane(tab, "col")}>
      <Icon name="split-v" />
    </button>
  </div>

  <div bind:this={body} class="flex min-h-0 flex-1">
    {#if tab.kind === "ssh" && tab.sidePanel}
      <aside class="flex min-w-[220px] shrink-0 flex-col overflow-hidden bg-surface" style="width: {settings.sidePanelWidth}px; max-width: 60%">
        {#if tab.connId && status === "connected"}
          {#key tab.connId}
            <FileManager connId={tab.connId} layout="single" {followPath} onCd={(path) => cdFocusedPane(tab, path)} />
          {/key}
        {:else}
          <p class="empty">
            {#if status === "connecting"}<Icon name="refresh" class="animate-spin" />Bağlanıyor…{:else}<Icon name="unplug" />Bağlantı yok{/if}
          </p>
        {/if}
      </aside>
      <!-- Odaklanabilir separator ARIA'da etkileşimli bir bileşendir (ok tuşlarıyla boyutlanır) -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <div
        class="relative w-px shrink-0 cursor-col-resize bg-line transition-colors after:absolute after:inset-y-0 after:-right-1 after:-left-1 after:content-[''] hover:bg-primary-500 focus-visible:bg-primary-500 focus-visible:outline-none"
        role="separator"
        aria-orientation="vertical"
        aria-label="Dosya paneli genişliği"
        aria-valuenow={settings.sidePanelWidth}
        aria-valuemin={220}
        tabindex="0"
        onpointerdown={startResize}
        onkeydown={(e) => {
          if (e.key === "ArrowLeft") setWidth(settings.sidePanelWidth - 20);
          else if (e.key === "ArrowRight") setWidth(settings.sidePanelWidth + 20);
        }}
      ></div>
    {/if}

    <div class="flex min-h-0 min-w-0 flex-1 gap-px bg-zinc-800 {tab.orientation === 'row' ? 'flex-row' : 'flex-col'}">
      {#if tab.kind === "ssh" && !tab.connId}
        <div class="grid flex-1 place-items-center bg-term-bg text-sm text-zinc-400">
          <span class="flex items-center gap-2"><Icon name="refresh" size={14} class="animate-spin" />Bağlanıyor…</span>
        </div>
      {:else}
        {#each tab.panes as pane (pane.id)}
          {#key pane.key}
            <TerminalPane {tab} {pane} />
          {/key}
        {/each}
      {/if}
    </div>
  </div>

  {#if logMenu}
    <ContextMenu x={logMenu.x} y={logMenu.y} items={logMenu.items} onclose={() => (logMenu = null)} />
  {/if}

  {#if tab.kind === "ssh" && tab.connId}
    {#key tab.connId}
      <ServerStats connId={tab.connId} active={app.activeId === tab.id && status === "connected"} />
    {/key}
  {/if}
</div>
