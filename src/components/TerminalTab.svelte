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
  import { isRtl, t } from "../lib/i18n.svelte";
  import { settings } from "../lib/settings.svelte";
  import ContextMenu, { type MenuItem } from "./fm/ContextMenu.svelte";
  import FileManager from "./FileManager.svelte";
  import Icon from "./Icon.svelte";
  import ServerStats from "./ServerStats.svelte";
  import TerminalPane from "./TerminalPane.svelte";

  let { tab }: { tab: Tab } = $props();

  let body: HTMLDivElement;
  /** "Oturumu kaydet" biçim menüsü */
  let logMenu = $state<{ x: number; y: number; items: MenuItem[]; opener: HTMLElement } | null>(null);

  // Bölme menü açıldığı anda sabitlenir (menü kapanınca odak değişse de aynı bölme kaydedilir)
  function openLogMenu(el: HTMLElement, pane: Pane): void {
    const r = el.getBoundingClientRect();
    logMenu = {
      x: isRtl() ? r.right : r.left,
      y: r.bottom + 4,
      opener: el,
      items: [
        { label: t("terminal.logPlain"), icon: "file", run: () => startSessionLog(tab, pane, true) },
        { label: t("terminal.logRaw"), icon: "terminal", run: () => startSessionLog(tab, pane, false) },
      ],
    };
  }
  const status = $derived(tabStatus(tab));
  const focused = $derived(focusedPane(tab));
  const followPath = $derived(tab.follow ? (focused?.cwd ?? null) : null);
  const target = $derived(tab.req ? `${tab.req.username}@${tab.req.host}:${tab.req.port}` : (tab.shell ?? t("terminal.defaultShell")));

  const setWidth = (w: number) =>
    (settings.sidePanelWidth = Math.round(Math.max(220, Math.min(body.clientWidth * 0.6, w))));

  // Yan panelde yerel + uzak (FileZilla gibi) görünüm; tercih tüm sekmeler için kalıcı
  const DUAL_KEY = "xaxa.sideDual";
  const DUAL_MIN_WIDTH = 620;
  let dual = $state(localStorage.getItem(DUAL_KEY) === "1");

  function toggleDual(): void {
    dual = !dual;
    localStorage.setItem(DUAL_KEY, dual ? "1" : "0");
    if (dual && !tab.sidePanel) toggleSidePanel(tab);
    if (dual && settings.sidePanelWidth < DUAL_MIN_WIDTH) setWidth(DUAL_MIN_WIDTH);
  }

  function startResize(e: PointerEvent): void {
    const el = e.currentTarget as HTMLElement;
    const startX = e.clientX;
    const startW = settings.sidePanelWidth;
    el.setPointerCapture?.(e.pointerId);
    // RTL'de panel sağda: sola sürüklemek genişletir
    const dir = isRtl() ? -1 : 1;
    const move = (ev: PointerEvent) => setWidth(startW + dir * (ev.clientX - startX));
    const stop = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", stop);
      el.removeEventListener("pointercancel", stop);
      el.removeEventListener("lostpointercapture", stop);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", stop);
    el.addEventListener("pointercancel", stop);
    el.addEventListener("lostpointercapture", stop);
  }
</script>

