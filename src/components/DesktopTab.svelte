<script lang="ts">
  import { tick, onDestroy, onMount, untrack } from "svelte";
  import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { save as saveFile } from "@tauri-apps/plugin-dialog";
  import {
    api,
    onRdpCapabilities,
    onRdpClipboard,
    onRdpCursor,
    onRdpMonitorsClosed,
    onRdpStats,
    rdpDrawn,
    grabDesktopKeyboard,
    onVncClipboard,
    onVncStats,
    type MonitorInfo,
  } from "../lib/api";
  import {
    app,
    ask,
    attachDesktopFrameSink,
    closeUnconnected,
    connectRdpTab,
    connectVncTab,
    desktopSizes,
    disconnectDesktopTab,
    getRdpCapabilities,
    rdpMonitorInputs,
    setDesktopOverrides,
    setDesktopSize,
    setDesktopViewOnly,
    tabStatus,
    type Tab,
  } from "../lib/app.svelte";
  import { DesktopAudioPlayer } from "../lib/desktopAudio";
  import { cursorEventToCss, rgbaToCssCursor, type RdpCursorEvent } from "../lib/desktopCursor";
  import {
    CONTEXT_RESTORE_MS,
    DesktopCanvasRenderer,
    desktopPreviews,
    FrameTiming,
    orderedFrames,
    scaleForPixelRatio,
  } from "../lib/desktopRenderer";
  import { isRtl, t } from "../lib/i18n.svelte";
  import { serializeRdpFile } from "../lib/rdpFile";
  import {
    codeToRdpScancode,
    isLocalShortcut,
    isLockKey,
    RDP_ALT_F4,
    RDP_ALT_TAB,
    RDP_CTRL_ALT_DEL,
    RDP_CTRL_SHIFT_ESC,
    RDP_PRINT_SCREEN,
    RDP_SUPER,
    RDP_WIN_D,
    RDP_WIN_L,
    RDP_WIN_R,
    type RdpScancode,
  } from "../lib/rdpScancodes";
  import { actionKeys, leaderSequence, type ActionId } from "../lib/leaderKeys";
  import { desktopWheelSpeed, isMac, keyHint, onWindows, settings } from "../lib/settings.svelte";
  import { moveTabToWindow } from "../lib/tabWindows.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import { recordClip } from "../lib/clipboard.svelte";
  import {
    decodeVncFrame,
    yuvPlanesToRgba,
    domButtonsToVncMask,
    KeyGate,
    jpegSize,
    keyEventToKeysym,
    mapSlicePoint,
    rdpWheelEvents,
    WheelAccumulator,
    XK_ALT_L,
    XK_CTRL_L,
    XK_DELETE,
    XK_SUPER_L,
  } from "../lib/vncKeys";
  import { tabWindow } from "../lib/windowRole";
  import { windowView } from "../lib/windowView.svelte";
  import { addViewItems, viewItem, type ActionItem } from "./actions";
  import ContextMenu, { closedByPress, type MenuItem } from "./ContextMenu.svelte";
  import SaveOffer from "./SaveOffer.svelte";
  import DesktopWallModal from "./DesktopWallModal.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import ScreenshotAnnotator from "./ScreenshotAnnotator.svelte";

  type ScaleMode = "auto" | "fit" | "stretch" | "1:1" | "zoom";
  type PopoverKind = "resolution" | "scale" | "stats";
  type MenuKind = "keys" | "clipboard" | "capture";
  type PrimarySlice = { ox: number; oy: number; vw: number; vh: number };

  const POPOVER_WIDTH: Record<PopoverKind, number> = {
    resolution: 240,
    scale: 256,
    stats: 288,
  };
  const MAX_RECONNECT_ATTEMPTS = 6;
  /** The channels open shortly after connecting; what is missing after this time is not offered by the server */
  const CAPABILITY_WAIT_MS = 8_000;
  /** A session that ended sooner may be a refused password: signing in again and again could lock the account */
  const EARLY_DROP_MS = 10_000;
  /** Only a session that lasted this long gives the reconnect attempts back */
  const STABLE_SESSION_MS = 60_000;
  const WS_MAX_RETRIES = 8;
  const WS_RETRY_BASE_MS = 250;
  const WS_RETRY_MAX_MS = 5000;

  const RESOLUTION_PRESETS: readonly [number, number][] = [
    [1280, 720],
    [1600, 900],
    [1920, 1080],
    [2560, 1440],
    [3840, 2160],
  ];
  const DPI_OPTIONS = [100, 125, 150, 175, 200] as const;

  let { tab }: { tab: Tab } = $props();

  let rootEl: HTMLDivElement | undefined = $state();
  let viewportEl: HTMLDivElement | undefined = $state();
  let force2d = $state(false);
  const isRdp = $derived(tab.kind === "rdp");
  let canvasEl: HTMLCanvasElement | undefined = $state();
  /**
   * VNC sends characters, so dead keys and input methods must compose them here: only a text field does that.
   * shortcut: not on macOS, whose text fields answer a held key with the accent popup instead of repeats; use it there
   * too once the app sets ApplePressAndHoldEnabled to false.
   */
  const composesText = untrack(() => !isRdp) && !isMac();
  let imeEl: HTMLTextAreaElement | undefined = $state();

  const status = $derived(tabStatus(tab));
  const connected = $derived(status === "connected" && !!tab.connId);
  const desktopTabs = $derived(app.tabs.filter((t) => t.kind === "rdp" || t.kind === "vnc"));
  const target = $derived.by(() => {
    if (tab.rdpReq) {
      const hostPort = tab.rdpReq.port === 3389 ? tab.rdpReq.host : `${tab.rdpReq.host}:${tab.rdpReq.port}`;
      return tab.rdpReq.username ? `${tab.rdpReq.username}@${hostPort}` : hostPort;
    }
    if (tab.vncReq) {
      return tab.vncReq.port === 5900 ? tab.vncReq.host : `${tab.vncReq.host}:${tab.vncReq.port}`;
    }
    return tab.title;
  });
  const jumpProfileId = $derived(tab.rdpReq?.jumpProfileId ?? tab.vncReq?.jumpProfileId ?? null);
  const jumpProfile = $derived(jumpProfileId ? app.profiles.find((p) => p.id === jumpProfileId) : undefined);
  const profileId = $derived(tab.rdpReq?.profileId ?? tab.vncReq?.profileId ?? null);
  const profile = $derived(profileId ? app.profiles.find((p) => p.id === profileId) : undefined);

  const initialScaleMode = untrack<ScaleMode>(() => {
    const fixedRes =
      tab.kind !== "rdp" ||
      !!tab.rdpReq?.width ||
      !!tab.rdpReq?.height ||
      !!profile?.rdpWidth ||
      !!profile?.rdpHeight;
    return fixedRes ? "fit" : "auto";
  });

  // Display & scaling state
  let scaleMode = $state<ScaleMode>(initialScaleMode);
  let zoomLevel = $state(1);
  // RDP desktops in Auto mode are as large as the viewport in physical pixels; VNC has no DPI, so it stays in CSS pixels
  let pixelRatio = $state(untrack(() => (isRdp && window.devicePixelRatio) || 1));
  let dpiScale = $state(
    untrack(
      () =>
        tab.rdpReq?.scaleFactor ??
        profile?.rdpScaleFactor ??
        (initialScaleMode === "auto" ? scaleForPixelRatio(100, 1, pixelRatio, DPI_OPTIONS) : 100),
    ),
  );
  let dpiChanged = false;
  let lastSize: { width: number; height: number } | null = null;
  /** The size set in the profile or chosen in the menu; it comes back after several monitors */
  let fixedSize = untrack(() => (tab.rdpReq?.width && tab.rdpReq.height ? { width: tab.rdpReq.width, height: tab.rdpReq.height } : null));
  let fbWidth = $state(0);
  let fbHeight = $state(0);
  let viewW = $state(0);
  let viewH = $state(0);
  let customW = $state(1920);
  let customH = $state(1080);

  // Input & session controls
  let viewOnly = $state(untrack(() => tab.rdpReq?.viewOnly ?? tab.vncReq?.viewOnly ?? false));
  let keyboardGrab = $state(true);
  let unicodeInput = $state(false);
  let clipboardSync = $state(untrack(() => tab.rdpReq?.clipboard ?? tab.desktopOverrides?.clipboard ?? profile?.rdpClipboard ?? true));
  let audioMuted = $state(false);
  const audioPlayer = new DesktopAudioPlayer();
  let captured = $state(false);
  let vncCursor = $state("crosshair");
  let rdpCursor = $state.raw<RdpCursorEvent | null>(null);
  const remoteCursor = $derived(!isRdp ? vncCursor : rdpCursor ? cursorEventToCss(rdpCursor, scaleMode === "auto" ? pixelRatio : 1) : "default");
  let needsLockSync = false;

  // Capabilities
  let dispReady = $state(false);
  const canResize = $derived(isRdp || (dispReady && !viewOnly));
  let cliprdrReady = $state(false);
  let capsSettled = $state(false);
  const noResize = $derived(isRdp && capsSettled && !dispReady);

  // Multi-monitor
  let monitors = $state<MonitorInfo[]>([]);
  let monitorsLoading = $state(false);
  let selectedMonitorIndices = $state<number[]>([]);
  let multiMonitorCount = $state(1);
  let primarySlice = $state<PrimarySlice | null>(null);
  let yuvRgba: Uint8Array | undefined;
  let fbCanvas: HTMLCanvasElement | null = null;
  let fbCtx: CanvasRenderingContext2D | null = null;
  let canvasCtx: CanvasRenderingContext2D | null = null;
  let canvasCtxOwner: HTMLCanvasElement | null = null;
  let renderer: DesktopCanvasRenderer | null = null;
  let rendererOwner: HTMLCanvasElement | null = null;
  let pendingMove: { clientX: number; clientY: number; buttons: number } | null = null;
  let moveRafId: number | null = null;

  // Fullscreen & floating bar
  let fullscreen = $state(false);
  let barPinned = $state(false);
  let barVisible = $state(false);
  let barEl = $state<HTMLDivElement | null>(null);

  // Popovers & menus
  let openPopover = $state<PopoverKind | null>(null);
  let popoverAnchor = $state<{ left: number; top: number }>({ left: 8, top: 38 });
  let popoverOpener: HTMLElement | null = null;
  let suppressNextCanvasClick = false;
  let activeMenu = $state<{ kind: MenuKind; x: number; y: number; items: MenuItem[]; opener: HTMLElement } | null>(null);
  let annotateImageUrl = $state<string | null>(null);
  let wallOpen = $state(false);
  let lastActivityAt = Date.now();

  // Disconnect & Auto-Reconnect
  let manualDisconnect = $state(false);
  let autoReconnect = $state(untrack(() => profile?.rdpAutoReconnect ?? false));
  let reconnectCountdown = $state(0);
  let reconnectAttempt = 0;
  /** How long the last session lasted; Infinity: there was none yet, so its end says nothing about the password */
  let sessionMs = Infinity;
  let reconnectTimer: ReturnType<typeof setInterval> | null = null;

  // Recording
  let recording = $state(false);
  let recordSecs = $state(0);
  let nativeRecording = false;
  let recordingPath = "";
  let finishBrowserRecording: (() => Promise<void>) | null = null;
  let pendingStop: Promise<void> | null = null;
  let recordTimer: ReturnType<typeof setInterval> | null = null;

  // Live session stats
  let durationSecs = $state(0);
  let fps = $state(0);
  let bytesPerSec = $state(0);
  let codecName = $state<string | null>(null);
  let hwDecode = $state(false);
  let hasBackendStats = $state(false);
  let serverFps = $state(0);
  let gfxBytesPerSec = $state(0);
  let vncQuality = $state<string | null>(null);
  /** Quality the user fixed for this VNC session; "auto" follows the link speed */
  let vncQualityMode = $state<"auto" | "lossless" | "high" | "low">(untrack(() => tab.desktopOverrides?.vncQuality ?? "auto"));
  const VNC_QUALITY_MODES = ["auto", "lossless", "high", "low"] as const;
  let latencyMs = $state(0);
  let jitterMs = $state(0);
  let latencyPercentiles = $state<number[]>([]);
  let readQueue: ReturnType<typeof orderedFrames>["stats"] | undefined;
  let queueStats = $state<ReturnType<NonNullable<typeof readQueue>>>();
  let streamDrops = $state(0);
  const timing = new FrameTiming();
  let engine = $state("");
  let previewRevision = 0;
  let bytesInWindow = 0;

  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  const heldKeys = new Map<string, number>();
  let dragPoint: { x: number; y: number } | null = null;
  let online = $state(true);
  let recordingBusy = $state(false);
  const heldRdpKeys = new Map<string, RdpScancode>();
  const heldUnicodeKeys = new Map<string, string>();
  const pointerButtons = (b: number) => (isRdp ? b & 0x1f : domButtonsToVncMask(b));

  function clampEven(n: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, Math.round(n / 2) * 2));
  }

  /** The remote desktop size that fills a viewport of w×h CSS pixels */
  function autoSize(w: number, h: number): { width: number; height: number } {
    return { width: clampEven(w * pixelRatio, 640, 8192), height: clampEven(h * pixelRatio, 480, 8192) };
  }

  function formatDuration(totalSecs: number): string {
    const h = Math.floor(totalSecs / 3600);
    const m = Math.floor((totalSecs % 3600) / 60);
    const s = totalSecs % 60;
    const pad = (v: number) => String(v).padStart(2, "0");
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
  }

  function formatRecordTime(totalSecs: number): string {
    const m = Math.floor(totalSecs / 60);
    const s = totalSecs % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function formatBandwidth(bps: number): string {
    if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MiB/s`;
    if (bps >= 1024) return `${(bps / 1024).toFixed(1)} KiB/s`;
    return `${bps} B/s`;
  }

  const scaleLabel = $derived.by(() => {
    if (scaleMode === "auto") return t("desktop.scaleAuto");
    if (scaleMode === "fit") return t("desktop.scaleFit");
    if (scaleMode === "stretch") return t("desktop.scaleStretch");
    if (scaleMode === "1:1") return "1:1";
    return `${Math.round(zoomLevel * 100)}%`;
  });

  const displayW = $derived(primarySlice ? primarySlice.vw : fbWidth);
  const displayH = $derived(primarySlice ? primarySlice.vh : fbHeight);

  const canvasStyle = $derived.by(() => {
    const parts: string[] = [];
    const cursor = viewOnly ? "default" : remoteCursor;
    parts.push(`cursor: ${cursor}`);

    if (scaleMode === "stretch") {
      parts.push("width: 100%", "height: 100%");
    } else if (scaleMode === "1:1") {
      const w = displayW || 800;
      const h = displayH || 600;
      parts.push(`width: ${w}px`, `height: ${h}px`);
    } else if (scaleMode === "zoom") {
      const w = Math.max(1, Math.round((displayW || 800) * zoomLevel));
      const h = Math.max(1, Math.round((displayH || 600) * zoomLevel));
      parts.push(`width: ${w}px`, `height: ${h}px`);
    } else if (viewW > 0 && viewH > 0 && displayW > 0 && displayH > 0) {
      const scale = Math.min(viewW / displayW, viewH / displayH);
      const dw = Math.max(1, Math.round(displayW * scale));
      const dh = Math.max(1, Math.round(displayH * scale));
      parts.push(`width: ${dw}px`, `height: ${dh}px`);
    } else if (displayW > 0 && displayH > 0) {
      parts.push(`aspect-ratio: ${displayW} / ${displayH}`);
    }
    return parts.join("; ");
  });

  const viewportScrollable = $derived(scaleMode === "1:1" || scaleMode === "zoom");

  function clearReconnectTimer(): void {
    if (reconnectTimer) {
      clearInterval(reconnectTimer);
      reconnectTimer = null;
    }
    reconnectCountdown = 0;
  }

  function clearResizeTimer(): void {
    if (resizeTimer) {
      clearTimeout(resizeTimer);
      resizeTimer = null;
    }
  }

  function reconnect(fromAuto = false): void {
    if (isRdp) audioPlayer.unlock();
    manualDisconnect = false;
    if (!fromAuto) reconnectAttempt = 0;
    clearReconnectTimer();
    void (isRdp ? connectRdpTab(tab) : connectVncTab(tab));
  }

  async function disconnect(): Promise<void> {
    manualDisconnect = true;
    clearReconnectTimer();
    clearResizeTimer();
    releasePointer();
    await stopRecording();
    releaseHeldKeys();
    if (isRdp && tab.connId && multiMonitorCount > 1) {
      api.desktopCloseMonitorWindows(tab.connId).catch(() => {});
    }
    multiMonitorCount = 1;
    primarySlice = null;
    yuvRgba = undefined;
    fbCanvas = null;
    fbCtx = null;
    dispReady = false;
    cliprdrReady = false;
    openPopover = null;
    activeMenu = null;
    return disconnectDesktopTab(tab);
  }

  async function lockAndDisconnect(): Promise<void> {
    if (!isRdp || !connected || !tab.connId || viewOnly) return;
    const connId = tab.connId;
    manualDisconnect = true;
    clearReconnectTimer();
    clearResizeTimer();
    releasePointer();
    await stopRecording();
    releaseHeldKeys();
    if (tab.connId !== connId) return;
    try {
      await api.rdpLockAndDisconnect(connId);
      if (tab.connId === connId) await disconnectDesktopTab(tab);
    } catch (e) {
      if (tab.connId === connId) manualDisconnect = false;
      toast(errorText(e), "error");
    }
  }

  async function toggleViewOnly(): Promise<void> {
    const req = tab.rdpReq;
    const connId = tab.connId;
    if (connId && connected && engine !== "IronRDP" && (req?.microphone || req?.sharedFolder?.trim() || req?.printers || req?.smartcards)) {
      const ok = await ask<boolean>(
        { type: "confirm", title: t("desktop.viewOnly"), body: t("desktop.redirectReconnect"), action: t("app.reconnect") },
        tab.id,
      );
      if (!ok || !connected || tab.connId !== connId || app.vault === "locked") return;
      await disconnect();
      viewOnly = !viewOnly;
      setDesktopViewOnly(tab, viewOnly);
      if (untrack(() => app.vault) !== "locked" && app.tabs.some(item => item.id === tab.id)) reconnect();
      return;
    }
    if (!viewOnly) {
      releasePointer();
      releaseHeldKeys(true);
    }
    viewOnly = !viewOnly;
    setDesktopViewOnly(tab, viewOnly);
  }

  /** A toolbar tooltip with the command's keys; a focused screen keeps every key, so it also says how to release them */
  const tip = (label: string, id: ActionId): string =>
    keyHint(label, actionKeys(id)) + (captured && keyboardGrab && !viewOnly ? ` · ${t("desktop.releaseHint")}` : "");

  /** The commands of the palette and the key menu, for the desktop in view */
  function desktopItems(): ActionItem[] {
    if (app.activeId !== tab.id) return [];
    const item = (icon: IconName, label: string, run: () => void, action?: ActionId) => viewItem(t("profile.groupDesktop"), icon, label, run, action);
    return [
      item(fullscreen ? "minimize" : "maximize", t(fullscreen ? "desktop.exitFullscreen" : "desktop.fullscreen"), () => void toggleFullscreen(), "fullScreen"),
      item(viewOnly ? "eye" : "eye-off", t("desktop.viewOnly"), () => void toggleViewOnly(), "viewOnly"),
      ...(connected
        ? [
            item("image", t("desktop.screenshot"), () => void takeScreenshot(), "screenshot"),
            item("video", t(recording ? "desktop.recordStop" : "desktop.recordStart"), () => void (recording ? stopRecording() : startRecording())),
            ...(viewOnly ? [] : [item("zap", t("desktop.sendCtrlAltDel"), sendCtrlAltDel, "ctrlAltDel")]),
            isRdp
              ? item(audioMuted ? "volume-x" : "volume-2", t(audioMuted ? "desktop.audioUnmute" : "desktop.audioMute"), toggleAudioMute)
              : item("refresh", t("desktop.refresh"), requestRefresh),
            item("unplug", t("desktop.disconnect"), () => void disconnect(), "disconnectDesktop"),
          ]
        : []),
    ];
  }
  onMount(() => addViewItems(desktopItems));

  function sendCtrlAltDel(): void {
    void (isRdp ? sendRdpChord(RDP_CTRL_ALT_DEL) : sendKeyChord([XK_CTRL_L, XK_ALT_L, XK_DELETE]));
  }

  function toggleAudioMute(): void {
    audioMuted = !audioMuted;
    audioPlayer.setMuted(audioMuted);
  }

  $effect(() => {
    if (!isRdp || !connected || !tab.connId) return;
    const caps = getRdpCapabilities(tab.connId);
    dispReady = caps?.displayControl ?? false;
    cliprdrReady = caps?.clipboard ?? false;
  });

  $effect(() => {
    capsSettled = false;
    if (!isRdp || !connected || !tab.connId) return;
    const timer = setTimeout(() => (capsSettled = true), CAPABILITY_WAIT_MS);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    if (!isRdp || !connected || !tab.connId) return;
    const connId = tab.connId;
    void api.rdpSetAudioMuted(connId, audioMuted || app.vault === "locked").catch((e) => {
      if (tab.connId === connId && audioMuted) toast(errorText(e), "error");
    });
  });

  function cancelAutoReconnect(): void {
    manualDisconnect = true;
    clearReconnectTimer();
  }

  async function wakeHost(): Promise<void> {
    if (!profile?.wolMac) return;
    try {
      await api.wolWake(profile.wolMac);
      toast(t("desktop.wakeSent"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  // Sync initial dimensions & viewOnly from vncMeta when connection establishes
  $effect(() => {
    const meta = tab.vncMeta;
    const canvas = canvasEl;
    if (!meta) return;
    if (meta.width > 0 && meta.height > 0 && (fbWidth !== meta.width || fbHeight !== meta.height)) {
      fbWidth = meta.width;
      fbHeight = meta.height;
      customW = meta.width;
      customH = meta.height;
      if (!primarySlice && multiMonitorCount === 1) lastSize = { width: meta.width, height: meta.height };
    }
    if (canvas && meta.width > 0 && meta.height > 0) {
      const targetW = primarySlice ? primarySlice.vw : meta.width;
      const targetH = primarySlice ? primarySlice.vh : meta.height;
      if (!primarySlice && renderer && rendererOwner === canvas) {
        renderer.resize(targetW, targetH);
      } else if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
    }
    if (meta.viewOnly !== undefined) {
      viewOnly = meta.viewOnly;
    }
  });

  // Reset session-scoped state on unexpected disconnect
  $effect(() => {
    if (connected) return;
    dragPoint = null;
    cancelPendingMove();
    audioPlayer.close();
    disposeRenderer();
    dispReady = false;
    cliprdrReady = false;
    multiMonitorCount = 1;
    primarySlice = null;
    yuvRgba = undefined;
    fbCanvas = null;
    fbCtx = null;
    vncCursor = "crosshair";
    rdpCursor = null;
    stopRecording();
    heldKeys.clear();
    heldRdpKeys.clear();
    heldUnicodeKeys.clear();
  });

  // The backend drops input too while view-only is on; re-sent for every (re)connected session.
  $effect(() => {
    const connId = connected ? tab.connId : null;
    if (!connId) return;
    (isRdp ? api.rdpSetViewOnly : api.vncSetViewOnly)(connId, viewOnly).catch((e) => {
      if (tab.connId !== connId || !connected) return;
      toast(errorText(e), "error");
      if (viewOnly) void disconnect();
    });
  });

  $effect(() => {
    if (!isRdp || !connected || !tab.connId || multiMonitorCount < 2) return;
    void emit("rdp-monitor-input", { connId: tab.connId, keyboardGrab, unicodeInput, viewOnly }).catch(() => {});
  });

  // The quality the user fixed for this tab also applies after a reconnect
  $effect(() => {
    const connId = !isRdp && connected ? tab.connId : null;
    if (connId && untrack(() => vncQualityMode) !== "auto") untrack(() => void setVncQuality(vncQualityMode));
  });

  // Keep background sessions from changing the system clipboard.
  $effect(() => {
    if (!connected || !tab.connId) return;
    if (!isRdp) {
      if (app.vault === "locked") return;
      void api.vncSetClipboard(tab.connId, app.activeId === tab.id && clipboardSync && !viewOnly).catch((e) => toast(errorText(e), "error"));
      return;
    }
    const connId = tab.connId;
    if (app.vault === "locked") return;
    const active = app.activeId === tab.id;
    if (active && app.vault !== "unlocked") return;
    const enabled = active && untrack(() => clipboardSync);
    const leaving = (!active && untrack(() => clipboardSync && !viewOnly)) || undefined;
    void api.rdpSetClipboard(connId, enabled, leaving).catch((e) => {
      if (tab.connId === connId && connected && app.vault === "unlocked") toast(errorText(e), "error");
    });
  });

  // OS-level keyboard grab (Alt+Tab, Super) while the remote screen has focus, in a window or fullscreen
  let grabWarned = false;
  $effect(() => {
    const wantOsGrab = connected && keyboardGrab && !viewOnly && captured && app.vault !== "locked";
    if (!wantOsGrab) return;
    return grabDesktopKeyboard((e) => {
      if (grabWarned) return;
      grabWarned = true;
      toast(errorText(e), "error");
    });
  });

  // Idle timeout protection
  $effect(() => {
    if (!connected) return;
    lastActivityAt = Date.now();
    const timeoutMin = settings.desktopIdleTimeoutMin;
    if (timeoutMin <= 0) return;
    const timeoutMs = timeoutMin * 60_000;
    const iv = setInterval(() => {
      if (Date.now() - lastActivityAt >= timeoutMs) {
        if (settings.desktopIdleAction === "lock" && isRdp && !viewOnly) {
          // Locked once: the next activity starts the time again
          lastActivityAt = Infinity;
          void sendRdpChord(RDP_WIN_L).then((sent) => {
            if (sent) toast(t("desktop.lockRequested"), "info");
            else lastActivityAt = Date.now();
          });
        } else {
          disconnect();
          toast(t("desktop.idleTriggered"), "info");
        }
      }
    }, 15_000);
    return () => clearInterval(iv);
  });

  // Auto-reconnect on unexpected disconnect (bounded attempts, requires unlocked vault & network online)
  $effect(() => {
    if (connected) {
      manualDisconnect = false;
      clearReconnectTimer();
      const since = performance.now();
      return () => {
        sessionMs = performance.now() - since;
        if (sessionMs >= STABLE_SESSION_MS) reconnectAttempt = 0;
      };
    }
    const vaultUnlocked = app.vault === "unlocked";
    if (
      !manualDisconnect &&
      !tab.connecting &&
      autoReconnect &&
      tab.lastError &&
      !tab.sessionEnded &&
      sessionMs >= EARLY_DROP_MS &&
      reconnectAttempt < MAX_RECONNECT_ATTEMPTS &&
      vaultUnlocked &&
      online
    ) {
      if (!reconnectTimer) {
        const delay = Math.min(30, 3 * Math.pow(2, reconnectAttempt));
        reconnectCountdown = delay;
        reconnectTimer = setInterval(() => {
          if (manualDisconnect || app.vault !== "unlocked" || (typeof navigator !== "undefined" && navigator.onLine === false)) {
            clearReconnectTimer();
            return;
          }
          if (reconnectCountdown <= 1) {
            clearReconnectTimer();
            reconnectAttempt += 1;
            reconnect(true);
          } else {
            reconnectCountdown -= 1;
          }
        }, 1000);
      }
    } else {
      clearReconnectTimer();
    }
  });

  // Live session stats ticker while connected
  $effect(() => {
    if (!connected) {
      durationSecs = 0;
      fps = 0;
      bytesPerSec = 0;
      codecName = null;
      hwDecode = false;
      hasBackendStats = false;
      serverFps = 0;
      gfxBytesPerSec = 0;
      vncQuality = null;
      latencyMs = 0;
      jitterMs = 0;
      streamDrops = 0;
      latencyPercentiles = [];
      queueStats = undefined;
      timing.reset();
      bytesInWindow = 0;
      return;
    }
    const startedAt = Date.now();
    let sampledAt = startedAt;
    durationSecs = 0;
    const iv = setInterval(() => {
      durationSecs = Math.floor((Date.now() - startedAt) / 1000);
      const now = Date.now();
      const factor = 1000 / Math.max(1, now - sampledAt);
      sampledAt = now;
      fps = Math.round((renderer?.takePresentedFrames() ?? 0) * factor);
      bytesPerSec = Math.round(bytesInWindow * factor);
      bytesInWindow = 0;
      if (openPopover === "stats") {
        latencyPercentiles = timing.percentiles();
        queueStats = readQueue?.();
      }
      latencyMs = Math.round(timing.latencyMs);
      jitterMs = Math.round(timing.jitterMs);
    }, 1000);
    return () => clearInterval(iv);
  });

  // Dynamic resolution resize for RDPEDISP in Auto mode
  function sendAutoResize(force = false): void {
    if (!canResize || !connected || !tab.connId || scaleMode !== "auto" || applyingMultiMonitor || multiMonitorCount > 1) return;
    if (viewW < 320 || viewH < 240) return;
    const { width: targetW, height: targetH } = autoSize(viewW, viewH);
    if (!force && fbWidth > 0 && fbHeight > 0) {
      if (targetW === fbWidth && targetH === fbHeight) return;
      if (Math.abs(targetW - fbWidth) < 16 && Math.abs(targetH - fbHeight) < 16) return;
    }
    const resize = isRdp ? api.rdpResize(tab.connId, targetW, targetH, dpiScale) : api.vncResize(tab.connId, targetW, targetH);
    void resize.catch(e => toast(errorText(e), "error"));
  }

  $effect(() => {
    const _w = viewW;
    const _h = viewH;
    const _ready = dispReady;
    const _mode = scaleMode;
    const _conn = connected ? tab.connId : null;
    const _multi = multiMonitorCount;
    const _ratio = pixelRatio;
    clearResizeTimer();
    if (!canResize || !_conn || _mode !== "auto" || _multi > 1 || _w < 320 || _h < 240) return;
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      sendAutoResize(dpiChanged || (_ready && (fbWidth === 0 || fbHeight === 0)));
      dpiChanged = false;
    }, 350);
    return () => clearResizeTimer();
  });

  // When the window moves to a monitor with another scale, update the RDP DPI by the same ratio
  $effect(() => {
    if (!isRdp || typeof window.matchMedia !== "function") return;
    let ratio = window.devicePixelRatio || 1;
    let query: MediaQueryList | null = null;
    const watch = () => {
      query?.removeEventListener("change", onChange);
      query = window.matchMedia(`(resolution: ${ratio}dppx)`);
      query.addEventListener("change", onChange);
    };
    function onChange(): void {
      const next = window.devicePixelRatio || 1;
      if (next === ratio) return;
      const scale = scaleForPixelRatio(dpiScale, ratio, next, DPI_OPTIONS);
      ratio = next;
      watch();
      const rescaled = scale !== dpiScale;
      if (scaleMode === "auto" && multiMonitorCount === 1) {
        // The size changes by the same ratio: one resize request carries both
        dpiScale = scale;
        dpiChanged = rescaled;
      } else if (rescaled) void applyDpiScale(scale);
      pixelRatio = next;
    }
    watch();
    return () => query?.removeEventListener("change", onChange);
  });

  // The size a (re)connect starts with: what fills the viewport, or the last size chosen for this tab
  $effect(() => {
    const id = tab.id;
    if (!isRdp) return;
    desktopSizes.set(id, () => {
      if (scaleMode !== "auto") return lastSize && { ...lastSize, scaleFactor: dpiScale };
      if (!viewportEl || viewportEl.clientWidth < 320 || viewportEl.clientHeight < 240) return null;
      return { ...autoSize(viewportEl.clientWidth, viewportEl.clientHeight), scaleFactor: dpiScale };
    });
    return () => desktopSizes.delete(id);
  });

  // Observe viewport dimensions
  $effect(() => {
    const el = viewportEl;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      viewW = Math.round(entry.contentRect.width);
      viewH = Math.round(entry.contentRect.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  });

  function disposeRenderer(): void {
    if (renderer) {
      renderer.dispose();
      renderer = null;
    }
    rendererOwner = null;
  }

  function repaint(): void {
    // Unlocking asks for the whole picture itself
    if (!connected || !tab.connId || app.vault === "locked") return;
    if (isRdp) void api.rdpRepaint(tab.connId).catch((e) => toast(errorText(e), "error"));
    else requestRefresh();
  }

  /** This canvas cannot use WebGL (any more): a new one is drawn without it */
  function fallBackTo2d(): void {
    const connId = tab.connId;
    const focused = captured;
    force2d = true;
    void tick().then(() => {
      if (!canvasEl || !connId || connId !== tab.connId) return;
      if (focused) focusRemote();
      repaint();
    });
  }

  function getRenderer(): DesktopCanvasRenderer | null {
    if (!canvasEl) {
      disposeRenderer();
      return null;
    }
    if (rendererOwner !== canvasEl || !renderer) {
      disposeRenderer();
      renderer = new DesktopCanvasRenderer(canvasEl, force2d);
      if (renderer.needsFreshCanvas) {
        fallBackTo2d();
        return null;
      }
      renderer.setVisible(app.activeId === tab.id || recording);
      rendererOwner = canvasEl;
    }
    return renderer;
  }

  // A hidden tab uploads no pixel frames to the GPU and decodes no JPEG; once shown, or asked for a wall preview, it requests one full refresh.
  let hiddenStale = false;
  let previewUntil = 0;

  function dropWhileHidden(data: Uint8Array): boolean {
    if (app.activeId === tab.id || recording || performance.now() < previewUntil) return false;
    hiddenStale = true;
    bytesInWindow += data.byteLength;
    return true;
  }

  function catchUpHidden(): void {
    if (!hiddenStale || !connected || !tab.connId) return;
    hiddenStale = false;
    // A VNC session that was suppressed gets its full refresh when its output is turned on again
    if (!isRdp && suppressedConn === tab.connId) return;
    if (isRdp) void api.rdpRepaint(tab.connId).catch((e) => toast(errorText(e), "error"));
    else requestRefresh();
  }

  $effect(() => {
    const visible = app.activeId === tab.id || recording;
    renderer?.setVisible(visible);
    if (visible) untrack(catchUpHidden);
  });

  /** Quick tab switches should not toggle the server's output on and off. */
  const OUTPUT_HIDE_DELAY_MS = 3000;
  const OUTPUT_RETRY_MS = 1000;
  let disposedOutput = false;
  const outputShown = () =>
    app.vault !== "locked" && ((app.activeId === tab.id && windowView.shown) || recording || multiMonitorCount > 1);
  const sendOutputVisible = (connId: string, visible: boolean) =>
    (isRdp ? api.rdpSetOutputVisible : api.vncSetOutputVisible)(connId, visible);
  let suppressedConn: string | null = null;
  let outputTimer: ReturnType<typeof setTimeout> | null = null;

  /** While nothing shows this session the server stops sending frames (RDP Suppress Output; no VNC update requests). */
  function setOutput(shown: boolean): void {
    if (outputTimer) {
      clearTimeout(outputTimer);
      outputTimer = null;
    }
    const connId = tab.connId;
    if (!connId) return;
    if (shown) {
      if (suppressedConn === connId) {
        // A lost request would leave the session frozen: keep it marked so the next show retries.
        if (!isRdp) hiddenStale = false;
        void sendOutputVisible(connId, true).catch(() => {
          if (disposedOutput || !connected || tab.connId !== connId || suppressedConn !== null) return;
          suppressedConn = connId;
          // Retry shortly while the session is on screen (the control queue may have been full).
          if (!outputShown()) return;
          outputTimer = setTimeout(() => {
            outputTimer = null;
            if (tab.connId === connId && outputShown()) setOutput(true);
          }, OUTPUT_RETRY_MS);
        });
      }
      suppressedConn = null;
      return;
    }
    if (app.vault === "locked") {
      // The backend stopped the output when it locked, and takes no such command until it is unlocked
      suppressedConn = connId;
      return;
    }
    outputTimer = setTimeout(() => {
      outputTimer = null;
      if (tab.connId !== connId || suppressedConn === connId) return;
      suppressedConn = connId;
      void sendOutputVisible(connId, false).catch(() => {});
    }, OUTPUT_HIDE_DELAY_MS);
  }

  $effect(() => {
    if (!connected || !tab.connId) return;
    const shown = outputShown();
    untrack(() => setOutput(shown));
    return () => {
      if (outputTimer) clearTimeout(outputTimer);
      outputTimer = null;
    };
  });

  onDestroy(() => {
    disposedOutput = true;
    // The tab may move to another window with its live connection: the new view starts unsuppressed.
    if (suppressedConn) void sendOutputVisible(suppressedConn, true).catch(() => {});
    suppressedConn = null;
  });

  $effect(() => {
    const canvas = canvasEl;
    const id = tab.id;
    if (!canvas || !connected) return;
    const revisions = new WeakMap<HTMLCanvasElement, number>();
    desktopPreviews.set(id, (target) => {
      // The wall asks every 1.5 s; frames keep being drawn while it is open.
      previewUntil = performance.now() + 4000;
      if (app.activeId !== tab.id && !recording && multiMonitorCount <= 1) {
        // The wall shows this hidden session: keep frames coming until it stops asking.
        setOutput(true);
        setOutput(false);
      }
      catchUpHidden();
      if (revisions.get(target) === previewRevision) return;
      if (!canvas.width || !canvas.height) return;
      const ctx = target.getContext("2d");
      if (!ctx) return;
      renderer?.flush();
      const ratio = Math.min(target.width / canvas.width, target.height / canvas.height);
      const w = canvas.width * ratio;
      const h = canvas.height * ratio;
      ctx.clearRect(0, 0, target.width, target.height);
      ctx.drawImage(canvas, (target.width - w) / 2, (target.height - h) / 2, w, h);
      revisions.set(target, previewRevision);
    });
    let restoreTimer: ReturnType<typeof setTimeout> | undefined;
    const restore = () => {
      clearTimeout(restoreTimer);
      restoreTimer = undefined;
      disposeRenderer();
      repaint();
    };
    const lost = (e: Event) => {
      e.preventDefault();
      restoreTimer ??= setTimeout(fallBackTo2d, CONTEXT_RESTORE_MS);
    };
    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("webglcontextrestored", restore);
    return () => {
      clearTimeout(restoreTimer);
      desktopPreviews.delete(id);
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", restore);
    };
  });

  function getCanvasCtx(): CanvasRenderingContext2D | null {
    if (!canvasEl) {
      canvasCtx = null;
      canvasCtxOwner = null;
      return null;
    }
    if (canvasCtxOwner !== canvasEl || !canvasCtx) {
      canvasCtx = canvasEl.getContext("2d", { alpha: false });
      canvasCtxOwner = canvasEl;
    }
    return canvasCtx;
  }

  function makeFrameImageData(ctx: CanvasRenderingContext2D, rgba: Uint8Array, w: number, h: number): ImageData {
    if (typeof ImageData === "function" && rgba.buffer instanceof ArrayBuffer) {
      return new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength), w, h);
    }
    const img = ctx.createImageData(w, h);
    img.data.set(rgba);
    return img;
  }

  function ensureFb(minW: number, minH: number): CanvasRenderingContext2D | null {
    if (!fbCanvas) {
      fbCanvas = document.createElement("canvas");
      fbCanvas.width = Math.max(primarySlice ? primarySlice.ox + primarySlice.vw : 0, minW);
      fbCanvas.height = Math.max(primarySlice ? primarySlice.oy + primarySlice.vh : 0, minH);
      fbCtx = fbCanvas.getContext("2d", { alpha: false });
      return fbCtx;
    }
    if (fbCanvas.width < minW || fbCanvas.height < minH) {
      const nextW = Math.max(fbCanvas.width, minW);
      const nextH = Math.max(fbCanvas.height, minH);
      const copy = document.createElement("canvas");
      copy.width = fbCanvas.width;
      copy.height = fbCanvas.height;
      copy.getContext("2d", { alpha: false })?.drawImage(fbCanvas, 0, 0);
      fbCanvas.width = nextW;
      fbCanvas.height = nextH;
      fbCtx = fbCanvas.getContext("2d", { alpha: false });
      fbCtx?.drawImage(copy, 0, 0);
    }
    return fbCtx;
  }

  function blitPrimaryRect(rx: number, ry: number, rw: number, rh: number): void {
    if (!canvasEl || !fbCanvas || !primarySlice) return;
    const { ox, oy, vw, vh } = primarySlice;
    const ix1 = Math.max(rx, ox);
    const iy1 = Math.max(ry, oy);
    const ix2 = Math.min(rx + rw, ox + vw);
    const iy2 = Math.min(ry + rh, oy + vh);
    const bw = ix2 - ix1;
    const bh = iy2 - iy1;
    if (bw <= 0 || bh <= 0) return;
    if (canvasEl.width !== vw || canvasEl.height !== vh) {
      canvasEl.width = vw;
      canvasEl.height = vh;
    }
    const ctx = getCanvasCtx();
    if (!ctx) return;
    ctx.drawImage(fbCanvas, ix1, iy1, bw, bh, ix1 - ox, iy1 - oy, bw, bh);
    renderer?.schedulePresent();
  }

  function applyFrame(data: Uint8Array): void {
    const frame = decodeVncFrame(data);
    if (!frame) return;
    if (frame.op === 9) {
      vncCursor = frame.w && frame.h ? rgbaToCssCursor(frame.w, frame.h, frame.x, frame.y, frame.rgba) ?? "default" : "none";
      return;
    }
    if (frame.op === 4) {
      bytesInWindow += data.byteLength;
      audioPlayer.enqueue(frame.sampleRate, frame.channels, frame.bitsPerSample, frame.pcm);
      return;
    }
    previewRevision += 1;
    bytesInWindow += data.byteLength;
    if (!canvasEl) return;
    if (frame.op === 2) checkCopySource(frame.srcX, frame.srcY, frame.w, frame.h);

    const r = getRenderer();
    if (primarySlice && r && r.mode === "webgl2") {
      r.setCrop(primarySlice.ox, primarySlice.oy, primarySlice.vw, primarySlice.vh);
    } else if (!primarySlice && r && r.mode === "webgl2") {
      r.clearCrop();
    }

    if (primarySlice && (!r || r.mode !== "webgl2")) {
      if (frame.op === 3) {
        fbWidth = frame.w;
        fbHeight = frame.h;
        customW = frame.w;
        customH = frame.h;
        if (!fbCanvas) fbCanvas = document.createElement("canvas");
        fbCanvas.width = frame.w;
        fbCanvas.height = frame.h;
        fbCtx = fbCanvas.getContext("2d", { alpha: false });
        canvasEl.width = primarySlice.vw;
        canvasEl.height = primarySlice.vh;
        getCanvasCtx()?.clearRect(0, 0, canvasEl.width, canvasEl.height);
        setDesktopSize(tab, frame.w, frame.h);
        return;
      }

      if (frame.op === 1) {
        if (frame.w === 0 || frame.h === 0) return;
        const ctx = ensureFb(frame.x + frame.w, frame.y + frame.h);
        if (!ctx) return;
        ctx.putImageData(makeFrameImageData(ctx, frame.rgba, frame.w, frame.h), frame.x, frame.y);
        blitPrimaryRect(frame.x, frame.y, frame.w, frame.h);
        return;
      }

      if (frame.op === 5) {
        for (const tile of frame.rects) {
          const ctx = ensureFb(tile.x + tile.w, tile.y + tile.h);
          if (!ctx) continue;
          ctx.putImageData(makeFrameImageData(ctx, tile.rgba, tile.w, tile.h), tile.x, tile.y);
          blitPrimaryRect(tile.x, tile.y, tile.w, tile.h);
        }
        return;
      }

      if (frame.op === 6 || frame.op === 7) {
        const ctx = ensureFb(frame.x + frame.w, frame.y + frame.h);
        if (!ctx) return;
        yuvRgba = yuvPlanesToRgba(
          frame.w,
          frame.h,
          frame.yPlane,
          frame.uPlane,
          frame.vPlane,
          frame.chromaW,
          frame.chromaH,
          yuvRgba,
        );
        ctx.putImageData(makeFrameImageData(ctx, yuvRgba, frame.w, frame.h), frame.x, frame.y);
        blitPrimaryRect(frame.x, frame.y, frame.w, frame.h);
        return;
      }

      if (frame.op === 2) {
        if (frame.w === 0 || frame.h === 0) return;
        const ctx = ensureFb(Math.max(frame.srcX, frame.dstX) + frame.w, Math.max(frame.srcY, frame.dstY) + frame.h);
        if (!ctx || !fbCanvas) return;
        ctx.drawImage(fbCanvas, frame.srcX, frame.srcY, frame.w, frame.h, frame.dstX, frame.dstY, frame.w, frame.h);
        blitPrimaryRect(frame.dstX, frame.dstY, frame.w, frame.h);
      }
      return;
    }

    if (!r) return;

    if (frame.op === 3) {
      fbWidth = frame.w;
      fbHeight = frame.h;
      customW = frame.w;
      customH = frame.h;
      r.resize(frame.w, frame.h);
      setDesktopSize(tab, frame.w, frame.h);
      return;
    }

    if (frame.op === 1) {
      if (frame.w === 0 || frame.h === 0) return;
      if (canvasEl.width === 0 || canvasEl.height === 0) {
        fbWidth = Math.max(fbWidth, frame.x + frame.w);
        fbHeight = Math.max(fbHeight, frame.y + frame.h);
        r.resize(fbWidth, fbHeight);
      }
      r.putRect(frame.x, frame.y, frame.w, frame.h, frame.rgba);
      return;
    }

    if (frame.op === 5) {
      if (frame.rects.length === 0) return;
      if (canvasEl.width === 0 || canvasEl.height === 0) {
        for (const tile of frame.rects) {
          fbWidth = Math.max(fbWidth, tile.x + tile.w);
          fbHeight = Math.max(fbHeight, tile.y + tile.h);
        }
        r.resize(fbWidth, fbHeight);
      }
      r.putRects(frame.rects);
      return;
    }

    if (frame.op === 6 || frame.op === 7) {
      if (canvasEl.width === 0 || canvasEl.height === 0) {
        fbWidth = Math.max(fbWidth, frame.x + frame.w);
        fbHeight = Math.max(fbHeight, frame.y + frame.h);
        r.resize(fbWidth, fbHeight);
      }
      r.putYuvRect(
        frame.x,
        frame.y,
        frame.w,
        frame.h,
        frame.yPlane,
        frame.uPlane,
        frame.vPlane,
        frame.chromaW,
        frame.chromaH,
      );
      return;
    }

    if (frame.op === 2) {
      if (frame.w === 0 || frame.h === 0) return;
      r.copyRect(frame.srcX, frame.srcY, frame.dstX, frame.dstY, frame.w, frame.h);
    }
  }

  /** Tight JPEG tiles: the browser decodes them off the main thread; null for every other frame. */
  function decodeJpegFrame(data: Uint8Array) {
    if (typeof createImageBitmap !== "function") return null;
    const frame = decodeVncFrame(data);
    if (!frame || frame.op !== 8) return null;
    const size = jpegSize(frame.jpeg);
    if (size?.w !== frame.w || size.h !== frame.h) throw new Error("JPEG size mismatch");
    const blob = new Blob([frame.jpeg as Uint8Array<ArrayBuffer>], { type: "image/jpeg" });
    return createImageBitmap(blob).then((bitmap) => {
      if (frame.w !== bitmap.width || frame.h !== bitmap.height) {
        bitmap.close();
        throw new Error("JPEG size mismatch");
      }
      return Object.assign(() => {
        previewRevision += 1;
        bytesInWindow += data.byteLength;
        getRenderer()?.putImage(frame.x, frame.y, bitmap);
        timing.frame(performance.now());
      }, { close: () => bitmap.close() });
    });
  }

  $effect(() => {
    const id = tab.id;
    const conn = tab.connId;
    if (!conn || !canvasEl || !connected || app.vault === "locked") return;
    let cancelled = false;
    let refreshing = false;
    const orderedReceive = orderedFrames((data) => {
      applyFrame(data);
      if (data[0] !== 3) timing.frame(performance.now());
    }, decodeJpegFrame, (reason) => {
      if (cancelled || refreshing || conn !== tab.connId) return;
      refreshing = true;
      const refresh = async () => {
        if (isRdp) return api.rdpRepaint(conn);
        // In a dense JPEG stream, a full refresh at the same compression overflows the queue again: this one is lossless.
        await api.vncRequestRefresh(conn, true, reason !== "draw");
      };
      void refresh().catch(e => toast(errorText(e), "error")).finally(() => { refreshing = false; });
    });
    readQueue = orderedReceive.stats;
    function receiveFrame(data: Uint8Array, drawn?: () => void): void {
      if (data[0] === 4 || data[0] === 9) applyFrame(data);
      else if (data[0] === 3 || !dropWhileHidden(data)) return orderedReceive(data, drawn);
      drawn?.();
    }
    const detachSink = untrack(() => attachDesktopFrameSink(id, receiveFrame));
    let ws: WebSocket | null = null;
    let wsRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let wsRetries = 0;

    if (isRdp && typeof WebSocket !== "undefined") {
      const attach = (api as { rdpWsAttach?: (connId: string) => Promise<{ port: number; token: string }> }).rdpWsAttach;
      // If the socket drops, frames keep coming over the Tauri channel; reconnecting is retried with growing delays.
      const openWs = (): void => {
        wsRetryTimer = null;
        attach
          ?.(conn)
          ?.then(({ port, token }) => {
            if (cancelled || !port || !token) return;
            const sock = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
            sock.binaryType = "arraybuffer";
            const drawn = rdpDrawn(conn);
            sock.onopen = () => {
              if (cancelled || ws !== sock) return;
              if (wsRetries) streamDrops += 1;
              wsRetries = 0;
            };
            sock.onmessage = (ev) => {
              if (!cancelled && tab.connId === conn && ev.data instanceof ArrayBuffer) {
                const data = new Uint8Array(ev.data);
                receiveFrame(data, () => drawn(data.byteLength));
              }
            };
            sock.onclose = () => {
              if (cancelled || tab.connId !== conn || ws !== sock) return;
              ws = null;
              // The socket of an ended session closes before its closed event arrives
              void api.rdpRepaint(conn).catch((e) => {
                if (String(e) !== "err.rdp.notFound") toast(errorText(e), "error");
              });
              if (wsRetries < WS_MAX_RETRIES) {
                wsRetryTimer = setTimeout(openWs, Math.min(WS_RETRY_MAX_MS, WS_RETRY_BASE_MS * 2 ** wsRetries));
                wsRetries += 1;
              }
            };
            ws = sock;
          })
          .catch(() => {
            // Session closed or no server: the Tauri channel keeps carrying the frames
          });
      };
      openWs();
    }

    return () => {
      cancelled = true;
      readQueue = undefined;
      orderedReceive.dispose();
      if (wsRetryTimer) clearTimeout(wsRetryTimer);
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore close errors during teardown
        }
        ws = null;
      }
      detachSink();
    };
  });

  // Listen for remote clipboard, RDP capabilities/cursor, and fullscreen changes
  onMount(() => {
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    const track = (p: Promise<UnlistenFn>) => {
      p.then(
        (fn) => {
          if (disposed) fn();
          else unlisteners.push(fn);
        },
        () => {},
      );
    };

    if (isRdp) {
      track(listen<string>("rdp-record-failed", (e) => {
        if (!nativeRecording || tab.connId !== e.payload) return;
        if (recordTimer) clearInterval(recordTimer);
        recordTimer = null;
        nativeRecording = recording = false;
        recordingPath = "";
        recordSecs = 0;
        tellRecorded(null);
      }));
      track(listen<string>("rdp-monitor-activity", (e) => {
        if (tab.connId === e.payload) lastActivityAt = Date.now();
      }));
      void api.rdpEmbeddedEngine().then((name) => {
        engine = name;
        const r = tab.rdpReq;
        const ignored = r?.microphone || r?.sharedFolder?.trim() || r?.printers || r?.smartcards || r?.adminSession ||
          r?.startProgram?.trim() || r?.loadBalanceInfo?.trim() || r?.legacyTls;
        if (name === "IronRDP" && ignored) {
          toast(t("desktop.ironLimits"), "info");
        }
      }).catch(() => {});
      track(
        onRdpCapabilities((e) => {
          if (!tab.connId || e.connId !== tab.connId) return;
          dispReady = e.displayControl;
          cliprdrReady = e.clipboard;
        }),
      );
      track(
        onRdpStats((e) => {
          if (!tab.connId || e.connId !== tab.connId) return;
          hasBackendStats = true;
          serverFps = e.fps;
          gfxBytesPerSec = e.wireBytesPerSec;
          codecName = e.codec;
          hwDecode = e.hwDecode;
        }),
      );
      track(
        onRdpCursor((ev) => {
          if (!tab.connId || ev.connId !== tab.connId) return;
          rdpCursor = ev;
        }),
      );
      track(
        onRdpMonitorsClosed((e) => {
          if (!tab.connId || e.connId !== tab.connId || applyingMultiMonitor || multiMonitorCount === 1) return;
          multiMonitorCount = 1;
          primarySlice = null;
          yuvRgba = undefined;
          fbCanvas = null;
          fbCtx = null;
          const { width, height } = singleMonitorSize();
          api.rdpResize(e.connId, width, height, dpiScale).catch(() => {});
        }),
      );
    } else {
      track(listen<string>("vnc-clipboard-too-large", (e) => {
        if (tab.connId === e.payload && app.activeId === tab.id) toast(t("err.vnc.clipboardLimit"), "error");
      }));
      track(listen<string>("vnc-resize-rejected", (e) => {
        if (tab.connId !== e.payload) return;
        if (scaleMode === "auto") scaleMode = "fit";
        toast(t("err.rdp.monitorLayout"), "error");
      }));
      track(
        onVncStats((e) => {
          if (!tab.connId || e.connId !== tab.connId) return;
          hasBackendStats = true;
          serverFps = Math.round(e.fps);
          gfxBytesPerSec = e.wireBytesPerSec;
          codecName = e.encoding;
          vncQuality = e.quality;
          dispReady = e.canResize;
        }),
      );
    }
    const listenClipboard = isRdp ? onRdpClipboard : onVncClipboard;
    track(listenClipboard((e) => {
      const late = "late" in e && e.late === true;
      const allowed = () => clipboardSync && canSendClipboard(e.connId, late);
      if (!e.text || !allowed()) return;
      const written = () => recordClip(e.text, "desktop", tab.title);
      const writeNative = () => {
        if (!disposed && allowed()) {
          void api.desktopClipboardWrite(e.text).then(written, () => {});
        }
      };
      if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(e.text).then(written, writeNative);
      else writeNative();
    }));

    return () => {
      disposed = true;
      clearReconnectTimer();
      clearResizeTimer();
      releasePointer();
      stopRecording();
      audioPlayer.close();
      disposeRenderer();
      for (const fn of unlisteners) {
        try {
          fn();
        } catch {
          // ignore unlisten errors during teardown
        }
      }
      releaseHeldKeys();
    };
  });

  function mapPointerToRemote(clientX: number, clientY: number, dragging: boolean): { x: number; y: number } {
    if (!canvasEl) return { x: 0, y: 0 };
    const desktopW = fbWidth || canvasEl.width;
    const desktopH = fbHeight || canvasEl.height;
    const slice = primarySlice ?? { ox: 0, oy: 0, vw: desktopW, vh: desktopH };
    return mapSlicePoint(clientX, clientY, canvasEl.getBoundingClientRect(), slice, desktopW, desktopH, dragging);
  }

  function sendPointer(clientX: number, clientY: number, buttons: number, wheelDelta = 0, wheelX = 0): void {
    if (!connected || !tab.connId || viewOnly || !canvasEl) return;
    // The release of a drag is still part of it: it must land where the pointer is, not at the slice edge.
    const dragging = buttons !== 0 || dragPoint !== null;
    dragPoint = buttons ? { x: clientX, y: clientY } : null;
    const { x, y } = mapPointerToRemote(clientX, clientY, dragging);
    const connId = tab.connId;
    if (buttons) pressOption(connId);
    sendInput(() => (isRdp ? api.rdpPointer(connId, x, y, buttons, wheelDelta, wheelX || undefined) : api.vncPointer(connId, x, y, buttons)));
  }

  function cancelPendingMove(): void {
    pendingMove = null;
    if (moveRafId !== null) {
      cancelAnimationFrame(moveRafId);
      moveRafId = null;
    }
  }

  function flushPendingMove(): void {
    moveRafId = null;
    const move = pendingMove;
    pendingMove = null;
    if (move) {
      sendPointer(move.clientX, move.clientY, move.buttons);
    }
  }

  function onMouseMove(e: MouseEvent): void {
    lastActivityAt = Date.now();
    if (!connected || !tab.connId || viewOnly || !canvasEl) return;
    pendingMove = { clientX: e.clientX, clientY: e.clientY, buttons: pointerButtons(e.buttons) };
    if (moveRafId === null) {
      moveRafId = requestAnimationFrame(flushPendingMove);
    }
  }

  function onMouseDown(e: MouseEvent): void {
    lastActivityAt = Date.now();
    if (isRdp) audioPlayer.unlock();
    if (suppressNextCanvasClick) {
      e.preventDefault();
      return;
    }
    focusRemote();
    if (viewOnly) return;
    e.preventDefault();
    cancelPendingMove();
    timing.input(performance.now());
    sendPointer(e.clientX, e.clientY, pointerButtons(e.buttons));
  }

  function onMouseUp(e: MouseEvent): void {
    if (suppressNextCanvasClick) {
      suppressNextCanvasClick = false;
      e.preventDefault();
      return;
    }
    if (viewOnly) return;
    e.preventDefault();
    cancelPendingMove();
    sendPointer(e.clientX, e.clientY, pointerButtons(e.buttons));
  }

  const wheel = new WheelAccumulator();
  /** At most this many VNC wheel clicks per event, so a fast flick cannot flood the server. */
  const VNC_WHEEL_MAX = 8;

  function onWheel(e: WheelEvent): void {
    lastActivityAt = Date.now();
    if (!connected || !tab.connId || viewOnly || !canvasEl) return;
    e.preventDefault();
    cancelPendingMove();
    const base = pointerButtons(e.buttons);
    dragPoint = base ? { x: e.clientX, y: e.clientY } : null;
    const { x, y } = mapPointerToRemote(e.clientX, e.clientY, base !== 0);
    const connId = tab.connId;
    const speed = desktopWheelSpeed();
    timing.input(performance.now());
    if (isRdp) {
      for (const [vy, vx] of rdpWheelEvents(wheel, e, speed)) {
        sendInput(() => api.rdpPointer(connId, x, y, base, vy, vx || undefined));
      }
      return;
    }
    pressOption(connId);
    const steps = wheel.take(e.deltaX, e.deltaY, e.deltaMode, speed, 1);
    for (const [count, negBit, posBit] of [
      [steps.y, 8, 16],
      [steps.x, 32, 64],
    ] as const) {
      const bit = count < 0 ? negBit : posBit;
      for (let i = 0; i < Math.min(VNC_WHEEL_MAX, Math.abs(count)); i += 1) {
        sendInput(() => api.vncPointer(connId, x, y, base | bit));
        sendInput(() => api.vncPointer(connId, x, y, base));
      }
    }
  }

  /** The element that takes the keyboard for the remote screen */
  function focusRemote(): void {
    (imeEl ?? canvasEl)?.focus();
  }

  // A tab that comes to the front by itself (after one closed, from the palette) takes the keyboard, as a terminal does
  let lastFocusSeq = app.focusSeq;
  $effect(() => {
    const changed = app.focusSeq !== lastFocusSeq;
    lastFocusSeq = app.focusSeq;
    if (!changed || app.activeId !== tab.id || !connected || app.vault === "locked") return;
    if (document.querySelector("dialog[open]")) return;
    const active = document.activeElement;
    if (active?.closest("input, textarea, select, [contenteditable]") && !active.closest(".xterm")) return;
    untrack(focusRemote);
  });

  /** The focus ring is for keyboard users: whether the last input before the focus was a key */
  let lastInputWasKey = false;
  let focusRing = $state(false);

  function onRemoteFocus(): void {
    captured = true;
    focusRing = lastInputWasKey;
    needsLockSync = true;
    void syncOsClipboard(true);
  }

  function onRemoteBlur(): void {
    captured = false;
    focusRing = false;
    composing = false;
    releasePointer();
    releaseHeldKeys(true);
  }

  const keyGate = new KeyGate();
  const sendInput = (input: () => Promise<unknown>): void => keyGate.send(input);

  let composing = false;

  /** Text a dead key, a compose sequence or an input method has put into the hidden field */
  function flushComposed(): void {
    if (composing || !imeEl?.value) return;
    const text = imeEl.value;
    imeEl.value = "";
    const connId = tab.connId;
    if (!connected || !connId || viewOnly) return;
    for (const key of text) {
      const sym = keyEventToKeysym({ key, code: "", location: 0 });
      if (sym === null) continue;
      sendInput(() => api.vncKey(connId, sym, true));
      sendInput(() => api.vncKey(connId, sym, false));
    }
  }

  /** macOS: Option keys held but not sent yet, because Option also types characters (Option+L is "@" on a German layout) */
  const heldOption = new Map<string, number>();
  let optionTyped = false;

  /** Option acts as Alt with the key or click that follows */
  function pressOption(connId: string): void {
    for (const [code, sym] of heldOption) {
      heldKeys.set(code, sym);
      sendInput(() => api.vncKey(connId, sym, true));
    }
    heldOption.clear();
  }

  /** Sends Option as Alt only when it does not type a character: with Alt held, the server takes "@" for a shortcut */
  function holdOption(e: KeyboardEvent, connId: string): boolean {
    const sym = e.key === "Alt" ? keyEventToKeysym(e) : null;
    if (sym !== null) {
      if (!heldKeys.has(e.code)) heldOption.set(e.code, sym);
      optionTyped = false;
      return true;
    }
    const char = e.key === "Dead" || ([...e.key].length === 1 && !/[a-z0-9 ]/i.test(e.key));
    if (e.altKey && !e.ctrlKey && !e.metaKey && char) {
      optionTyped = true;
      for (const code of ["AltLeft", "AltRight"]) {
        const alt = heldKeys.get(code);
        if (alt === undefined) continue;
        heldKeys.delete(code);
        heldOption.set(code, alt);
        sendInput(() => api.vncKey(connId, alt, false));
      }
    } else if (!/^(Shift|Control|Meta|CapsLock)$/.test(e.key)) pressOption(connId);
    return false;
  }

  function releaseHeldKeys(notifyRdp = false): void {
    heldOption.clear();
    if (!tab.connId) {
      heldKeys.clear();
      heldRdpKeys.clear();
      heldUnicodeKeys.clear();
      return;
    }
    const connId = tab.connId;
    for (const sym of heldKeys.values()) {
      sendInput(() => api.vncKey(connId, sym, false));
    }
    heldKeys.clear();
    for (const sc of heldRdpKeys.values()) {
      sendInput(() => api.rdpKey(connId, sc.scancode, sc.extended, false));
    }
    heldRdpKeys.clear();
    for (const ch of heldUnicodeKeys.values()) {
      sendInput(() => api.rdpUnicodeKey(connId, ch, false));
    }
    heldUnicodeKeys.clear();
    if (notifyRdp && isRdp) {
      sendInput(() => api.rdpReleaseAll(connId));
    }
  }

  function onKeyDown(e: KeyboardEvent): void {
    lastActivityAt = Date.now();
    if (connected && !viewOnly) timing.input(performance.now());
    if (isRdp) audioPlayer.unlock();
    if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey && e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      api.desktopSetKeyboardGrab(false).catch(() => {});
      releaseHeldKeys(true);
      (imeEl ?? canvasEl)?.blur();
      // Keep the toolbar reachable by keyboard in full screen
      if (fullscreen) {
        barVisible = true;
        void tick().then(() => barEl?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus());
      }
      return;
    }
    if (isRdp && connected && !viewOnly && e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey && e.code === "KeyL" && !e.getModifierState("AltGraph")) {
      e.preventDefault();
      e.stopPropagation();
      releaseHeldKeys(true);
      void sendRdpChord(RDP_WIN_L);
      return;
    }
    if (!connected || !tab.connId || viewOnly) return;
    if (!keyboardGrab && isLocalShortcut(e)) return;
    const connId = tab.connId;

    if (clipboardSync && !e.repeat) {
      const paste = (e.ctrlKey || e.metaKey) && e.code === "KeyV";
      if (paste || e.code === "ControlLeft" || e.code === "ControlRight") void syncOsClipboard();
      if (paste) {
        if (clipSync) keyGate.hold(clipSync);
        void (clipSync ?? Promise.resolve()).then(warnUnpastable);
      }
    }
    if (isRdp) {
      // macOS sends keydown when Caps Lock goes on and keyup when it goes off: each is one press
      if (isMac() && e.code === "CapsLock") return tapCapsLock(e, connId);
      // Whether a lock key's own event already has the new state depends on the system: the next key syncs it
      if (needsLockSync && !isLockKey(e.code) && typeof e.getModifierState === "function") {
        needsLockSync = false;
        api
          .rdpSyncLocks(
            tab.connId,
            e.getModifierState("ScrollLock"),
            // macOS has no NumLock: its keypad always types digits
            isMac() || e.getModifierState("NumLock"),
            e.getModifierState("CapsLock"),
          )
          .catch(() => {});
      }
      const unicode = heldUnicodeKeys.get(e.code);
      if (unicode !== undefined || (!heldRdpKeys.has(e.code) && unicodeInput && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey)) {
        e.preventDefault();
        e.stopPropagation();
        heldUnicodeKeys.set(e.code, unicode ?? e.key);
        const ch = unicode ?? e.key;
        sendInput(() => api.rdpUnicodeKey(connId, ch, true));
        return;
      }
      const sc = codeToRdpScancode(e.code);
      if (!sc) return;
      e.preventDefault();
      e.stopPropagation();
      heldRdpKeys.set(e.code, sc);
      sendInput(() => api.rdpKey(connId, sc.scancode, sc.extended, true));
      return;
    }
    if (isMac() && holdOption(e, connId)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    // Being composed: the text arrives in the hidden field (flushComposed)
    if (e.isComposing || e.keyCode === 229 || e.key === "Dead") return;
    if (onWindows()) {
      // Windows reports AltGr as left Ctrl plus right Alt: with that Ctrl held, AltGr+Q would be Ctrl+@
      if (e.code === "ControlLeft" && heldKeys.has("AltRight")) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const ctrl = e.key === "AltGraph" ? heldKeys.get("ControlLeft") : undefined;
      if (ctrl !== undefined) {
        heldKeys.delete("ControlLeft");
        sendInput(() => api.vncKey(connId, ctrl, false));
      }
    }
    const sym = heldKeys.get(e.code || e.key) ?? keyEventToKeysym(e);
    if (sym === null) return;
    e.preventDefault();
    e.stopPropagation();
    heldKeys.set(e.code || e.key, sym);
    sendInput(() => api.vncKey(connId, sym, true));
  }

  function tapCapsLock(e: KeyboardEvent, connId: string): void {
    e.preventDefault();
    e.stopPropagation();
    for (const down of [true, false]) sendInput(() => api.rdpKey(connId, 0x3a, false, down));
  }

  function onKeyUp(e: KeyboardEvent): void {
    if (!connected || !tab.connId || viewOnly) return;
    const connId = tab.connId;
    releaseAfterCommand(e);
    if (isRdp) {
      if (isMac() && e.code === "CapsLock") return tapCapsLock(e, connId);
      const heldChar = heldUnicodeKeys.get(e.code);
      if (heldChar !== undefined) {
        e.preventDefault();
        e.stopPropagation();
        heldUnicodeKeys.delete(e.code);
        sendInput(() => api.rdpUnicodeKey(connId, heldChar, false));
        return;
      }
      const sc = heldRdpKeys.get(e.code);
      if (!sc) return;
      e.preventDefault();
      e.stopPropagation();
      heldRdpKeys.delete(e.code);
      sendInput(() => api.rdpKey(connId, sc.scancode, sc.extended, false));
      return;
    }
    if (heldOption.has(e.code)) {
      if (optionTyped) heldOption.delete(e.code);
      else pressOption(connId);
    }
    const sym = heldKeys.get(e.code || e.key);
    if (sym === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    heldKeys.delete(e.code || e.key);
    sendInput(() => api.vncKey(connId, sym, false));
  }

  /** macOS sends no keyup for a key released while Cmd is held: it is released together with Cmd */
  function releaseAfterCommand(e: KeyboardEvent): void {
    if (!isMac() || e.key !== "Meta" || !tab.connId) return;
    const connId = tab.connId;
    const isModifier = (code: string) => /^(Shift|Control|Alt|Meta|OS)/.test(code);
    for (const [code, sym] of [...heldKeys]) {
      if (isModifier(code)) continue;
      heldKeys.delete(code);
      sendInput(() => api.vncKey(connId, sym, false));
    }
    for (const [code, sc] of [...heldRdpKeys]) {
      if (isModifier(code)) continue;
      heldRdpKeys.delete(code);
      sendInput(() => api.rdpKey(connId, sc.scancode, sc.extended, false));
    }
  }

  async function sendKeyChord(keysyms: number[]): Promise<void> {
    if (!connected || !tab.connId || viewOnly) return;
    const connId = tab.connId;
    const pressed: number[] = [];
    try {
      for (const sym of keysyms) {
        await api.vncKey(connId, sym, true);
        pressed.push(sym);
      }
      while (pressed.length) {
        await api.vncKey(connId, pressed[pressed.length - 1], false);
        pressed.pop();
      }
    } catch (e) {
      for (const sym of pressed.reverse()) await api.vncKey(connId, sym, false).catch(() => {});
      toast(errorText(e), "error");
    }
  }

  async function sendRdpChord(seq: readonly RdpScancode[]): Promise<boolean> {
    if (!connected || !tab.connId || viewOnly) return false;
    const connId = tab.connId;
    try {
      for (const sc of seq) await api.rdpKey(connId, sc.scancode, sc.extended, true);
      for (const sc of [...seq].reverse()) await api.rdpKey(connId, sc.scancode, sc.extended, false);
      return true;
    } catch (e) {
      void api.rdpReleaseAll(connId).catch(() => {});
      toast(errorText(e), "error");
      return false;
    }
  }

  async function typeVaultPassword(): Promise<void> {
    if (!isRdp || !connected || !tab.connId || !tab.rdpReq || viewOnly) return;
    try {
      const ok = await api.rdpTypeStoredSecret(
        tab.connId,
        tab.rdpReq.profileId ?? null,
        tab.rdpReq.host,
        tab.rdpReq.port,
        tab.rdpReq.username,
      );
      toast(t(ok ? "desktop.passwordTyped" : "desktop.noSavedPassword"), ok ? "success" : "info");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function runQuickMacro(cmd: string): Promise<void> {
    if (!isRdp || !connected || !tab.connId || viewOnly) return;
    const connId = tab.connId;
    if (!(await sendRdpChord(RDP_WIN_R))) return;
    try {
      const ready = await ask<boolean>(
        { type: "confirm", title: t("desktop.keyWinR"), body: t("desktop.confirmMacro", { cmd }), action: t("snippets.broadcastRun") },
        tab.id,
      );
      if (!canSendClipboard(connId)) return;
      // The Run box this opened does not stay behind
      if (!ready) return void (await sendRdpChord([{ scancode: 0x01, extended: false }]));
      await api.rdpTypeText(connId, `${cmd}\n`);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  let lastOsClipSyncAt = 0;
  /** The clipboard sync on its way, if any */
  let clipSync: Promise<void> | null = null;
  let clipUnpastable = false;
  let unpastableWarned = false;

  /** Announces the local clipboard to the remote side, so that pasting there gives what was copied here */
  function syncOsClipboard(force = false): Promise<void> {
    const connId = tab.connId;
    if (!connId || !clipboardSync || !canSendClipboard(connId)) return Promise.resolve();
    const now = Date.now();
    if (!force && now - lastOsClipSyncAt < 350) return clipSync ?? Promise.resolve();
    lastOsClipSyncAt = now;
    const run: Promise<void> = (isRdp ? api.rdpSyncOsClipboard : api.vncSyncOsClipboard)(connId)
      .then((unpastable) => {
        clipUnpastable = unpastable;
      })
      .catch(() => {})
      .finally(() => {
        if (clipSync === run) clipSync = null;
      });
    clipSync = run;
    return run;
  }

  /** Once per tab: an image or files copied here cannot be pasted on the remote side */
  function warnUnpastable(): void {
    if (!clipUnpastable || unpastableWarned) return;
    unpastableWarned = true;
    toast(t("desktop.clipboardTextOnly"), "info");
  }

  async function readLocalClipboard(): Promise<string> {
    try {
      const native = await api.desktopClipboardRead();
      if (typeof native === "string") return native;
    } catch {
      // Fall back to Web Clipboard API in browser / test environments
    }
    if (navigator.clipboard?.readText) {
      return await navigator.clipboard.readText();
    }
    return "";
  }

  function canSendClipboard(connId: string, background = false): boolean {
    return (
      connected && tab.connId === connId && !viewOnly && (background || app.activeId === tab.id) && app.vault !== "locked"
    );
  }

  const TYPE_KEYS = 16;
  async function typeClipboard(): Promise<void> {
    const connId = tab.connId;
    if (!connId || !canSendClipboard(connId)) return;
    try {
      const text = await readLocalClipboard();
      if (!canSendClipboard(connId)) return;
      if (!text) return toast(t("desktop.clipboardEmpty"), "info");
      if (/[\r\n]/.test(text)) {
        // Every line break is an Enter: what a remote shell gets runs
        const count = text.replace(/(?:\r\n|[\r\n])$/, "").split(/\r\n|[\r\n]/).length;
        const title = t("terminal.multilinePasteTitle", { count });
        if (!(await ask<boolean>({ type: "confirm", title, body: t("desktop.typeLines"), action: t("desktop.typeClipboard") }, tab.id))) return;
        if (!canSendClipboard(connId)) return toast(t("desktop.typeStopped"), "error");
      }
      let skipped = 0;
      if (isRdp) {
        await api.rdpTypeText(connId, text);
      } else {
        const chars = [...text.replace(/\r\n/g, "\n")];
        const keys = chars
          .map((ch) =>
            ch === "\n" || ch === "\r"
              ? 0xff0d
              : ch === "\t"
                ? 0xff09
                : keyEventToKeysym({ key: ch, code: "", location: 0 }),
          )
          .filter((sym) => sym !== null);
        skipped = chars.length - keys.length;
        // In pieces: typing stops when the user leaves the tab, and the server is not flooded
        for (let i = 0; i < keys.length; i += TYPE_KEYS) {
          if (!canSendClipboard(connId)) return toast(t("desktop.typeStopped"), "error");
          await api.vncTypeKeys(connId, keys.slice(i, i + TYPE_KEYS));
        }
      }
      if (skipped) toast(t("desktop.typeSkipped", { count: skipped }), "info");
      else toast(t("desktop.clipboardTyped"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function syncClipboard(): Promise<void> {
    if (!connected || !tab.connId || viewOnly) return;
    const connId = tab.connId;
    try {
      const text = await readLocalClipboard();
      if (!text || !canSendClipboard(connId)) return;
      if (isRdp) {
        if (capsSettled && !cliprdrReady) {
          toast(t("desktop.clipboardUnsupported"), "error");
          return;
        }
        await api.rdpClipboardSend(connId, text);
      } else {
        await api.vncClipboard(connId, text);
      }
      toast(t("desktop.clipboardSent"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function toggleClipboardSync(): Promise<void> {
    if (!connected || !tab.connId) return;
    const next = !clipboardSync;
    if (!isRdp) {
      setDesktopOverrides(tab, { clipboard: next });
      clipboardSync = next;
      // Text the server has not fetched yet is withdrawn
      if (!next) void api.vncClipboard(tab.connId, "").catch(() => {});
      toast(t(next ? "desktop.clipboardSyncOn" : "desktop.clipboardSyncOff"), "success");
      return;
    }
    try {
      await api.rdpSetClipboard(tab.connId, next);
      setDesktopOverrides(tab, { clipboard: next });
      clipboardSync = next;
      toast(t(next ? "desktop.clipboardSyncOn" : "desktop.clipboardSyncOff"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function safeFilenameBase(): string {
    return (tab.title || (isRdp ? "rdp" : "vnc")).replace(/[^a-zA-Z0-9._-]+/g, "_");
  }

  async function pickSavePath(defaultName: string, filterName: string, extensions: string[]): Promise<string | null | undefined> {
    try {
      const picked = await saveFile({
        defaultPath: defaultName,
        filters: [{ name: filterName, extensions }],
      });
      return picked;
    } catch {
      return undefined;
    }
  }

  function toastSavedFile(label: string, path: string): void {
    toast(`${label}: ${path}`, "success", 6000, {
      label: t("fmMenu.reveal"),
      run: () => void api.fsReveal(path).catch(() => {}),
    });
  }

  async function savePngDataUrl(url: string): Promise<void> {
    try {
      const filename = `${safeFilenameBase()}-${Date.now()}.png`;
      const customDir = settings.desktopCaptureDir || undefined;
      let path: string | null = null;
      try {
        path = await api.desktopResolveCapturePath("screenshot", filename, customDir);
      } catch (e) {
        toast(errorText(e), "error");
        return;
      }
      if (typeof path === "string" && path.length > 0) {
        const b64 = url.replace(/^data:image\/png;base64,/, "");
        await api.desktopSaveBytes(path, b64);
        toastSavedFile(t("desktop.screenshotSaved"), path);
        return;
      }
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      toast(t("desktop.screenshotSaved"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function copyPngDataUrl(url: string): Promise<void> {
    try {
      const b64 = url.replace(/^data:image\/png;base64,/, "");
      try {
        await api.desktopClipboardWritePng(b64);
        toast(t("desktop.screenshotCopied"), "success");
        return;
      } catch {
        // Fall back to Web Clipboard API on macOS/Windows/tests
      }
      const res = await fetch(url);
      const blob = await res.blob();
      if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
        throw new Error("Clipboard image write unavailable");
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      toast(t("desktop.screenshotCopied"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function takeScreenshot(): Promise<void> {
    if (!canvasEl || !connected) return;
    renderer?.flush();
    await savePngDataUrl(canvasEl.toDataURL("image/png"));
  }

  async function copyScreenshot(): Promise<void> {
    if (!canvasEl || !connected) return;
    renderer?.flush();
    await copyPngDataUrl(canvasEl.toDataURL("image/png"));
  }

  let lockedRecording = $state<{ path: string | null } | null>(null);

  /** `path` null: failed. The lock ends a recording; that is told after unlocking, when someone looks and may see the path. */
  function tellRecorded(path: string | null): void {
    if (app.vault === "locked") lockedRecording = { path };
    else if (path === null) toast(t("err.rdp.recordFailed"), "error");
    else toastSavedFile(t("desktop.recordSaved"), path);
  }

  $effect(() => {
    if (app.vault === "locked" || !lockedRecording) return;
    const { path } = lockedRecording;
    lockedRecording = null;
    untrack(() => tellRecorded(path));
  });

  async function startRecording(): Promise<void> {
    if (!canvasEl || !connected || recording || recordingBusy || pendingStop || app.vault === "locked") return;
    recordingBusy = true;
    try {
      await beginRecording();
    } finally {
      recordingBusy = false;
    }
  }

  async function beginRecording(): Promise<void> {
    if (!canvasEl || !connected) return;
    const connId = tab.connId;
    const current = () => canvasEl && connected && tab.connId === connId && app.vault !== "locked";
    const filename = `${safeFilenameBase()}-${Date.now()}.mp4`;
    if (isRdp && tab.connId) {
      const customDir = (settings as { desktopCaptureDir?: string }).desktopCaptureDir || undefined;
      let path: string | null = null;
      try {
        path = await api.desktopResolveCapturePath("recording", filename, customDir);
      } catch {
        path = null;
      }
      if (typeof path === "string" && path.length > 0) {
        try {
          if (!connId || !current()) return;
          await api.rdpRecordStart(connId, path);
          if (!current()) {
            await api.rdpRecordStop(connId).catch(() => {});
            return;
          }
          recordingPath = path;
          nativeRecording = true;
          recording = true;
          recordSecs = 0;
          recordTimer = setInterval(() => {
            recordSecs += 1;
          }, 1000);
          return;
        } catch (e) {
          recordingPath = "";
          if (e !== "desktop.recordUnsupported") {
            toast(errorText(e), "error");
            return;
          }
        }
      }
    }
    if (!current()) return;
    if (typeof MediaRecorder === "undefined" || typeof canvasEl.captureStream !== "function") {
      toast(t("desktop.recordUnsupported"), "error");
      return;
    }
    let stream: MediaStream | undefined;
    try {
      stream = canvasEl.captureStream(30);
      const candidates = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4;codecs=avc1", "video/mp4"];
      const picked =
        typeof MediaRecorder.isTypeSupported === "function"
          ? candidates.find((m) => MediaRecorder.isTypeSupported(m))
          : undefined;
      const rec = picked ? new MediaRecorder(stream, { mimeType: picked }) : new MediaRecorder(stream);
      const actualMime = rec.mimeType || picked || "video/webm";
      const ext = actualMime.includes("mp4") ? "mp4" : "webm";
      let fileId: string;
      let path: string;
      try {
        const customDir = (settings as { desktopCaptureDir?: string }).desktopCaptureDir || undefined;
        path = await api.desktopResolveCapturePath("recording", `${safeFilenameBase()}-${Date.now()}.${ext}`, customDir);
        if (!current()) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        fileId = await api.desktopRecordOpen(path);
      } catch (e) {
        stream.getTracks().forEach((track) => track.stop());
        toast(errorText(e), "error");
        return;
      }
      if (!current()) {
        stream.getTracks().forEach((track) => track.stop());
        await api.desktopRecordClose(fileId).catch(() => toast(t("err.rdp.recordFailed"), "error"));
        return;
      }
      let writes = Promise.resolve();
      let pendingBytes = 0;
      let failed = false;
      let stopped!: () => void;
      const done = new Promise<void>(resolve => { stopped = resolve; });
      const fail = () => {
        if (failed) return;
        failed = true;
        tellRecorded(null);
        if (finishBrowserRecording === finish) void stopRecording();
      };
      const finish = async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          if (rec.state !== "inactive") rec.stop();
          timer = setTimeout(() => { fail(); stopped(); }, 5000);
          await done;
        } catch {
          fail();
        } finally {
          clearTimeout(timer);
          rec.ondataavailable = rec.onstop = rec.onerror = null;
          rec.stream.getTracks().forEach(track => track.stop());
          await writes;
          await api.desktopRecordClose(fileId).catch(fail);
          if (!failed) tellRecorded(path);
        }
      };
      rec.ondataavailable = ({ data: chunk }) => {
        if (!chunk.size || failed) return;
        if (pendingBytes + chunk.size > 32 * 1024 * 1024) return fail();
        pendingBytes += chunk.size;
        writes = writes.then(async () => {
          try {
            await api.desktopRecordWrite(fileId, await chunk.arrayBuffer());
          } finally {
            pendingBytes -= chunk.size;
          }
        }).catch(fail);
      };
      rec.onerror = fail;
      rec.onstop = () => {
        stopped();
        if (finishBrowserRecording === finish) void stopRecording();
      };
      try {
        rec.start(1000);
      } catch (e) {
        await api.desktopRecordClose(fileId).catch(fail);
        throw e;
      }
      nativeRecording = false;
      finishBrowserRecording = finish;
      recording = true;
      recordSecs = 0;
      recordTimer = setInterval(() => {
        recordSecs += 1;
      }, 1000);
    } catch {
      stream?.getTracks().forEach((track) => track.stop());
      toast(t("desktop.recordUnsupported"), "error");
    }
  }

  function stopRecording(): Promise<void> {
    if (pendingStop) return pendingStop;
    if (!nativeRecording && !finishBrowserRecording) return Promise.resolve();
    pendingStop = finalizeRecording().finally(() => { pendingStop = null; });
    return pendingStop;
  }

  async function finalizeRecording(): Promise<void> {
    if (recordTimer) {
      clearInterval(recordTimer);
      recordTimer = null;
    }
    if (nativeRecording) {
      nativeRecording = false;
      const savedPath = recordingPath;
      recordingPath = "";
      recordingBusy = true;
      recording = false;
      recordSecs = 0;
      try {
        if (!tab.connId) throw new Error("err.rdp.closed");
        await api.rdpRecordStop(tab.connId);
        tellRecorded(savedPath);
      } catch {
        tellRecorded(null);
      } finally {
        recordingBusy = false;
      }
      return;
    }
    const finish = finishBrowserRecording;
    finishBrowserRecording = null;
    recording = false;
    recordSecs = 0;
    await finish?.();
  }

  $effect(() => {
    if (app.vault === "locked" && recording) void stopRecording();
  });

  async function exportRdpFile(): Promise<void> {
    if (!tab.rdpReq) return;
    try {
      const content = serializeRdpFile({
        host: tab.rdpReq.host,
        port: tab.rdpReq.port,
        username: tab.rdpReq.username,
        domain: tab.rdpReq.domain,
        width: fbWidth || tab.rdpReq.width,
        height: fbHeight || tab.rdpReq.height,
        scaleFactor: dpiScale,
        quality: tab.rdpReq.quality ?? profile?.rdpQuality ?? "balanced",
        security: tab.rdpReq.security,
        clipboard: clipboardSync,
        multiMonitor: multiMonitorCount > 1,
        gateway: tab.rdpReq.gateway,
        printers: tab.rdpReq.printers,
        smartcards: tab.rdpReq.smartcards,
        adminSession: tab.rdpReq.adminSession,
        startProgram: tab.rdpReq.startProgram,
        loadBalanceInfo: tab.rdpReq.loadBalanceInfo,
        audio: tab.rdpReq.audio,
        microphone: tab.rdpReq.microphone,
      });
      const filename = `${safeFilenameBase()}.rdp`;
      const path = await pickSavePath(filename, t("desktop.rdpProfileFilter"), ["rdp"]);
      if (path === null) return;
      if (typeof path === "string" && path.length > 0) {
        const bytes = new TextEncoder().encode(content);
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        await api.desktopSaveBytes(path, btoa(bin));
        toast(`${t("desktop.exportedRdp")}: ${path}`, "success");
        return;
      }
      const blob = new Blob([content], { type: "application/x-rdp" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      toast(t("desktop.exportedRdp"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function requestRefresh(): void {
    if (!connected || !tab.connId) return;
    api.vncRequestRefresh(tab.connId, true).catch((e) => toast(errorText(e), "error"));
  }

  /**
   * Fullscreen is the native window's, with this tab covering it. Element fullscreen (requestFullscreen)
   * is not used: WebKitGTK eats Escape, f and F there to leave fullscreen, so they never reach the remote.
   */
  async function setFullscreen(on: boolean): Promise<void> {
    if (on === fullscreen) return;
    if (!on && multiMonitorCount > 1 && app.vault !== "locked") return exitMultiMonitor();
    try {
      await getCurrentWindow().setFullscreen(on);
      fullscreen = on;
      if (on) {
        // The remote screen must have the focus for shortcuts to reach the remote side
        await tick();
        focusRemote();
      } else {
        barVisible = false;
      }
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function toggleFullscreen(): Promise<void> {
    return setFullscreen(!fullscreen);
  }

  // Sync the state when the window manager leaves full screen (e.g. a KDE shortcut)
  $effect(() => {
    if (!fullscreen) return;
    const win = getCurrentWindow();
    // The first resize events on entering can arrive before the full-screen state: full screen must be seen first
    let seenOn = false;
    let disposed = false;
    const sync = () => {
      void win
        .isFullscreen()
        .then((on) => {
          if (disposed) return;
          if (on) seenOn = true;
          else if (seenOn && fullscreen) {
            fullscreen = false;
            barVisible = false;
            if (multiMonitorCount > 1) void exitMultiMonitor();
          }
        })
        .catch(() => {});
    };
    const unlisten = win.onResized(sync);
    sync();
    const check = setTimeout(sync, 400);
    return () => {
      disposed = true;
      clearTimeout(check);
      void unlisten.then((f) => f()).catch(() => {});
    };
  });

  // Do not leave the window in full screen after switching or closing the tab
  $effect(() => {
    if (fullscreen && (app.activeId !== tab.id || app.vault === "locked")) {
      if (multiMonitorCount > 1 && app.vault !== "locked") void exitMultiMonitor();
      else void setFullscreen(false);
    }
  });
  onMount(() => () => {
    if (fullscreen) void getCurrentWindow().setFullscreen(false).catch(() => {});
  });

  // Resolution & DPI actions
  async function applyResolution(w: number, h: number, mode: ScaleMode = "fit"): Promise<void> {
    if (!connected || !tab.connId || !canResize) return;
    if (multiMonitorCount > 1) return;
    const ew = clampEven(w, 200, 8192);
    const eh = clampEven(h, 200, 8192);
    scaleMode = mode;
    customW = ew;
    customH = eh;
    fixedSize = { width: ew, height: eh };
    openPopover = null;
    try {
      if (isRdp) await api.rdpResize(tab.connId, ew, eh, dpiScale);
      else await api.vncResize(tab.connId, ew, eh);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function setAutoResolution(): void {
    scaleMode = "auto";
    openPopover = null;
    sendAutoResize(true);
  }

  async function setVncQuality(mode: typeof vncQualityMode): Promise<void> {
    if (!tab.connId) return;
    const previous = vncQualityMode;
    vncQualityMode = mode;
    try {
      await api.vncSetQuality(tab.connId, mode === "auto" ? null : mode);
      setDesktopOverrides(tab, { vncQuality: mode });
    } catch (e) {
      vncQualityMode = previous;
      toast(errorText(e), "error");
    }
  }

  async function applyDpiScale(dpi: number): Promise<void> {
    if (multiMonitorCount > 1) return;
    dpiScale = dpi;
    if (!connected || !tab.connId || !isRdp) return;
    try {
      await api.rdpResize(tab.connId, fbWidth || 1280, fbHeight || 720, dpi);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function adjustZoom(delta: number): void {
    zoomLevel = Math.max(0.5, Math.min(2.0, Math.round((zoomLevel + delta) * 100) / 100));
    scaleMode = "zoom";
  }

  function resetZoom(): void {
    zoomLevel = 1;
    scaleMode = "1:1";
  }

  // Multi-monitor actions
  async function loadMonitors(): Promise<void> {
    if (!isRdp) return;
    monitorsLoading = true;
    try {
      const list = await api.desktopListMonitors();
      monitors = list;
      if (selectedMonitorIndices.length === 0 && list.length > 0) {
        selectedMonitorIndices = list.map((m) => m.index);
      }
    } catch {
      monitors = [];
    } finally {
      monitorsLoading = false;
    }
  }

  function toggleMonitorChoice(index: number): void {
    if (selectedMonitorIndices.includes(index)) {
      if (selectedMonitorIndices.length <= 1) return;
      selectedMonitorIndices = selectedMonitorIndices.filter((i) => i !== index);
    } else {
      selectedMonitorIndices = [...selectedMonitorIndices, index];
    }
  }

  let applyingMultiMonitor = false;
  let configuredMonitorSession: string | null = null;
  $effect(() => {
    const conn = tab.connId;
    if (app.vault === "locked") { configuredMonitorSession = null; return; }
    // Without Display Control the layout sent at connect (FreeRDP only) still gives one slice per monitor
    const layoutReady = dispReady || (tab.rdpConnectMonitors && engine.startsWith("FreeRDP"));
    if (app.activeId !== tab.id || !isRdp || !connected || !layoutReady || !profile?.rdpMultiMonitor || !conn || configuredMonitorSession === conn) return;
    configuredMonitorSession = conn;
    void loadMonitors().then(() => {
      if (connected && tab.connId === conn && monitors.length > 1 && !applyingMultiMonitor) {
        void applyMultiMonitor(monitors);
      }
    });
  });

  // While the other monitors have their own windows, this one only gets its part of the desktop.
  $effect(() => {
    const conn = tab.connId;
    if (!isRdp || !conn || !primarySlice) return;
    const { ox, oy, vw, vh } = primarySlice;
    void api.rdpSetMainRegion(conn, { x: ox, y: oy, w: vw, h: vh }).catch((e) => toast(errorText(e), "error"));
    return () => {
      if (sliceRepaint) clearTimeout(sliceRepaint);
      sliceRepaint = null;
      void api.rdpSetMainRegion(conn).catch(() => {});
    };
  });

  let sliceRepaint: ReturnType<typeof setTimeout> | null = null;

  /** A copy from another monitor reads pixels this window never received: repaint them. */
  function checkCopySource(srcX: number, srcY: number, w: number, h: number): void {
    const s = primarySlice;
    const conn = tab.connId;
    if (!s || !conn || sliceRepaint) return;
    if (srcX >= s.ox && srcY >= s.oy && srcX + w <= s.ox + s.vw && srcY + h <= s.oy + s.vh) return;
    sliceRepaint = setTimeout(() => {
      sliceRepaint = null;
      void api.rdpRepaint(conn).catch(() => {});
    }, 100);
  }

  async function applyMultiMonitor(chosen: MonitorInfo[]): Promise<void> {
    if (!connected || !tab.connId || !isRdp || chosen.length === 0 || applyingMultiMonitor) return;
    const connId = tab.connId;
    openPopover = null;
    const current = () => !disposedOutput && connected && tab.connId === connId && app.activeId === tab.id && app.vault !== "locked";
    if (!current()) return;
    clearResizeTimer();
    const minX = Math.min(...chosen.map((m) => m.x));
    const minY = Math.min(...chosen.map((m) => m.y));
    const hasPrimary = chosen.some((m) => m.isPrimary);
    const primaryMon = chosen.find((m) => m.isPrimary) ?? chosen[0];
    const inputs = rdpMonitorInputs(chosen);
    applyingMultiMonitor = true;
    try {
      await api.desktopCloseMonitorWindows(connId).catch(() => {});
      if (!current()) return;
      await api.rdpSetMonitors(connId, inputs);
      const wantedW = Math.max(...inputs.map(m => m.left - minX + (m.width & ~1)));
      const wantedH = Math.max(...inputs.map(m => m.top - minY + m.height));
      const deadline = Date.now() + 8000;
      while (current() && (fbWidth !== wantedW || fbHeight !== wantedH)) {
        if (Date.now() >= deadline) throw "err.rdp.monitorLayout";
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (!current()) return;
      await api.desktopFullscreenMonitor(primaryMon.index);
      fullscreen = true;
      await tick();
      focusRemote();
      if (chosen.length === 1) {
        multiMonitorCount = 1;
        primarySlice = null;
        await api.rdpRepaint(connId);
        return;
      }
      for (let i = 0; i < chosen.length; i++) {
        if (!current()) return;
        const m = chosen[i];
        const isPrimary = hasPrimary ? m.isPrimary : i === 0;
        if (isPrimary) continue;
        await api.desktopOpenMonitorWindow({
          connId,
          monitorIndex: m.index,
          x: m.x,
          y: m.y,
          width: m.width,
          height: m.height,
          offsetX: m.x - minX,
          offsetY: m.y - minY,
          viewW: Math.max(200, m.width & ~1),
          viewH: m.height,
          protected: settings.contentProtection,
          keyboardGrab, unicodeInput, viewOnly,
        });
      }
      if (!current()) return;
      primarySlice = {
        ox: primaryMon.x - minX,
        oy: primaryMon.y - minY,
        vw: Math.max(200, primaryMon.width & ~1),
        vh: primaryMon.height,
      };
      if (canvasEl) {
        canvasEl.width = primarySlice.vw;
        canvasEl.height = primarySlice.vh;
      }
      multiMonitorCount = chosen.length;
      if (renderer?.mode === "webgl2") {
        renderer.setCrop(primarySlice.ox, primarySlice.oy, primarySlice.vw, primarySlice.vh);
      }
    } catch (e) {
      if (!disposedOutput) {
        if (tab.connId === connId) await exitMultiMonitor();
        toast(errorText(e), "error");
      }
    } finally {
      if (!disposedOutput && !current() && connected && tab.connId === connId && app.vault !== "locked") await exitMultiMonitor();
      applyingMultiMonitor = false;
    }
  }

  function singleMonitorSize(): { width: number; height: number } {
    if (scaleMode !== "auto" && fixedSize) return fixedSize;
    const auto = autoSize(viewW, viewH);
    return { width: viewW >= 320 ? auto.width : fbWidth || 1280, height: viewH >= 240 ? auto.height : fbHeight || 720 };
  }

  async function exitMultiMonitor(): Promise<void> {
    if (!connected || !tab.connId || !isRdp) return;
    const connId = tab.connId;
    openPopover = null;
    try {
      await api.desktopCloseMonitorWindows(connId).catch(() => {});
      multiMonitorCount = 1;
      primarySlice = null;
      yuvRgba = undefined;
      fbCanvas = null;
      fbCtx = null;
      const { width, height } = singleMonitorSize();
      await api.rdpResize(connId, width, height, dpiScale);
      if (fullscreen) {
        void setFullscreen(false);
      }
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  // Popover & ContextMenu openers
  function togglePopover(kind: PopoverKind, el: HTMLElement, alignRight = false): void {
    activeMenu = null;
    if (openPopover === kind) {
      openPopover = null;
      popoverOpener = null;
      return;
    }
    popoverOpener = el;
    const r = el.getBoundingClientRect();
    const rootRect = rootEl?.getBoundingClientRect();
    const top = rootRect ? r.bottom - rootRect.top + 4 : 38;
    let left = 8;
    if (rootRect) {
      const pw = POPOVER_WIDTH[kind];
      const preferRight = isRtl() ? !alignRight : alignRight;
      const rawLeft = preferRight ? r.right - rootRect.left - pw : r.left - rootRect.left;
      left = Math.max(8, Math.min(rawLeft, Math.max(8, rootRect.width - pw - 8)));
    }
    popoverAnchor = { left, top };
    openPopover = kind;
    if (kind === "scale" && isRdp) {
      void loadMonitors();
    }
  }

  function openMenu(kind: MenuKind, el: HTMLElement, items: MenuItem[]): void {
    if (closedByPress(el)) return;
    openPopover = null;
    popoverOpener = null;
    const r = el.getBoundingClientRect();
    activeMenu = {
      kind,
      x: isRtl() ? r.right : r.left,
      y: r.bottom + 4,
      opener: el,
      items,
    };
  }

  function openKeysMenu(el: HTMLElement): void {
    const items: MenuItem[] = [
      {
        label: "Ctrl+Alt+Del",
        icon: "zap",
        disabled: viewOnly,
        keys: leaderSequence("ctrlAltDel"),
        run: sendCtrlAltDel,
      },
      {
        label: t("desktop.keyTaskMgr"),
        icon: "activity",
        disabled: viewOnly,
        run: () => void (isRdp ? sendRdpChord(RDP_CTRL_SHIFT_ESC) : sendKeyChord([XK_CTRL_L, 0xffe1, 0xff1b])),
      },
      {
        label: t("desktop.keySuper"),
        icon: "monitor",
        disabled: viewOnly,
        run: () => void (isRdp ? sendRdpChord(RDP_SUPER) : sendKeyChord([XK_SUPER_L])),
      },
      {
        label: t("desktop.keyWinR"),
        icon: "terminal",
        disabled: viewOnly,
        run: () => void (isRdp ? sendRdpChord(RDP_WIN_R) : sendKeyChord([XK_SUPER_L, 0x72])),
      },
      {
        label: t("desktop.keyWinL"),
        icon: "lock",
        disabled: viewOnly,
        run: () => void (isRdp ? sendRdpChord(RDP_WIN_L) : sendKeyChord([XK_SUPER_L, 0x6c])),
      },
      {
        label: t("desktop.keyWinD"),
        icon: "layout-grid",
        disabled: viewOnly,
        run: () => void (isRdp ? sendRdpChord(RDP_WIN_D) : sendKeyChord([XK_SUPER_L, 0x64])),
      },
      {
        label: t("desktop.keyAltTab"),
        icon: "split-h",
        disabled: viewOnly,
        run: () => void (isRdp ? sendRdpChord(RDP_ALT_TAB) : sendKeyChord([XK_ALT_L, 0xff09])),
      },
      {
        label: t("desktop.keyAltF4"),
        icon: "x",
        disabled: viewOnly,
        run: () => void (isRdp ? sendRdpChord(RDP_ALT_F4) : sendKeyChord([XK_ALT_L, 0xffc1])),
      },
      {
        label: t("desktop.keyPrintScreen"),
        icon: "image",
        disabled: viewOnly,
        run: () => void (isRdp ? sendRdpChord(RDP_PRINT_SCREEN) : sendKeyChord([0xff61])),
      },
      {
        label: t("desktop.typeClipboard"),
        icon: "keyboard",
        sep: true,
        disabled: viewOnly,
        run: () => void typeClipboard(),
      },
    ];
    if (isRdp && !viewOnly) {
      items.push({
        label: t("desktop.typeVaultPassword"),
        icon: "key",
        run: () => void typeVaultPassword(),
      });
    }
    if (isRdp) {
      items.push(
        {
          label: t("desktop.lockAndDisconnect"),
          disabled: viewOnly,
          icon: "lock",
          sep: true,
          run: () => void lockAndDisconnect(),
        },
        {
          label: t("desktop.macroPowerShell"),
          icon: "terminal",
          sep: true,
          disabled: viewOnly,
          run: () => void runQuickMacro("powershell"),
        },
        {
          label: t("desktop.macroCmd"),
          icon: "terminal",
          disabled: viewOnly,
          run: () => void runQuickMacro("cmd"),
        },
        {
          label: t("desktop.macroServices"),
          icon: "settings",
          disabled: viewOnly,
          run: () => void runQuickMacro("services.msc"),
        },
      );
    }
    items.push({
      label: t("desktop.keyboardGrab"),
      icon: "keyboard",
      sep: true,
      checked: keyboardGrab,
      run: () => {
        keyboardGrab = !keyboardGrab;
      },
    });
    if (isRdp) {
      items.push({
        label: t("desktop.unicodeInput"),
        icon: "globe",
        checked: unicodeInput,
        run: () => {
          unicodeInput = !unicodeInput;
        },
      });
    }
    items.push({
      label: t("desktop.viewOnly"),
      icon: viewOnly ? "eye" : "eye-off",
      checked: viewOnly,
      run: toggleViewOnly,
    });
    openMenu("keys", el, items);
  }

  function openClipboardMenu(el: HTMLElement): void {
    const items: MenuItem[] = [
      {
        label: t("desktop.clipboardSync"),
        icon: "clipboard",
        checked: clipboardSync,
        run: () => void toggleClipboardSync(),
      },
      {
        label: t("desktop.syncClipboard"),
        disabled: viewOnly,
        icon: "copy",
        run: () => void syncClipboard(),
      },
      {
        label: t("desktop.typeClipboard"),
        icon: "keyboard",
        disabled: viewOnly,
        run: () => void typeClipboard(),
      },
    ];
    if (isRdp && !viewOnly) {
      items.push({
        label: t("desktop.typeVaultPassword"),
        icon: "key",
        run: () => void typeVaultPassword(),
      });
    }
    openMenu("clipboard", el, items);
  }

  function openCaptureMenu(el: HTMLElement): void {
    const items: MenuItem[] = [
      {
        label: t("desktop.screenshot"),
        icon: "image",
        run: takeScreenshot,
      },
      {
        label: t("desktop.screenshotCopy"),
        icon: "copy",
        run: () => void copyScreenshot(),
      },
      {
        label: t("desktop.annotateScreenshot"),
        icon: "pencil",
        run: () => {
          if (canvasEl) {
            renderer?.flush();
            annotateImageUrl = canvasEl.toDataURL("image/png");
          }
        },
      },
      {
        label: recording ? t("desktop.recordStop") : t("desktop.recordStart"),
        icon: "video",
        danger: recording,
        run: () => (recording ? stopRecording() : startRecording()),
      },
    ];
    if (isRdp && tab.rdpReq) {
      items.push({
        label: t("desktop.exportRdp"),
        icon: "download",
        sep: true,
        run: exportRdpFile,
      });
    }
    openMenu("capture", el, items);
  }

  function onWindowKeyDown(e: KeyboardEvent): void {
    lastInputWasKey = true;
    if (e.key === "Escape" && openPopover) {
      e.preventDefault();
      openPopover = null;
      if (popoverOpener?.isConnected) popoverOpener.focus();
      popoverOpener = null;
    }
  }

  function onWindowPointerDown(e: PointerEvent): void {
    lastInputWasKey = false;
    if (!openPopover) return;
    const node = e.target as HTMLElement | null;
    if (node?.closest("[data-desktop-popover]") || node?.closest("[data-desktop-popover-trigger]")) return;
    openPopover = null;
    popoverOpener = null;
    suppressNextCanvasClick = true;
  }

  function releasePointer(): void {
    cancelPendingMove();
    if (dragPoint) sendPointer(dragPoint.x, dragPoint.y, 0);
    dragPoint = null;
  }

  /** A drag that leaves the canvas (into another monitor's window) keeps moving the remote pointer. */
  function onWindowMouseMove(e: MouseEvent): void {
    if (dragPoint && e.target !== canvasEl) onMouseMove(e);
  }

  function onWindowMouseUp(e: MouseEvent): void {
    if (dragPoint && e.target !== canvasEl) onMouseUp(e);
    suppressNextCanvasClick = false;
  }

  function onWindowResize(): void {
    if (openPopover) {
      openPopover = null;
      popoverOpener = null;
    }
  }

  function onRootMouseMove(e: MouseEvent): void {
    if (!fullscreen || !rootEl) return;
    const rect = rootEl.getBoundingClientRect();
    const relY = e.clientY - rect.top;
    const centerX = rect.left + rect.width / 2;
    if (relY <= 6 && Math.abs(e.clientX - centerX) <= 240) {
      barVisible = true;
    } else if (!barPinned && !activeMenu && barVisible && relY > 64) {
      barVisible = false;
    }
  }
</script>

<svelte:window
  onkeydown={onWindowKeyDown}
  onpointerdown={onWindowPointerDown}
  onmouseup={onWindowMouseUp}
  onmousemove={onWindowMouseMove}
  bind:online
  onblur={releasePointer}
  onresize={onWindowResize}
/>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  bind:this={rootEl}
  data-desktop-tab-id={tab.id}
  class="flex flex-col bg-page {fullscreen ? 'fixed inset-0 z-40' : 'relative h-full'}"
  onmousemove={onRootMouseMove}
>
  {#if !fullscreen}
    <div class="toolbar">
      <Icon name="monitor" size={14} class="shrink-0 text-muted" />
      <span class="min-w-0 truncate font-mono text-xs text-fg-2" title={target} dir="ltr">{target}</span>
      {#if tab.offerSave && connected}<SaveOffer {tab} />{/if}

      {#if fbWidth > 0 && fbHeight > 0}
        {#if canResize}
          <button
            type="button"
            data-desktop-popover-trigger
            class="badge shrink-0 cursor-pointer font-mono text-[11px] hover:border-line-strong"
            aria-label={t(isRdp ? "desktop.resolution" : "desktop.statsResolution")}
            aria-expanded={openPopover === "resolution"}
            title={t(isRdp ? "desktop.resolution" : "desktop.statsResolution")}
            disabled={!connected || multiMonitorCount > 1}
            onclick={(e) => togglePopover("resolution", e.currentTarget, false)}
            dir="ltr"
          >
            <span>{fbWidth}×{fbHeight}</span>
            {#if dpiScale !== 100}
              <span class="text-muted">@{dpiScale}%</span>
            {/if}
          </button>
        {:else}
          <span class="badge shrink-0 font-mono text-[11px]" dir="ltr">{fbWidth}×{fbHeight}</span>
        {/if}
      {/if}

      {#if multiMonitorCount > 1}
        <span class="badge max-w-28 shrink-0 text-[11px]">
          <Icon name="monitors" size={11} class="shrink-0" />
          <span class="truncate">{t("desktop.multiMonitorActive", { count: multiMonitorCount })}</span>
        </span>
      {/if}

      {#if jumpProfileId}
        <span class="badge max-w-28 shrink-0 text-[11px]" title={t("desktop.sshTunnel")}>
          <Icon name="shield" size={11} class="shrink-0" />
          <span class="truncate">{jumpProfile ? jumpProfile.name : t("desktop.sshTunnel")}</span>
        </span>
      {/if}

      {#if captured && !viewOnly}
        <span class="hidden shrink-0 text-[11px] text-muted xl:inline">{t("desktop.releaseHint")}</span>
      {/if}

      <span class="min-w-0 flex-1"></span>

      {#if recording}
        <button
          type="button"
          class="btn btn-xs shrink-0 border-danger-border bg-danger-soft font-mono text-danger"
          aria-label={t("desktop.recordStop")}
          title={t("desktop.recordStop")}
          onclick={stopRecording}
        >
          <span class="inline-block size-2 animate-pulse rounded-full bg-danger-border" aria-hidden="true"></span>
          <span>{formatRecordTime(recordSecs)}</span>
        </button>
      {/if}

      <button
        type="button"
        data-desktop-popover-trigger
        class="btn btn-ghost btn-xs shrink-0"
        aria-label={t("desktop.scale")}
        aria-expanded={openPopover === "scale"}
        title={t("desktop.scaleTitle")}
        onclick={(e) => togglePopover("scale", e.currentTarget, true)}
      >
        <span>{scaleLabel}</span>
        <Icon name="chevron-down" size={11} class="text-muted" />
      </button>

      <button
        type="button"
        class="btn-icon"
        aria-label={t("desktop.viewOnly")}
        aria-pressed={viewOnly}
        title={tip(t("desktop.viewOnly"), "viewOnly")}
        onclick={toggleViewOnly}
      >
        <Icon name={viewOnly ? "eye" : "eye-off"} />
      </button>

      <button
        type="button"
        class="btn btn-ghost btn-xs shrink-0"
        aria-label={t("desktop.specialKeys")}
        aria-haspopup="menu"
        aria-expanded={activeMenu?.kind === "keys"}
        title={tip(t("desktop.specialKeys"), "ctrlAltDel")}
        disabled={!connected}
        onclick={(e) => openKeysMenu(e.currentTarget)}
      >
        <Icon name="zap" size={13} />
        <span class="hidden lg:inline">{t("desktop.keys")}</span>
      </button>

      <button
        type="button"
        class="btn-icon {clipboardSync ? '' : 'opacity-50'}"
        aria-label={t("desktop.clipboardSync")}
        aria-haspopup="menu"
        aria-expanded={activeMenu?.kind === "clipboard"}
        title={t("desktop.clipboardSync")}
        disabled={!connected}
        onclick={(e) => openClipboardMenu(e.currentTarget)}
      >
        <Icon name="clipboard" />
      </button>

      <button
        type="button"
        class="btn-icon"
        aria-label={t("desktop.capture")}
        aria-haspopup="menu"
        aria-expanded={activeMenu?.kind === "capture"}
        title={tip(t("desktop.capture"), "screenshot")}
        disabled={!connected}
        onclick={(e) => openCaptureMenu(e.currentTarget)}
      >
        <Icon name="image" />
      </button>

      {#if isRdp}
        <button
          type="button"
          class="btn-icon"
          aria-label={t(audioMuted ? "desktop.audioUnmute" : "desktop.audioMute")}
          aria-pressed={audioMuted}
          title={t(audioMuted ? "desktop.audioUnmute" : "desktop.audioMute")}
          disabled={!connected}
          onclick={toggleAudioMute}
        >
          <Icon name={audioMuted ? "volume-x" : "volume-2"} />
        </button>
      {/if}

      {#if !isRdp}
        <button
          type="button"
          class="btn-icon"
          aria-label={t("desktop.refresh")}
          title={t("desktop.refresh")}
          disabled={!connected}
          onclick={requestRefresh}
        >
          <Icon name="refresh" />
        </button>
      {/if}

      <button
        type="button"
        data-desktop-popover-trigger
        class="btn-icon"
        aria-label={t("desktop.stats")}
        aria-expanded={openPopover === "stats"}
        title={t("desktop.stats")}
        disabled={!connected}
        onclick={(e) => togglePopover("stats", e.currentTarget, true)}
      >
        <Icon name="activity" />
      </button>

      {#if desktopTabs.length >= 2}
        <button
          type="button"
          class="btn-icon"
          aria-label={t("desktop.desktopWall", { count: desktopTabs.length })}
          title={t("desktop.desktopWall", { count: desktopTabs.length })}
          onclick={() => (wallOpen = true)}
        >
          <Icon name="layout-grid" />
        </button>
      {/if}

      {#if !tabWindow}
        <button
          type="button"
          class="btn-icon"
          aria-label={t("desktop.popOut")}
          title={t("desktop.popOut")}
          onclick={() => void moveTabToWindow(tab)}
        >
          <Icon name="external-link" />
        </button>
      {:else}
        <button
          type="button"
          class="btn-icon"
          aria-label={t("tabMenu.moveToMain")}
          title={t("tabMenu.moveToMain")}
          onclick={() => void moveTabToWindow(tab, "main")}
        >
          <Icon name="panel-left" />
        </button>
      {/if}

      <button
        type="button"
        class="btn-icon"
        aria-label={t("desktop.fullscreen")}
        aria-pressed={fullscreen}
        title={tip(t("desktop.fullscreen"), "fullScreen")}
        onclick={() => void toggleFullscreen()}
      >
        <Icon name="maximize" />
      </button>

      <span class="toolbar-sep" aria-hidden="true"></span>

      {#if connected}
        <button
          type="button"
          class="btn-icon text-danger"
          aria-label={t("desktop.disconnect")}
          title={tip(t("desktop.disconnectTitle"), "disconnectDesktop")}
          onclick={disconnect}
        >
          <Icon name="unplug" />
        </button>
      {:else}
        <button
          type="button"
          class="btn-icon"
          aria-label={t("app.reconnect")}
          title={t("app.reconnect")}
          disabled={tab.connecting}
          onclick={() => reconnect()}
        >
          <Icon name="plug" />
        </button>
      {/if}
    </div>
  {:else}
    <!-- Floating auto-hide fullscreen toolbar -->
    <!-- svelte-ignore a11y_click_events_have_key_events (clicks come from the buttons inside; Enter/Space on them fire click too) -->
    <div
      class="fixed top-0 left-1/2 z-40 -translate-x-1/2 focus-within:translate-y-0 focus-within:opacity-100 focus-within:pointer-events-auto transition-all duration-200 {barPinned ||
      barVisible ||
      !!activeMenu
        ? 'translate-y-0 opacity-100'
        : 'pointer-events-none -translate-y-full opacity-0'}"
      onfocusin={() => (barVisible = true)}
      onmouseleave={() => {
        if (!barPinned && !activeMenu) barVisible = false;
      }}
      onclick={() => {
        // After a button's action the focus returns to the remote screen (an opened menu keeps it)
        void tick().then(() => {
          if (!activeMenu && !openPopover && fullscreen) focusRemote();
        });
      }}
    >
      <div
        bind:this={barEl}
        role="toolbar"
        aria-label={t("desktop.fullscreen")}
        class="flex items-center gap-1.5 rounded-b-lg border border-t-0 border-line bg-raised/95 px-2.5 py-1 shadow-pop backdrop-blur-md"
      >
        <button
          type="button"
          class="btn-icon"
          aria-label={barPinned ? t("desktop.unpinBar") : t("desktop.pinBar")}
          aria-pressed={barPinned}
          title={barPinned ? t("desktop.unpinBar") : t("desktop.pinBar")}
          onclick={() => (barPinned = !barPinned)}
        >
          <Icon name="pin" size={14} />
        </button>
        <span class="max-w-44 truncate font-mono text-xs text-fg-2" dir="ltr">{target}</span>
        {#if multiMonitorCount > 1}
          <button class="btn btn-xs" type="button" title={t("desktop.multiMonitorSingle")} onclick={() => void exitMultiMonitor()}>
            {t("desktop.multiMonitorActive", { count: multiMonitorCount })}
          </button>
        {/if}
        {#if fbWidth > 0 && fbHeight > 0}
          <span class="badge font-mono text-[10px]" dir="ltr">{fbWidth}×{fbHeight}</span>
        {/if}
        {#if connected}
          <span class="badge font-mono text-[10px]" dir="ltr" title={t("desktop.statsLatency")}>
            {fps} FPS{#if latencyMs > 0} · {latencyMs} ms{/if}
          </span>
        {/if}
        <span class="toolbar-sep" aria-hidden="true"></span>
        <button
          type="button"
          class="btn-icon {keyboardGrab ? 'text-link' : ''}"
          aria-label={t("desktop.keyboardGrab")}
          aria-pressed={keyboardGrab}
          title={t("desktop.keyboardGrab")}
          disabled={!connected || viewOnly}
          onclick={() => (keyboardGrab = !keyboardGrab)}
        >
          <Icon name="lock" size={14} />
        </button>
        <button
          type="button"
          class="btn-icon"
          aria-label={t("desktop.specialKeys")}
          title={tip(t("desktop.specialKeys"), "ctrlAltDel")}
          disabled={!connected}
          onclick={(e) => openKeysMenu(e.currentTarget)}
        >
          <Icon name="zap" size={14} />
        </button>
        <button
          type="button"
          class="btn-icon"
          aria-label={t("desktop.typeClipboard")}
          title={t("desktop.typeClipboard")}
          disabled={!connected || viewOnly}
          onclick={() => void typeClipboard()}
        >
          <Icon name="keyboard" size={14} />
        </button>
        <button
          type="button"
          class="btn-icon"
          aria-label={t("desktop.screenshot")}
          title={tip(t("desktop.screenshot"), "screenshot")}
          disabled={!connected}
          onclick={takeScreenshot}
        >
          <Icon name="image" size={14} />
        </button>
        <button
          type="button"
          class="btn-icon {recording ? 'text-danger' : ''}"
          aria-label={recording ? t("desktop.recordStop") : t("desktop.recordStart")}
          title={recording ? t("desktop.recordStop") : t("desktop.recordStart")}
          disabled={!connected}
          onclick={() => (recording ? stopRecording() : startRecording())}
        >
          <Icon name="video" size={14} />
        </button>
        {#if isRdp}
          <button
            type="button"
            class="btn-icon"
            aria-label={t(audioMuted ? "desktop.audioUnmute" : "desktop.audioMute")}
            aria-pressed={audioMuted}
            title={t(audioMuted ? "desktop.audioUnmute" : "desktop.audioMute")}
            disabled={!connected}
            onclick={toggleAudioMute}
          >
            <Icon name={audioMuted ? "volume-x" : "volume-2"} size={14} />
          </button>
        {/if}
        <button
          type="button"
          class="btn-icon"
          aria-label={t("desktop.exitFullscreen")}
          title={tip(t("desktop.exitFullscreen"), "fullScreen")}
          onclick={() => void toggleFullscreen()}
        >
          <Icon name="minimize" size={14} />
        </button>
        {#if connected}
          <button
            type="button"
            class="btn-icon text-danger"
            aria-label={t("desktop.disconnect")}
            title={tip(t("desktop.disconnectTitle"), "disconnectDesktop")}
            onclick={disconnect}
          >
            <Icon name="unplug" size={14} />
          </button>
        {/if}
      </div>
    </div>
  {/if}

  <!-- Resolution & DPI Popover (RDP) -->
  {#if openPopover === "resolution" && canResize}
    <fieldset
      disabled={noResize}
      data-desktop-popover
      class="absolute z-40 max-h-[calc(100%-46px)] w-60 overflow-y-auto rounded-lg border border-line bg-raised p-2.5 text-xs shadow-pop"
      style="top: {popoverAnchor.top}px; left: {popoverAnchor.left}px"
    >
      <div class="mb-2 flex items-center justify-between">
        <span class="font-medium text-fg">{t(isRdp ? "desktop.resolution" : "desktop.statsResolution")}</span>
        <span class="font-mono text-[11px] text-muted" dir="ltr">{fbWidth}×{fbHeight}</span>
      </div>
      {#if noResize}<p class="mb-2 text-[11px] text-muted">{t("desktop.resizeUnsupported")}</p>{/if}

      <button
        type="button"
        class="btn btn-xs mb-2 w-full justify-between {scaleMode === 'auto'
          ? 'border-primary-500/40 bg-accent-soft text-fg'
          : 'btn-ghost'}"
        onclick={setAutoResolution}
      >
        <span>{t("desktop.resolutionAuto")}</span>
        {#if scaleMode === "auto"}<Icon name="check" size={12} class="text-link" />{/if}
      </button>

      <div class="mb-2 grid grid-cols-2 gap-1">
        {#each RESOLUTION_PRESETS as [w, h] (`${w}x${h}`)}
          <button
            type="button"
            class="btn btn-xs font-mono {fbWidth === w && fbHeight === h && scaleMode !== 'auto'
              ? 'border-primary-500/40 bg-accent-soft text-fg'
              : 'btn-ghost'}"
            onclick={() => void applyResolution(w, h, "fit")}
          >
            {w}×{h}
          </button>
        {/each}
      </div>

      <div class="mb-2.5 border-t border-hairline pt-2">
        <div class="mb-1 text-[11px] text-muted">{t("desktop.resolutionCustom")}</div>
        <form
          class="flex items-center gap-1"
          onsubmit={(e) => {
            e.preventDefault();
            void applyResolution(customW, customH, "fit");
          }}
        >
          <input
            type="number"
            min={200}
            max={8192}
            step={2}
            aria-label={`${t("desktop.resolutionCustom")} ${t("desktop.width")}`}
            class="field field-sm w-16 font-mono text-xs"
            bind:value={customW}
          />
          <span class="text-muted">×</span>
          <input
            type="number"
            min={200}
            max={8192}
            step={2}
            aria-label={`${t("desktop.resolutionCustom")} ${t("desktop.height")}`}
            class="field field-sm w-16 font-mono text-xs"
            bind:value={customH}
          />
          <button type="submit" class="btn btn-primary btn-xs ms-auto">
            {t("desktop.apply")}
          </button>
        </form>
      </div>

      {#if isRdp}
      <div class="border-t border-hairline pt-2">
        <div class="mb-1.5 text-[11px] text-muted">{t("desktop.dpiScale")}</div>
        <div class="flex flex-wrap gap-1">
          {#each DPI_OPTIONS as dpi (dpi)}
            <button
              type="button"
              class="btn btn-xs font-mono {dpiScale === dpi
                ? 'border-primary-500/40 bg-accent-soft text-fg'
                : 'btn-ghost'}"
              onclick={() => void applyDpiScale(dpi)}
            >
              {dpi}%
            </button>
          {/each}
        </div>
      </div>
      {/if}
    </fieldset>
  {/if}

  <!-- Display / Scale & Multi-Monitor Popover -->
  {#if openPopover === "scale"}
    <div
      data-desktop-popover
      class="absolute z-40 max-h-[calc(100%-46px)] w-64 overflow-y-auto rounded-lg border border-line bg-raised p-2.5 text-xs shadow-pop"
      style="top: {popoverAnchor.top}px; left: {popoverAnchor.left}px"
    >
      <div class="flex flex-col gap-1">
        {#if canResize}
          <button
            type="button"
            class="flex items-start gap-2 rounded-md px-2 py-1.5 text-start transition-colors hover:bg-wash {scaleMode ===
            'auto'
              ? 'bg-accent-soft'
              : ''}"
            disabled={noResize}
            onclick={() => setAutoResolution()}
          >
            <div class="min-w-0 flex-1">
              <div class="font-medium text-fg">{t("desktop.scaleAuto")}</div>
              <div class="text-[11px] text-muted">{t(noResize ? "desktop.resizeUnsupported" : "desktop.scaleAutoDesc")}</div>
            </div>
            {#if scaleMode === "auto"}<Icon name="check" size={13} class="mt-0.5 text-link" />{/if}
          </button>
        {/if}

        <button
          type="button"
          class="flex items-start gap-2 rounded-md px-2 py-1.5 text-start transition-colors hover:bg-wash {scaleMode ===
          'fit'
            ? 'bg-accent-soft'
            : ''}"
          onclick={() => {
            scaleMode = "fit";
            openPopover = null;
          }}
        >
          <div class="min-w-0 flex-1">
            <div class="font-medium text-fg">{t("desktop.scaleFit")}</div>
            <div class="text-[11px] text-muted">{t("desktop.scaleFitDesc")}</div>
          </div>
          {#if scaleMode === "fit"}<Icon name="check" size={13} class="mt-0.5 text-link" />{/if}
        </button>

        <button
          type="button"
          class="flex items-start gap-2 rounded-md px-2 py-1.5 text-start transition-colors hover:bg-wash {scaleMode ===
          'stretch'
            ? 'bg-accent-soft'
            : ''}"
          onclick={() => {
            scaleMode = "stretch";
            openPopover = null;
          }}
        >
          <div class="min-w-0 flex-1">
            <div class="font-medium text-fg">{t("desktop.scaleStretch")}</div>
            <div class="text-[11px] text-muted">{t("desktop.scaleStretchDesc")}</div>
          </div>
          {#if scaleMode === "stretch"}<Icon name="check" size={13} class="mt-0.5 text-link" />{/if}
        </button>

        <button
          type="button"
          class="flex items-start gap-2 rounded-md px-2 py-1.5 text-start transition-colors hover:bg-wash {scaleMode ===
          '1:1'
            ? 'bg-accent-soft'
            : ''}"
          onclick={() => {
            scaleMode = "1:1";
            zoomLevel = 1;
            openPopover = null;
          }}
        >
          <div class="min-w-0 flex-1">
            <div class="font-medium text-fg">{t("desktop.scaleOriginal")}</div>
            <div class="text-[11px] text-muted">{t("desktop.scaleOriginalDesc")}</div>
          </div>
          {#if scaleMode === "1:1"}<Icon name="check" size={13} class="mt-0.5 text-link" />{/if}
        </button>
      </div>

      <div class="mt-2 flex items-center justify-between border-t border-hairline pt-2">
        <span class="text-[11px] text-muted">{t("desktop.zoom")}</span>
        <div class="flex items-center gap-1">
          <button
            type="button"
            class="btn-icon"
            aria-label={t("desktop.zoomOut")}
            title={t("desktop.zoomOut")}
            disabled={zoomLevel <= 0.5}
            onclick={() => adjustZoom(-0.25)}
          >
            <Icon name="zoom-out" size={13} />
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-xs min-w-12 font-mono"
            aria-label={t("desktop.zoomReset")}
            title={t("desktop.zoomReset")}
            onclick={resetZoom}
          >
            {Math.round(zoomLevel * 100)}%
          </button>
          <button
            type="button"
            class="btn-icon"
            aria-label={t("desktop.zoomIn")}
            title={t("desktop.zoomIn")}
            disabled={zoomLevel >= 2.0}
            onclick={() => adjustZoom(0.25)}
          >
            <Icon name="zoom-in" size={13} />
          </button>
        </div>
      </div>

      {#if isRdp && connected}
        <div class="mt-2 border-t border-hairline pt-2">
          <div class="mb-1.5 flex items-center gap-1.5 font-medium text-fg">
            <Icon name="monitors" size={13} class="text-muted" />
            <span>{t("desktop.multiMonitor")}</span>
          </div>

          {#if monitorsLoading}
            <div class="py-1 text-[11px] text-muted">…</div>
          {:else if monitors.length <= 1}
            <div class="py-1 text-[11px] text-muted">{t("desktop.multiMonitorNone")}</div>
          {:else}
            <div class="mb-2 flex flex-col gap-1">
              {#each monitors as m (m.index)}
                <label class="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 hover:bg-wash">
                  <input
                    type="checkbox"
                    checked={selectedMonitorIndices.includes(m.index)}
                    onchange={() => toggleMonitorChoice(m.index)}
                  />
                  <span class="min-w-0 flex-1 truncate text-fg-2">
                    {m.name || t("desktop.monitorWindowTitle", { num: m.index + 1 })}
                  </span>
                  <span class="font-mono text-[10px] text-muted" dir="ltr">{m.width}×{m.height}</span>
                  {#if m.isPrimary}
                    <span class="badge text-[10px]">{t("desktop.multiMonitorPrimary")}</span>
                  {/if}
                </label>
              {/each}
            </div>

            <div class="flex flex-col gap-1">
              <button
                type="button"
                class="btn btn-xs w-full justify-center"
                onclick={() => void applyMultiMonitor(monitors)}
              >
                {t("desktop.multiMonitorAll", { count: monitors.length })}
              </button>
              <button
                type="button"
                class="btn btn-primary btn-xs w-full justify-center"
                disabled={selectedMonitorIndices.length === 0}
                onclick={() =>
                  void applyMultiMonitor(monitors.filter((m) => selectedMonitorIndices.includes(m.index)))}
              >
                {t("desktop.multiMonitorApply", { count: selectedMonitorIndices.length })}
              </button>
              {#if multiMonitorCount > 1}
                <button
                  type="button"
                  class="btn btn-ghost btn-xs w-full justify-center"
                  onclick={() => void exitMultiMonitor()}
                >
                  {t("desktop.multiMonitorSingle")}
                </button>
              {/if}
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/if}

  <!-- Live Session Stats Popover -->
  {#if openPopover === "stats" && connected}
    <div
      data-desktop-popover
      class="absolute z-40 max-h-[calc(100%-46px)] w-72 overflow-y-auto rounded-lg border border-line bg-raised p-2.5 text-xs shadow-pop"
      style="top: {popoverAnchor.top}px; left: {popoverAnchor.left}px"
    >
      <div class="mb-2 flex items-center gap-1.5 font-medium text-fg">
        <Icon name="activity" size={13} class="text-link" />
        <span>{t("desktop.stats")}</span>
      </div>
      <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-[11px]">
        <dt class="text-muted">{t("desktop.statsDuration")}</dt>
        <dd class="whitespace-nowrap text-end font-mono text-fg" dir="ltr">{formatDuration(durationSecs)}</dd>

        <dt class="text-muted">{t("desktop.statsFps")}</dt>
        <dd class="whitespace-nowrap text-end font-mono text-fg" dir="ltr">{fps}</dd>

        <dt class="text-muted">{t("desktop.statsBandwidth")}</dt>
        <dd class="whitespace-nowrap text-end font-mono text-fg" dir="ltr">{formatBandwidth(bytesPerSec)} · IPC</dd>
        {#if latencyMs > 0 || jitterMs > 0}
          <dt class="text-muted">{t("desktop.statsLatency")}</dt>
          <dd class="whitespace-nowrap text-end font-mono text-fg" dir="ltr">{latencyMs} ms · ±{jitterMs} ms</dd>
        {/if}
        {#if latencyPercentiles.length}
          <dt class="text-muted" dir="ltr">P50 / P95 / P99</dt>
          <dd class="whitespace-nowrap text-end font-mono text-fg" dir="ltr">{latencyPercentiles.join(" / ")} ms</dd>
        {/if}
        {#if queueStats}
          <dt class="text-muted">{t("desktop.statsPackets")}</dt>
          <dd class="whitespace-nowrap text-end font-mono text-fg" dir="ltr">{queueStats.received} / {queueStats.applied} / {queueStats.dropped}</dd>
          <dt class="text-muted">{t("desktop.statsQueue")}</dt>
          <dd class="whitespace-nowrap text-end font-mono text-fg" dir="ltr">{queueStats.pending} · {Math.ceil(queueStats.bytes / 1024)} KiB</dd>
        {/if}
        {#if streamDrops > 0}
          <dt class="text-muted">{t("desktop.statsStreamDrops")}</dt>
          <dd class="whitespace-nowrap text-end font-mono text-fg" dir="ltr">{streamDrops}</dd>
        {/if}
        {#if hasBackendStats}
          <dt class="text-muted">{isRdp ? "GFX" : "RFB"}</dt>
          <dd class="whitespace-nowrap text-end font-mono text-fg" dir="ltr">{serverFps} FPS · {isRdp && !gfxBytesPerSec ? "—" : formatBandwidth(gfxBytesPerSec)}</dd>
        {/if}
        {#if engine}
          <dt class="text-muted">{t("profile.rdpEngine")}</dt>
          <dd class="whitespace-nowrap text-end font-mono text-fg">{engine}</dd>
        {/if}

        <dt class="text-muted">{t("desktop.statsResolution")}</dt>
        <dd class="whitespace-nowrap text-end font-mono text-fg" dir="ltr">
          {fbWidth}×{fbHeight}{#if isRdp} @ {dpiScale}%{/if}
        </dd>

        {#if isRdp}
          <dt class="text-muted">{t("desktop.statsQuality")}</dt>
          <dd class="whitespace-nowrap text-end font-mono text-fg">
            {tab.rdpReq?.quality ?? profile?.rdpQuality ?? "balanced"}{codecName ? ` · ${codecName}${hwDecode ? " (HW)" : ""}` : ""}
          </dd>
        {:else}
          <dt><label class="text-muted" for="vnc-quality-{tab.id}">{t("desktop.statsQuality")}</label></dt>
          <dd class="flex flex-col items-end gap-1">
            <select
              id="vnc-quality-{tab.id}"
              class="field field-sm w-full text-xs"
              value={vncQualityMode}
              onchange={(e) => void setVncQuality(e.currentTarget.value as typeof vncQualityMode)}
            >
              {#each VNC_QUALITY_MODES as mode (mode)}
                <option value={mode}>{t(`desktop.vncQuality.${mode}`)}</option>
              {/each}
            </select>
            {#if vncQuality}
              <span class="font-mono text-fg">{vncQuality}{codecName ? ` · ${codecName}` : ""}</span>
            {/if}
          </dd>
        {/if}

        {#if isRdp || jumpProfileId}
          <dt class="text-muted">{t("desktop.statsChannels")}</dt>
          <dd class="flex flex-wrap justify-end gap-1 font-mono text-[10px]">
            {#if isRdp}
              <span class="badge whitespace-nowrap">DISP {dispReady ? "✓" : "–"}</span>
              <span class="badge whitespace-nowrap">CLIPRDR {cliprdrReady ? "✓" : "–"}</span>
            {/if}
            {#if jumpProfileId}
              <span class="badge">SSH</span>
            {/if}
          </dd>
        {/if}
      </dl>
    </div>
  {/if}

  <!-- Viewport -->
  <div
    bind:this={viewportEl}
    class="relative flex min-h-0 flex-1 {connected ? 'bg-term-bg' : 'bg-page'} {viewportScrollable
      ? 'items-start justify-start overflow-auto'
      : 'items-center justify-center overflow-hidden'}"
  >
    {#if connected}
      {#key force2d}
        {#if composesText}
          <!-- Off screen, not display:none: it takes the focus for the canvas -->
          <textarea
            bind:this={imeEl}
            data-desktop-capture={keyboardGrab && !viewOnly ? "" : undefined}
            data-desktop-view-only={viewOnly ? "" : undefined}
            aria-label={t("desktop.canvasLabel", { target })}
            class="pointer-events-none absolute top-0 left-0 h-px w-px resize-none opacity-0"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            onkeydown={onKeyDown}
            onkeyup={onKeyUp}
            oncompositionstart={() => (composing = true)}
            oncompositionend={() => {
              composing = false;
              flushComposed();
            }}
            oninput={flushComposed}
            onfocus={onRemoteFocus}
            onblur={onRemoteBlur}
          ></textarea>
        {/if}
        <canvas
          bind:this={canvasEl}
          tabindex={composesText ? -1 : 0}
          data-desktop-capture={keyboardGrab && !viewOnly ? "" : undefined}
          data-desktop-view-only={viewOnly ? "" : undefined}
          aria-label={t("desktop.canvasLabel", { target })}
          class="block outline-none {focusRing ? 'ring-1 ring-primary-500' : ''} {viewportScrollable
            ? 'm-auto shrink-0'
            : 'max-h-full max-w-full'}"
          style={canvasStyle}
          onmouseenter={() => void syncOsClipboard()}
          onmousemove={onMouseMove}
          onmousedown={onMouseDown}
          onmouseup={onMouseUp}
          onwheel={onWheel}
          oncontextmenu={(e) => e.preventDefault()}
          onkeydown={onKeyDown}
          onkeyup={onKeyUp}
          onfocus={() => {
            if (imeEl) focusRemote();
            else onRemoteFocus();
          }}
          onblur={() => {
            if (!imeEl) onRemoteBlur();
          }}
        ></canvas>
      {/key}
    {:else}
      <div class="grid h-full w-full place-items-center text-sm text-muted">
        {#if tab.connecting}
          <div class="flex flex-col items-center gap-3">
            <span class="flex items-center gap-2" role="status">
              <Icon name="refresh" class="animate-spin" />{t("app.connecting")}
            </span>
            <!-- A tab that never connected closes, as when its password prompt is cancelled -->
            {#if !tab.connId && !tab.vncMeta}
              <button type="button" class="btn btn-sm" onclick={() => closeUnconnected(tab)}>{t("common.cancel")}</button>
            {/if}
          </div>
        {:else}
          <div class="flex max-w-md flex-col items-center gap-3 px-6 text-center">
            <span class="flex items-center gap-2" role="status">
              <Icon name="unplug" class="text-danger" />{t("app.disconnected")}
            </span>
            {#if tab.lastError}<p class="text-xs break-words text-fg-2 select-text">{tab.lastError}</p>{/if}

            {#if reconnectCountdown > 0}
              <div class="flex items-center gap-2 text-xs text-fg-2" role="status">
                <span>{t("desktop.reconnectingIn", { sec: reconnectCountdown })}</span>
                <button type="button" class="btn btn-ghost btn-xs" onclick={cancelAutoReconnect}>
                  {t("desktop.cancelReconnect")}
                </button>
              </div>
            {/if}

            <div class="flex flex-wrap justify-center gap-2">
              <button type="button" class="btn btn-primary" onclick={() => reconnect()}>
                <Icon name="refresh" size={14} />{t("app.reconnect")}
              </button>
              {#if profile?.wolMac}
                <button type="button" class="btn" onclick={() => void wakeHost()}>
                  <Icon name="power" size={14} />{t("desktop.wakeHost")}
                </button>
              {/if}
              {#if profile}
                <button type="button" class="btn" onclick={() => (app.editor = { profile })}>
                  <Icon name="pencil" size={14} />{t("app.editProfile")}
                </button>
              {/if}
            </div>

            <label class="mt-1 flex cursor-pointer items-center gap-2 text-xs text-muted">
              <input type="checkbox" bind:checked={autoReconnect} />
              <span>{t("desktop.autoReconnect")}</span>
            </label>
          </div>
        {/if}
      </div>
    {/if}
  </div>

  {#if activeMenu}
    {#key activeMenu}
      <ContextMenu
        x={activeMenu.x}
        y={activeMenu.y}
        items={activeMenu.items}
        button={activeMenu.opener}
        onclose={() => {
          const opener = activeMenu?.opener;
          activeMenu = null;
          if (opener?.isConnected) opener.focus();
        }}
      />
    {/key}
  {/if}

  {#if annotateImageUrl}
    <ScreenshotAnnotator
      imageUrl={annotateImageUrl}
      onsave={(url) => void savePngDataUrl(url)}
      oncopy={(url) => void copyPngDataUrl(url)}
      onclose={() => (annotateImageUrl = null)}
    />
  {/if}

  {#if wallOpen}
    <DesktopWallModal
      tabs={desktopTabs}
      activeTabId={app.activeId}
      onselect={(id) => {
        app.activeId = id;
        wallOpen = false;
      }}
      onclose={() => (wallOpen = false)}
    />
  {/if}
</div>
