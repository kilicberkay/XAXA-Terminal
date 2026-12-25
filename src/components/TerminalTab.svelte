<script lang="ts">
  import { onMount } from "svelte";
  import { open as openFile } from "@tauri-apps/plugin-dialog";
  import { api } from "../lib/api";
  import {
    app,
    capacity,
    postQuantumKex,
    cdFocusedPane,
    closeHiddenPanes,
    connectTab,
    enableCwdReport,
    focusedPane,
    hiddenPanes,
    inProjects,
    toggleZoom,
    launchInNewPane,
    openSearch,
    paneConnId,
    paneLabel,
    paneShell,
    paneTarget,
    readStore,
    closeUnconnected,
    queuePaneCommand,
    requestClosePane,
    resetPaneSizes,
    resizePanes,
    showPane,
    splitPane,
    startSessionLog,
    stopSessionLog,
    tabStatus,
    toggleFollow,
    setPanelGoTo,
    toggleSidePanel,
    trackSizes,
    writeStore,
    type Pane,
    type Tab,
  } from "../lib/app.svelte";
  import { isRtl, t } from "../lib/i18n.svelte";
  import { paneHead, paneProject, shellDistro } from "../lib/projects.svelte";
  import { actionKeys } from "../lib/leaderKeys";
  import { keyHint, settings, shortcut } from "../lib/settings.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import { addViewItems, viewItem, type ActionItem } from "./actions";
  import ContextMenu, { closedByPress, type MenuItem } from "./ContextMenu.svelte";
  import FileManager from "./LazyFileManager.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import LayoutPicker from "./LayoutPicker.svelte";
  import { launchItems } from "./launchItems";
  import { capturePointer } from "./pointerDrag";
  import ServerStats from "./ServerStats.svelte";
  import SaveOffer from "./SaveOffer.svelte";
  import TerminalPane from "./TerminalPane.svelte";

  let { tab }: { tab: Tab } = $props();

  let body: HTMLDivElement | undefined = $state();
  /** "Record session" format menu */
  // kind: aria-expanded is true only on the button that opened the menu
  let logMenu = $state<{ kind: "log" | "hidden" | "launch"; x: number; y: number; items: MenuItem[]; opener: HTMLElement } | null>(null);

  // The pane is fixed when the menu opens (the same pane is recorded even if focus changes on close)
  function openLogMenu(el: HTMLElement, pane: Pane): void {
    if (closedByPress(el)) return;
    const r = el.getBoundingClientRect();
    logMenu = {
      kind: "log",
      x: isRtl() ? r.right : r.left,
      y: r.bottom + 4,
      opener: el,
      items: [
        { label: t("terminal.logPlain"), icon: "file", run: () => startSessionLog(tab, pane, true) },
        { label: t("terminal.logRaw"), icon: "terminal", run: () => startSessionLog(tab, pane, false) },
      ],
    };
  }
  // Panes hidden by a smaller layout: the clicked one moves into the focused cell
  const hidden = $derived(hiddenPanes(tab));
  function openHiddenMenu(el: HTMLElement): void {
    if (closedByPress(el)) return;
    const r = el.getBoundingClientRect();
    logMenu = {
      kind: "hidden",
      x: isRtl() ? r.right : r.left,
      y: r.bottom + 4,
      opener: el,
      items: [
        ...hidden.map((p) => ({ label: paneLabel(tab, p), icon: "terminal" as const, run: () => showPane(tab, p) })),
        { label: t("terminal.closeHidden"), icon: "x", danger: true, sep: true, run: () => void closeHiddenPanes(tab) },
      ],
    };
  }

  const status = $derived(tabStatus(tab));
  const kex = $derived(tab.kind === "ssh" && tab.connId ? app.connections[tab.connId]?.kex : undefined);
  const focused = $derived(focusedPane(tab));

  // The file panel, stats and SSH buttons follow the focused pane's connection. When focus moves to a local pane
  // they stay on the last SSH connection (so the panel does not reload on every focus change).
  const focusedConn = $derived(focused ? paneConnId(tab, focused) : null);
  let lastConn = $state<string | null>(null);
  $effect(() => {
    if (focusedConn) lastConn = focusedConn;
  });
  const conns = $derived(tab.panes.map((p) => paneConnId(tab, p)).filter((c): c is string => !!c));
  const fileConn = $derived(
    focusedConn ?? (lastConn && conns.includes(lastConn) ? lastConn : null) ?? conns[0] ?? (tab.kind === "ssh" ? tab.connId : null),
  );
  const hasRemote = $derived(tab.kind === "ssh" || tab.panes.some((p) => p.source?.kind === "ssh"));
  /** Tab state for the tab's own connection (including connecting), connection state for the panes' connections */
  const fileStatus = $derived(fileConn && fileConn !== tab.connId ? (app.connections[fileConn]?.status ?? "closed") : status);
  /** The status waits for a shell of the connection: servers may allow a single session */
  const shellsOpening = $derived.by(() => {
    const own = tab.panes.filter((p) => paneConnId(tab, p) === fileConn);
    return own.length > 0 && !own.some((p) => p.termId || p.exited);
  });
  const bookmarkScope = $derived(
    fileConn && fileConn !== tab.connId
      ? (app.connections[fileConn]?.profileId ?? "")
      : (tab.req?.profileId ?? (tab.req ? JSON.stringify([tab.req.host, tab.req.port, tab.req.username]) : "")),
  );
  // Folder following and "cd" only when the focused pane is on the panel's connection (no remote path into a local shell)
  const followPath = $derived(tab.follow && focusedConn === fileConn ? (focused?.cwd ?? null) : null);

  /** A command of the server panel: in the focused pane if it is on that server, else in a new one, not in a pane the user is not looking at */
  function runInServerPane(cmd: string): void {
    const failed = (e: unknown) => toast(errorText(e), "error");
    if (focusedConn === fileConn && focused?.termId && !focused.exited) {
      api.termWrite(focused.termId, `${cmd}\r`).catch(failed);
    } else {
      const own = tab.panes.find((p) => paneConnId(tab, p) === fileConn);
      if (!own) return toast(t("session.openTerminalFirst"));
      // A split takes over the source of the focused pane; a pane without one is on the tab's server
      showPane(tab, own);
      const pane = splitPane(tab, undefined, own.source ? { source: $state.snapshot(own.source) } : {});
      if (!pane) return;
      queuePaneCommand(pane, cmd, failed);
    }
    app.focusSeq++;
  }

  function openLauncher(el: HTMLElement): void {
    if (closedByPress(el)) return;
    const r = el.getBoundingClientRect();
    logMenu = {
      kind: "launch",
      x: isRtl() ? r.right : r.left,
      y: r.bottom + 4,
      opener: el,
      items: launchItems((target) => void launchInNewPane(tab, target)),
    };
  }
  const target = $derived(paneTarget(tab, focused));
  /** A local shell in a known folder: its project and branch; where it runs (the shell) goes to the tooltip */
  const project = $derived(paneProject(tab, focused));
  const head = $derived(project && focused?.localCwd ? paneHead(focused, shellDistro(paneShell(tab, focused))) : null);
  const branch = $derived(head?.branch ?? head?.sha);
  /** Serial and telnet tabs run a single session: splitting is shown but not available */
  const canSplit = $derived(tab.kind !== "serial" && tab.kind !== "telnet");

  let dragWidth = $state<number | null>(null);
  const clampWidth = (w: number) => Math.round(Math.max(220, Math.min((body?.clientWidth ?? 1200) * 0.6, w)));
  const setWidth = (w: number) => (settings.sidePanelWidth = clampWidth(w));
  const sideWidth = $derived(dragWidth ?? settings.sidePanelWidth);

  // Local + remote view in the side panel (like FileZilla); the preference persists across all tabs
  const DUAL_KEY = "xaxa.sideDual";
  const DUAL_MIN_WIDTH = 620;
  let dual = $state(readStore(DUAL_KEY) === "1");

  function toggleDual(): void {
    dual = !dual;
    writeStore(DUAL_KEY, dual ? "1" : "0");
    if (dual && !tab.sidePanel) toggleSidePanel(tab);
    if (dual && settings.sidePanelWidth < DUAL_MIN_WIDTH) setWidth(DUAL_MIN_WIDTH);
  }

  /** Toolbar commands without keys of their own: the palette lists them, as Tab belongs to the shell */
  function toolbarItems(): ActionItem[] {
    if (app.activeId !== tab.id) return [];
    const item = (icon: IconName, label: string, run: () => void) => viewItem(t("palette.actions"), icon, label, run);
    return [
      ...(hasRemote
        ? [
            item("monitor", t("dnd.showLocal"), toggleDual),
            item("locate", t("terminal.follow"), () => toggleFollow(tab)),
            ...(fileStatus === "connected" ? [item("key", t("terminal.installPublicKey"), () => void installPublicKey())] : []),
          ]
        : []),
      ...hidden.map((p) => item("eye-off", `${t("terminal.hiddenPanes", { count: hidden.length })}: ${paneLabel(tab, p)}`, () => showPane(tab, p))),
    ];
  }
  onMount(() => addViewItems(toolbarItems));

  // ---- ssh-copy-id ----
  let copyingKey = $state(false);
  async function installPublicKey(): Promise<void> {
    const connId = fileConn;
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

  // ---- Pane grid and dividers ----
  type Axis = "cols" | "rows";
  let panesEl: HTMLDivElement | undefined = $state();
  const colSizes = $derived(trackSizes(tab, "cols"));
  const rowSizes = $derived(trackSizes(tab, "rows"));
  const template = (sizes: number[]): string => sizes.map((f) => `minmax(0, ${f}fr)`).join(" ");
  /** Empty grid cells (after a pane closes); clicking one opens a new terminal */
  const emptyCells = $derived(tab.zoomed ? 0 : Math.max(0, capacity(tab.layout) - tab.panes.length));
  /** Divider offset from the container start (%) */
  const offset = (sizes: number[], k: number): number => (sizes.slice(0, k + 1).reduce((a, b) => a + b, 0) / sizes.reduce((a, b) => a + b, 0)) * 100;
  const dividers = $derived(
    tab.zoomed
      ? []
      : [
          ...colSizes.slice(1).map((_, k) => ({ axis: "cols" as Axis, k, at: offset(colSizes, k), from: 0 })),
          // In the main-pane layout, row dividers are only in the right column
          ...rowSizes.slice(1).map((_, k) => ({ axis: "rows" as Axis, k, at: offset(rowSizes, k), from: tab.layout.main ? offset(colSizes, 0) : 0 })),
        ],
  );

  function startPaneResize(e: PointerEvent, axis: Axis, index: number): void {
    if (!panesEl) return;
    const row = axis === "cols";
    const total = row ? panesEl.clientWidth : panesEl.clientHeight;
    // In RTL, columns run right to left
    const dir = row && isRtl() ? -1 : 1;
    // From where the drag began: steps would add up wrong once a pane is at its smallest
    const start = row ? e.clientX : e.clientY;
    const size = trackSizes(tab, axis)[index];
    capturePointer(e, (ev) => {
      const wanted = size + (dir * ((row ? ev.clientX : ev.clientY) - start)) / total;
      if (total > 0) resizePanes(tab, axis, index, wanted - trackSizes(tab, axis)[index]);
    });
  }

  function paneResizeKey(e: KeyboardEvent, axis: Axis, index: number): void {
    const row = axis === "cols";
    const back = row ? (isRtl() ? "ArrowRight" : "ArrowLeft") : "ArrowUp";
    const fwd = row ? (isRtl() ? "ArrowLeft" : "ArrowRight") : "ArrowDown";
    if (e.key !== back && e.key !== fwd) return;
    e.preventDefault();
    resizePanes(tab, axis, index, e.key === fwd ? 0.05 : -0.05);
  }

  function startResize(e: PointerEvent): void {
    const startX = e.clientX;
    const startW = settings.sidePanelWidth;
    // In RTL the panel is on the right: dragging left widens it
    const dir = isRtl() ? -1 : 1;
    capturePointer(
      e,
      (ev) => (dragWidth = clampWidth(startW + dir * (ev.clientX - startX))),
      () => {
        if (dragWidth !== null) {
          settings.sidePanelWidth = dragWidth;
          dragWidth = null;
        }
      },
    );
  }
</script>

<div class="flex h-full flex-col">
  <!-- Wraps in a narrow window instead of pushing split/layout buttons off-edge; one line looks as before -->
  <div class="toolbar h-auto min-h-9 flex-wrap py-0.5">
    {#if hasRemote}
      <button
        type="button"
        class="btn-icon"
        aria-label={t("terminal.toggleFilePanel")}
        aria-pressed={tab.sidePanel}
        title={keyHint(t("terminal.filePanel"), actionKeys("togglePanels"))}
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
        <Icon name="monitor" />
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
        disabled={fileStatus !== "connected" || copyingKey}
        onclick={installPublicKey}
      >
        <Icon name="key" />
      </button>
      {#if tab.follow && fileStatus === "connected" && focusedConn === fileConn && focused?.termId && !focused.cwd}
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
    {#if project}
      <span class="min-w-0 flex-1 truncate px-1 font-mono text-xs text-muted" title="{focused?.localCwd} · {target}" dir="auto" data-pane-project>
        {#if inProjects(tab)}
          <Icon name="folder" size={13} class="me-1 inline align-[-2px] text-link" />
          <span class="font-sans text-[13px] font-medium text-fg">{project.name}</span>
          {#if focused?.name}<span class="mx-1">/</span>{focused.name}{/if}
        {:else}{project.name}{/if}{#if branch}{" "}<Icon name="git-branch" size={11} class="me-0.5 inline align-[-1px]" />{branch}{/if}
      </span>
    {:else}
      <span class="min-w-0 flex-1 truncate px-1 font-mono text-xs text-muted" title={target} dir="auto">{target}</span>
    {/if}
    {#if inProjects(tab) && tab.panes.length > 1}
      <button type="button" class="btn btn-ghost btn-xs" onclick={() => toggleZoom(tab)}
        title={keyHint(t(tab.zoomed ? "terminal.restorePane" : "terminal.zoomPane"), shortcut("zoomPane"))}>
        <Icon name={tab.zoomed ? "layout-grid" : "maximize"} size={13} />
        {t(tab.zoomed ? "terminal.restorePane" : "sidebar.showOnly")}
      </button>
    {/if}
    {#if kex && status === "connected"}
      {@const pq = postQuantumKex(kex)}
      {@const kexText = t(pq ? "terminal.kexPostQuantum" : "terminal.kexClassic", { kex })}
      <span class="shrink-0 {pq ? 'text-muted' : 'text-warning'}" title={kexText} data-kex={pq ? "pq" : "classic"}>
        <Icon name={pq ? "shield" : "shield-alert"} size={13} />
        <span class="sr-only">{kexText}</span>
      </span>
    {/if}
    {#if tab.offerSave && status === "connected"}
      <SaveOffer {tab} />
      <span class="toolbar-sep" aria-hidden="true"></span>
    {/if}
    <button
      type="button"
      class="btn-icon"
      aria-label={t("terminal.search")}
      title={t("terminal.searchTitle")}
      disabled={!focused || (tab.kind === "ssh" && !tab.connId && !focused.source)}
      onclick={() => focused && openSearch(focused)}
    >
      <Icon name="search" />
    </button>
    {#if focused?.logging}
      <button
        type="button"
        class="btn-icon text-danger"
        aria-label={t("terminal.stopRecording")}
        title={keyHint(t("terminal.stopRecordingShort"), actionKeys("toggleRecording"))}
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
        aria-expanded={logMenu?.kind === "log"}
        title={keyHint(t("terminal.recordSession"), actionKeys("toggleRecording"))}
        disabled={!focused?.termId || focused.connecting || focused.exited || tab.connecting}
        onclick={(e) => focused && openLogMenu(e.currentTarget, focused)}
      >
        <Icon name="record" />
      </button>
    {/if}
    <span class="toolbar-sep" aria-hidden="true"></span>
    <button
      type="button"
      class="btn-icon aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent"
      aria-label={t("terminal.splitRow")}
      title={canSplit ? keyHint(t("terminal.splitRowTitle"), shortcut("splitPane")) : t("terminal.splitUnavailable")}
      aria-disabled={!canSplit}
      onclick={() => splitPane(tab, "row")}
    >
      <Icon name="split-h" />
    </button>
    <button
      type="button"
      class="btn-icon aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent"
      aria-label={t("terminal.splitCol")}
      title={canSplit ? keyHint(t("terminal.splitColTitle"), shortcut("splitDown")) : t("terminal.splitUnavailable")}
      aria-disabled={!canSplit}
      onclick={() => splitPane(tab, "col")}
    >
      <Icon name="split-v" />
    </button>
    {#if canSplit}
      <LayoutPicker {tab} />
      {#if hidden.length}
        <button
          type="button"
          class="btn btn-ghost btn-xs text-subtle"
          aria-haspopup="menu"
          aria-expanded={logMenu?.kind === "hidden"}
          title={t("terminal.hiddenPanesTitle")}
          onclick={(e) => openHiddenMenu(e.currentTarget)}
        >
          <Icon name="eye-off" size={14} />
          {t("terminal.hiddenPanes", { count: hidden.length })}
        </button>
      {/if}
    {/if}
  </div>

  <div bind:this={body} class="flex min-h-0 flex-1">
    {#if hasRemote && tab.sidePanel}
      <aside data-file-panel class="flex min-w-[220px] shrink-0 flex-col overflow-hidden bg-surface" style="width: {sideWidth}px; max-width: 60%">
        {#if fileConn && fileStatus === "connected"}
          {#key fileConn}
            <FileManager
              connId={fileConn}
              {bookmarkScope}
              layout={dual ? "dual" : "single"}
              {followPath}
              goTo={tab.panelGoTo?.connId === fileConn ? tab.panelGoTo.path : null}
              onwent={() => setPanelGoTo(tab, null)}
              onCd={(path) => {
                if (focusedConn === fileConn) cdFocusedPane(tab, path);
              }}
            />
          {/key}
        {:else}
          <p class="empty">
            {#if fileStatus === "connecting"}<Icon name="refresh" class="animate-spin" />{t("terminal.connecting")}{:else}<Icon name="unplug" />{t("terminal.noConnection")}{/if}
          </p>
        {/if}
      </aside>
      <!-- A focusable separator is an interactive widget in ARIA (resized with arrow keys) -->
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

    <div
      bind:this={panesEl}
      data-panes
      class="relative grid min-h-0 min-w-0 flex-1 gap-px bg-line"
      style:grid-template-columns={tab.zoomed ? "minmax(0, 1fr)" : template(colSizes)}
      style:grid-template-rows={tab.zoomed ? "minmax(0, 1fr)" : template(rowSizes)}
    >
      <!-- The tab's own server is not connected yet or failed. `pane`: only its cell, the others have their own server -->
      {#snippet notConnected(pane?: Pane)}
        <div class="dark grid min-w-0 flex-1 place-items-center bg-term-bg text-sm text-muted {pane ? '' : 'col-span-full row-span-full'}">
          {#if tab.connecting || (pane ? pane.connecting : tab.panes.some((p) => p.connecting))}
            <div class="flex flex-col items-center gap-3">
              <span class="flex items-center gap-2" role="status"><Icon name="refresh" size={14} class="animate-spin" />{t("terminal.connecting")}</span>
              <!-- A tab that never connected closes, as when its password prompt is cancelled -->
              {#if !pane}<button type="button" class="btn btn-sm" onclick={() => closeUnconnected(tab)}>{t("common.cancel")}</button>{/if}
            </div>
          {:else}
            <!-- First connection failed: offer retry instead of an endless "Connecting" -->
            <div class="flex flex-col items-center gap-3">
              <span class="flex items-center gap-2" role="status"><Icon name="unplug" class="text-danger" />{t("app.disconnected")}</span>
              {#if tab.lastError}<p class="max-w-md px-6 text-center text-xs break-words text-fg-2 select-text">{tab.lastError}</p>{/if}
              <div class="flex flex-wrap justify-center gap-2">
                <button type="button" class="btn btn-primary" onclick={() => connectTab(tab)}>
                  <Icon name="refresh" size={14} />{t("app.reconnect")}
                </button>
                {#if pane}
                  <button type="button" class="btn" onclick={() => void requestClosePane(tab, pane.id)}>{t("terminal.closePane")}</button>
                {/if}
              </div>
            </div>
          {/if}
        </div>
      {/snippet}
      {#if tab.kind === "ssh" && !tab.connId && !tab.panes.some((p) => p.source)}
        {@render notConnected()}
      {:else}
        {#each tab.panes as pane, i (pane.id)}
          <!-- Panes other than the maximized one, those that do not fit the layout and all panes of a background tab are hidden
               but not removed: shells keep running. display:none (not visibility) lets xterm pause rendering.
               data-pane: a drop target for a terminal dragged from the Projects view -->
          <div
            data-pane={pane.id}
            class="flex min-h-0 min-w-0 {app.activeId !== tab.id || (tab.zoomed && tab.zoomed !== pane.id) || i >= capacity(tab.layout)
              ? 'hidden'
              : ''}"
            style:grid-row={tab.layout.main && i === 0 && !tab.zoomed ? "1 / -1" : null}
          >
            {#if tab.kind === "ssh" && !tab.connId && !pane.source}{@render notConnected(pane)}{:else}<TerminalPane {tab} {pane} />{/if}
          </div>
        {/each}
        {#each { length: emptyCells }, i (i)}
          <!-- Empty cell: a new terminal from the same source, or another shell/server from the launcher -->
          <div class="dark flex flex-wrap items-center justify-center gap-2 bg-term-bg p-2 text-sm">
            <button type="button" class="btn btn-ghost btn-sm text-muted hover:text-fg" onclick={() => splitPane(tab)}>
              <Icon name="plus" size={14} />{t("terminal.newPane")}
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-sm text-muted hover:text-fg"
              aria-haspopup="menu"
              aria-expanded={logMenu?.kind === "launch"}
              title={t("terminal.openInPane")}
              onclick={(e) => openLauncher(e.currentTarget)}
            >
              <Icon name="server" size={14} />{t("terminal.chooseSource")}
            </button>
          </div>
        {/each}
        {#each dividers as d (`${d.axis}${d.k}`)}
          {@const vertical = d.axis === "cols"}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
          <div
            class="absolute z-10 bg-transparent transition-colors hover:bg-primary-500 focus-visible:bg-primary-500 focus-visible:outline-none after:absolute after:content-[''] {vertical
              ? 'inset-y-0 w-px -translate-x-1/2 cursor-col-resize after:inset-y-0 after:-start-1 after:-end-1 rtl:translate-x-1/2'
              : 'end-0 h-px -translate-y-1/2 cursor-row-resize after:inset-x-0 after:-top-1 after:-bottom-1'}"
            style:inset-inline-start="{vertical ? d.at : d.from}%"
            style:top={vertical ? null : `${d.at}%`}
            role="separator"
            aria-orientation={vertical ? "vertical" : "horizontal"}
            aria-label={t("terminal.paneDivider")}
            aria-valuemin={10}
            aria-valuemax={90}
            aria-valuenow={Math.round(d.at)}
            tabindex="0"
            onpointerdown={(e) => startPaneResize(e, d.axis, d.k)}
            onkeydown={(e) => paneResizeKey(e, d.axis, d.k)}
            ondblclick={() => resetPaneSizes(tab)}
          ></div>
        {/each}
      {/if}
    </div>
  </div>

  {#if logMenu}
    <!-- Another menu can open in the same place (hidden panes, launcher): recompute position and initial focus -->
    {#key logMenu}
      <ContextMenu
        x={logMenu.x}
        y={logMenu.y}
        items={logMenu.items}
        button={logMenu.opener}
        onclose={() => {
          const opener = logMenu?.opener;
          logMenu = null;
          if (opener?.isConnected) opener.focus();
        }}
      />
    {/key}
  {/if}

  {#if fileConn}
    {#key fileConn}
      <ServerStats
        connId={fileConn}
        active={app.activeId === tab.id && fileStatus === "connected" && !shellsOpening}
        onRunCommand={runInServerPane}
      />
    {/key}
  {/if}
</div>