<div class="flex h-full flex-col">
  <div class="toolbar">
    {#if tab.kind === "ssh"}
      <button
        type="button"
        class="btn-icon"
        aria-label={t("terminal.toggleFilePanel")}
        aria-pressed={tab.sidePanel}
        title={t("terminal.filePanel")}
        onclick={() => toggleSidePanel(tab)}
      >
        <Icon name="panel-left" class="rtl:-scale-x-100" />
      </button>
      <button
        type="button"
        class="btn-icon"
        aria-label={t("dnd.showLocal")}
        aria-pressed={dual}
        title={t("dnd.showLocalTitle")}
        onclick={toggleDual}
      >
        <Icon name="split-h" />
      </button>
      <button
        type="button"
        class="btn-icon"
        aria-label={t("terminal.follow")}
        aria-pressed={tab.follow}
        title={t("terminal.followTitle")}
        onclick={() => toggleFollow(tab)}
      >
        <Icon name="locate" />
      </button>
      {#if tab.follow && status === "connected" && focused?.termId && !focused.cwd}
        <button
          type="button"
          class="btn btn-ghost btn-xs text-link"
          title={t("terminal.enableFollowTitle")}
          onclick={() => enableCwdReport(tab)}
        >
          {t("terminal.enableFollow")}
        </button>
      {/if}
      <span class="toolbar-sep" aria-hidden="true"></span>
    {/if}
    <span class="min-w-0 flex-1 truncate px-1 font-mono text-xs text-muted" title={target} dir="auto">{target}</span>
    {#if tab.offerSave && status === "connected"}
      <div class="flex shrink-0 items-center gap-1 rounded-lg border border-line bg-wash py-0.5 ps-2 pe-0.5" role="status">
        <button type="button" class="btn btn-primary btn-xs" onclick={() => saveTabAsProfile(tab)}>
          <Icon name="save" size={12} />
          {t("terminal.saveSession")}
        </button>
        <button
          type="button"
          class="btn-icon size-6"
          aria-label={t("terminal.dismissSaveOffer")}
          title={t("terminal.close")}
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
      aria-label={t("terminal.search")}
      title={t("terminal.searchTitle")}
      disabled={!focused}
      onclick={() => focused && openSearch(focused)}
    >
      <Icon name="search" />
    </button>
    {#if focused?.logging}
      <button
        type="button"
        class="btn-icon text-danger"
        aria-label={t("terminal.stopRecording")}
        title={t("terminal.stopRecordingShort")}
        onclick={() => stopSessionLog(focused)}
      >
        <Icon name="stop" />
      </button>
    {:else}
      <button
        type="button"
        class="btn-icon"
        aria-label={t("terminal.recordSession")}
        aria-haspopup="menu"
        aria-expanded={!!logMenu}
        title={t("terminal.recordSession")}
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
      aria-label={t("terminal.splitRow")}
      title={t("terminal.splitRowTitle")}
      onclick={() => splitPane(tab, "row")}
    >
      <Icon name="split-h" />
    </button>
    <button type="button" class="btn-icon" aria-label={t("terminal.splitCol")} title={t("terminal.splitCol")} onclick={() => splitPane(tab, "col")}>
      <Icon name="split-v" />
    </button>
  </div>

  <div bind:this={body} class="flex min-h-0 flex-1">
    {#if tab.kind === "ssh" && tab.sidePanel}
      <aside class="flex min-w-[220px] shrink-0 flex-col overflow-hidden bg-surface" style="width: {settings.sidePanelWidth}px; max-width: 60%">
        {#if tab.connId && status === "connected"}
          {#key tab.connId}
            <FileManager connId={tab.connId} bookmarkScope={tab.req?.profileId ?? (tab.req ? JSON.stringify([tab.req.host, tab.req.port, tab.req.username]) : "")} layout={dual ? "dual" : "single"} {followPath} onCd={(path) => cdFocusedPane(tab, path)} />
          {/key}
        {:else}
          <p class="empty">
            {#if status === "connecting"}<Icon name="refresh" class="animate-spin" />{t("terminal.connecting")}{:else}<Icon name="unplug" />{t("terminal.noConnection")}{/if}
          </p>
        {/if}
      </aside>
      <!-- Odaklanabilir separator ARIA'da etkileşimli bir bileşendir (ok tuşlarıyla boyutlanır) -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <div
        class="relative w-px shrink-0 cursor-col-resize bg-line transition-colors after:absolute after:inset-y-0 after:-start-1 after:-end-1 after:content-[''] hover:bg-primary-500 focus-visible:bg-primary-500 focus-visible:outline-none"
        role="separator"
        aria-orientation="vertical"
        aria-label={t("terminal.filePanelWidth")}
        aria-valuenow={settings.sidePanelWidth}
        aria-valuemin={220}
        tabindex="0"
        onpointerdown={startResize}
        onkeydown={(e) => {
          const step = isRtl() ? -20 : 20;
          if (e.key === "ArrowLeft") setWidth(settings.sidePanelWidth - step);
          else if (e.key === "ArrowRight") setWidth(settings.sidePanelWidth + step);
        }}
      ></div>
    {/if}

    <div class="flex min-h-0 min-w-0 flex-1 gap-px bg-line {tab.orientation === 'row' ? 'flex-row' : 'flex-col'}">
      {#if tab.kind === "ssh" && !tab.connId}
        <div class="grid flex-1 place-items-center bg-term-bg text-sm text-muted">
          <span class="flex items-center gap-2"><Icon name="refresh" size={14} class="animate-spin" />{t("terminal.connecting")}</span>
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
    <ContextMenu
      x={logMenu.x}
      y={logMenu.y}
      items={logMenu.items}
      onclose={() => {
        const opener = logMenu?.opener;
        logMenu = null;
        if (opener?.isConnected) opener.focus();
      }}
    />
  {/if}

  {#if tab.kind === "ssh" && tab.connId}
    {#key tab.connId}
      <ServerStats connId={tab.connId} active={app.activeId === tab.id && status === "connected"} />
    {/key}
  {/if}
</div>
