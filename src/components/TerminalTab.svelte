<script lang="ts">
  import { open as openFile } from "@tauri-apps/plugin-dialog";
  import { api } from "../lib/api";
  import {
    app,
    cdFocusedPane,
    dismissSaveOffer,
    enableCwdReport,
    focusedPane,
    openSearch,
    resetPaneSizes,
    resizePanes,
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
  import { errorText, toast } from "../lib/toast.svelte";
  import ContextMenu, { type MenuItem } from "./fm/ContextMenu.svelte";
  import FileManager from "./FileManager.svelte";
  import Icon from "./Icon.svelte";
  import ServerStats from "./ServerStats.svelte";
  import TerminalPane from "./TerminalPane.svelte";

  let { tab }: { tab: Tab } = $props();

  let body: HTMLDivElement | undefined = $state();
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
  const target = $derived(
    tab.req
      ? `${tab.req.username}@${tab.req.host}:${tab.req.port}`
      : tab.serial
        ? `${tab.serial.port} @ ${tab.serial.baud}`
        : (tab.shell ?? t("terminal.defaultShell")),
  );

  let dragWidth = $state<number | null>(null);
  const clampWidth = (w: number) => Math.round(Math.max(220, Math.min((body?.clientWidth ?? 1200) * 0.6, w)));
  const setWidth = (w: number) => (settings.sidePanelWidth = clampWidth(w));
  const sideWidth = $derived(dragWidth ?? settings.sidePanelWidth);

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

  // ---- ssh-copy-id ----
  let copyingKey = $state(false);
  async function installPublicKey(): Promise<void> {
    const connId = tab.connId;
    if (!connId || copyingKey) return;
    try {
      const path = await openFile({
        title: t("terminal.choosePublicKey"),
        multiple: false,
        directory: false,
        filters: [{ name: t("terminal.publicKeyFilter"), extensions: ["pub"] }],
      });
      if (typeof path !== "string") return;
      copyingKey = true;
      await api.sshCopyId(connId, path);
      toast(t("terminal.publicKeyInstalled"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      copyingKey = false;
    }
  }

  // ---- Bölme çizgileri ----
  let panesEl: HTMLDivElement | undefined = $state();
  const paneSize = (i: number): number => (tab.sizes?.length === tab.panes.length ? tab.sizes[i] : 1);

  function startPaneResize(e: PointerEvent, index: number): void {
    if (!panesEl) return;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture?.(e.pointerId);
    const row = tab.orientation === "row";
    const total = row ? panesEl.clientWidth : panesEl.clientHeight;
    // Satır düzeninde RTL'de bölmeler sağdan sola dizilir
    const dir = row && isRtl() ? -1 : 1;
    let last = row ? e.clientX : e.clientY;
    const move = (ev: PointerEvent) => {
      const pos = row ? ev.clientX : ev.clientY;
      if (total > 0) resizePanes(tab, index, (dir * (pos - last)) / total);
      last = pos;
    };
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

  function paneResizeKey(e: KeyboardEvent, index: number): void {
    const row = tab.orientation === "row";
    const back = row ? (isRtl() ? "ArrowRight" : "ArrowLeft") : "ArrowUp";
    const fwd = row ? (isRtl() ? "ArrowLeft" : "ArrowRight") : "ArrowDown";
    if (e.key !== back && e.key !== fwd) return;
    e.preventDefault();
    resizePanes(tab, index, e.key === fwd ? 0.05 : -0.05);
  }

  function startResize(e: PointerEvent): void {
    const el = e.currentTarget as HTMLElement;
    const startX = e.clientX;
    const startW = settings.sidePanelWidth;
    el.setPointerCapture?.(e.pointerId);
    // RTL'de panel sağda: sola sürüklemek genişletir
    const dir = isRtl() ? -1 : 1;
    const move = (ev: PointerEvent) => {
      dragWidth = clampWidth(startW + dir * (ev.clientX - startX));
    };
    const stop = () => {
      if (dragWidth !== null) {
        settings.sidePanelWidth = dragWidth;
        dragWidth = null;
      }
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
      <button
        type="button"
        class="btn-icon"
        aria-label={t("terminal.installPublicKey")}
        title={t("terminal.installPublicKeyTitle")}
        disabled={status !== "connected" || copyingKey}
        onclick={installPublicKey}
      >
        <Icon name="key" />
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
    {#if tab.kind !== "serial"}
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
    {/if}
  </div>

  <div bind:this={body} class="flex min-h-0 flex-1">
    {#if tab.kind === "ssh" && tab.sidePanel}
      <aside class="flex min-w-[220px] shrink-0 flex-col overflow-hidden bg-surface" style="width: {sideWidth}px; max-width: 60%">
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
        aria-valuemax={Math.round((body?.clientWidth ?? 1200) * 0.6)}
        tabindex="0"
        onpointerdown={startResize}
        onkeydown={(e) => {
          const step = isRtl() ? -20 : 20;
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            setWidth(settings.sidePanelWidth - step);
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            setWidth(settings.sidePanelWidth + step);
          }
        }}
      ></div>
    {/if}

    <div bind:this={panesEl} data-panes class="flex min-h-0 min-w-0 flex-1 bg-line {tab.orientation === 'row' ? 'flex-row' : 'flex-col'}">
      {#if tab.kind === "ssh" && !tab.connId}
        <div class="dark grid flex-1 place-items-center bg-term-bg text-sm text-muted">
          <span class="flex items-center gap-2"><Icon name="refresh" size={14} class="animate-spin" />{t("terminal.connecting")}</span>
        </div>
      {:else}
        {#each tab.panes as pane, i (pane.id)}
          {#if i > 0 && !tab.zoomed}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
            <div
              class="relative shrink-0 bg-line transition-colors hover:bg-primary-500 focus-visible:bg-primary-500 focus-visible:outline-none {tab.orientation === 'row'
                ? 'w-px cursor-col-resize after:absolute after:inset-y-0 after:-start-1 after:-end-1'
                : 'h-px cursor-row-resize after:absolute after:inset-x-0 after:-top-1 after:-bottom-1'} after:content-['']"
              role="separator"
              aria-orientation={tab.orientation === "row" ? "vertical" : "horizontal"}
              aria-label={t("terminal.paneDivider")}
              aria-valuemin={10}
              aria-valuemax={90}
              aria-valuenow={Math.round((paneSize(i - 1) / tab.panes.reduce((s, _, k) => s + paneSize(k), 0)) * 100)}
              tabindex="0"
              onpointerdown={(e) => startPaneResize(e, i - 1)}
              onkeydown={(e) => paneResizeKey(e, i - 1)}
              ondblclick={() => resetPaneSizes(tab)}
            ></div>
          {/if}
          <!-- Büyütülmüş bölme dışındakiler gizlenir ama kaldırılmaz: kabuklar yaşamaya devam eder -->
          <div
            class="flex min-h-0 min-w-0 {tab.zoomed && tab.zoomed !== pane.id ? 'hidden' : ''}"
            style:flex="{tab.zoomed ? 1 : paneSize(i)} 1 0"
          >
            {#key pane.key}
              <TerminalPane {tab} {pane} />
            {/key}
          </div>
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
