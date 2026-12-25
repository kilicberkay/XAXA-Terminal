<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { version } from "../package.json";
  import type { UnlistenFn } from "@tauri-apps/api/event";
  import { api, onForwardClosed, onFtpClosed, onLaunchRequest, onRdpClosed, onRdpNativeFailed, onRdpNativeSaved, onSshClosed, onSshSign, onSshWarning, onTermEcho, onTermExit, onVaultConflict, onVaultForeign, onVaultLocked, onVaultSynced, onVncClosed } from "./lib/api";
  import {
    activeTab,
    app,
    closeTab,
    confirmCloseTabs,
    hideProjectSpace,
    inProjects,
    tabStrip,
    connectFtpTab,
    connectS3Tab,
    connectTab,
    connectWebDavTab,
    cycleTab,
    disconnectSession,
    drainLaunchRequests,
    focusAdjacentPane,
    focusedPane,
    focusNextAgent,
    loadProfiles,
    focusPane,
    handleDesktopClosed,
    handleNativeRdpFailed,
    handleFtpClosed,
    handleSshClosed,
    handleSshWarning,
    handleSshSign,
    handleTermEcho,
    handleTermExit,
    initVault,
    jumpBack,
    showProjects,
    liveConnections,
    liveSessions,
    loadShells,
    lockVault,
    moveActiveTab,
    readStore,
    openLocal,
    paneActions,
    paneConnId,
    reloadVaultData,
    reopenClosedTab,
    requestClosePane,
    runSnippet,
    setMultiExec,
    splitPane,
    toggleRecording,
    toggleZoom,
    tabStatus,
    vaultLocked,
    writeStore,
    type LiveSession,
  } from "./lib/app.svelte";
  import { agentName } from "./lib/agentStatus";
  import { attachBrokerListeners, brokerState, clearBrokerUiOnLock, respondBrokerApproval, syncBrokerOnUnlock } from "./lib/broker.svelte";
  import { paneContextName } from "./lib/projects.svelte";
  import { getProtocolMeta } from "./lib/protocols";
  import { linkWindows } from "./lib/tabWindows.svelte";
  import { parseRdpMonitorParams, tabWindow } from "./lib/windowRole";
  import { isRtl, t } from "./lib/i18n.svelte";
  import { runAction } from "./components/actions";
  import { skipRepeat } from "./lib/leaderKeys";
  import { comboOf, isMac, onWindows, platformState, settings, settingsSave, shortcut, SHORTCUT_IDS, ui, zoomFont, type ShortcutId } from "./lib/settings.svelte";
  import { dismiss, errorText, toast, toasts } from "./lib/toast.svelte";
  import { handleForwardClosed } from "./lib/forwards.svelte";
  import { closeDrawer, drawer, openDrawer, toggleDrawer } from "./lib/drawer.svelte";
  import { transfers } from "./lib/transfers.svelte";
  import { plainNotes, releaseUrl, takeWhatsNew } from "./lib/updates.svelte";
  import { dropDuplicateRecents, jumpToPinnedProject, trackRecentProjects } from "./lib/projectPins.svelte";
  import CommandPalette from "./components/CommandPalette.svelte";
  import Drawer from "./components/Drawer.svelte";
  import HistoryPanel from "./components/HistoryPanel.svelte";
  import ClipboardPanel from "./components/ClipboardPanel.svelte";
  import SnippetsPanel from "./components/SnippetsPanel.svelte";
  import TransferList from "./components/fm/TransferList.svelte";
  import ConnectDialogs from "./components/ConnectDialogs.svelte";
  import DesktopMonitorWindow from "./components/DesktopMonitorWindow.svelte";
  import FileManager from "./components/LazyFileManager.svelte";
  import ExternalEditList from "./components/fm/ExternalEditList.svelte";
  import ForwardsView from "./components/ForwardsView.svelte";
  import GitDialogs from "./components/GitDialogs.svelte";
  import Home from "./components/Home.svelte";
  import Icon from "./components/Icon.svelte";
  import LockScreen from "./components/LockScreen.svelte";
  import ProjectRecipeDialogs from "./components/ProjectRecipeDialogs.svelte";
  import Modal from "./components/Modal.svelte";
  import SshConfigImport from "./components/SshConfigImport.svelte";
  import KeyMenu from "./components/KeyMenu.svelte";
  import KnownHostsDialog from "./components/security/KnownHostsDialog.svelte";
  import Sidebar from "./components/Sidebar.svelte";
  import StatusBar from "./components/StatusBar.svelte";
  import TabBar from "./components/TabBar.svelte";
  import ReconnectBar from "./components/ReconnectBar.svelte";
  import SaveOffer from "./components/SaveOffer.svelte";
  import TerminalTab from "./components/TerminalTab.svelte";
  import Toasts from "./components/Toasts.svelte";

  const rdpMonitorParams = parseRdpMonitorParams();
  // Keep the selected settings category after the first open.
  let settingsLoaded = $state(false);
  $effect(() => {
    if (app.settingsOpen) settingsLoaded = true;
  });

  const locked = $derived(app.vault !== "unlocked");
  let paletteMode = $state<"commands" | "shortcuts">("commands");
  let keyMenuOpen = $state(false);
  let keyMenu = $state<KeyMenu>();
  let brokerListenersReady = $state(false);
  // The command palette closes on lock (other dialogs are closed in vaultLocked)
  $effect(() => {
    if (locked) {
      keyMenuOpen = app.paletteOpen = app.sshImportOpen = app.knownHostsOpen = false;
      clearBrokerUiOnLock();
    } else if (!tabWindow && brokerListenersReady) {
      void syncBrokerOnUnlock();
    }
  });

  // Screen readers hear only agents that start waiting; transitions less than 3 s apart are read as one message
  let agentNews = $state("");
  let agentPending: string[] = [];
  let agentTimer: ReturnType<typeof setTimeout> | undefined;
  let wasBlocked = new Set<string>();
  $effect(() => {
    const blocked = new Set<string>();
    for (const tab of app.tabs)
      for (const pane of tab.panes) {
        const agent = pane.agent;
        if (agent?.state !== "blocked") continue;
        blocked.add(pane.id);
        if (wasBlocked.has(pane.id)) continue;
        // Untracked: tab titles change often (spinners), only state changes should run this again
        untrack(() =>
          agentPending.push(
            t("terminal.agentAnnounce", {
              app: agentName(agent.app) ?? t("terminal.agentUnknown"),
              tab: paneContextName(tab, pane),
              state: t(agent.kind ? `status.agentKind.${agent.kind}` : "status.agent.blocked"),
            }),
          ),
        );
      }
    wasBlocked = blocked;
    if (!agentPending.length || agentTimer) return;
    agentTimer = setTimeout(() => {
      agentTimer = undefined;
      const news = agentPending.join(". ");
      agentPending = [];
      if (locked) return;
      // Emptied first, so the same message as last time is read again
      agentNews = "";
      void tick().then(() => (agentNews = news));
    }, 3000);
  });
  $effect(() => () => {
    if (agentTimer) {
      clearTimeout(agentTimer);
      agentTimer = undefined;
    }
  });

  // Here and not in the sidebar, which comes and goes
  onMount(trackRecentProjects);

  // The drawer shows vault data (snippets, history, hosts): it closes on lock
  $effect(() => {
    if (locked) untrack(() => closeDrawer(false));
  });

  // After an update: the release notes saved with the download, once, after the first unlock
  let whatsNew = $state("");
  $effect(() => {
    if (rdpMonitorParams || locked || tabWindow) return;
    const notes = takeWhatsNew(version);
    if (notes) {
      whatsNew = notes;
      untrack(() => openDrawer("whatsnew"));
    }
  });

  const DRAWER_TITLE = {
    snippets: "status.snippets",
    history: "status.history",
    clipboard: "status.clipboard",
    transfers: "status.transfers",
    connections: "status.openConnections",
    whatsnew: "drawer.whatsNew",
  } as const;
  const transferConns = $derived([...new Set(transfers.map((x) => x.connId))]);
  let confirmDisconnect = $state<string | null>(null);

  function showSession(session: LiveSession): void {
    if (session.tabId) {
      const tab = app.tabs.find((t) => t.id === session.tabId);
      if (tab) {
        app.activeId = tab.id;
        app.focusSeq++;
        return;
      }
    }
    if (!session.connId) return;
    for (const tab of app.tabs) {
      const pane = tab.panes.find((p) => paneConnId(tab, p) === session.connId);
      if (tab.connId !== session.connId && !pane) continue;
      app.activeId = tab.id;
      if (pane) focusPane(tab, pane);
      app.focusSeq++;
      return;
    }
  }

  /** After the inline confirm closes, focus goes back to the row's disconnect button (the confirm buttons are gone) */
  async function endConfirm(sessionId: string): Promise<void> {
    confirmDisconnect = null;
    await tick();
    document.querySelector<HTMLElement>(`[data-disconnect="${CSS.escape(sessionId)}"]`)?.focus();
  }

  /** The row goes: focus moves to the next one, else to the drawer's button in the status bar */
  async function disconnect(session: LiveSession): Promise<void> {
    const at = liveSessions().findIndex((s) => s.id === session.id);
    confirmDisconnect = null;
    disconnectSession(session);
    await tick();
    const rest = [...document.querySelectorAll<HTMLElement>("[data-disconnect]")].filter((b) => b.dataset.disconnect !== session.id);
    (rest[Math.min(at, rest.length - 1)] ?? document.querySelector<HTMLElement>('[data-drawer-toggle="connections"]'))?.focus();
  }

  /** A question the user can see: the paste question of a pane out of view must not block the keys everywhere else */
  function questionOpen(): boolean {
    const pane = activeTab()?.focusedPane;
    return !!document.querySelector(
      `dialog[open]${pane ? `, [data-pane="${CSS.escape(pane)}"] [role="alertdialog"][aria-modal="true"]` : ""}`,
    );
  }

  // Profiles and snippets load when the vault unlocks (initVault → vaultOpened)
  onMount(() => {
    if (rdpMonitorParams) return;
    void initVault();
    // The default shell is known once the shells are: older duplicate recent projects can go then
    void loadShells().then(dropDuplicateRecents);
    let disposed = false;
    let conflictToast: number | undefined;
    const unlisten: UnlistenFn[] = [linkWindows()];
    for (const p of [
      onTermExit(handleTermExit),
      onTermEcho(handleTermEcho),
      onSshClosed(handleSshClosed),
      onForwardClosed((e) => handleForwardClosed(e, app.connections)),
      onSshWarning(handleSshWarning),
      onSshSign(handleSshSign),
      attachBrokerListeners(touch, { handleApprovals: !tabWindow }).then((unsub) => {
        if (!disposed) brokerListenersReady = true;
        return () => {
          brokerListenersReady = false;
          unsub();
        };
      }),
      onFtpClosed(handleFtpClosed),
      onVncClosed((e) => handleDesktopClosed("vnc", e)),
      onRdpClosed((e) => handleDesktopClosed("rdp", e)),
      onRdpNativeFailed(handleNativeRdpFailed),
      onRdpNativeSaved(() => void loadProfiles()),
      onVaultLocked(vaultLocked),
      onVaultConflict(() => {
        // Said again after every unlock: one notice is enough
        if (conflictToast !== undefined) dismiss(conflictToast);
        toast(t("app.vaultConflict"), "info", 0, {
          label: t("app.vaultConflictMerge"),
          run: () =>
            void api
              .vaultMergeConflicts()
              .then(
                ([merged, unreadable]) => {
                  if (merged) toast(t("app.vaultConflictMerged", { count: merged }), "success");
                  if (unreadable) toast(errorText("err.vault.conflictKey"), "error");
                },
                (e) => toast(errorText(e), "error"),
              )
              .then(() => reloadVaultData()),
        });
        conflictToast = toasts.at(-1)?.id;
      }),
      onVaultForeign((error) => toast(errorText(error), "error", 0)),
      onVaultSynced(() => {
        if (!locked) void reloadVaultData();
      }),
      onLaunchRequest(() => {
        if (!locked && !tabWindow) void drainLaunchRequests();
      }),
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
    const idleTimer = setInterval(() => {
      const now = Date.now();
      const slept = now - lastTick > SLEEP_GAP_MS;
      lastTick = now;
      const min = settings.autoLockMinutes;
      const last = Math.max(lastActivity, Number(readStore(ACTIVITY_KEY)) || 0);
      if (min > 0 && (slept || now - last >= min * 60_000)) lockVault();
    }, 10_000);
    return () => {
      disposed = true;
      unlisten.forEach((u) => u());
      clearInterval(idleTimer);
      removeEventListener("wheel", noZoom);
    };
  });

  let lastSaveError = "";
  $effect(() => {
    const status = settingsSave.status;
    if (status === "saved") lastSaveError = "";
    if ((status === "error" || status === "corrupt") && status !== lastSaveError) {
      lastSaveError = status;
      untrack(() => toast(t(`settings.save.${status}`), "error"));
    }
  });

  $effect(() => {
    // Every window updates its own Tauri protection, the RDP side monitors too.
    if (!onWindows() && !isMac()) return;
    const on = settings.contentProtection;
    api.setContentProtection(on).catch((e) => {
      if (on) toast(t("app.contentProtectionFailed", { error: errorText(e) }), "error");
    });
  });

  $effect(() => {
    // Only the color behind the page: nothing to tell the user if it fails
    if (onWindows()) api.setWindowBackground(ui.dark).catch(() => {});
  });

  let wasSettingsOpen = false;
  let trayRecheck = $state(0);
  $effect(() => {
    const open = app.settingsOpen;
    if (open && !wasSettingsOpen) untrack(() => { trayRecheck += 1; });
    wasSettingsOpen = open;
  });

  $effect(() => {
    if (rdpMonitorParams || tabWindow) return; // tray and startup settings belong to the main window
    // The Linux panel may start after the app: check for tray support again when the settings open.
    void trayRecheck;
    const enabled = settings.closeToTray;
    const minimized = enabled && settings.startMinimized;
    let stale = false;
    api.setCloseToTray(enabled, t("settings.trayShow"), t("settings.trayQuit")).catch((e) => {
      if (!stale) toast(t("settings.trayFailed", { error: errorText(e) }), "error");
      return false;
    }).then(async (available) => {
      if (stale) return;
      platformState.trayAvailable = available;
      try {
        // Not `available`: a panel that starts late must not turn the setting off for the next login. Without a tray
        // the backend opens the window anyway.
        await api.setStartMinimized(minimized);
        if (!stale) platformState.startMinimizedError = false;
      } catch {
        if (!stale) platformState.startMinimizedError = true;
      }
    });
    return () => { stale = true; };
  });

  // Timers do not run while the OS sleeps: a tick that comes much later than planned means the machine slept
  let lastTick = Date.now();
  // Slept while locked, then unlocked before the first tick: that sleep must not lock the vault again
  $effect(() => {
    if (!locked) lastTick = Date.now();
  });
  // Larger than background timer throttling (WebViews may delay hidden-window timers to once a minute)
  const SLEEP_GAP_MS = 3 * 60_000;
  // Auto-lock: last keyboard/mouse/touch activity in the window (xterm included)
  let lastActivity = Date.now();
  // Shared with the other windows (moved tabs) at most every 10 s: work in any window keeps the vault open
  const ACTIVITY_KEY = "xaxa.lastActivity";
  let lastShared = 0;
  function touch(): void {
    lastActivity = Date.now();
    if (lastActivity - lastShared < 10_000) return;
    lastShared = lastActivity;
    writeStore(ACTIVITY_KEY, String(lastActivity));
  }

  // In the capture phase: takes only app shortcuts before xterm sees them.
  // Plain Ctrl+letter is left to the terminal (Ctrl+B / Ctrl+K only outside the terminal).
  function onKey(e: KeyboardEvent): void {
    touch();
    if (rdpMonitorParams) return;
    // A question that opened above the key menu (a password, a host key) gets its keys: a letter of it must not run an action
    if (keyMenuOpen && e.target instanceof Element && e.target.closest("dialog:not(.key-menu)")) keyMenuOpen = false;
    // The key menu takes every key: none may reach a shell or a text field
    if (keyMenuOpen && !locked) {
      e.preventDefault();
      e.stopPropagation();
      keyMenu?.press(e);
      return;
    }
    // Keys that confirm or edit an IME composition (CJK input) are not shortcuts
    if (locked || e.isComposing) return;
    const desktopCapture = e.target instanceof Element ? e.target.closest("[data-desktop-capture]") : null;
    // Remote screens handle every key themselves, Ctrl+Alt+Home (release) included
    if (desktopCapture) return;
    const inTerminal = e.target instanceof Element && !!e.target.closest(".xterm");
    const tab = activeTab();

    // Prevents a page reload; assigned shortcuts such as Ctrl+F5 are still handled below.
    if (!inTerminal && (e.code === "F5" || e.key === "F5")) e.preventDefault();

    // Ctrl+Alt+Arrow: focus between split panes; Ctrl+Alt+1..9: tab (in the terminal Ctrl+1..9 are control characters)
    const macCommand = isMac() && e.metaKey && !e.ctrlKey;
    if (e.altKey && !e.shiftKey && ((e.ctrlKey && !e.metaKey) || macCommand)) {
      const vertical = e.key === "ArrowUp" || e.key === "ArrowDown";
      const arrow = vertical || e.key === "ArrowLeft" || e.key === "ArrowRight";
      // If e.key is not a digit, a character is typed with AltGr (e.g. AltGr+7 = "{" on Turkish Q): left to the terminal
      const digit = /^Digit[1-9]$/.test(e.code) && (macCommand || (e.key === e.code.slice(5) && !e.getModifierState?.("AltGraph")));
      if (arrow || digit) {
        if (questionOpen()) return;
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
    const dialogOpen = questionOpen();
    // Keys don't trigger actions while a shortcut is being recorded (settings)
    if (e.target instanceof Element && e.target.closest("[data-shortcut-recorder]")) return;
    // Plain Ctrl+letter/digit belongs to the shell in the terminal (Ctrl+B, Ctrl+K ...); a shortcut only outside the terminal.
    // macOS Cmd never reaches the shell, so Cmd+B / Cmd+K / Cmd+1..9 work in the terminal too.
    const shellKey = inTerminal && !(isMac() && e.metaKey);
    const plainLetter = /^Ctrl\+[A-Z]$/.test(combo);
    // Alt+letter/digit/punctuation is the shell's too (readline Alt+B/F/.): in the terminal only a binding the user chose takes it
    const altPrintable = /^Alt\+(Shift\+)?[^+]$/.test(combo);
    const id =
      shellKey && plainLetter
        ? undefined
        : SHORTCUT_IDS.find(
            (x) => shortcut(x) === combo && !(shellKey && altPrintable && settings.shortcuts[x] === undefined),
          );
    // A view-only remote screen takes no keys, though its hidden field has the focus
    const watching = e.target instanceof Element && !!e.target.closest("[data-desktop-view-only]");
    const inEditable = !inTerminal && !watching && e.target instanceof Element && !!e.target.closest("input, textarea, [contenteditable]");
    const paletteKey = id === "palette" || (combo === "Ctrl+K" && !shellKey);

    // While a modal (<dialog open> or alertdialog) is open, shortcuts must not change tabs behind it; only closing the palette and lock work
    if (dialogOpen && !(app.paletteOpen && (paletteKey || id === "shortcutList")) && id !== "lock")
      return blockBrowserKeys(e, inTerminal);

    if (paletteKey || id === "shortcutList") {
      const mode = paletteKey ? "commands" : "shortcuts";
      app.paletteOpen = !(app.paletteOpen && paletteMode === mode);
      paletteMode = mode;
    } else if (id) {
      // Only Ctrl+Shift+Z stays redo inside editable text fields
      if (id === "zoomPane" && combo === "Ctrl+Shift+Z" && inEditable) return blockBrowserKeys(e, inTerminal);
      // Ctrl+Shift+Left/Right selects by word in text fields and on a remote screen (its canvas has the focus)
      if ((id === "tabLeft" || id === "tabRight") && /\+Arrow(Left|Right)$/.test(combo) && (inEditable || (e.target instanceof HTMLCanvasElement && !watching)))
        return blockBrowserKeys(e, inTerminal);
      // The key menu would leave an open context menu hanging behind it
      if (id === "leader" && e.target instanceof Element && e.target.closest('[role="menu"]')) return blockBrowserKeys(e, inTerminal);
      // Without shell integration marks the keys stay the terminal program's
      if (id === "prevCommand" || id === "nextCommand") {
        const pane = tab && focusedPane(tab);
        if (!pane || !paneActions.get(pane.id)?.jumpCommand(id === "prevCommand" ? -1 : 1)) return;
      } else if (!TAB_STEPS.has(id) || !skipRepeat(e)) runShortcut(id);
    } else if (/^Ctrl\+[1-9]$/.test(combo) && !shellKey) switchTab(combo);
    // Pinned projects: like Ctrl+1..9, Alt+1..9 stays the shell's in the terminal (readline digit arguments, tmux)
    else if (/^Alt\+[1-9]$/.test(combo) && !shellKey) {
      if (inEditable || !jumpToPinnedProject(Number(combo.slice(-1)))) return blockBrowserKeys(e, inTerminal);
    } else return blockBrowserKeys(e, inTerminal);
    e.preventDefault();
    e.stopPropagation();
  }

  const TAB_STEPS = new Set<ShortcutId>(["tabLeft", "tabRight", "nextTab", "prevTab"]);

  /** After a switch by keyboard: the terminal takes the focus itself; a file list, else the tab, gets it here */
  async function focusTabContent(remote = false): Promise<void> {
    const kind = activeTab()?.kind;
    // A remote screen would take the focus, and with it the next press of the arrow
    if (remote || (kind !== "rdp" && kind !== "vnc")) app.focusSeq++;
    await tick();
    const panel = document.querySelector<HTMLElement>(`[data-tab-panel="${CSS.escape(app.activeId ?? "")}"]`);
    const active = document.activeElement;
    if (!panel || panel.contains(active)) return;
    // The search of the sidebar keeps the focus, as with a terminal
    if (active?.matches("input, textarea") && !active.closest("[data-tab-panel]")) return;
    // Not the remote screen: it would take the next press
    (panel.querySelector<HTMLElement>("table[role=grid]") ?? panel).focus({ preventScroll: true });
  }

  function switchTab(key: string): void {
    const id = tabStrip().tabs[Number(key.slice(-1)) - 1]?.id;
    if (id) app.activeId = id;
  }

  function runShortcut(id: ShortcutId): void {
    const tab = activeTab();
    const pane = tab && focusedPane(tab);
    if (id === "newTab") openLocal(null);
    else if (id === "reopenTab") reopenClosedTab();
    else if (id === "closeTab" && tab) {
      if (inProjects(tab)) hideProjectSpace();
      else void confirmCloseTabs([tab]).then((ok) => ok && closeTab(tab.id));
    }
    else if (id === "closePane") tab && void requestClosePane(tab, tab.focusedPane);
    else if (id === "renameTab") tab && (app.renameId = tab.id);
    else if (id === "splitPane" || id === "splitDown") tab && splitPane(tab, id === "splitDown" ? "col" : "row");
    else if (id === "zoomPane") tab && toggleZoom(tab);
    else if (TAB_STEPS.has(id)) {
      // Left and right as on screen: the strip runs right to left in RTL
      cycleTab(id === "prevTab" || id === (isRtl() ? "tabRight" : "tabLeft") ? -1 : 1);
      void focusTabContent();
    }
    else if (id === "moveTabLeft" || id === "moveTabRight") moveActiveTab(id === "moveTabLeft" ? -1 : 1);
    else if (id === "toggleRecording") tab && pane && toggleRecording(tab, pane);
    else if (id === "toggleBroadcast") setMultiExec(!app.multiExec);
    else if (id === "prevCommand" || id === "nextCommand") pane && paneActions.get(pane.id)?.jumpCommand(id === "prevCommand" ? -1 : 1);
    else if (id === "toggleSidebar") {
      app.sidebarOpen = !app.sidebarOpen;
      // It may have had the focus
      void tick().then(() => (document.activeElement === document.body ? focusTabContent() : undefined));
    }
    else if (id === "togglePanels") {
      if (tab?.kind === "ssh") tab.sidePanel = !tab.sidePanel;
      else app.sidebarOpen = !app.sidebarOpen;
    } else if (id === "lock") lockVault();
    else if (id === "settings") app.settingsOpen = true;
    else if (id === "fontBigger") zoomFont(1);
    else if (id === "fontSmaller") zoomFont(-1);
    else if (id === "fontReset") zoomFont(0);
    else if (id === "clipboardHistory") toggleDrawer("clipboard");
    else if (id === "nextWaitingAgent") focusNextAgent("blocked");
    else if (id === "agentJumpBack") jumpBack();
    else if (id === "showProjects") showProjects();
    else if (id === "gitChanges") runAction(id);
    else if (id === "leader") keyMenuOpen = true;
    else if (id === "palette" || id === "shortcutList") {
      // From the key menu; the keys themselves toggle in onKey
      paletteMode = id === "palette" ? "commands" : "shortcuts";
      app.paletteOpen = true;
    }
  }

  /**
   * Browser-specific shortcuts (Save/Print/Reload) are blocked;
   * Ctrl+Shift+R is blocked in the terminal too, so WebView2 doesn't reload the page and drop sessions.
   * stopPropagation is not called, so an open text editor (Ctrl+S) can get the event.
   * Only with Ctrl/Cmd: Alt alone (macOS Option) types characters such as ß or ®.
   */
  function blockBrowserKeys(e: KeyboardEvent, inTerminal: boolean): void {
    if (!e.ctrlKey && !e.metaKey) return;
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
    if (rdpMonitorParams) return;
    const el = e.target as HTMLElement | null;
    const editable = el?.closest("input, textarea, [contenteditable='true']") && !el.closest(".xterm");
    if (!editable) e.preventDefault();
  }
</script>

<svelte:window oncontextmenu={nativeMenu} onkeydowncapture={onKey} onmousedowncapture={touch} onwheelcapture={touch} ontouchstartcapture={touch} />

{#if rdpMonitorParams}
  <DesktopMonitorWindow {...rdpMonitorParams} />
{:else}
<!-- While locked the app is not unmounted (terminals and sessions keep running), only hidden and made inert -->
<div class="flex h-screen flex-col bg-page text-fg {locked ? 'invisible' : ''}" inert={locked}>
  <div class="relative flex min-h-0 flex-1">
    {#if app.sidebarOpen && !tabWindow}<Sidebar />{/if}
    <div class="flex min-w-0 flex-1 flex-col">
      <TabBar onenter={() => void focusTabContent(true)} />
      <div class="relative flex min-h-0 flex-1">
        <main class="relative min-w-0 flex-1">
      {#if !app.activeId && !tabWindow}<Home />{/if}
      <!-- Tabs are hidden but not removed: terminals survive tab switches -->
      {#each app.tabs as tab (tab.id)}
        <div class="absolute inset-0 outline-none {tab.id === app.activeId ? '' : 'invisible'}" inert={tab.id !== app.activeId} data-tab-panel={tab.id} tabindex="-1">
          {#if tab.kind === "local" || tab.kind === "ssh" || tab.kind === "serial" || tab.kind === "telnet"}
            <TerminalTab {tab} />
          {:else if tab.kind === "sftp"}
            {#if tab.connId && tabStatus(tab) === "connected"}
              <div class="flex h-full flex-col">
                {#if tab.offerSave}<div class="toolbar"><SaveOffer {tab} /></div>{/if}
                <div class="min-h-0 flex-1">
                  {#key tab.connId}
                    <FileManager
                      connId={tab.connId}
                      bookmarkScope={tab.req?.profileId ?? (tab.req ? JSON.stringify([tab.req.host, tab.req.port, tab.req.username]) : "")}
                      layout="dual"
                      initialPaths={tab.fmPaths}
                      onpath={(side, p) => (tab.fmPaths = { ...tab.fmPaths, [side]: p })}
                    />
                  {/key}
                </div>
              </div>
            {:else}
              <div class="grid h-full place-items-center text-sm text-muted">
                {#if tab.reconnect}
                  <ReconnectBar {tab} />
                {:else if tab.connecting}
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
          {:else if tab.kind === "ftp" || tab.kind === "s3" || tab.kind === "webdav"}
            {@const fmProto = tab.kind}
            {@const fmProfileId = tab.ftpReq?.profileId ?? tab.s3Req?.profileId ?? tab.webdavReq?.profileId}
            {@const fmScope =
              fmProfileId ??
              (tab.ftpReq
                ? JSON.stringify([tab.ftpReq.protocol, tab.ftpReq.host, tab.ftpReq.port, tab.ftpReq.username])
                : tab.s3Req
                  ? JSON.stringify(["s3", tab.s3Req.endpoint, tab.s3Req.region, tab.s3Req.bucket ?? "", tab.s3Req.accessKey])
                  : tab.webdavReq
                    ? JSON.stringify([tab.webdavReq.tls ? "webdavs" : "webdav", tab.webdavReq.host, tab.webdavReq.port, tab.webdavReq.basePath ?? "", tab.webdavReq.username])
                    : "")}
            {#if tab.connId && tabStatus(tab) === "connected"}
              <div class="flex h-full flex-col">
                {#if tab.offerSave}<div class="toolbar"><SaveOffer {tab} /></div>{/if}
                <div class="min-h-0 flex-1">
                  {#key tab.connId}
                    <FileManager
                      connId={tab.connId}
                      protocol={fmProto}
                      bookmarkScope={fmScope}
                      layout="dual"
                      initialPaths={tab.fmPaths}
                      onpath={(side, p) => (tab.fmPaths = { ...tab.fmPaths, [side]: p })}
                    />
                  {/key}
                </div>
              </div>
            {:else}
              <div class="grid h-full place-items-center text-sm text-muted">
                {#if tab.reconnect}
                  <ReconnectBar {tab} />
                {:else if tab.connecting}
                  <span class="flex items-center gap-2"><Icon name="refresh" class="animate-spin" />{t("app.connecting")}</span>
                {:else}
                  {@const profile = app.profiles.find((p) => p.id === fmProfileId)}
                  <div class="flex max-w-md flex-col items-center gap-3 px-6 text-center">
                    <span class="flex items-center gap-2"><Icon name="unplug" class="text-danger" />{t("app.disconnected")}</span>
                    {#if tab.lastError}<p class="text-xs break-words text-fg-2 select-text">{tab.lastError}</p>{/if}
                    <div class="flex flex-wrap justify-center gap-2">
                      <button
                        type="button"
                        class="btn btn-primary"
                        onclick={() => (tab.kind === "s3" ? connectS3Tab(tab) : tab.kind === "webdav" ? connectWebDavTab(tab) : connectFtpTab(tab))}
                      >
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
          {:else if tab.kind === "vnc" || tab.kind === "rdp"}
            {#await import("./components/DesktopTab.svelte")}
              <p class="empty">{t("common.loading")}</p>
            {:then { default: DesktopTab }}
              <DesktopTab {tab} />
            {:catch error}
              <p role="alert" class="empty text-danger">{errorText(error)}</p>
            {/await}
          {:else}
            <ForwardsView connections={liveConnections()} />
          {/if}
        </div>
      {/each}
    </main>
    <!-- Docked at the end edge: TerminalTab's file panel is at the start edge, so they never overlap (LTR or RTL).
         With too little room the drawer floats over the main content instead (Drawer.svelte). -->
    {#if drawer.open}
      {#key drawer.open}
        <Drawer title={t(DRAWER_TITLE[drawer.open], { version })} onclose={() => closeDrawer()}>
          {#if drawer.open === "snippets"}
            <SnippetsPanel
              onRun={(command, execute, name, opts) => runSnippet(command, execute, name, opts).then(() => app.focusSeq++)}
            />
          {:else if drawer.open === "history"}
            <HistoryPanel />
          {:else if drawer.open === "clipboard"}
            <ClipboardPanel />
          {:else if drawer.open === "transfers"}
            {#each transferConns as connId (connId)}
              <h3 class="px-3 pt-2 text-xs font-medium text-fg-2" dir="auto">{app.connections[connId]?.label ?? connId}</h3>
              <TransferList {connId} />
            {:else}
              <p class="p-3 text-sm text-muted">{t("drawer.noTransfers")}</p>
            {/each}
          {:else if drawer.open === "connections"}
            <ul class="p-1 text-sm">
              {#each liveSessions() as s (s.id)}
                {@const meta = getProtocolMeta(s.protocol)}
                <li class="flex items-center gap-1.5 rounded-md py-1 ps-2 pe-1 hover:bg-wash">
                  <Icon name={meta.icon} size={13} class="text-success" />
                  <span class="shrink-0 rounded bg-wash px-1 text-[10px] leading-4 font-medium uppercase text-muted">{meta.badge}</span>
                  <span class="min-w-0 flex-1 truncate font-mono text-xs" dir="ltr">{s.label}</span>
                  {#if confirmDisconnect === s.id}
                    <!-- Focus moves to Cancel when the confirm appears: the safe choice, and the clicked button is gone -->
                    <button type="button" class="btn btn-xs" {@attach (el) => el.focus()} onclick={() => endConfirm(s.id)}>
                      {t("common.cancel")}
                    </button>
                    <button type="button" class="btn btn-xs btn-danger" onclick={() => void disconnect(s)}>
                      {t("drawer.disconnectConfirm")}
                    </button>
                  {:else}
                    <button
                      type="button"
                      class="btn btn-ghost btn-xs"
                      aria-label={t("drawer.showTabFor", { name: s.label })}
                      onclick={() => showSession(s)}
                    >
                      {t("drawer.showTab")}
                    </button>
                    <button
                      type="button"
                      class="btn-icon size-6 hover:text-danger"
                      data-disconnect={s.id}
                      aria-label={t("drawer.disconnectFor", { name: s.label })}
                      title={t("drawer.disconnect")}
                      onclick={() => (confirmDisconnect = s.id)}
                    >
                      <Icon name="unplug" size={13} />
                    </button>
                  {/if}
                </li>
              {:else}
                <li class="p-2 text-muted">{t("drawer.noConnections")}</li>
              {/each}
            </ul>
          {:else}
            <!-- Plain text: Svelte escapes it, HTML is not interpreted -->
            <pre class="p-3 font-sans text-xs leading-5 whitespace-pre-wrap text-fg-2 select-text">{plainNotes(whatsNew)}</pre>
            <div class="px-3 pb-3">
              <button
                type="button"
                class="btn btn-ghost btn-xs"
                onclick={() => api.openExternalUrl(releaseUrl(version)).catch((e) => toast(errorText(e), "error"))}
              >
                {t("drawer.viewReleaseNotes")}
              </button>
            </div>
          {/if}
        </Drawer>
      {/key}
    {/if}
      </div>
    </div>
  </div>
  <ExternalEditList />
  <StatusBar />
</div>

{#if app.editor}
  {#await import("./components/ProfileDialog.svelte") then { default: ProfileDialog }}
    <ProfileDialog
      profile={app.editor.profile}
      draft={app.editor.draft}
      onsaved={app.editor.onSaved}
      onclose={() => (app.editor = null)}
    />
  {:catch error}
    <Modal open title={t("common.toastError")} onclose={() => (app.editor = null)}>
      <p role="alert">{errorText(error)}</p>
    </Modal>
  {/await}
{/if}
<CommandPalette bind:open={app.paletteOpen} bind:mode={paletteMode} onshortcut={runShortcut} />
<KeyMenu bind:this={keyMenu} bind:open={keyMenuOpen} onshortcut={runShortcut} onfocuscontent={focusTabContent} />
{#if settingsLoaded}
  {#await import("./components/SettingsDialog.svelte") then { default: SettingsDialog }}
    <SettingsDialog />
  {:catch error}
    <Modal bind:open={app.settingsOpen} title={t("common.toastError")} onclose={() => (settingsLoaded = false)}>
      <p role="alert">{errorText(error)}</p>
    </Modal>
  {/await}
{/if}
<SshConfigImport bind:open={app.sshImportOpen} onImported={loadProfiles} />
<KnownHostsDialog bind:open={app.knownHostsOpen} />
<ConnectDialogs />
<GitDialogs />
<ProjectRecipeDialogs />
{#if !locked && !tabWindow && brokerState.pendingPrompt}
  {@const prompt = brokerState.pendingPrompt}
  {#await import("./components/BrokerApprovalDialog.svelte") then { default: BrokerApprovalDialog }}
    <BrokerApprovalDialog
      {prompt}
      ondecide={(decision) =>
        void respondBrokerApproval(prompt.requestId, decision).catch((e) => toast(errorText(e), "error"))}
    />
  {/await}
{/if}
{#if !locked && brokerState.activityOpen}
  {#await import("./components/BrokerActivityModal.svelte") then { default: BrokerActivityModal }}
    <BrokerActivityModal open={brokerState.activityOpen} onclose={() => (brokerState.activityOpen = false)} />
  {/await}
{/if}
<Toasts />
<div class="sr-only" role="status">{agentNews}</div>
{#if locked}<LockScreen />{/if}
{/if}
