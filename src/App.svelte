<script lang="ts">
  import { onMount } from "svelte";
  import type { UnlistenFn } from "@tauri-apps/api/event";
  import { api, onFtpClosed, onSshClosed, onSshWarning, onTermExit, onVaultLocked } from "./lib/api";
  import {
    activeTab,
    app,
    closeTab,
    confirmCloseTabs,
    connectFtpTab,
    connectTab,
    cycleTab,
    focusAdjacentPane,
    focusedPane,
    handleFtpClosed,
    handleSshClosed,
    handleSshWarning,
    handleTermExit,
    initVault,
    liveConnections,
    loadShells,
    lockVault,
    moveActiveTab,
    openLocal,
    reopenClosedTab,
    requestClosePane,
    setMultiExec,
    splitPane,
    toggleRecording,
    toggleZoom,
    tabStatus,
    vaultLocked,
  } from "./lib/app.svelte";
  import { isRtl, t } from "./lib/i18n.svelte";
  import { comboOf, isMac, settings, shortcut, SHORTCUT_IDS, zoomFont, type ShortcutId } from "./lib/settings.svelte";
  import { errorText, toast } from "./lib/toast.svelte";
  import CommandPalette from "./components/CommandPalette.svelte";
  import ConnectDialogs from "./components/ConnectDialogs.svelte";
  import FileManager from "./components/FileManager.svelte";
  import ExternalEditList from "./components/fm/ExternalEditList.svelte";
  import ForwardsView from "./components/ForwardsView.svelte";
  import Home from "./components/Home.svelte";
  import Icon from "./components/Icon.svelte";
  import LockScreen from "./components/LockScreen.svelte";
  import ProfileDialog from "./components/ProfileDialog.svelte";
  import SettingsDialog from "./components/SettingsDialog.svelte";
  import Sidebar from "./components/Sidebar.svelte";
  import StatusBar from "./components/StatusBar.svelte";
  import TabBar from "./components/TabBar.svelte";
  import TerminalTab from "./components/TerminalTab.svelte";
  import Toasts from "./components/Toasts.svelte";

  const locked = $derived(app.vault !== "unlocked");
  let paletteOpen = $state(false);
  let paletteMode = $state<"commands" | "shortcuts">("commands");
  // The command palette closes on lock (other dialogs are closed in vaultLocked)
  $effect(() => {
    if (locked) paletteOpen = false;
  });

  // Profiles and snippets load when the vault unlocks (initVault → vaultOpened)
  onMount(() => {
    void initVault();
    void loadShells();
    let disposed = false;
    const unlisten: UnlistenFn[] = [];
    for (const p of [
      onTermExit(handleTermExit),
      onSshClosed(handleSshClosed),
      onSshWarning(handleSshWarning),
      onFtpClosed(handleFtpClosed),
      onVaultLocked(vaultLocked),
    ]) {
      p.then(
        (fn) => {
          if (disposed) fn();
          else unlisten.push(fn);
        },
        (e) => console.error("Failed to set up event listener", e),
      );
    }
  // Ctrl+wheel must not zoom the page (TerminalPane changes the font size in the terminal)
    const noZoom = (e: WheelEvent) => e.ctrlKey && e.preventDefault();
    addEventListener("wheel", noZoom, { passive: false });
    // Timers do not run while the OS sleeps: a tick that comes much later than planned means the machine slept
    let lastTick = Date.now();
    const idleTimer = setInterval(() => {
      const now = Date.now();
      const slept = now - lastTick > SLEEP_GAP_MS;
      lastTick = now;
      const min = settings.autoLockMinutes;
      if (min > 0 && (slept || now - lastActivity >= min * 60_000)) lockVault();
    }, 10_000);
    return () => {
      disposed = true;
      unlisten.forEach((u) => u());
      clearInterval(idleTimer);
      removeEventListener("wheel", noZoom);
    };
  });

  $effect(() => {
    const on = settings.contentProtection;
    api.setContentProtection(on).catch((e) => {
      if (on) toast(t("app.contentProtectionFailed", { error: errorText(e) }), "error");
    });
  });

  $effect(() => {
    const enabled = settings.closeToTray;
    api.setCloseToTray(enabled, t("settings.trayShow"), t("settings.trayQuit")).catch((e) => {
      if (enabled) toast(t("settings.trayFailed", { error: errorText(e) }), "error");
    });
  });

  $effect(() => {
    api.setStartMinimized(settings.startMinimized).catch(() => {});
  });

  // Larger than background timer throttling (WebViews may delay hidden-window timers to once a minute)
  const SLEEP_GAP_MS = 3 * 60_000;
  // Auto-lock: last keyboard/mouse/touch activity in the window (xterm included)
  let lastActivity = Date.now();
  const touch = () => (lastActivity = Date.now());

  // In the capture phase: takes only app shortcuts before xterm sees them.
  // Plain Ctrl+letter is left to the terminal (Ctrl+B / Ctrl+K only outside the terminal).
  function onKey(e: KeyboardEvent): void {
    touch();
    // Keys that confirm or edit an IME composition (CJK input) are not shortcuts
    if (locked || e.isComposing) return;
    const inTerminal = e.target instanceof Element && !!e.target.closest(".xterm");
    const tab = activeTab();

    // F5 (page reload) is blocked outside the terminal
    if (!inTerminal && (e.code === "F5" || e.key === "F5")) {
      e.preventDefault();
      return;
    }

    // Ctrl+Alt+Arrow: focus between split panes; Ctrl+Alt+1..9: tab (in the terminal Ctrl+1..9 are control characters)
    if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey) {
      const vertical = e.key === "ArrowUp" || e.key === "ArrowDown";
      const arrow = vertical || e.key === "ArrowLeft" || e.key === "ArrowRight";
      // If e.key is not a digit, a character is typed with AltGr (e.g. AltGr+7 = "{" on Turkish Q): left to the terminal
      const digit = /^Digit[1-9]$/.test(e.code) && e.key === e.code.slice(5) && !e.getModifierState?.("AltGraph");
      if (arrow || digit) {
        if (document.querySelector('dialog[open], [role="alertdialog"][aria-modal="true"]')) return;
        // In RTL the grid columns run right to left
        const back = vertical ? "ArrowUp" : isRtl() ? "ArrowRight" : "ArrowLeft";
        if (!arrow) switchTab(e.code);
        else if (tab) focusAdjacentPane(tab, e.key === back ? -1 : 1, vertical);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }

    const combo = comboOf(e);
    if (!combo) return;
    const dialogOpen = !!document.querySelector('dialog[open], [role="alertdialog"][aria-modal="true"]');
    // Keys don't trigger actions while a shortcut is being recorded (settings)
    if (e.target instanceof Element && e.target.closest("[data-shortcut-recorder]")) return;
    // Plain Ctrl+letter/digit belongs to the shell in the terminal (Ctrl+B, Ctrl+K ...); a shortcut only outside the terminal.
    // macOS Cmd never reaches the shell, so Cmd+B / Cmd+K / Cmd+1..9 work in the terminal too.
    const shellKey = inTerminal && !(isMac() && e.metaKey);
    const plainLetter = /^Ctrl\+[A-Z]$/.test(combo);
    const id = shellKey && plainLetter ? undefined : SHORTCUT_IDS.find((x) => shortcut(x) === combo);
    const paletteKey = id === "palette" || (combo === "Ctrl+K" && !shellKey);

    // While a modal (<dialog open> or alertdialog) is open, shortcuts must not change tabs behind it; only closing the palette and lock work
    if (dialogOpen && !(paletteOpen && (paletteKey || id === "shortcutList")) && id !== "lock")
      return blockBrowserKeys(e, inTerminal);

    if (paletteKey || id === "shortcutList") {
      const mode = paletteKey ? "commands" : "shortcuts";
      paletteOpen = !(paletteOpen && paletteMode === mode);
      paletteMode = mode;
    } else if (id) {
      // Only in the terminal: Ctrl+Shift+Z stays redo in text fields
      if (id === "zoomPane" && !inTerminal) return blockBrowserKeys(e, inTerminal);
      runShortcut(id);
    } else if (/^Ctrl\+[1-9]$/.test(combo) && !shellKey) switchTab(combo);
    else return blockBrowserKeys(e, inTerminal);
    e.preventDefault();
    e.stopPropagation();
  }

  function switchTab(key: string): void {
    const id = app.order[Number(key.slice(-1)) - 1];
    if (id) app.activeId = id;
  }

  function runShortcut(id: ShortcutId): void {
    const tab = activeTab();
    const pane = tab && focusedPane(tab);
    if (id === "newTab") openLocal(null);
    else if (id === "reopenTab") reopenClosedTab();
    else if (id === "closeTab") tab && void confirmCloseTabs([tab]).then((ok) => ok && closeTab(tab.id));
    else if (id === "closePane") tab && void requestClosePane(tab, tab.focusedPane);
    else if (id === "renameTab") tab && (app.renameId = tab.id);
    else if (id === "splitPane" || id === "splitDown") tab && splitPane(tab, id === "splitDown" ? "col" : "row");
    else if (id === "zoomPane") tab && toggleZoom(tab);
    else if (id === "nextTab" || id === "prevTab") cycleTab(id === "prevTab" ? -1 : 1);
    else if (id === "moveTabLeft" || id === "moveTabRight") moveActiveTab(id === "moveTabLeft" ? -1 : 1);
    else if (id === "toggleRecording") tab && pane && toggleRecording(tab, pane);
    else if (id === "toggleBroadcast") setMultiExec(!app.multiExec);
    else if (id === "toggleSidebar") app.sidebarOpen = !app.sidebarOpen;
    else if (id === "togglePanels") {
      if (tab?.kind === "ssh") tab.sidePanel = !tab.sidePanel;
      else app.sidebarOpen = !app.sidebarOpen;
    } else if (id === "lock") lockVault();
    else if (id === "settings") app.settingsOpen = true;
    else if (id === "fontBigger") zoomFont(1);
    else if (id === "fontSmaller") zoomFont(-1);
    else if (id === "fontReset") zoomFont(0);
  }

  /**
   * Browser-specific shortcuts (Save/Print/Reload) are blocked;
   * Ctrl+Shift+R is blocked in the terminal too, so WebView2 doesn't reload the page and drop sessions.
   * stopPropagation is not called, so an open text editor (Ctrl+S) can get the event.
   */
  function blockBrowserKeys(e: KeyboardEvent, inTerminal: boolean): void {
    if (
      (e.shiftKey && e.code === "KeyR") ||
      (!inTerminal && (e.code === "KeyS" || (!e.shiftKey && e.code === "KeyP") || e.code === "KeyR"))
    ) {
      e.preventDefault();
    }
  }

  /**
   * The WebView's own menu (Back, Reload, Inspect) is meaningless in the app: it opens only in text fields
   * (cut/copy/paste). Places with their own menu (terminal, file list, sessions) already block it.
   */
  function nativeMenu(e: MouseEvent): void {
    const el = e.target as HTMLElement | null;
    const editable = el?.closest("input, textarea, [contenteditable='true']") && !el.closest(".xterm");
    if (!editable) e.preventDefault();
  }
