<script lang="ts">
  import { onMount } from "svelte";
  import type { UnlistenFn } from "@tauri-apps/api/event";
  import { api, onFtpClosed, onSshClosed, onTermExit, onVaultLocked } from "./lib/api";
  import {
    activeTab,
    app,
    closePane,
    closeTab,
    confirmCloseTabs,
    connectFtpTab,
    connectTab,
    cycleTab,
    focusAdjacentPane,
    handleFtpClosed,
    handleSshClosed,
    handleTermExit,
    initVault,
    liveConnections,
    loadShells,
    lockVault,
    openLocal,
    splitPane,
    toggleZoom,
    tabStatus,
    vaultLocked,
  } from "./lib/app.svelte";
  import { isRtl, t } from "./lib/i18n.svelte";
  import { clamp, settings } from "./lib/settings.svelte";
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
  // Kilitlenince komut paleti kapanır (diğer diyaloglar vaultLocked içinde kapatılır)
  $effect(() => {
    if (locked) paletteOpen = false;
  });

  // Profiller ve komutlar kasa açılınca yüklenir (initVault → vaultOpened)
  onMount(() => {
    void initVault();
    void loadShells();
    let disposed = false;
    const unlisten: UnlistenFn[] = [];
    for (const p of [
      onTermExit(handleTermExit),
      onSshClosed(handleSshClosed),
      onFtpClosed(handleFtpClosed),
      onVaultLocked(vaultLocked),
    ]) {
      p.then(
        (fn) => {
          if (disposed) fn();
          else unlisten.push(fn);
        },
        (e) => console.error("Olay dinleyicisi kurulamadı", e),
      );
    }
    const idleTimer = setInterval(() => {
      const min = settings.autoLockMinutes;
      if (min > 0 && Date.now() - lastActivity >= min * 60_000) lockVault();
    }, 10_000);
    return () => {
      disposed = true;
      unlisten.forEach((u) => u());
      clearInterval(idleTimer);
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

  // Otomatik kilit: pencerede (xterm dahil) son klavye/fare/dokunma etkinliği
  let lastActivity = Date.now();
  const touch = () => (lastActivity = Date.now());

  // Yakalama aşamasında: xterm görmeden önce yalnızca uygulama kısayollarını alır.
  // Düz Ctrl+harf terminale bırakılır (Ctrl+B / Ctrl+K yalnızca terminal dışında).
  function onKey(e: KeyboardEvent): void {
    touch();
    if (locked) return;
    const inTerminal = e.target instanceof Element && !!e.target.closest(".xterm");
    const tab = activeTab();

    // Terminal dışında F5 (sayfa yenileme) engellenir
    if (!inTerminal && (e.code === "F5" || e.key === "F5")) {
      e.preventDefault();
      return;
    }

    // Ctrl+Alt+Ok: bölünmüş paneller arasında odak geçişi
    if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey) {
      if (document.querySelector('dialog[open], [role="alertdialog"][aria-modal="true"]')) return;
      const vertical = e.key === "ArrowUp" || e.key === "ArrowDown";
      // RTL'de ızgara sütunları sağdan sola dizilir
      const back = vertical ? "ArrowUp" : isRtl() ? "ArrowRight" : "ArrowLeft";
      if (vertical || e.key === "ArrowLeft" || e.key === "ArrowRight") {
        if (tab) focusAdjacentPane(tab, e.key === back ? -1 : 1, vertical);
      } else {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    const mod = (e.ctrlKey || e.metaKey) && !(e.ctrlKey && e.metaKey);
    if (!mod || e.altKey) return;

    // Modal (<dialog open> veya alertdialog) açıkken kısayollar arkadaki sekmeleri değiştirmesin; yalnız paleti kapatma ve kilit çalışır
    const paletteKey = (e.code === "KeyK" && !e.shiftKey && !inTerminal) || (e.shiftKey && e.code === "KeyP");
    const lockKey = e.shiftKey && e.code === "KeyL";
    if (document.querySelector('dialog[open], [role="alertdialog"][aria-modal="true"]') && !(paletteOpen && paletteKey) && !lockKey) return blockBrowserKeys(e, inTerminal);

    if (e.key === "Tab") cycleTab(e.shiftKey ? -1 : 1);
    else if (e.shiftKey && e.code === "KeyT") openLocal(null);
    else if (e.shiftKey && e.code === "KeyW") {
      if (tab) {
        if (tab.panes.length > 1) closePane(tab, tab.focusedPane);
        else void confirmCloseTabs([tab]).then((ok) => ok && closeTab(tab.id));
      }
    } else if (e.shiftKey && e.code === "KeyD") tab && splitPane(tab);
    // Yalnızca terminalde: metin alanlarında Ctrl+Shift+Z yinele olarak kalır
    else if (e.shiftKey && e.code === "KeyZ" && inTerminal) tab && toggleZoom(tab);
    else if (e.code === "KeyB" && !e.shiftKey && !inTerminal) app.sidebarOpen = !app.sidebarOpen;
    else if (e.code === "KeyB" && e.shiftKey) {
      if (tab?.kind === "ssh") tab.sidePanel = !tab.sidePanel;
      else app.sidebarOpen = !app.sidebarOpen;
    }
    else if (e.shiftKey && e.code === "KeyL") lockVault();
    else if (paletteKey) paletteOpen = !paletteOpen;
    else if (e.code === "Comma" && !e.shiftKey) app.settingsOpen = true;
    else if (!e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
      const id = app.order[Number(e.code.slice(5)) - 1];
      if (id) app.activeId = id;
    } else if (e.code === "Equal" || e.code === "NumpadAdd") {
      settings.fontSize = clamp(settings.fontSize + 1, 10, 24, 13);
    } else if ((!e.shiftKey && e.code === "Minus") || e.code === "NumpadSubtract") {
      settings.fontSize = clamp(settings.fontSize - 1, 10, 24, 13);
    } else if (!e.shiftKey && (e.code === "Digit0" || e.code === "Numpad0")) {
      settings.fontSize = 13;
    } else return blockBrowserKeys(e, inTerminal);
    e.preventDefault();
    e.stopPropagation();
  }

  /**
   * Tarayıcıya özgü kısayollar (Kaydet/Yazdır/Yenile) engellenir;
   * Ctrl+Shift+R terminalde de engellenir ki WebView2 sayfayı yenileyip oturumları düşürmesin.
   * stopPropagation çağrılmaz ki açık metin düzenleyici (Ctrl+S) olayı alabilsin.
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
   * WebView'in kendi menüsü (Geri, Yeniden yükle, İncele) uygulamada anlamsız: yalnızca metin alanlarında
   * (kes/kopyala/yapıştır) açılır. Kendi menüsü olan yerler (terminal, dosya listesi, oturumlar) zaten engeller.
   */
  function nativeMenu(e: MouseEvent): void {
    const el = e.target as HTMLElement | null;
    const editable = el?.closest("input, textarea, [contenteditable='true']") && !el.closest(".xterm");
    if (!editable) e.preventDefault();
  }
</script>

<svelte:window oncontextmenu={nativeMenu} onkeydowncapture={onKey} onmousedowncapture={touch} onwheelcapture={touch} ontouchstartcapture={touch} />

<!-- Kilitliyken uygulama kaldırılmaz (terminaller ve oturumlar sürer), yalnızca gizlenir ve etkisizleşir -->
<div class="flex h-screen flex-col bg-page text-fg {locked ? 'invisible' : ''}" inert={locked}>
  <TabBar />
  <div class="flex min-h-0 flex-1">
    {#if app.sidebarOpen}<Sidebar />{/if}
    <main class="relative min-w-0 flex-1">
      {#if app.tabs.length === 0}<Home />{/if}
      <!-- Sekmeler gizlenir ama kaldırılmaz: terminaller sekme değişiminde yaşar -->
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
                  <div class="flex flex-col items-center gap-3">
                    <span class="flex items-center gap-2"><Icon name="unplug" class="text-danger" />{t("app.disconnected")}</span>
                    <button type="button" class="btn btn-primary" onclick={() => connectTab(tab)}>
                      <Icon name="refresh" size={14} />{t("app.reconnect")}
                    </button>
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
                  <div class="flex flex-col items-center gap-3">
                    <span class="flex items-center gap-2"><Icon name="unplug" class="text-danger" />{t("app.disconnected")}</span>
                    <button type="button" class="btn btn-primary" onclick={() => connectFtpTab(tab)}>
                      <Icon name="refresh" size={14} />{t("app.reconnect")}
                    </button>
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
<CommandPalette bind:open={paletteOpen} />
<SettingsDialog />
<ConnectDialogs />
<Toasts />
{#if locked}<LockScreen />{/if}