</script>

<svelte:window oncontextmenu={nativeMenu} onkeydowncapture={onKey} onmousedowncapture={touch} onwheelcapture={touch} ontouchstartcapture={touch} />

<!-- While locked the app is not unmounted (terminals and sessions keep running), only hidden and made inert -->
<div class="flex h-screen flex-col bg-page text-fg {locked ? 'invisible' : ''}" inert={locked}>
  <TabBar />
  <div class="flex min-h-0 flex-1">
    {#if app.sidebarOpen}<Sidebar />{/if}
    <main class="relative min-w-0 flex-1">
      {#if app.tabs.length === 0}<Home />{/if}
      <!-- Tabs are hidden but not removed: terminals survive tab switches -->
      {#each app.tabs as tab (tab.id)}
        <div class="absolute inset-0 {tab.id === app.activeId ? '' : 'invisible'}" inert={tab.id !== app.activeId}>
          {#if tab.kind === "local" || tab.kind === "ssh" || tab.kind === "serial" || tab.kind === "telnet"}
            <TerminalTab {tab} />
          {:else if tab.kind === "sftp"}
            {#if tab.connId && tabStatus(tab) === "connected"}
              {#key tab.connId}
                <FileManager
                  connId={tab.connId}
                  bookmarkScope={tab.req?.profileId ?? (tab.req ? JSON.stringify([tab.req.host, tab.req.port, tab.req.username]) : "")}
                  layout="dual"
                  initialPaths={tab.fmPaths}
                  onpath={(side, p) => (tab.fmPaths = { ...tab.fmPaths, [side]: p })}
                />
              {/key}
            {:else}
              <div class="grid h-full place-items-center text-sm text-muted">
                {#if tab.connecting}
                  <span class="flex items-center gap-2"><Icon name="refresh" class="animate-spin" />{t("app.connecting")}</span>
                {:else}
                  {@const profile = app.profiles.find((p) => p.id === tab.req?.profileId)}
                  <div class="flex max-w-md flex-col items-center gap-3 px-6 text-center">
                    <span class="flex items-center gap-2"><Icon name="unplug" class="text-danger" />{t("app.disconnected")}</span>
                    {#if tab.lastError}<p class="text-xs break-words text-fg-2 select-text">{tab.lastError}</p>{/if}
                    <div class="flex flex-wrap justify-center gap-2">
                      <button type="button" class="btn btn-primary" onclick={() => connectTab(tab)}>
                        <Icon name="refresh" size={14} />{t("app.reconnect")}
                      </button>
                      {#if profile}
                        <button type="button" class="btn" onclick={() => (app.editor = { profile })}>
                          <Icon name="pencil" size={14} />{t("app.editProfile")}
                        </button>
                      {/if}
                    </div>
                  </div>
                {/if}
              </div>
            {/if}
          {:else if tab.kind === "ftp"}
            {#if tab.connId && tabStatus(tab) === "connected"}
              {#key tab.connId}
                <FileManager
                  connId={tab.connId}
                  protocol="ftp"
                  bookmarkScope={tab.ftpReq?.profileId ?? (tab.ftpReq ? JSON.stringify([tab.ftpReq.protocol, tab.ftpReq.host, tab.ftpReq.port, tab.ftpReq.username]) : "")}
                  layout="dual"
                  initialPaths={tab.fmPaths}
                  onpath={(side, p) => (tab.fmPaths = { ...tab.fmPaths, [side]: p })}
                />
              {/key}
            {:else}
              <div class="grid h-full place-items-center text-sm text-muted">
                {#if tab.connecting}
                  <span class="flex items-center gap-2"><Icon name="refresh" class="animate-spin" />{t("app.connecting")}</span>
                {:else}
                  {@const profile = app.profiles.find((p) => p.id === tab.ftpReq?.profileId)}
                  <div class="flex max-w-md flex-col items-center gap-3 px-6 text-center">
                    <span class="flex items-center gap-2"><Icon name="unplug" class="text-danger" />{t("app.disconnected")}</span>
                    {#if tab.lastError}<p class="text-xs break-words text-fg-2 select-text">{tab.lastError}</p>{/if}
                    <div class="flex flex-wrap justify-center gap-2">
                      <button type="button" class="btn btn-primary" onclick={() => connectFtpTab(tab)}>
                        <Icon name="refresh" size={14} />{t("app.reconnect")}
                      </button>
                      {#if profile}
                        <button type="button" class="btn" onclick={() => (app.editor = { profile })}>
                          <Icon name="pencil" size={14} />{t("app.editProfile")}
                        </button>
                      {/if}
                    </div>
                  </div>
                {/if}
              </div>
            {/if}
          {:else}
            <ForwardsView connections={liveConnections()} />
          {/if}
        </div>
      {/each}
    </main>
  </div>
  <ExternalEditList />
  <StatusBar />
</div>

{#if app.editor}
  <ProfileDialog
    profile={app.editor.profile}
    draft={app.editor.draft}
    onsaved={app.editor.onSaved}
    onclose={() => (app.editor = null)}
  />
{/if}
<CommandPalette bind:open={paletteOpen} bind:mode={paletteMode} onshortcut={runShortcut} />
<SettingsDialog />
<ConnectDialogs />
<Toasts />
{#if locked}<LockScreen />{/if}
