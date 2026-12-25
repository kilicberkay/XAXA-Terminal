<script module lang="ts">
  // The browser allows about 16 WebGL contexts per page and drops the oldest beyond that; remote desktops need some too
  const MAX_WEBGL = 9;
  /** Panes holding a WebGL context, least recently shown first */
  const webglPanes = new Set<{ shown: () => boolean; drop: () => void }>();
  /** --term-bg, read once per app theme: every read after another terminal was redrawn restyles the whole page */
  const paneBg = { dark: false, value: "" };
</script>

<script lang="ts">
  import { isTauri } from "@tauri-apps/api/core";
  import { getCurrentWebview } from "@tauri-apps/api/webview";
  import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
  import { onMount, tick, untrack } from "svelte";
  import { Terminal, type IMarker, type ITheme } from "@xterm/xterm";
  import { FitAddon } from "@xterm/addon-fit";
  import { SearchAddon, type ISearchOptions } from "@xterm/addon-search";
  import { WebglAddon } from "@xterm/addon-webgl";
  import { Unicode11Addon } from "@xterm/addon-unicode11";
  import { api, onSessionLogError, outputDrained, type FileEntry, type FolderPolicy, type TermControl } from "../lib/api";
  import { ExpectRunner } from "../lib/expect";
  import { openExternal } from "../lib/externalEdits.svelte";
  import { compileRules, highlightTerminal, paletteColors } from "../lib/keywordHighlight";
  import { bellAudible, flashOnBell, notifyAgent, notifyBell, notifyCommandDone, notifyKeyword, notifyOsc, playBell, watchCommandMark, watchOutput } from "../lib/notify";
  import { programState, searchPattern } from "../lib/terminalState";
  import StatusDot from "./StatusDot.svelte";
  import { agentName, parseProgramStatus, STATUS_QUERY_REPLY } from "../lib/agentStatus";
  import { matchAgentProcess } from "../lib/agentRegistry";
  import { registerFgProc } from "../lib/fgProcPoller.svelte";
  import { enqueue, transfers } from "../lib/transfers.svelte";
  import {
    app,
    applySignalAgent,
    applyStatusReport,
    autoCwdReport,
    autoLogFor,
    cancelPaneCommand,
    cancelReconnect,
    capacity,
    connectTab,
    effectivePaneShell,
    endAgentWork,
    focusPane,
    forgetAgent,
    isLocalPane,
    inProjects,
    detachProjectPane,
    movablePane,
    joinedCount,
    markExited,
    movedTerms,
    requestOpenInPane,
    openSearch,
    paneActions,
    paneColor,
    paneConnId,
    paneLabel,
    paneShell,
    paneTarget,
    RECONNECT_TRIES,
    reconnectNow,
    renamePane,
    requestClosePane,
    restartPane,
    takePreviousOutput,
    telnetTarget,
    runStartupCommand,
    sendInput,
    sessionLogFailed,
    setJoined,
    setLocalCwd,
    setPaneCwd,
    setPanelGoTo,
    setPaneLogPath,
    notifyPaneReady,
    setOpening,
    setPaneTerm,
    serialView,
    setSerialView,
    setPaneProgress,
    setPaneTitle,
    setCommandResult,
    setProcessAgent,
    setTabBell,
    splitPane,
    stopSessionLog,
    tabStatus,
    takeAdopted,
    toggleSidePanel,
    toggleZoom,
    trackPastedImage,
    type Pane,
    type Tab,
  } from "../lib/app.svelte";
  import {
    extractViewportLinks,
    findLinksForRow,
    parseFileUri,
    type TerminalLinkMatch,
  } from "../lib/terminalLinks";
  import {
    isMac,
    FIXED_KEYS,
    keyHint,
    markRuleSlow,
    settings,
    shortcut,
    termFontSize,
    ui,
    zoomFont,
    type OverwritePolicy,
  } from "../lib/settings.svelte";
  import { extractRemotePath, isLocalHost, isPlainWsl, localCwd, osc7Host, parseOsc7, parseOsc99, parseOscProgress, windowsCwd } from "../lib/shell";
  import { forgetLocalCwd, loadLocalHost, localHost, paneContextName, refreshHead, resumeClaude, setCwdHost, setCwdState, shellDistro } from "../lib/projects.svelte";
  import { RISKY_COMMAND } from "../lib/snippets";
  import { schemeBackground, terminalTheme } from "../lib/terminalTheme";
  // tr: in terminal setup the local `t` is the xterm instance, so translation is called as tr there
  import { dropPoint } from "../lib/dropPosition";
  import { fmtNumber, isRtl, t, t as tr } from "../lib/i18n.svelte";
  import Rich from "./Rich.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import { PASSWORD_PROMPT, recordClip, recordPaste } from "../lib/clipboard.svelte";
  import { actionKeys } from "../lib/leaderKeys";
  import ContextMenu, { type MenuItem } from "./ContextMenu.svelte";
  import { baseName, caseInsensitiveLocal, decide, isSafeName, joinPath, parentPath, type Decision, type Source } from "./fm/util";
  import { launchItems } from "./launchItems";
  import Icon from "./Icon.svelte";
  import ReconnectBar from "./ReconnectBar.svelte";
  import Modal from "./Modal.svelte";

  let { tab, pane }: { tab: Tab; pane: Pane } = $props();

  /** Flow control ack step; the backend limit (term.rs FLOW_HIGH, 4 MiB) is far above this */
  const ACK_STEP = 128 * 1024;
  const BASE_FONT = '"Geist Mono Variable", ui-monospace, monospace';
  function xtermFont(): string {
    const custom = settings.fontFamily.trim();
    if (!custom) return BASE_FONT;
    const fam = /[^a-z-]/i.test(custom) && !/["',]/.test(custom) ? `"${custom}"` : custom;
    return `${fam}, ${BASE_FONT}`;
  }

  function xtermTheme(): ITheme {
    // The pane is always dark (.dark): the background is read from the pane's own scope
    if (root && (!paneBg.value || paneBg.dark !== ui.dark)) {
      paneBg.value = getComputedStyle(root).getPropertyValue("--term-bg").trim();
      paneBg.dark = ui.dark;
    }
    return terminalTheme(settings.terminalScheme, paneBg.value || undefined);
  }

  const schemeBg = $derived(schemeBackground(settings.terminalScheme));

  let root: HTMLDivElement | undefined = $state();
  let host: HTMLDivElement;
  let term = $state.raw<Terminal>();
  let fit: FitAddon | undefined;
  let sent = { cols: 0, rows: 0 };
  let exitShown = false;
  let disposed = false;
  let reportPalette = false;
  /** Always "dark": the pane is dark in the light app theme too, and so is every color scheme */
  function sendPalette() {
    sendInput(pane, "\x1b[?997;1n", false);
  }
  /** The terminal this component opened (pane.termId becomes null first when the pane resets) */
  let openedId: string | null = null;
  /** The open terminal's output handler (attached again if a move to another window fails) */
  let output: ((b: Uint8Array) => void) | null = null;
  /** Attachment generation sent with acks: 0 for a terminal opened here, else what term_attach returned */
  let ackGen: () => number = () => 0;
  /** pane.key whose shell is open; when key increments a new shell opens in the same xterm (history kept) */
  let openedKey: number | null = null;
  /** Shell open sequence: late output from the old shell must not leak into the new session */
  let gen = 0;
  // On Linux (WebKitGTK) middle click already pastes the primary selection via a native paste event
  const isLinux = typeof navigator !== "undefined" && /Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent);
  const isWindows = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

  const multi = $derived(app.multiExec && pane.joined);
  const focused = $derived(tab.focusedPane === pane.id);
  const status = $derived(tabStatus(tab));
  /** The pane uses the tab's source (shell, connection, serial port); with its own source the tab's connection state does not matter */
  const ownSource = $derived(pane.source ?? null);
  const serial = $derived(!ownSource && tab.kind === "serial");
  const telnetPane = $derived((pane.source?.kind ?? tab.kind) === "telnet");
  const line = $derived(serialView(tab));
  const autoReopen = $derived(line.reopen);
  let telnetEcho = $state(false);
  // State: turning auto-reopen off while a retry failed must show the "[exited]" line
  let retryingSerial = $state(false);
  /** Why the last try to open the port failed: a retry that fails for the same reason says nothing */
  let openFailure = "";
  $effect(() => {
    if (!serial || !autoReopen || !pane.exited || pane.connecting) return;
    const timer = setTimeout(() => {
      if (!disposed && pane.exited && autoReopen) {
        retryingSerial = true;
        restartPane(tab, pane);
      }
    }, 2000);
    return () => clearTimeout(timer);
  });
  const isSsh = $derived(ownSource ? ownSource.kind === "ssh" : tab.kind === "ssh");
  const isLocal = $derived(isLocalPane(tab, pane));
  /** Printed paths are this machine's: a local shell with no ssh running in it */
  const localPaths = $derived(isLocal && !pane.remoteHost);
  const shellId = $derived(effectivePaneShell(tab, pane));
  /** Local folder reports apply: a local shell whose folders can be read here (not plain wsl.exe: distro unknown) */
  const tracksCwd = $derived(isLocal && !isPlainWsl(shellId));
  /** The profile's auto-respond rules in the open session, and their next look at a waiting prompt */
  let expect: ExpectRunner | null = null;
  let expectTimer: ReturnType<typeof setTimeout> | undefined;
  /** The user submitted a line in this shell: a later OSC 7 may come from ssh run inside it */
  let submitted = false;
  /** A line was submitted while the pane is grouped under an ssh host and no OSC 7 from it has come since */
  let awaitingRemote = false;
  /** A local folder report; HEAD is read again (branch switch), a folder in another repository is looked up anew */
  function reportLocalCwd(path: string): void {
    const dir = localCwd(path);
    // A folder it cannot use (UNC, device path): the last one is no longer where the shell is
    if (!dir) return setCwdState(pane, "unsure");
    setCwdState(pane, "reported");
    setLocalCwd(pane, dir, null);
    refreshHead(dir, shellDistro(shellId));
  }
  /** OS-level CWD fallback (/proc/<pid>/cwd on Linux) for shells that don't emit OSC 7 */
  let osCwdTimer: ReturnType<typeof setTimeout> | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let bellTimer: ReturnType<typeof setTimeout> | undefined;
  function probeOsCwd(): void {
    const tid = pane.termId;
    if (
      !isLinux ||
      disposed ||
      !tid ||
      !tracksCwd ||
      pane.exited ||
      pane.remoteHost ||
      pane.cwdState === "reported" ||
      app.vault !== "unlocked" ||
      typeof api.localTermCwd !== "function"
    )
      return;
    void api
      .localTermCwd([tid])
      .then((map) => {
        if (disposed || pane.termId !== tid || pane.cwdState === "reported" || pane.remoteHost) return;
        const raw = map?.[tid];
        const dir = raw ? localCwd(raw) : null;
        if (!dir) return;
        const changed = dir !== pane.localCwd;
        setLocalCwd(pane, dir, null);
        if (changed) refreshHead(dir, shellDistro(shellId));
      })
      .catch(() => {});
  }
  /**
   * Whether an OSC 7 host is this machine (else it is ssh run inside the pane): empty, localhost or this machine's
   * name. A WSL distro is named after Windows unless renamed in wsl.conf; a renamed one is the first host its shell
   * reports before the user submits a line (the injected hook reports at the first prompt), kept on the pane so a
   * move to another window keeps it.
   * shortcut: a renamed distro whose first report comes only after a submitted line counts as remote; read the
   * distro's hostname in the backend if that gets reported.
   */
  function osc7Local(host: string): boolean {
    if (isLocalHost(host, localHost()) || (pane.cwdHost != null && host === pane.cwdHost)) return true;
    if (shellDistro(shellId) === null || pane.cwdHost != null || submitted) return false;
    setCwdHost(pane, host);
    return true;
  }
  const lost = $derived(
    ownSource
      ? ownSource.kind === "ssh" && app.connections[ownSource.connId]?.status !== "connected"
      : tab.kind === "ssh" && status === "closed",
  );
  // A pane with its own source always shows its header: the tab name may refer to another shell/server
  const header = $derived(inProjects(tab) || tab.panes.length > 1 || app.multiExec || pane.logging || !!pane.source);
  /** Not connecting/retrying; the session ended or the connection dropped: Enter/R restarts */
  const ended = $derived(
    !pane.connecting &&
      !(tab.reconnect && !ownSource) &&
      !(tab.connecting && tab.connId && !ownSource) &&
      (lost || pane.exited),
  );

  function restart(): void {
    if (lost && !ownSource) void connectTab(tab);
    else restartPane(tab, pane);
    term?.focus();
  }

  // ---- Search ----
  // Decoration colors must be #RRGGBB: the primary color is pre-blended over the dark terminal background
  const DECORATIONS: ISearchOptions["decorations"] = {
    matchBackground: "#5b273b",
    matchOverviewRuler: "#f74a87",
    activeMatchBackground: "#c02863",
    activeMatchBorder: "#ff9bbd",
    activeMatchColorOverviewRuler: "#ff9bbd",
  };
  let search: SearchAddon | undefined;
  let searchOpen = $state(false);
  let query = $state("");
  let caseSensitive = $state(false);
  let wholeWord = $state(false);
  let regex = $state(false);
  let invalid = $state(false);
  let results = $state<{ index: number; count: number } | null>(null);
  let searchInput = $state<HTMLInputElement>();
  let seenSearchSeq = untrack(() => pane.searchSeq);

  const resultText = $derived(
    !results || !query
      ? ""
      : results.count === 0
        ? "0/0"
        : results.index < 0
          ? `${results.count}+`
          : `${results.index + 1}/${results.count}`,
  );

  /** The user pressed in the terminal since the last search: the selection is theirs, not a match */
  let pressedSinceFind = false;
  /** True while a Ctrl/Cmd+Click intercepted a link in mouse-tracking mode (suppresses follow-up mouseup/click) */
  let interceptedLinkClick = false;
  let clearInterceptedListeners: (() => void) | null = null;
  /** Cached `.xterm-screen` element & DOMRect for zero-layout pointer hit-testing */
  let xtermScreenEl: HTMLElement | null = null;
  let xtermScreenRect: DOMRect | null = null;
  /** Coalesced rAF state & row/cell cache for hover link detection */
  let hoverMoveRaf = 0;
  let pendingHoverPos: { clientX: number; clientY: number; mod: boolean } | null = null;
  let lastPointer: { clientX: number; clientY: number } | null = null;
  let pointerInside = $state(false);
  let hoverSeq = 0;
  let lastHoverCell: { row1: number; col1: number } | null = null;
  let lastHoverRow: { row1: number; viewportY: number; text: string; remote: boolean; links: TerminalLinkMatch[] } | null = null;

  function invalidateScreenRect(): void {
    xtermScreenRect = null;
  }

  function getScreenRect(): DOMRect | null {
    if (!host) return null;
    if (!xtermScreenEl || !xtermScreenEl.isConnected) {
      xtermScreenEl = host.querySelector<HTMLElement>(".xterm-screen");
      xtermScreenRect = null;
    }
    if (!xtermScreenRect) {
      xtermScreenRect = (xtermScreenEl ?? host).getBoundingClientRect();
    }
    return xtermScreenRect;
  }

  function resetInterceptedClick(): void {
    interceptedLinkClick = false;
    const cleanup = clearInterceptedListeners;
    clearInterceptedListeners = null;
    cleanup?.();
  }

  function armInterceptedClick(): void {
    resetInterceptedClick();
    interceptedLinkClick = true;
    const onWinMouseUp = (ev: MouseEvent) => {
      if (host && ev.target instanceof Node && host.contains(ev.target)) {
        ev.stopPropagation();
        ev.preventDefault();
      }
      resetInterceptedClick();
    };
    const onWinBlur = () => resetInterceptedClick();
    window.addEventListener("mouseup", onWinMouseUp, { once: true, capture: true });
    window.addEventListener("blur", onWinBlur, { once: true });
    clearInterceptedListeners = () => {
      window.removeEventListener("mouseup", onWinMouseUp, { capture: true });
      window.removeEventListener("blur", onWinBlur);
    };
  }

  function clearHoverLink(): void {
    if (hoverMoveRaf) {
      cancelAnimationFrame(hoverMoveRaf);
      hoverMoveRaf = 0;
    }
    pendingHoverPos = null;
    hoverSeq++;
    lastHoverCell = null;
    if (hoverLink) hoverLink = null;
  }

  function oscUriToLinkMatch(oscUri: string): TerminalLinkMatch {
    if (/^file:\/\//i.test(oscUri)) {
      const parsed = parseFileUri(oscUri);
      if (parsed) {
        return {
          kind: "file-uri",
          raw: oscUri,
          target: parsed.path,
          fileHost: parsed.host,
          ...(parsed.line !== undefined ? { line: parsed.line } : {}),
          ...(parsed.col !== undefined ? { col: parsed.col } : {}),
          spans: [],
        };
      }
      return { kind: "file-uri", raw: oscUri, target: oscUri, spans: [] };
    }
    return { kind: "web", raw: oscUri, target: oscUri, spans: [] };
  }

  /** Reads an OSC 8 hyperlink URI at a 0-based buffer cell if xterm exposes its internal oscLinkService */
  function osc8AtCell(row0: number, col0: number): string | null {
    if (!term) return null;
    try {
      const line = term.buffer?.active?.getLine(row0);
      const cell = line?.getCell(col0) as unknown as {
        extended?: { urlId?: number };
        _extended?: { urlId?: number };
      } | undefined;
      const urlId = cell?.extended?.urlId ?? cell?._extended?.urlId;
      if (!urlId) return null;
      const svc = (term as unknown as {
        _core?: { _oscLinkService?: { getLinkData?: (id: number) => { uri?: string } | undefined } };
      })._core?._oscLinkService;
      const uri = svc?.getLinkData?.(urlId)?.uri ?? null;
      return uri && !isSsh && !localPaths && /^file:/i.test(uri) ? null : uri;
    } catch {
      return null;
    }
  }

  function onTerminalMouseDownCapture(ev: MouseEvent): void {
    const mod = isMac() ? ev.metaKey : ev.ctrlKey;
    if (ev.button !== 0 || !mod || !term) return;
    const mouseTracking = (term.modes?.mouseTrackingMode ?? "none") !== "none";
    const cell = pointerToCell(ev);
    if (!cell) return;
    const oscUri = osc8AtCell(cell.row1 - 1, cell.col1 - 1);
    const match = oscUri ? null : linkAtCellCached(cell.row1, cell.col1);
    if (!oscUri && !match) return;
    if (match?.needsStat && getFreshPathStat(match.target) === false) return;
    // Always intercept when TUI mouse tracking is active (otherwise xterm forwards the click to the TUI and drops the link).
    // Also intercept wrapped/path matches directly so Ctrl+Click is instant and reliable across all TUI agents.
    if (mouseTracking || match) {
      ev.stopPropagation();
      ev.preventDefault();
      armInterceptedClick();
      clearHoverLink();
      if (oscUri) activateUri(oscUri);
      else if (match) {
        if (match.needsStat) {
          void verifyCandidatePath(match.target).then((ok) => {
            if (ok) void activateTerminalLink(match);
          });
        } else {
          void activateTerminalLink(match);
        }
      }
    }
  }

  function onTerminalMouseUpCapture(ev: MouseEvent): void {
    if (!interceptedLinkClick) return;
    ev.stopPropagation();
    ev.preventDefault();
    resetInterceptedClick();
  }

  /** Paths from another machine that SFTP cannot reach (telnet, serial, ssh in a local shell) are no links */
  const usableLinks = (links: TerminalLinkMatch[]): TerminalLinkMatch[] =>
    isSsh || localPaths ? links : links.filter((l) => l.kind === "web");

  function rowLinksCached(row1: number): TerminalLinkMatch[] {
    const buf = term?.buffer?.active;
    if (!buf) return [];
    const viewportY = buf.viewportY ?? 0;
    const lineText = buf.getLine(row1 - 1)?.translateToString(true) ?? "";
    if (
      lastHoverRow &&
      lastHoverRow.row1 === row1 &&
      lastHoverRow.viewportY === viewportY &&
      lastHoverRow.remote === isSsh &&
      lastHoverRow.text === lineText
    ) {
      return usableLinks(lastHoverRow.links);
    }
    const links = findLinksForRow(buf, row1, isSsh);
    lastHoverRow = { row1, viewportY, text: lineText, remote: isSsh, links };
    return usableLinks(links);
  }

  function linkAtCellCached(row1: number, col1: number): TerminalLinkMatch | null {
    const links = rowLinksCached(row1);
    return (
      links.find((link) =>
        link.spans.some((s) => s.y === row1 && col1 >= s.startX && col1 <= s.endX),
      ) ?? null
    );
  }

  function flushHoverMove(): void {
    hoverMoveRaf = 0;
    const pos = pendingHoverPos;
    pendingHoverPos = null;
    if (!pos || disposed || !term) return;
    if (!pos.mod) {
      clearHoverLink();
      return;
    }
    const cell = pointerToCell(pos);
    if (!cell) {
      clearHoverLink();
      return;
    }
    const sameCell = lastHoverCell?.row1 === cell.row1 && lastHoverCell?.col1 === cell.col1;
    lastHoverCell = cell;
    if (sameCell && hoverLink) {
      hoverLink = { match: hoverLink.match, x: pos.clientX, y: pos.clientY };
      return;
    }
    const oscUri = osc8AtCell(cell.row1 - 1, cell.col1 - 1);
    if (oscUri) {
      hoverSeq++;
      hoverLink = { match: oscUriToLinkMatch(oscUri), x: pos.clientX, y: pos.clientY };
      return;
    }
    const match = linkAtCellCached(cell.row1, cell.col1);
    if (!match) {
      hoverSeq++;
      if (hoverLink) hoverLink = null;
      return;
    }
    if (match.needsStat) {
      const cached = getFreshPathStat(match.target);
      if (cached === true) {
        hoverSeq++;
        hoverLink = { match, x: pos.clientX, y: pos.clientY };
      } else if (cached === false) {
        hoverSeq++;
        if (hoverLink) hoverLink = null;
      } else {
        if (hoverLink) hoverLink = null;
        const seq = ++hoverSeq;
        const clientX = pos.clientX;
        const clientY = pos.clientY;
        void verifyCandidatePaths([match.target]).then((verified) => {
          if (
            disposed ||
            seq !== hoverSeq ||
            !verified.get(match.target) ||
            lastHoverCell?.row1 !== cell.row1 ||
            lastHoverCell?.col1 !== cell.col1
          ) {
            return;
          }
          hoverLink = { match, x: clientX, y: clientY };
        });
      }
      return;
    }
    hoverSeq++;
    hoverLink = { match, x: pos.clientX, y: pos.clientY };
  }

  function onTerminalMouseMove(ev: MouseEvent): void {
    lastPointer = { clientX: ev.clientX, clientY: ev.clientY };
    if (!pointerInside) {
      pointerInside = true;
      invalidateScreenRect();
    }
    const mod = isMac() ? ev.metaKey : ev.ctrlKey;
    if (!mod || !term) {
      clearHoverLink();
      return;
    }
    pendingHoverPos = { clientX: ev.clientX, clientY: ev.clientY, mod: true };
    if (!hoverMoveRaf) {
      hoverMoveRaf = requestAnimationFrame(flushHoverMove);
    }
  }

  $effect(() => {
    if (!pointerInside && !hoverLink) return;
    const onWinKeyDown = (e: KeyboardEvent) => {
      const isMod = isMac() ? e.key === "Meta" : e.key === "Control";
      if (!isMod || !pointerInside || !lastPointer || !term || disposed) return;
      pendingHoverPos = { clientX: lastPointer.clientX, clientY: lastPointer.clientY, mod: true };
      if (!hoverMoveRaf) hoverMoveRaf = requestAnimationFrame(flushHoverMove);
    };
    const onWinKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Control" || e.key === "Meta") clearHoverLink();
    };
    const onWinBlur = () => {
      pointerInside = false;
      lastPointer = null;
      clearHoverLink();
    };
    const onWinResize = () => invalidateScreenRect();
    window.addEventListener("keydown", onWinKeyDown);
    window.addEventListener("keyup", onWinKeyUp);
    window.addEventListener("blur", onWinBlur);
    window.addEventListener("resize", onWinResize);
    return () => {
      window.removeEventListener("keydown", onWinKeyDown);
      window.removeEventListener("keyup", onWinKeyUp);
      window.removeEventListener("blur", onWinBlur);
      window.removeEventListener("resize", onWinResize);
    };
  });

  function pressInTerminal(): void {
    pressedSinceFind = true;
    // Otherwise the addon selects a match again after the next output
    if (searchOpen) search?.clearDecorations();
  }

  function find(dir: 1 | -1, incremental = false): void {
    if (!search) return;
    pressedSinceFind = false;
    invalid = false;
    if (!query) {
      search.clearDecorations();
      results = null;
      return;
    }
    const term = searchPattern(query, regex, wholeWord);
    const opts: ISearchOptions = { caseSensitive, regex: regex || wholeWord, incremental, decorations: DECORATIONS };
    try {
      if (dir === 1) search.findNext(term, opts);
      else search.findPrevious(term, opts);
    } catch {
      // Invalid regex
      invalid = true;
      results = null;
      search.clearDecorations();
    }
  }

  // The addon does not detect option changes (lastSearchOptions is written before comparing): clear the cache
  function refind(): void {
    search?.clearDecorations();
    find(1, true);
  }

  async function showSearch(): Promise<void> {
    const sel = term?.getSelection();
    if (sel) {
      const firstLine = sel.split(/\r?\n/)[0].trim();
      if (firstLine) query = firstLine;
    }
    searchOpen = true;
    await tick();
    searchInput?.select();
    if (sel && query) find(1, true);
  }

  // A search left open in a hidden tab would go over the whole scrollback after each burst of output
  const tabShown = $derived(app.activeId === tab.id);
  $effect(() => {
    if (tabShown || !untrack(() => searchOpen && query)) return;
    search?.clearDecorations();
    return () => {
      if (!disposed && searchOpen && !pressedSinceFind) find(1, true);
    };
  });

  function closeSearch(): void {
    searchOpen = false;
    search?.clearDecorations();
    results = null;
    term?.focus();
  }

  // The search button in the toolbar
  $effect(() => {
    if (pane.searchSeq === seenSearchSeq) return;
    seenSearchSeq = pane.searchSeq;
    void showSearch();
  });

  function refit(): void {
    if (disposed || !term || !fit || !host.offsetWidth || !host.offsetHeight) return;
    try {
      fit.fit();
    } catch {
      return; // if it cannot be measured during re-creation, wait for the next resize
    }
    invalidateScreenRect();
    if (pane.termId && (term.cols !== sent.cols || term.rows !== sent.rows)) {
      sent = { cols: term.cols, rows: term.rows };
      api.termResize(pane.termId, term.cols, term.rows).catch(() => {});
    }
  }

  async function writeClipboardText(text: string): Promise<void> {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch (e) {
        try {
          const res = await api.desktopClipboardWrite(text);
          if (res !== undefined) return;
        } catch {
          // Fall through and surface original error
        }
        throw e;
      }
    }
    await api.desktopClipboardWrite(text);
  }

  /** Copies to the clipboard and keeps the text in the clipboard history (source: terminal or osc52) */
  function copyOut(text: string, source: "terminal" | "osc52" = "terminal"): Promise<void> {
    return writeClipboardText(text).then(() => recordClip(text, source, paneTarget(tab, pane)));
  }

  function copy(): void {
    const s = term?.getSelection();
    if (s) copyOut(s).catch((e) => toast(t("terminal.copyFailed", { error: errorText(e) }), "error"));
  }

  /** The text before the cursor on its line */
  function cursorLine(): string {
    const b = term?.buffer.active;
    return b?.getLine(b.baseY + b.cursorY)?.translateToString(true, 0, b.cursorX) ?? "";
  }

  /**
   * A paste from the OS clipboard goes into the clipboard history, unless the line asks for a password or similar.
   * The prompt is read now; the recording (and its concealed-clipboard check) runs after the paste was sent.
   */
  function notePaste(text: string): void {
    if (PASSWORD_PROMPT.test(cursorLine())) return;
    const target = paneTarget(tab, pane);
    setTimeout(() => recordPaste(text, target), 0);
  }

  let pendingPaste = $state<string | null>(null);
  /** The text waiting for confirmation came from the OS clipboard (recorded when it is pasted) */
  let pendingRecord = false;
  /** Broadcast paste with a command that can do damage on every joined server */
  let pasteDanger = $state(false);
  const pasteLines = $derived(pendingPaste ? pendingPaste.replace(/(?:\r\n|[\r\n])$/, "").split(/\r\n|[\r\n]/).length : 0);
  const pastePreview = $derived(
    pendingPaste ? pendingPaste.split(/\r\n|[\r\n]/, 3).join("\n").slice(0, 200) : "",
  );
  let scrolledUp = $state(false);
  let dragOver = $state(false);

  function isOverPane(position?: { x: number; y: number; toLogical?: (dpr: number) => { x: number; y: number } }): boolean {
    if (!root || !position) return false;
    if (app.vault !== "unlocked") return false;
    if (document.querySelector("dialog[open]")) return false;
    if (app.activeId !== tab.id) return false;
    if (!isSsh || lost) return false;
    const connId = paneConnId(tab, pane);
    if (!connId || app.connections[connId]?.status !== "connected") return false;
    if (getComputedStyle(root).visibility === "hidden") return false;
    const r = root.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const pt = dropPoint(position);
    return pt.x >= r.left && pt.x <= r.right && pt.y >= r.top && pt.y <= r.bottom;
  }

  /** Kind/size/date of a dropped local item (for the "newer"/"resume" rules) from its folder's listing */
  async function localSource(path: string, name: string): Promise<Source> {
    const parent = parentPath(path);
    const e = parent === null ? undefined : (await api.fsList(parent).catch(() => [])).find((x) => x.name === name);
    return e ? { path, name, kind: e.kind, size: e.size, mtime: e.mtime } : { path, name };
  }

  type DropConflict = { name: string; all: boolean; resolve: (r: { policy: Exclude<OverwritePolicy, "ask">; all: boolean }) => void };
  let dropConflict = $state<DropConflict | null>(null);
  let dropConflictOpen = $state(false);
  let linkPickerOpen = $state(false);
  let linkPickerLinks = $state.raw<TerminalLinkMatch[]>([]);
  let LinkPickerComp = $state<typeof import("./TerminalLinkPicker.svelte").default | null>(null);
  let hoverLink = $state.raw<{ match: TerminalLinkMatch; x: number; y: number } | null>(null);
  /** Short-lived LRU stat cache for bare relative path candidates (key: `cwd|distro|raw`) */
  const pathStatCache = new Map<string, { exists: boolean; isDir: boolean; isExecutable: boolean; at: number }>();
  const pathStatInFlight = new Map<string, Promise<boolean>>();
  const PATH_STAT_TTL_MS = 4000;
  const PATH_STAT_MAX = 256;
  const PATH_STAT_BATCH = 32;

  function pathStatKey(raw: string, cwd: string | null, distro: string | null): string {
    return `${cwd ?? ""}|${distro ?? ""}|${raw}`;
  }

  function setPathStatCache(
    key: string,
    entry: { exists: boolean; isDir: boolean; isExecutable: boolean; at: number },
  ): void {
    if (pathStatCache.has(key)) pathStatCache.delete(key);
    pathStatCache.set(key, entry);
    while (pathStatCache.size > PATH_STAT_MAX) {
      const oldest = pathStatCache.keys().next().value;
      if (oldest === undefined) break;
      pathStatCache.delete(oldest);
    }
  }

  function getFreshPathStat(raw: string): boolean | undefined {
    const cwd = pane.localCwd ?? null;
    const distro = shellDistro(shellId);
    const key = pathStatKey(raw, cwd, distro);
    const cached = pathStatCache.get(key);
    if (!cached) return undefined;
    if (Date.now() - cached.at >= PATH_STAT_TTL_MS) {
      pathStatCache.delete(key);
      return undefined;
    }
    // Refresh LRU order
    pathStatCache.delete(key);
    pathStatCache.set(key, cached);
    return cached.exists;
  }

  async function openLinkPicker(): Promise<void> {
    if (!term) return;
    const buf = term.buffer?.active;
    if (!buf) return;
    linkPickerLinks = usableLinks(extractViewportLinks(buf, buf.viewportY, term.rows, isSsh));
    if (!LinkPickerComp) {
      LinkPickerComp = (await import("./TerminalLinkPicker.svelte")).default;
    }
    linkPickerOpen = true;
  }

  function linkActionLabel(match: TerminalLinkMatch): string {
    if (match.kind === "web") return tr("terminal.openUrlHint");
    if (match.kind === "remote-path" || (match.kind === "file-uri" && isSsh)) return tr("terminal.openSftpHint");
    return tr("terminal.openPathHint");
  }

  function pointerToCell(ev: { clientX: number; clientY: number }): { row1: number; col1: number } | null {
    if (!term || !host) return null;
    const rect = getScreenRect();
    if (!rect || rect.width <= 0 || rect.height <= 0 || term.cols <= 0 || term.rows <= 0) return null;
    const relX = ev.clientX - rect.left;
    const relY = ev.clientY - rect.top;
    if (relX < 0 || relY < 0 || relX >= rect.width || relY >= rect.height) return null;
    const col1 = Math.min(term.cols, Math.max(1, Math.floor((relX / rect.width) * term.cols) + 1));
    const vpRow0 = Math.min(term.rows - 1, Math.max(0, Math.floor((relY / rect.height) * term.rows)));
    const baseY = term.buffer?.active?.viewportY ?? 0;
    return { row1: baseY + vpRow0 + 1, col1 };
  }

  function linkAtPointer(ev: MouseEvent): TerminalLinkMatch | null {
    if (!term?.buffer?.active) return null;
    const cell = pointerToCell(ev);
    if (!cell) return null;
    const oscUri = osc8AtCell(cell.row1 - 1, cell.col1 - 1);
    if (oscUri) return oscUriToLinkMatch(oscUri);
    return linkAtCellCached(cell.row1, cell.col1);
  }

  async function verifyCandidatePaths(raws: readonly string[]): Promise<Map<string, boolean>> {
    const out = new Map<string, boolean>();
    if (!raws.length) return out;
    const cwd = pane.localCwd ?? null;
    const distro = shellDistro(shellId);
    const unique = [...new Set(raws)];
    const pendingWaits: Array<Promise<void>> = [];
    const missing: Array<{ raw: string; key: string; resolve: (ok: boolean) => void }> = [];

    for (const raw of unique) {
      const cached = getFreshPathStat(raw);
      if (cached !== undefined) {
        out.set(raw, cached);
        continue;
      }
      const key = pathStatKey(raw, cwd, distro);
      const inFlight = pathStatInFlight.get(key);
      if (inFlight) {
        pendingWaits.push(
          inFlight.then((ok) => {
            out.set(raw, ok);
          }),
        );
        continue;
      }
      let resolveFn!: (ok: boolean) => void;
      const promise = new Promise<boolean>((resolve) => {
        resolveFn = resolve;
      });
      pathStatInFlight.set(key, promise);
      missing.push({ raw, key, resolve: resolveFn });
    }

    if (missing.length) {
      for (let i = 0; i < missing.length; i += PATH_STAT_BATCH) {
        const chunk = missing.slice(i, i + PATH_STAT_BATCH);
        const now = Date.now();
        try {
          const res = await api.fsStatPaths(
            chunk.map((c) => c.raw),
            cwd,
            distro,
          );
          for (let j = 0; j < chunk.length; j++) {
            const item = chunk[j];
            const st = res?.[j];
            const entry = {
              exists: !!st?.exists,
              isDir: !!st?.isDir,
              isExecutable: !!st?.isExecutable,
              at: now,
            };
            setPathStatCache(item.key, entry);
            pathStatInFlight.delete(item.key);
            out.set(item.raw, entry.exists);
            item.resolve(entry.exists);
          }
        } catch {
          for (const item of chunk) {
            pathStatInFlight.delete(item.key);
            out.set(item.raw, false);
            item.resolve(false);
          }
        }
      }
    }

    if (pendingWaits.length) await Promise.all(pendingWaits);
    return out;
  }

  async function verifyCandidatePath(raw: string): Promise<boolean> {
    const res = await verifyCandidatePaths([raw]);
    return res.get(raw) ?? false;
  }

  async function openRemoteTerminalPath(rawPath: string): Promise<void> {
    const cId = paneConnId(tab, pane);
    if (!cId) return;
    const resolved = extractRemotePath(rawPath, pane.cwd ?? null) ?? (rawPath.startsWith("/") ? rawPath : null);
    if (!resolved) return;
    try {
      const remotePath = await resolveRemotePath(cId, resolved);
      const stats = await api.sftpStat(cId, [remotePath]).catch(() => []);
      const entry = stats[0];
      const targetDir = (entry && entry.kind === "dir" ? remotePath : parentPath(remotePath)) ?? "/";
      setPanelGoTo(tab, { connId: cId, path: targetDir });
      if (!tab.sidePanel) toggleSidePanel(tab);
      if (entry && entry.kind === "file") {
        await openSelectedInEditor(cId, remotePath);
      }
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function activateTerminalLink(match: TerminalLinkMatch, revealOnly = false): Promise<void> {
    if (match.kind === "web") {
      api.openExternalUrl(match.target).catch((e) => toast(errorText(e), "error"));
      return;
    }
    if (match.kind === "remote-path") {
      await openRemoteTerminalPath(match.target);
      return;
    }
    // file-uri on an SSH pane routes to remote SFTP unless explicitly targeting localhost on a local pane
    if (match.kind === "file-uri" && isSsh) {
      await openRemoteTerminalPath(match.target);
      return;
    }
    if (!localPaths || (match.kind === "file-uri" && match.fileHost && !isLocalHost(match.fileHost, localHost()))) {
      toast(tr("err.fs.invalidPath"), "error");
      return;
    }
    try {
      const outcome = await api.fsOpenPath({
        path: match.target,
        cwd: pane.localCwd ?? null,
        distro: shellDistro(shellId),
        revealOnly,
        editor: settings.externalEditor || null,
        ...(match.line !== undefined ? { line: match.line } : {}),
        ...(match.col !== undefined ? { col: match.col } : {}),
      });
      if (!revealOnly && outcome.action === "revealed") {
        toast(tr("terminal.executableRevealed"), "info");
      }
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function activateUri(uri: string): void {
    const trimmed = uri.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      api.openExternalUrl(trimmed).catch((e) => toast(errorText(e), "error"));
      return;
    }
    if (/^file:\/\//i.test(trimmed)) {
      const parsed = parseFileUri(trimmed);
      if (!parsed) {
        toast(tr("err.url.invalid"), "error");
        return;
      }
      void activateTerminalLink({
        kind: "file-uri",
        raw: trimmed,
        target: parsed.path,
        fileHost: parsed.host,
        ...(parsed.line !== undefined ? { line: parsed.line } : {}),
        ...(parsed.col !== undefined ? { col: parsed.col } : {}),
        spans: [],
      });
      return;
    }
    api.openExternalUrl(trimmed).catch((e) => toast(errorText(e), "error"));
  }

  function askDropConflict(name: string) {
    return new Promise<{ policy: Exclude<OverwritePolicy, "ask">; all: boolean }>((resolve) => {
      dropConflict = { name, all: false, resolve };
      dropConflictOpen = true;
    });
  }

  function answerDrop(policy: Exclude<OverwritePolicy, "ask">): void {
    const cur = dropConflict;
    dropConflict = null;
    dropConflictOpen = false;
    cur?.resolve({ policy, all: cur.all });
  }

  // Handled one after another: a second drop or download must not replace the first one's open conflict question
  let dropChain = Promise.resolve();
  function queueDrop(run: () => Promise<void>): void {
    dropChain = dropChain.then(run).catch((e) => {
      if (!disposed) toast(errorText(e), "error");
    });
  }

  /** The home folder also where files are only reachable by SCP */
  const noSftp = (e: unknown) => typeof e === "string" && e.startsWith("err.sftp.subsystem");
  const remoteHome = (connId: string) =>
    api.sftpHome(connId).catch(async (e) => {
      if (!noSftp(e)) throw e;
      return (await api.sshShellList(connId, null)).dir;
    });

  /** The folder a drop goes to and what it holds */
  async function dropTarget(connId: string): Promise<{ dir: string; entries: FileEntry[] }> {
    try {
      const dir = pane.cwd || (await api.sftpHome(connId));
      return { dir, entries: await api.sftpList(connId, dir) };
    } catch (e) {
      if (!noSftp(e)) throw e;
      const { dir, names } = await api.sshShellList(connId, pane.cwd || null);
      const entries = names.map(([name, folder]): FileEntry =>
        ({ name, path: joinPath(dir, name), kind: folder ? "dir" : "other", size: 0, mtime: null, perms: null }));
      return { dir, entries };
    }
  }

  /** Decides each dropped item's target name, then hands the uploads to the transfer queue (progress, cancel, quit guard) */
  async function uploadDropped(paths: string[]): Promise<void> {
    const connId = paneConnId(tab, pane);
    if (disposed || !paths.length) return;
    if (!connId || app.connections[connId]?.status !== "connected") {
      // Also a drop that waited for another one's question while the connection went away
      if (isSsh) toast(t("terminal.connectionLost"), "error");
      return;
    }
    let dir: string;
    let existing: Map<string, FileEntry>;
    try {
      const target = await dropTarget(connId);
      dir = target.dir;
      existing = new Map(target.entries.map((e) => [e.name, e]));
    } catch (e) {
      if (!disposed) toast(errorText(e), "error");
      return;
    }
    // Names chosen earlier in this drop or still waiting in the queue for this folder are taken too,
    // so a dropped "a (1).txt" does not overwrite the "a (1).txt" another item was just renamed to
    const reserved = new Set(transfers.filter((job) =>
      job.direction === "upload" && job.connId === connId &&
      (job.status === "queued" || job.status === "running" || job.status === "paused") &&
      joinPath(dir, baseName(job.to)) === job.to,
    ).map((job) => baseName(job.to)));
    const taken = new Set([...existing.keys(), ...reserved]);
    // Same-name items follow the file manager's overwrite rule (ask by default) instead of being replaced
    let all: Exclude<OverwritePolicy, "ask"> | null = settings.overwriteUpload === "ask" ? null : settings.overwriteUpload;
    const jobs: { from: string; name: string; resume: boolean; policy?: FolderPolicy }[] = [];
    // Left out by the rule; what the user skipped in the question needs no notice
    let skipped = 0;
    for (const localPath of paths) {
      const name = baseName(localPath);
      if (!name) continue;
      if (!isSafeName(name)) {
        toast(t("fm.invalidNameSkipped", { name }), "error");
        continue;
      }
      const dst: FileEntry | undefined = reserved.has(name)
        ? { name, path: joinPath(dir, name), kind: "other", size: 0, mtime: null, perms: null }
        : existing.get(name);
      let d: Decision = { action: "write", name, resume: false };
      let inner: FolderPolicy | undefined;
      if (dst) {
        const src = await localSource(localPath, name);
        let policy = all;
        if (policy === null && !disposed) {
          const r = await askDropConflict(name);
          policy = r.policy;
          if (r.all) all = r.policy;
        }
        if (disposed || policy === null) return;
        // Folder onto a folder: merged, the rule applies to the files inside (as in the file manager)
        if (src.kind === "dir" && dst.kind === "dir" && policy !== "rename") {
          inner = policy === "resume" ? "overwrite" : policy;
          d = { action: "write", name, resume: policy === "resume" };
        } else d = decide(policy, src, dst, taken);
        if (d.action === "skip" && (policy !== "skip" || settings.overwriteUpload === "skip")) skipped++;
      }
      if (d.action === "skip") continue;
      taken.add(d.name);
      reserved.add(d.name);
      jobs.push({ from: localPath, name: d.name, resume: d.resume, policy: inner });
    }
    if (disposed) return;
    if (skipped) toast(t("fmTransfers.skipped", { count: skipped }), "info");
    if (!jobs.length) return;
    toast(
      jobs.length === 1
        ? t("terminal.uploadingFile", { name: jobs[0].name, dir })
        : t("terminal.uploadingFiles", { count: jobs.length, dir }),
      "info",
    );
    let left = jobs.length;
    let ok = 0;
    for (const j of jobs) {
      const to = joinPath(dir, j.name);
      const job = enqueue({ connId, direction: "upload", from: j.from, to, name: j.name, resume: j.resume, policy: j.policy }, () => {
        if (job.status === "done") ok++;
        // A retried failure calls back again: left is then below 0 and nothing more is shown
        if (--left === 0 && ok > 0)
          toast(ok === 1 ? t("terminal.uploadedFile", { dir }) : t("terminal.uploadedFiles", { count: ok, dir }), "success");
      });
    }
  }

  /** oneLine: the lines are joined with spaces so nothing runs before the user presses Enter */
  function confirmPaste(oneLine = false): void {
    const text = pendingPaste;
    pendingPaste = null;
    if (!pane.termId) return toast(t("session.openTerminalFirst"));
    if (text && pendingRecord) notePaste(text);
    if (text) pasteText(oneLine ? text.replace(/[\r\n]+$/, "").replace(/\r\n|[\r\n]/g, " ") : text);
    term?.focus();
  }

  /** Set while pasting text meant for this pane only (xterm emits the paste synchronously through onData) */
  let pasteHereOnly = false;
  let pasting = false;

  // xterm does not filter pasted text: a pasted "\x1b[201~" would end bracketed paste early and the rest would run
  // as typed commands. Removing a marker can join its neighbours into a new one, so repeat until none is left.
  // broadcast false: joined panes do not get it even with broadcast input on
  function pasteText(text: string, broadcast = true): void {
    let prev;
    do {
      prev = text;
      text = text.replace(/\x1b\[20[01]~/g, "");
    } while (text !== prev);
    pasteHereOnly = !broadcast;
    pasting = true;
    try {
      term?.paste(text);
    } finally {
      pasteHereOnly = pasting = false;
    }
  }

  function cancelPaste(): void {
    pendingPaste = null;
    term?.focus();
  }

  const paneTagColor = $derived(paneColor(tab, pane));
  const isProd = $derived(paneTagColor === "red");
  const PANE_COLOR_CLASS = {
    red: "bg-danger",
    amber: "bg-warning",
    green: "bg-success",
    blue: "bg-blue-500",
    purple: "bg-purple-500",
  } as const;

  /**
   * Returns true if the text was sent for confirmation (multi-line, or a risky command while broadcasting or on a red/prod pane).
   * record: the text came from the OS clipboard and goes into the clipboard history once pasted.
   */
  function holdMultiline(text: string, record = true): boolean {
    // One question at a time: the text it is about stays
    if (pendingPaste !== null) {
      cancelPasteBtn?.focus();
      return true;
    }
    // With bracketed paste on (bash 5.1+, fish, zsh, vim, Claude Code…) the program gets the text as one block, lines do not run as commands.
    // Broadcast input and red/production panes always confirm risky or multi-line pastes.
    const broadcast = app.multiExec && pane.joined;
    pasteDanger = (broadcast || isProd) && RISKY_COMMAND.test(text);
    const ask = settings.confirmMultilinePaste && !(term?.modes.bracketedPasteMode && !broadcast && !isProd) && /[\r\n]/.test(text);
    if (!ask && !pasteDanger) return false;
    pendingPaste = text;
    pendingRecord = record;
    return true;
  }

  // Shift+Insert, middle click and menu paste reach xterm's textarea as a native paste event
  function onNativePaste(e: ClipboardEvent): void {
    const text = e.clipboardData?.getData("text/plain") ?? "";
    // The event carries the clipboard's files without the permission prompt navigator.clipboard.read() may show
    const image = !text && isSsh ? pickImage(Array.from(e.clipboardData?.files ?? [])) : undefined;
    if (image) {
      e.preventDefault();
      e.stopPropagation();
      void pasteImage(image);
      return;
    }
    const held = holdMultiline(text);
    if (!held && text) notePaste(text);
    // xterm pastes it itself, except where markers must go or other panes get it in their own encoding
    if (!held && !text.includes("\x1b") && !(app.multiExec && pane.joined)) return;
    e.preventDefault();
    e.stopPropagation();
    if (!held) pasteText(text);
  }

  async function readClipboardText(): Promise<{ text: string; failed: unknown }> {
    let failed: unknown = null;
    if (navigator.clipboard?.readText) {
      try {
        return { text: await navigator.clipboard.readText(), failed: null };
      } catch (e) {
        failed = e;
      }
    }
    try {
      const native = await api.desktopClipboardRead();
      if (typeof native === "string") {
        return { text: native, failed: null };
      }
    } catch (e) {
      failed ??= e;
    }
    return { text: "", failed };
  }

  /** ctrlV: plain Ctrl+V taken over by the Windows-style setting */
  async function paste(ctrlV = false): Promise<void> {
    const target = pane.termId;
    const current = () => !disposed && target === pane.termId;
    let { text, failed } = await readClipboardText();
    if (!current()) return;
    if (text) {
      if (holdMultiline(text)) return;
      notePaste(text);
      pasteText(text);
      term?.focus();
      return;
    }
    if (!isSsh && ctrlV) {
      // No text (an image, say): ^V goes through as without the setting, so an AI agent reads the clipboard itself
      sendInput(pane, "\x16", true, true);
      term?.focus();
      return;
    }
    if (isSsh) {
      try {
        const image = await clipboardImage();
        if (!current()) return;
        if (image) {
          term?.focus();
          await pasteImage(image);
          return;
        }
      } catch (e) {
        failed ??= e;
      }
    }
    if (failed) toast(t("terminal.pasteFailed", { error: errorText(failed) }), "error");
    else term?.focus();
  }

  /** PNG first: macOS also offers the same screenshot as TIFF, which AI agents don't read */
  function pickImage(blobs: Blob[]): Blob | undefined {
    const images = blobs.filter((b) => b.type.startsWith("image/"));
    return images.find((b) => b.type === "image/png") ?? images[0];
  }

  // Keyboard shortcuts have no paste event; this API may be missing or ask for permission depending on the webview
  async function clipboardImage(): Promise<Blob | undefined> {
    if (navigator.clipboard?.read) {
      try {
        for (const item of await navigator.clipboard.read()) {
          const type = item.types.find((x) => x === "image/png") ?? item.types.find((x) => x.startsWith("image/"));
          if (type) return item.getType(type);
        }
      } catch {
        // Fall back to native OS clipboard image reader (e.g. WebKitGTK on Linux)
      }
    }
    try {
      const b64 = await api.desktopClipboardReadImage();
      if (typeof b64 === "string" && b64.length > 0) {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Blob([bytes], { type: "image/png" });
      }
    } catch {
      // No native image available
    }
    return undefined;
  }

  /**
   * AI agents (Claude Code, Codex…) on the server can't reach this machine's clipboard: the image is uploaded
   * to the server's /tmp (random name, owner-only, outside the working folder) and its path pasted instead
   */
  async function pasteImage(image: Blob): Promise<void> {
    const target = pane.termId;
    const connId = paneConnId(tab, pane);
    if (lost || !connId || app.connections[connId]?.status !== "connected") {
      toast(t("terminal.imagePasteOffline"), "error");
      return;
    }
    let local: string;
    try {
      local = await api.fsWriteTempImage(await image.arrayBuffer());
    } catch (e) {
      toast(t("terminal.imagePasteFailed", { error: errorText(e) }), "error");
      return;
    }
    const name = baseName(local);
    const to = `/tmp/${name}`;
    toast(t("terminal.uploadingImage"), "info");
    const job = enqueue({ connId, direction: "upload", from: local, to, name }, () => {
      if (job.status === "error" && job.retryAt !== null) return; // an automatic retry calls back again
      void api.fsRemove(local, false).catch(() => {});
      // A failure was already reported by the transfer queue
      if (job.status !== "done") return;
      // Removed when the connection closes cleanly, not now: the agent reads it later
      trackPastedImage(job.connId, to);
      // The upload keeps the local file's 0600; Windows has no such mode to copy. Best effort: some servers refuse SETSTAT
      if (isWindows) void api.sftpChmod(connId, to, 0o600).catch(() => {});
      // The file exists only on this server
      if (!disposed && target === pane.termId) pasteText(to, false);
    });
  }

  /** xterm mouse reports (X10 / SGR / URXVT encodings), one or more in a chunk */
  const MOUSE_REPORT = /^(?:\x1b\[M[\s\S]{3}|\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[\d+;\d+;\d+M)+$/;

  // ---- Pane name (header) ----
  let editingName = $state(false);
  let nameDraft = $state("");
  let nameInput = $state<HTMLInputElement>();
  async function startPaneRename(): Promise<void> {
    nameDraft = pane.name ?? "";
    editingName = true;
    await tick();
    nameInput?.focus();
  }
  /** byKey false: ended by a click elsewhere, which keeps its focus */
  function endPaneRename(save: boolean, byKey = true): void {
    if (!editingName) return;
    editingName = false;
    if (save) renamePane(pane, nameDraft);
    if (byKey) term?.focus();
  }

  // ---- Size badge: columns × rows for a moment after a resize ----
  let sizeBadge = $state<string | null>(null);
  let sizeTimer: ReturnType<typeof setTimeout> | undefined;
  function showSize(cols: number, rows: number): void {
    sizeBadge = `${cols}×${rows}`;
    clearTimeout(sizeTimer);
    sizeTimer = setTimeout(() => (sizeBadge = null), 1000);
  }

  // ---- Context menu ----
  let menu = $state<{ x: number; y: number; items: MenuItem[] } | null>(null);

  async function resolveRemotePath(cId: string, rawPath: string): Promise<string> {
    if (!rawPath.startsWith("~/")) return rawPath;
    const home = await remoteHome(cId);
    const base = home.endsWith("/") ? home.slice(0, -1) : home;
    return `${base}/${rawPath.slice(2)}`;
  }

  async function openSelectedInEditor(cId: string, rawPath: string): Promise<void> {
    try {
      const remotePath = await resolveRemotePath(cId, rawPath);
      await openExternal(cId, remotePath);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function downloadSelectedPath(cId: string, rawPath: string): Promise<void> {
    try {
      const remotePath = await resolveRemotePath(cId, rawPath);
      const dir = await openDialog({ directory: true, title: t("fmMenu.download") });
      if (typeof dir !== "string" || !dir) return;
      queueDrop(() => downloadInto(cId, remotePath, dir));
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  /** A same-name item in the chosen folder follows the file manager's overwrite rule (ask by default) */
  async function downloadInto(cId: string, from: string, dir: string): Promise<void> {
    const name = baseName(from);
    if (!isSafeName(name)) {
      toast(t("fm.invalidNameSkipped", { name }), "error");
      return;
    }
    const fold = (n: string) => (caseInsensitiveLocal(dir) ? n.toLowerCase() : n);
    const existing = new Map((await api.fsList(dir)).map((e) => [fold(e.name), e]));
    // A download still on its way to this name is asked about too
    for (const job of transfers) {
      const n = baseName(job.to);
      if (job.direction === "download" && ["queued", "running", "paused"].includes(job.status) && joinPath(dir, n) === job.to)
        existing.set(fold(n), { name: n, path: job.to, kind: "other", size: 0, mtime: null, perms: null });
    }
    const dst = existing.get(fold(name));
    let d: Decision = { action: "write", name, resume: false };
    let policy: FolderPolicy | undefined;
    if (dst) {
      const e = (await api.sftpStat(cId, [from]).catch(() => []))[0];
      // Size and date of a link are not those of the file it points to
      const src: Source = e && e.kind !== "symlink" ? { path: from, name, kind: e.kind, size: e.size, mtime: e.mtime } : { path: from, name };
      if (disposed) return;
      const rule = settings.overwriteDownload === "ask" ? (await askDropConflict(name)).policy : settings.overwriteDownload;
      // Folder onto a folder: merged, the rule applies to the files inside (as in the file manager)
      if (src.kind === "dir" && dst.kind === "dir" && rule !== "rename") {
        policy = rule === "resume" ? "overwrite" : rule;
        d = { action: "write", name, resume: rule === "resume" };
      } else d = decide(rule, src, dst, { has: (n) => existing.has(fold(n)) });
    }
    if (disposed) return;
    if (d.action === "skip") {
      toast(t("fmTransfers.skipped", { count: 1 }), "info");
      return;
    }
    enqueue({ connId: cId, direction: "download", from, to: joinPath(dir, d.name), name: d.name, resume: d.resume, policy });
  }

  function openMenu(x: number, y: number, contextEvent?: MouseEvent): void {
    const items: MenuItem[] = [];
    const hovered = contextEvent ? linkAtPointer(contextEvent) : null;
    if (hovered) {
      items.push({
        label:
          hovered.kind === "web"
            ? t("terminal.openUrl")
            : hovered.kind === "remote-path" || (hovered.kind === "file-uri" && isSsh)
              ? t("terminal.openInSftp")
              : t("terminal.openPath"),
        icon: hovered.kind === "web" ? "external-link" : "folder",
        run: () => void activateTerminalLink(hovered),
      });
      if (hovered.kind === "local-path" || (hovered.kind === "file-uri" && !isSsh)) {
        items.push({
          label: t("terminal.revealInFolder"),
          icon: "folder",
          run: () => void activateTerminalLink(hovered, true),
        });
      }
      items.push({
        label: t("terminal.copyLink"),
        icon: "copy",
        run: () =>
          void copyOut(hovered.kind === "web" ? hovered.target : hovered.raw)
            .then(() => toast(t("common.copied"), "success"))
            .catch((e) => toast(t("terminal.copyFailed", { error: errorText(e) }), "error")),
      });
    }
    const hasSel = !!term?.hasSelection();
    if (hasSel) items.push({ label: t("termMenu.copy"), icon: "copy", sep: !!hovered, keys: FIXED_KEYS.copyPaste[0], run: copy });
    items.push(
      { label: t("termMenu.paste"), icon: "import", sep: !!hovered && !hasSel, keys: FIXED_KEYS.copyPaste[1], run: () => void paste() },
      { label: t("termMenu.selectAll"), icon: "check", run: () => term?.selectAll() },
    );
    const telnet = telnetPane;
    const id = pane.termId;
    const control = (label: string, command: TermControl): MenuItem => ({
      label, icon: "terminal", disabled: !id,
      run: () => { if (id) void api.termControl(id, command).catch((e) => toast(errorText(e), "error")); },
    });
    if (serial || telnet) {
      const children = [control(telnet ? "BRK" : "BREAK (250 ms)", "break")];
      if (telnet) children.push(control("AYT", "ayt"), control("IP", "ip"));
      const remoteId = ownSource?.kind === "telnet" ? ownSource.profileId : tab.telnet?.profileId;
      const port = telnet ? app.profiles.find((p) => p.id === remoteId)?.telnet?.rfc2217 : tab.serial;
      if (serial || (telnet && port)) {
        children.push(control("DTR ↑", { dtr: true }), control("DTR ↓", { dtr: false }));
        if (port?.flowControl !== "hardware")
          children.push(control("RTS ↑", { rts: true }), control("RTS ↓", { rts: false }));
      }
      if (serial) {
        children.push(
          { label: t("termMenu.reopen"), icon: autoReopen ? "check" : "refresh", sep: true, run: () => { retryingSerial = false; void setSerialView(tab, { reopen: !line.reopen }); } },
          { label: t("termMenu.hex"), icon: line.hex ? "check" : "terminal", run: () => void setSerialView(tab, { hex: !line.hex }) },
          { label: t("termMenu.echo"), icon: line.echo ? "check" : "terminal", run: () => void setSerialView(tab, { echo: !line.echo }) },
        );
        for (const value of ["CR", "LF", "CRLF"] as const)
          children.push({ label: `Enter → ${value}`, icon: "terminal", checked: line.lineEnd === value, run: () => void setSerialView(tab, { lineEnd: value }) });
      } else children.push({ label: t("termMenu.echo"), icon: telnetEcho ? "check" : "terminal", sep: true, run: () => (telnetEcho = !telnetEcho) });
      items.push({ label: telnet ? "Telnet" : t("termMenu.serial"), icon: "terminal", sep: true, children });
    }
    const liveSsh = paneConnId(tab, pane);
    const selectedPath = hasSel && liveSsh ? extractRemotePath(term!.getSelection(), pane.cwd ?? null) : null;
    if (liveSsh && selectedPath) {
      items.push(
        { label: t("fmMenu.openExternal"), icon: "edit", sep: true, run: () => void openSelectedInEditor(liveSsh, selectedPath) },
        { label: t("fmMenu.download"), icon: "download", run: () => void downloadSelectedPath(liveSsh, selectedPath) },
      );
    }
    if (commands.length)
      items.push(
        { label: t("terminal.prevCommand"), icon: "chevron-up", sep: true, keys: actionKeys("prevCommand"), run: () => jumpCommand(-1) },
        { label: t("terminal.nextCommand"), icon: "chevron-down", keys: actionKeys("nextCommand"), run: () => jumpCommand(1) },
        { label: t("terminal.copyLastOutput"), icon: "copy", run: copyLastOutput },
      );
    items.push(
      { label: t("termMenu.find"), icon: "search", sep: true, keys: FIXED_KEYS.search[0], run: () => openSearch(pane) },
      { label: t("terminal.linkPickerTitle"), icon: "external-link", keys: FIXED_KEYS.openLink[0], run: () => void openLinkPicker() },
      { label: t("termMenu.clear"), icon: "trash", run: () => term?.clear() },
      { label: t("termMenu.reset"), icon: "refresh", run: () => term?.reset?.() },
    );
    if (tab.kind !== "serial" && tab.kind !== "telnet")
      items.push(
        { label: t("terminal.splitRow"), icon: "split-h", sep: true, keys: actionKeys("splitPane"), run: () => splitPane(tab, "row") },
        { label: t("terminal.splitCol"), icon: "split-v", keys: actionKeys("splitDown"), run: () => splitPane(tab, "col") },
      );
    if (tab.kind !== "serial" && tab.kind !== "telnet")
      items.push({
        label: t("terminal.openInPane"),
        icon: "terminal",
        // When the menu closes, the launcher opens in the same place
        run: () => (menu = { x, y, items: launchItems((target) => void requestOpenInPane(tab, pane, target)) }),
      });
    if (tab.panes.length > 1)
      items.push({ label: t(tab.zoomed ? "terminal.restorePane" : "terminal.zoomPane"), icon: "maximize", keys: actionKeys("zoomPane"), run: () => toggleZoom(tab) });
    // The header's own controls are out of reach of the keyboard: Tab belongs to the shell
    if (header) items.push({ label: t("terminal.renamePane"), icon: "pencil", run: () => void startPaneRename() });
    if (app.multiExec) items.push({ label: t("terminal.join"), icon: "broadcast", toggle: true, checked: pane.joined, run: () => setJoined(pane, !pane.joined) });
    // Restored where Claude Code ran; not while a program reports its status here (the line would go to it)
    if (pane.resumeAgent && pane.termId && isLocal && !pane.agent)
      items.push({ label: t("termMenu.resumeClaude"), icon: "refresh", sep: true, run: () => resumeClaude(pane) });
    menu = { x, y, items };
  }

  function menuAtHost(): void {
    const r = host.getBoundingClientRect();
    openMenu(isRtl() ? r.right - 24 : r.left + 24, r.top + 24);
  }

  function closeMenu(): void {
    menu = null;
    term?.focus();
  }

  onMount(() => {
    const bellBody = t("tabs.activity");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      invalidateScreenRect();
      clearTimeout(timer);
      timer = setTimeout(refit, 60);
    });

    (async () => {
      // The terminal does not open before the font loads, so measurements are right
      const font = xtermFont();
      await document.fonts.load(`${termFontSize()}px ${font}`).catch(() => {});
      await document.fonts.ready;
      const [graphemes, images] = await Promise.all([
        settings.unicodeGraphemes ? import("@xterm/addon-unicode-graphemes").catch(() => null) : null,
        settings.terminalImages ? import("@xterm/addon-image").catch(() => null) : null,
      ]);
      if (disposed) return;

      // Links open with Ctrl/Cmd+click: a plain click is left for selection and mouse-aware programs.
      // OSC 8 hyperlinks come from remote output: without this handler xterm would open any scheme (javascript:, etc.).
      const openLink = (ev: MouseEvent, uri: string) => {
        if (!ev.ctrlKey && !ev.metaKey) return;
        ev.preventDefault();
        activateUri(uri);
      };
      const tTerm = new Terminal({
        linkHandler: { activate: openLink },
        fontFamily: font,
        fontSize: termFontSize(),
        lineHeight: settings.lineHeight,
        scrollback: settings.scrollback,
        cursorStyle: settings.cursorStyle,
        cursorBlink: settings.cursorBlink,
        screenReaderMode: settings.screenReaderMode,
        macOptionIsMeta: settings.macOptionIsMeta && settings.macOptionSide === "both",
        theme: xtermTheme(),
        // Search decorations (match highlight and counter) use the proposed API
        allowProposedApi: true,
      });
      try {
        tTerm.loadAddon(new Unicode11Addon());
        if (tTerm.unicode) tTerm.unicode.activeVersion = "11";
        if (graphemes) tTerm.loadAddon(new graphemes.UnicodeGraphemesAddon());
      } catch {
        // skip silently in a test stub or unsupported environment
      }
      const t = tTerm;
      fit = new FitAddon();
      t.loadAddon(fit);
      search = new SearchAddon();
      t.loadAddon(search);
      // Universal TUI-aware link & path provider (handles box-wrapped URLs, file://, local/Windows/WSL & SSH paths)
      t.registerLinkProvider?.({
        provideLinks(bufferLineNumber, callback) {
          const buf = t.buffer?.active;
          if (!buf) return callback(undefined);
          const candidates = rowLinksCached(bufferLineNumber);
          if (!candidates.length) return callback(undefined);
          const toXtermLinks = (list: TerminalLinkMatch[]) =>
            list
              .map((match) => {
                const span = match.spans.find((s) => s.y === bufferLineNumber);
                if (!span) return null;
                return {
                  range: {
                    start: { x: span.startX, y: bufferLineNumber },
                    end: { x: span.endX, y: bufferLineNumber },
                  },
                  text: match.raw,
                  activate: (ev: MouseEvent) => {
                    if (!ev.ctrlKey && !ev.metaKey) return;
                    ev.preventDefault();
                    void activateTerminalLink(match);
                  },
                };
              })
              .filter((x): x is NonNullable<typeof x> => x !== null);
          const needStat = candidates.filter((c) => c.needsStat);
          if (!needStat.length) {
            callback(toXtermLinks(candidates));
            return;
          }
          void verifyCandidatePaths(needStat.map((c) => c.target)).then((verified) => {
            if (disposed) return;
            const list = candidates.filter((c) => !c.needsStat || verified.get(c.target));
            callback(list.length ? toXtermLinks(list) : undefined);
          });
        },
      });
      // A link may go on in the next row, which the cached row's own text does not show
      t.onWriteParsed?.(() => (lastHoverRow = null));
      search.onDidChangeResults(({ resultIndex, resultCount }) => {
        results = { index: resultIndex, count: resultCount };
      });
      t.open(host);
      xtermScreenEl = host.querySelector<HTMLElement>(".xterm-screen");
      if (images) {
        t.loadAddon(new images.ImageAddon({
          enableSizeReports: false, pixelLimit: 4096 * 4096, storageLimit: 64,
          sixelSizeLimit: 8 * 1024 * 1024, iipSizeLimit: 8 * 1024 * 1024,
        }));
      }
      const mac = isMac();
      // xterm has a single Meta switch: set it for the Option side that is held before the key is handled.
      let optionSide: "left" | "right" | null = null;
      t.attachCustomKeyEventHandler((e) => {
        if (mac && (e.type === "keydown" || e.type === "keyup")) {
          if (!e.altKey) optionSide = null;
          else if (e.code === "AltLeft" || e.code === "AltRight") {
            const left = e.code === "AltLeft";
            optionSide = (e.type === "keydown") === left ? "left" : "right";
          }
          t.options.macOptionIsMeta = settings.macOptionIsMeta && (settings.macOptionSide === "both" || settings.macOptionSide === optionSide);
        }
        if (e.type === "keydown" && (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey && !e.ctrlKey && !e.altKey))) {
          e.preventDefault();
          menuAtHost();
          return false;
        }
        if (e.type !== "keydown") return true;
        // Enter / R that confirm an IME composition are not shortcuts
        if (e.isComposing) return true;
        if (ended && !e.ctrlKey && !e.altKey && !e.metaKey && !multi && (e.key === "Enter" || e.code === "KeyR")) {
          e.preventDefault();
          restart();
          return false;
        }
        // Windows habit: Ctrl+C copies if there is a selection (otherwise ^C goes to the shell), Ctrl+V pastes
        const plainCtrl = e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
        if (settings.ctrlCopyPaste && plainCtrl && (e.code === "KeyV" || (e.code === "KeyC" && t.hasSelection()))) {
          if (e.code === "KeyV") void paste(true);
          else {
            copy();
            t.clearSelection();
          }
          e.preventDefault();
          return false;
        }
        const macCmd = mac && e.metaKey && !e.ctrlKey && !e.altKey;
        const ctrlShift = e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey;
        const macCmdShift = mac && e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey;
        if (e.code === "KeyS" && (ctrlShift || macCmdShift)) {
          e.preventDefault();
          void openLinkPicker();
          return false;
        }
        if (!macCmd && !ctrlShift) return true;
        if (e.code === "KeyC") {
          if (macCmd && !t.hasSelection()) return false;
          copy();
        } else if (e.code === "KeyV") void paste();
        else if (e.code === "KeyF") openSearch(pane);
        else return true;
        e.preventDefault(); // keep the browser's own paste from typing it a second time
        return false;
      });
      // xterm's generic onData event carries both user input and terminal replies.
      // The pinned version marks user input right before it with onUserInput.
      const core = (t as unknown as {
        _core?: { coreService?: { onUserInput?: (fn: () => void) => { dispose(): void } } };
      })._core?.coreService;
      let userInput = false;
      core?.onUserInput?.(() => { userInput = true; });
      // In the alternate screen without mouse tracking xterm turns the wheel into cursor keys, flagged as user input:
      // this handler runs right before, and the flag ends after xterm's wheel listener (a microtask)
      let wheelInput = false;
      t.attachCustomWheelEventHandler(() => {
        wheelInput = true;
        queueMicrotask(() => (wheelInput = false));
        return true;
      });
      t.onData((data) => {
        if (userInput && !data.includes("\x1b") && (serial ? line.echo : telnetPane && telnetEcho && !pane.serverEcho)) {
          t.write(data.replace(/[^\r\n\t\x20-\x7e\u00a0-\uffff]/g, "").replaceAll("\r", "\r\n"));
        }
        const mouseReport = MOUSE_REPORT.test(data);
        // Wheel cursor keys and mouse reports belong to the pane they happened in, not to broadcast input
        const broadcast = userInput && !pasteHereOnly && !wheelInput && !mouseReport;
        // Only what the user typed or pasted answers a finished agent; terminal replies, mouse reports and wheel scrolls do not
        const seen = userInput && !wheelInput && !mouseReport;
        if (userInput) expect?.typed();
        if (userInput && data.includes("\r")) {
          submitted = true;
          awaitingRemote = !!pane.remoteHost;
          // A shell that does not report its folder may have changed it (see groupProjects)
          if (tracksCwd && !pane.cwdState) setCwdState(pane, "unsure");
          if (isLinux && tracksCwd && pane.cwdState !== "reported") {
            clearTimeout(osCwdTimer);
            osCwdTimer = setTimeout(() => probeOsCwd(), 350);
          }
        }
        userInput = false;
        if (!disposed) sendInput(pane, data, broadcast, seen, pasting);
      });
      t.onBinary((data) => {
        if (!disposed && pane.termId && !pane.connecting) {
          const bytes = Array.from(data, (byte) => byte.charCodeAt(0));
          void api.termWriteRaw(pane.termId, bytes).catch(() => {});
        }
      });
      for (const final of ["h", "l"]) {
        t.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
          if (params.includes(2031)) reportPalette = final === "h";
          return params.length === 1 && params[0] === 2031;
        });
      }
      t.parser.registerCsiHandler({ prefix: "?", intermediates: "$", final: "p" }, (params) => {
        if (params.length !== 1 || params[0] !== 2031) return false;
        sendInput(pane, `\x1b[?2031;${reportPalette ? 1 : 2}$y`, false);
        return true;
      });
      t.parser.registerCsiHandler({ prefix: "?", final: "n" }, (params) => {
        if (params.length !== 1 || params[0] !== 996) return false;
        sendPalette();
        return true;
      });
      // OSC 7 (file://host/path): the file panel follows the remote shell's folder; a local shell's folder groups
      // the pane in the Projects view. The pane's source can change later (new shell in the same xterm): the
      // condition is checked on every sequence.
      t.parser.registerOscHandler(7, (data) => {
        const cwd = parseOsc7(data);
        if (!cwd) return true;
        if (isSsh) {
          if (cwd !== pane.cwd) setPaneCwd(pane, cwd);
        } else if (tracksCwd) {
          const host = osc7Host(data) ?? "";
          if (osc7Local(host)) reportLocalCwd(cwd);
          else {
            awaitingRemote = false;
            setLocalCwd(pane, null, host);
          }
        }
        return true;
      });
      // OSC 9 (ConEmu / Windows Terminal): "4;state;percent" is progress shown on the tab, other text a notification.
      // OSC 777 (urxvt): "notify;title;body". Notifications are off unless enabled in settings.
      t.parser.registerOscHandler(9, (data) => {
        const progress = parseOscProgress(data);
        const dir = parseOsc99(data);
        if (progress !== undefined) {
          setPaneProgress(pane, progress);
          if (progress) {
            const mapped = progress.state === 2 ? "error" : progress.state === 4 ? "blocked" : "working";
            applySignalAgent(pane, mapped);
          } else {
            applySignalAgent(pane, "done");
          }
        }
        // 9;9 has no host: taken only from native Windows shells (cmd, PowerShell, Git Bash), the ones that send it.
        // shortcut: one printed by ssh run inside such a shell still counts as local (localCwd keeps it to local drive
        // paths); ignore 9;9 once the shell reports OSC 7 if that turns up.
        else if (dir !== undefined) {
          if (tracksCwd && isWindows && shellDistro(shellId) === null) reportLocalCwd(dir);
        } else if (data && !/^\d+;/.test(data)) {
          notifyOsc(tab.id, paneContextName(tab, pane), "", data, pane.id);
          const low = data.toLowerCase();
          const st = /error|fail/.test(low)
            ? "error"
            : /approv|permiss|confirm|wait|input|question|ask/.test(low)
              ? "blocked"
              : "done";
          if (applySignalAgent(pane, st, data)) notifyAgent(tab, pane, st);
        }
        return true;
      });
      t.parser.registerOscHandler(777, (data) => {
        const [kind, title = "", ...body] = data.split(";");
        if (kind === "notify") {
          const text = body.join(";");
          notifyOsc(tab.id, paneContextName(tab, pane), title, text, pane.id);
          const low = `${title} ${text}`.toLowerCase();
          const st = /error|fail/.test(low)
            ? "error"
            : /approv|permiss|confirm|wait|input|question|ask/.test(low)
              ? "blocked"
              : "done";
          if (applySignalAgent(pane, st, text || title)) notifyAgent(tab, pane, st);
        }
        return true;
      });
      // OSC 7501 (Program Status Protocol): agents such as Claude Code and Codex report idle/working/blocked/done/error.
      // Claude Code reports only after its query is answered; the query is followed by DA1 (CSI c), which xterm answers
      // while parsing the same chunk, so this reply is written first.
      t.parser.registerOscHandler(7501, (data) => {
        const report = parseProgramStatus(data);
        const beforeState = pane.agent?.state;
        const beforeKind = pane.agent?.kind;
        const beforeMsg = pane.agent?.msg;
        if (report === "query") sendInput(pane, STATUS_QUERY_REPLY, false);
        else if (
          report &&
          applyStatusReport(pane, report) &&
          pane.agent &&
          (pane.agent.state !== beforeState ||
            (pane.agent.state === "blocked" && (pane.agent.kind !== beforeKind || pane.agent.msg !== beforeMsg)))
        )
          notifyAgent(tab, pane, pane.agent.state);
        return true;
      });
      // OSC 0/2 (window title): names the tab unless the user renamed it
      t.onTitleChange?.((title) => {
        if (!disposed) setPaneTitle(tab, pane, title);
      });
      // OSC 52 (clipboard): off by default; remote tmux/vim copy is allowed only if enabled in settings
      let osc52Times: number[] = [];
      t.parser.registerOscHandler(52, (data) => {
        const mode = settings.osc52Clipboard;
        if (mode === "off") return true;
        const semi = data.indexOf(";");
        if (semi < 0) return true;
        const sel = data.slice(0, semi) || "c";
        const payload = data.slice(semi + 1).trim();
        if (payload === "?") {
          if (mode !== "readwrite" || !document.hasFocus() || app.activeId !== tab.id || tab.focusedPane !== pane.id || !openedId || app.vault === "locked") return true;
          const targetId = openedId;
          // The clipboard read may wait for permission: reply only if the pane is still the one that asked
          const allowed = () =>
            !disposed &&
            app.vault !== "locked" &&
            document.hasFocus() &&
            app.activeId === tab.id &&
            tab.focusedPane === pane.id &&
            openedId === targetId &&
            settings.osc52Clipboard === "readwrite";
          void readClipboardText()
            .then(({ text: txt, failed }) => {
              // An empty clipboard still gets a reply: the querying program waits for one
              if (failed || !allowed()) return;
              const bytes = new TextEncoder().encode(txt);
              if (bytes.length > 100 * 1024) return;
              let bin = "";
              for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
              const b64 = btoa(bin);
              // Write directly to this pane so multiExec does not broadcast it to other panes
              return api.termWrite(targetId, `\x1b]52;${sel};${b64}\x07`);
            })
            .catch(() => {});
          return true;
        }
        // Write: limited to 1 MiB and at most 5 writes per second
        const now = Date.now();
        osc52Times = osc52Times.filter((ts) => now - ts < 1000);
        if (osc52Times.length >= 5 || payload.length > 1_400_000) return true;
        osc52Times.push(now);
        try {
          const raw = atob(payload);
          if (raw.length > 1024 * 1024) return true;
          const bytes = new Uint8Array(raw.length);
          for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
          const text = new TextDecoder().decode(bytes);
          void copyOut(text, "osc52").catch(() => {});
        } catch {
          // invalid base64 is silently ignored
        }
        return true;
      });
      // OSC 133 (FinalTerm / shell integration): command marks for jumping between prompts and copying the last
      // output, a gutter mark on failed commands, and a notification in the background when a long (≥ 10 s) command finishes
      let cmdStart: number | null = null;
      t.parser.registerOscHandler(133, (data) => {
        const parts = data.split(";");
        const marker = parts[0];
        markCommand(t, marker, parts[1]);
        const rawCode = parts[1];
        const parsed = marker === "D" && rawCode !== undefined && /^\d+$/.test(rawCode) ? Number(rawCode) : null;
        const exitCode = parsed !== null && Number.isFinite(parsed) ? parsed : null;
        const watched = watchCommandMark(tab, marker, exitCode);
        // A new prompt: the program that was working or waiting is gone
        if (marker === "A") {
          notifyPaneReady(pane, "prompt");
          endAgentWork(pane);
          // A host that reports its folder does so at every prompt: a prompt after a submitted line without one is the
          // local shell again (ssh exited). shortcut: a host that sends OSC 7 after its 133;A is cleared and set again.
          if (awaitingRemote && tracksCwd) setLocalCwd(pane, null, null);
          awaitingRemote = false;
          if (tracksCwd && pane.cwdState !== "reported" && pane.localCwd && !pane.remoteHost)
            refreshHead(pane.localCwd, shellDistro(shellId));
        }
        if (marker === "C") {
          cmdStart = Date.now();
        } else if (marker === "D") {
          const long = cmdStart !== null && Date.now() - cmdStart >= 10_000;
          if (long) setCommandResult(pane, exitCode);
          if (!watched && long) {
            if (!document.hasFocus() || app.activeId !== tab.id) {
              if (app.activeId !== tab.id) setTabBell(tab, true);
              const body =
                exitCode !== null && exitCode !== 0
                  ? tr("terminal.commandFailed", { code: exitCode })
                  : tr("terminal.commandDone");
              notifyCommandDone(tab.id, paneContextName(tab, pane), exitCode, body, pane.id);
            }
          }
          cmdStart = null;
        }
        return true;
      });
      t.onSelectionChange(() => {
        if (!settings.copyOnSelect || (searchOpen && !pressedSinceFind)) return;
        clearTimeout(copyTimer);
        if (!t.hasSelection()) return;
        copyTimer = setTimeout(() => {
          if (!disposed && settings.copyOnSelect && t.hasSelection()) copy();
        }, 120);
      });
      const updateScrolled = () => {
        const buf = t.buffer?.active;
        scrolledUp = !!buf && buf.viewportY < buf.baseY;
      };
      t.onScroll?.(updateScrolled);
      t.onLineFeed?.(updateScrolled);
      t.onBell?.(() => {
        if (app.activeId !== tab.id) setTabBell(tab, true);
        notifyBell(tab.id, paneContextName(tab, pane), bellBody, pane.id);
        if (!bellAudible(tab.id)) return;
        flashOnBell(tab.id, pane.id);
        if (settings.bellStyle === "visual" && host) {
          host.classList.add("ring-2", "ring-primary-500/70", "ring-inset");
          clearTimeout(bellTimer);
          bellTimer = setTimeout(() => host?.classList.remove("ring-2", "ring-primary-500/70", "ring-inset"), 180);
        } else if (settings.bellStyle === "sound") {
          playBell();
        }
      });
      term = t;
      if (host.offsetWidth && host.offsetHeight) fit.fit();
      // Only later resizes show the size (window, panes, font zoom), not the first fit
      t.onResize?.(({ cols, rows }) => {
        if (!disposed && host.offsetWidth) showSize(cols, rows);
      });
      ro.observe(host);
      paneActions.set(pane.id, {
        clear: () => t.clear(),
        reset: () => t.reset(),
        jumpCommand,
        copyLastOutput,
        paste: (text) => {
          if (holdMultiline(text, false)) return;
          pasteText(text);
          t.focus();
        },
        hasCommands: () => commands.length > 0,
        // After the output already handed to xterm is processed
        recentText: () => bufferText(t, 65536),
        text: async () => {
          if (output) await outputDrained(output);
          return new Promise((resolve) => t.write("", () => resolve(bufferText(t) + programState(t))));
        },
        modes: () => ({ bracketedPaste: t.modes.bracketedPasteMode, appCursor: t.modes.applicationCursorKeysMode }),
        reattach: async () => {
          if (!openedId || !output) return;
          const g = await api.termAttach(openedId, output);
          ackGen = () => g;
        },
      });
      // Ctrl+wheel (Cmd+wheel on macOS) changes the font size (before xterm scrolling and page zoom)
      host.addEventListener(
        "wheel",
        (e) => {
          const mod = isMac() ? e.metaKey || e.ctrlKey : e.ctrlKey;
          if (!mod || !e.deltaY) return;
          e.preventDefault();
          e.stopPropagation();
          zoomFont(e.deltaY < 0 ? 1 : -1);
        },
        { capture: true, passive: false },
      );
    })();

    const unlistenLog = onSessionLogError((e) => {
      if (openedId && e.termId === openedId) sessionLogFailed(pane, e);
    });

    return () => {
      disposed = true;
      pointerInside = false;
      lastPointer = null;
      clearHoverLink();
      resetInterceptedClick();
      xtermScreenEl = null;
      xtermScreenRect = null;
      lastHoverRow = null;
      clearTimeout(timer);
      clearTimeout(sizeTimer);
      clearTimeout(osCwdTimer);
      clearTimeout(copyTimer);
      clearTimeout(bellTimer);
      ro.disconnect();
      void unlistenLog.then((u) => u());
      // Also clean up the session taken over by a pane that closed before xterm was ready.
      if (takeAdopted(pane.id)) openedId = pane.termId;
      closeOpened();
      paneActions.delete(pane.id);
      forgetAgent(pane.id);
      commands = [];
      dropWebgl();
      term?.dispose();
    };
  });

  /**
   * Plain text of the normal screen buffer up to the cursor, with the cursor column restored, so the shell prompt
   * continues where it was. A full-screen program's screen is in `programState`.
   */
  function bufferText(t: Terminal, limit?: number): string {
    const b = t.buffer.normal;
    const onNormal = t.buffer.active.type === "normal";
    const last = onNormal ? b.baseY + b.cursorY : b.length - 1;
    if (limit) {
      let tail = "";
      for (let i = last; i >= 0 && tail.length < limit; i--) {
        const line = b.getLine(i);
        if (!line) break;
        tail = (i && !line.isWrapped ? "\r\n" : "") + line.translateToString(true) + tail;
      }
      return tail.slice(-limit);
    }
    let text = "";
    for (let i = 0; i <= last; i++) {
      const line = b.getLine(i);
      if (!line) break;
      if (i > 0 && !line.isWrapped) text += "\r\n";
      text += line.translateToString(true);
    }
    return onNormal ? `${text}\x1b[${b.cursorX + 1}G` : `${text}\r\n`;
  }

  // ---- Shell integration command marks (OSC 133) ----
  type CommandMarks = { prompt: IMarker; output?: IMarker; end?: IMarker; startX?: number; endX?: number; disposing?: boolean };
  /** Commands in the normal buffer, oldest first; a mark trimmed out of the scrollback drops its command */
  let commands: CommandMarks[] = [];
  // xterm goes over every marker for each line that leaves the scrollback
  const MAX_COMMANDS = 500;
  /** Only "copy last output" needs the marks of an output */
  const MAX_OUTPUTS = 50;

  function disposeCommandMarkers(cmd: CommandMarks, includePrompt: boolean): void {
    cmd.disposing = true;
    if (includePrompt) cmd.prompt.dispose?.();
    if (cmd.output && cmd.output !== cmd.prompt) cmd.output.dispose?.();
    if (cmd.end && cmd.end !== cmd.prompt && cmd.end !== cmd.output) cmd.end.dispose?.();
  }

  function markCommand(t: Terminal, kind: string | undefined, code: string | undefined): void {
    // A full-screen program's marks would point into the alternate buffer
    if (t.buffer.active.type !== "normal") return;
    if (kind !== "A" && kind !== "C" && kind !== "D") return;
    let last = commands.at(-1);
    if (kind === "D" && last?.end) return;
    const m = t.registerMarker(0);
    if (!m) return;
    // A prompt starts a command; shells that send only C/D start one at the output
    if (kind === "A" || !last || (kind === "C" && last.output)) {
      last = { prompt: m };
      const cmd = last;
      m.onDispose(() => {
        if (disposed || cmd.disposing) return;
        if (commands[0] === cmd) commands.shift();
        else {
          const idx = commands.indexOf(cmd);
          if (idx >= 0) commands.splice(idx, 1);
        }
        disposeCommandMarkers(cmd, false);
      });
      commands.push(cmd);
      if (commands.length > MAX_COMMANDS) {
        const oldest = commands.shift();
        if (oldest) disposeCommandMarkers(oldest, true);
      }
      const old = commands.at(-1 - MAX_OUTPUTS);
      if (old) {
        if (old.output !== old.prompt) old.output?.dispose();
        if (old.end !== old.prompt) old.end?.dispose();
        old.output = old.end = undefined;
      }
      if (kind === "A") return;
    }
    if (kind === "C") {
      last.output = m;
      last.startX = t.buffer.normal.cursorX;
    } else {
      last.end = m;
      last.endX = t.buffer.normal.cursorX;
      if (code && /^\d+$/.test(code) && Number(code) !== 0) {
        t.registerDecoration({ marker: last.prompt, x: 0, width: 1, height: 1 })?.onRender((el) => {
          el.classList.add("cmd-failed");
          el.title = tr("terminal.commandFailed", { code: Number(code) });
        });
      }
    }
  }

  /** Scrolls to the previous (-1) or next (1) prompt; false when the shell sent no command marks */
  function jumpCommand(dir: -1 | 1): boolean {
    const t = term;
    if (!t || t.buffer.active.type !== "normal") return false;
    const lines = commands.map((c) => c.prompt.line).filter((l) => l >= 0);
    if (!lines.length) return false;
    const top = t.buffer.active.viewportY;
    const target = dir < 0 ? lines.filter((l) => l < top).at(-1) : lines.find((l) => l > top);
    if (target !== undefined) t.scrollToLine(target);
    else if (dir > 0) t.scrollToBottom();
    return true;
  }

  /** Output of the last finished command (between its C and D marks) */
  function lastOutput(t: Terminal): string | null {
    const cmd = [...commands].reverse().find((c) => c.output && c.end && (c.end.line > c.output.line ||
      (c.end.line === c.output.line && (c.endX ?? 0) > (c.startX ?? 0))));
    if (!cmd?.output || !cmd.end) return null;
    const b = t.buffer.normal;
    if (cmd.output.line === cmd.end.line) {
      return b.getLine(cmd.output.line)?.translateToString(true, cmd.startX, cmd.endX) ?? null;
    }
    // When C is at the start of a line, the part up to D's column belongs to the output too.
    const includeTail = cmd.startX === 0 && !!cmd.endX;
    let text = "";
    for (let i = cmd.output.line; i < cmd.end.line + Number(includeTail); i++) {
      const line = b.getLine(i);
      if (!line) break;
      if (i > cmd.output.line && !line.isWrapped) text += "\n";
      text += line.translateToString(true, 0, i === cmd.end.line ? cmd.endX : undefined);
    }
    return text.replace(/\s+$/, "");
  }

  function copyLastOutput(): void {
    const text = term ? lastOutput(term) : null;
    if (!text) {
      toast(t("terminal.noCommandOutput"), "info");
      return;
    }
    copyOut(text).catch((e) => toast(t("terminal.copyFailed", { error: errorText(e) }), "error"));
  }

  let offer = $state<{ id: string; upload: boolean } | null>(null);
  let choosing = $state(false);
  let transferring = $state<{ id: string; generation: number; upload: boolean; percent: number } | null>(null);
  /** Headers the remote program repeats are not a new offer */
  let ignoredUntil = 0;
  let declineButton: HTMLButtonElement | undefined = $state();
  $effect(() => {
    if (offer && ended) clearOffer();
  });

  function stopTransfer() {
    if (transferring) void api.termZmodemCancel(transferring.id, transferring.generation).catch((e) => toast(errorText(e), "error"));
  }
  let offerTimer: ReturnType<typeof setTimeout> | undefined;

  // Out of view it only hides: the remote program still waits for an answer
  const offerShown = $derived(!!offer && !ended && app.vault === "unlocked" && app.activeId === tab.id && focused && !multi);

  function clearOffer() {
    clearTimeout(offerTimer);
    offer = null;
  }

  /** Ends the waiting rz or sz (the backspaces erase what the shell gets of it), or it holds the terminal */
  function declineTransfer(id: string): void {
    ignoredUntil = Date.now() + 1000;
    api.termWrite(id, "\x18".repeat(8) + "\b".repeat(8)).catch(() => {});
  }

  /** The file `sz` was started for, from its command line on the screen */
  function offeredName(): string | undefined {
    const b = term?.buffer.active;
    if (!b) return undefined;
    const end = b.baseY + b.cursorY;
    for (let y = end; y >= Math.max(0, end - 5); y--) {
      const args = b.getLine(y)?.translateToString(true).match(/(?:^|[\s;&|])l?sz\s+(.+)$/)?.[1];
      const file = args?.match(/"[^"]+"|'[^']+'|(?:\\.|\S)+/g)?.find((arg) => !arg.startsWith("-"));
      if (file) {
        const name = baseName(file.replace(/^["']|["']$/g, "").replace(/\\(.)/g, "$1"));
        return /[*?$`<>:"|\x00-\x1f]/.test(name) ? undefined : name;
      }
    }
    return undefined;
  }

  async function acceptTransfer() {
    if (!offer || transferring) return;
    const { id, upload } = offer;
    const generation = ackGen();
    const valid = () => !disposed && app.vault === "unlocked" && pane.termId === id && !ended &&
      app.activeId === tab.id && !multi && generation === ackGen();
    clearOffer();
    if (!valid()) return;
    choosing = true;
    try {
      const path = upload
        ? await openDialog({ multiple: false, directory: false, title: "ZMODEM · " + t("fm.upload") })
        : await saveDialog({ title: "ZMODEM · " + t("fm.download"), defaultPath: offeredName() });
      if (!path || typeof path !== "string" || !valid()) return declineTransfer(id);
      transferring = { id, generation, upload, percent: 0 };
      await api.termZmodem(id, path, upload, generation, ([done, total]) => {
        if (transferring) transferring.percent = total ? Math.floor((done / total) * 100) : 100;
      });
      // Said in another tab too: a long transfer is not watched
      if (!disposed) toast(t("history.ev.transfer.done", { name: baseName(path) }), "success");
    } catch (e) {
      if (!disposed) toast(errorText(e), "error");
    } finally {
      ignoredUntil = Date.now() + 1000;
      transferring = null;
      choosing = false;
      if (valid() && focused) term?.focus();
    }
  }

  /** When the pane closes or a new shell opens, the old one closes; recording stops too (a no-op in the backend without one) */
  function closeOpened(): void {
    clearOffer();
    ignoredUntil = 0;
    clearTimeout(expectTimer);
    if (!openedId) return;
    // The pane moved to another window: the session lives on there
    if (movedTerms.delete(openedId)) {
      openedId = null;
      return;
    }
    api.sessionLogStop(openedId).catch(() => {});
    api.termClose(openedId).catch(() => {});
    openedId = null;
  }

  /** Attaches the shell to the existing xterm; restart/reconnect keeps history and writes a separator */
  async function openShell(t: Terminal, again: boolean): Promise<void> {
    const my = ++gen;
    pendingPaste = null;
    const live = () => !disposed && my === gen;
    closeOpened();
    reportPalette = false;
    exitShown = false;
    const previous = !again && takePreviousOutput(pane.id);
    if (previous) t.write(`${previous}\r\n── ${tr("terminal.restarted")} ──\r\n`);
    if (again && !retryingSerial) {
      // The previous program (vim, less, tmux) may have left the alternate screen / mouse / modes on: reset without clearing history
      const note = tr(isSsh ? "terminal.reconnected" : "terminal.restarted");
      t.write(`\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[!p\r\n\x1b[2m── ${note} ──\x1b[0m\r\n`);
      // A local shell (ConPTY on Windows) assumes an empty screen and draws from the top: scroll the visible screen into history
      if (!isSsh) t.write(`\x1b[J${"\n".repeat(Math.max(t.rows - 1, 0))}\x1b[H`);
    }
    // Output arriving before local_open / ssh_open_shell returns the id (e.g. fish's DA1 query)
    // is buffered: if term.write() runs before termId is set, xterm's automatic reply (onData) is lost.
    let earlyOut: Uint8Array[] | null = [];
    let id: string | null = null;
    // Expect / auto-respond triggers for this pane's profile (SSH, Telnet, Serial)
    const expectProfileId = pane.source
      ? pane.source.kind !== "local"
        ? pane.source.profileId
        : null
      : tab.kind === "ssh"
        ? tab.req?.profileId
        : tab.kind === "telnet"
          ? tab.telnet?.profileId
          : tab.kind === "serial"
            ? tab.serial?.profileId
            : null;
    const expectRules = expectProfileId ? (app.profiles.find((p) => p.id === expectProfileId)?.expectRules ?? []) : [];
    const expectRunner = expectRules.length ? new ExpectRunner(expectRules) : null;
    const expectDecoder = expectRunner ? new TextDecoder() : null;
    expect = expectRunner;
    /** text "": looks again at a prompt that waits since the pause after the last answer */
    const answer = (text: string) => {
      if (offer || transferring || !expectRunner || !id || pane.termId !== id || !live()) return;
      for (const reply of expectRunner.feed(text)) {
        api.termWrite(id, reply).catch(() => {});
      }
      clearTimeout(expectTimer);
      const wait = expectRunner.wait();
      if (wait !== null) expectTimer = setTimeout(answer, wait, "");
    };
    // Flow control: bytes processed by xterm are reported to the backend in chunks (term_ack)
    let processed = 0;
    // The header may be split between two reads. Large output is scanned without decoding it to text.
    let prefix = "";
    const detect = (b: Uint8Array) => {
      if (!id || !live() || choosing || offer || Date.now() < ignoredUntil ||
          app.vault !== "unlocked" || app.activeId !== tab.id || !focused || multi ||
          (!isSsh && !serial && (ownSource?.kind ?? tab.kind) !== "local")) {
        prefix = "";
        return;
      }
      for (let i = 0; i < b.length; i++) {
        if (!prefix) {
          i = b.indexOf(42, i);
          if (i < 0) return;
        }
        const ch = String.fromCharCode(b[i]);
        if (prefix.length < 4 ? ch !== "**\x18B"[prefix.length] : !/[0-9a-f]/i.test(ch)) {
          prefix = ch === "*" ? (prefix.endsWith("*") ? "**" : "*") : "";
          continue;
        }
        prefix += ch;
        if (prefix.length !== 18) continue;
        const hex = prefix.slice(4);
        prefix = "";
        if (!/^0[01]/.test(hex)) continue;
        let crc = 0;
        for (let j = 0; j < hex.length; j += 2) {
          crc ^= parseInt(hex.slice(j, j + 2), 16) << 8;
          for (let k = 0; k < 8; k++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
        }
        if (crc) continue;
        offer = { id, upload: hex.startsWith("01") };
        ignoredUntil = Date.now() + 30000;
        offerTimer = setTimeout(() => {
          if (offer) declineTransfer(offer.id);
          clearOffer();
        }, 30000);
        if (!document.querySelector("dialog[open]") && host?.contains(document.activeElement)) {
          void tick().then(() => declineButton?.focus());
        }
        return;
      }
    };
    const write = (b: Uint8Array) => {
      if (b.length > 0 && id && live()) notifyPaneReady(pane, "output");
      watchOutput(tab);
      detect(b);
      if (!offer && !transferring && expectDecoder && id && live()) answer(expectDecoder.decode(b, { stream: true }));
      const display = serial && line.hex ? Array.from(b, (byte) => byte.toString(16).padStart(2, "0") + " ").join("") : b;
      t.write(display, () => {
        processed += b.length;
        if (processed >= ACK_STEP && id && live()) {
          api.termAck(id, processed, ackGen()).catch(() => {});
          processed = 0;
        }
      });
    };
    const out = (b: Uint8Array) => {
      if (!live()) return;
      if (earlyOut) earlyOut.push(b);
      else write(b);
    };
    output = out;
    ackGen = () => 0;
    // Moved here from another window: the session is already open, its output was redirected to this window
    const moved = again ? undefined : takeAdopted(pane.id);
    if (moved) {
      earlyOut = null;
      id = pane.termId;
      if (!id) return; // it had already ended
      openedId = id;
      // Await localHost before attaching moved output so incoming OSC 7 isn't misclassified as remoteHost
      if (tracksCwd && !localHost()) await loadLocalHost();
      if (!live()) return;
      ackGen = () => moved.gen;
      expectRunner?.resume();
      // The sender's text comes first, then the output that arrived here since the attach
      moved.attach((text) => t.write(text), out);
      output = moved.push;
      sent = { cols: 0, rows: 0 }; // the backend gets this window's size
      refit();
      submitted = true; // a running shell is past its first prompt
      notifyPaneReady(pane, "prompt");
      return;
    }
    setCwdHost(pane, null);
    setCwdState(pane, null);
    submitted = false;
    awaitingRemote = false;
    const src = pane.source;
    // Local shells on Windows run in ConPTY, which adds empty rows when the window grows instead of pulling scrollback back.
    // The bundled conpty.dll reflows, so a build >= 21376 keeps xterm's reflow on. SSH/serial/telnet are not ConPTY.
    const local = src ? src.kind === "local" : tab.kind === "local";
    t.options.windowsPty = isWindows && local ? { backend: "conpty", buildNumber: 22621 } : {};
    const size = { cols: t.cols, rows: t.rows };
    const log = autoLogFor(tab, pane);
    const telnet = telnetTarget(tab, pane);
    /** In the restored or requested folder; a folder that is gone (or not valid for this shell) falls back to home, said in a toast */
    const openLocalShell = async (shell: string | null): Promise<string | null> => {
      await loadLocalHost(); // the shell's first OSC 7 is checked against it
      if (!live()) return null;
      const dir = isPlainWsl(shell) ? null : pane.localCwd;
      if (dir) {
        try {
          return await api.localOpen(shell, isWindows && !shellDistro(shell) ? windowsCwd(dir) : dir, size.cols, size.rows, out);
        } catch (e) {
          // Only a folder the shell could not enter; other failures (shell not allowed, spawn) are not the folder's fault
          if (!live() || String(e) !== "err.local.cwd") throw e;
          forgetLocalCwd(pane, shell);
          // A command meant for that folder (a recipe, Start Claude Code, resume) must not run in home instead
          const dropped = cancelPaneCommand(pane.id);
          toast(tr(dropped ? "terminal.cwdFallbackNoCommand" : "terminal.cwdFallback", { error: errorText(e), path: dir }), "error");
        }
      }
      return api.localOpen(shell, null, size.cols, size.rows, out);
    };
    if (telnet || (!src && tab.kind === "serial")) setOpening(pane);
    try {
      id =
        src?.kind === "local"
          ? await openLocalShell(src.shell)
          : src?.kind === "ssh"
            ? await api.sshOpenShell(src.connId, size.cols, size.rows, out, log)
            : telnet
              ? await api.telnetOpen(telnet.host, telnet.port, size.cols, size.rows, out, log, telnet.options)
              : tab.kind === "ssh"
                ? await api.sshOpenShell(tab.connId!, size.cols, size.rows, out, log)
                : tab.kind === "serial" && tab.serial
                  ? await api.serialOpen(tab.serial, out, log)
                  : await openLocalShell(tab.shell);
      if (id === null) return;
      if (!live()) {
        api.termClose(id).catch(() => {});
        return;
      }
      if (retryingSerial) {
        t.write(`\r\n[${tr("terminal.reconnected")}]\r\n`);
        retryingSerial = false;
      }
      openFailure = "";
      openedId = id;
      setPaneTerm(pane, id, !!log);
      if (log) {
        const termId = id;
        api.sessionLogPath(termId).then((p) => live() && setPaneLogPath(pane, termId, p), () => {});
      }
      const buffered = earlyOut;
      earlyOut = null;
      for (const chunk of buffered) write(chunk);
      autoCwdReport(tab, pane, id);
      if (!src && tab.kind === "ssh") runStartupCommand(tab, id);
      sent = size;
      refit(); // in case the size changed while opening
    } catch (e) {
      if (!live()) return;
      const failure = errorText(e);
      if (!retryingSerial || failure !== openFailure) t.write(`\x1b[31m${failure}\x1b[0m\r\n`);
      openFailure = failure;
      markExited(pane, null);
    }
  }

  // First open and every reset (restart/reconnect, another source in the pane): the component and xterm stay alive.
  // If the pane's connection is still connecting, the shell opens once it is done (when key increments).
  $effect(() => {
    const t = term;
    const key = pane.key;
    if (!t || pane.connecting || key === openedKey) return;
    const again = openedKey !== null;
    openedKey = key;
    untrack(() => void openShell(t, again));
  });

  // Upload files by drag and drop from the OS onto an SSH pane (only inside Tauri)
  onMount(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let destroyed = false;
    try {
      void getCurrentWebview()
        .onDragDropEvent(({ payload: p }) => {
          if (p.type === "enter" || p.type === "over") {
            dragOver = isOverPane(p.position);
            return;
          }
          if (p.type === "leave") {
            dragOver = false;
            return;
          }
          if (p.type === "drop") {
            dragOver = false;
            if (!p.paths.length) return;
            if (isOverPane(p.position)) queueDrop(() => uploadDropped(p.paths));
          }
        })
        .then(
          (fn) => (destroyed ? fn() : (unlisten = fn)),
          () => {},
        );
    } catch {
      // skip silently in tests or unsupported environments
    }
    return () => {
      destroyed = true;
      dragOver = false;
      unlisten?.();
      if (dropConflict) answerDrop("skip");
    };
  });

  // Visible panes draw with WebGL. A hidden one keeps its context, because building it again makes every tab switch slow;
  // it falls back to DOM when a visible pane needs the place (≤9 contexts, shown and hidden together)
  let webgl: WebglAddon | undefined;
  let webglFailed = false;
  let pasteDialogEl: HTMLDivElement | undefined = $state();
  let cancelPasteBtn: HTMLButtonElement | undefined = $state();

  const webglEligible = $derived(
    app.vault === "unlocked" &&
      app.activeId === tab.id &&
      (!tab.zoomed || tab.zoomed === pane.id) &&
      tab.panes.indexOf(pane) < capacity(tab.layout),
  );

  const webglPane = { shown: () => webglEligible, drop: dropWebgl };
  function dropWebgl(): void {
    webglPanes.delete(webglPane);
    if (!webgl) return;
    const canvases = [...host.querySelectorAll("canvas")];
    webgl.dispose();
    webgl = undefined;
    // The addon only drops its canvas: until that is garbage collected the context still counts, and the browser takes
    // one from a remote desktop instead. After dispose(), so the addon does not see it as a lost context.
    for (const c of canvases) c.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
  }

  $effect(() => {
    const t = term;
    const active = webglEligible;
    if (!t) return;
    if (app.vault !== "unlocked" || !settings.terminalWebgl) {
      const hadWebgl = !!webgl;
      webglFailed = false; // turned on again (or unlocked), it gets another try
      dropWebgl();
      if (hadWebgl && !disposed) t.refresh(0, t.rows - 1);
      return;
    }
    if (active && !webgl && !webglFailed) {
      for (const p of webglPanes) {
        if (webglPanes.size < MAX_WEBGL) break;
        if (!untrack(p.shown)) p.drop();
      }
      let gl: WebglAddon | undefined;
      try {
        gl = new WebglAddon(true);
        gl.onContextLoss(() => {
          if (webgl === gl) dropWebgl();
          if (!disposed) t.refresh(0, t.rows - 1);
        });
        t.loadAddon(gl);
        t.refresh(0, t.rows - 1);
        webgl = gl;
      } catch {
        gl?.dispose();
        webglFailed = true;
      }
    } else if (active && webgl) {
      // WebKitGTK can lose the picture of a hidden canvas; a pane without the focus would stay blank until a click
      t.refresh(0, t.rows - 1);
    }
    if (webgl) {
      webglPanes.delete(webglPane);
      webglPanes.add(webglPane);
    }
  });

  $effect(() => {
    if (pendingPaste !== null) void tick().then(() => cancelPasteBtn?.focus());
  });

  let fontSeq = 0;
  $effect(() => {
    const { fontFamily, lineHeight, scrollback, cursorStyle, cursorBlink, screenReaderMode, macOptionIsMeta } = settings;
    const fontSize = termFontSize();
    void fontFamily;
    const cur = term;
    if (!cur) return;
    // If measured before the font loads, columns/rows are computed with the fallback font
    const font = xtermFont();
    const seq = ++fontSeq;
    if (cur.options.fontFamily !== font) {
      void document.fonts
        .load(`${fontSize}px ${font}`)
        .catch(() => {})
        .then(() => {
          if (disposed || seq !== fontSeq || term !== cur || cur.options.fontFamily === font) return;
          cur.options.fontFamily = font;
          if (app.activeId === tab.id) refit();
        });
    }
    cur.options.fontSize = fontSize;
    cur.options.lineHeight = lineHeight;
    cur.options.scrollback = scrollback;
    cur.options.cursorStyle = cursorStyle;
    cur.options.cursorBlink = cursorBlink;
    cur.options.screenReaderMode = screenReaderMode;
    cur.options.macOptionIsMeta = macOptionIsMeta && settings.macOptionSide === "both";
    if (untrack(() => app.activeId === tab.id)) refit();
  });

  // Apart from the options above: assigning a theme redraws the terminal. Only the default scheme follows the app theme.
  const themeKey = $derived(settings.terminalScheme === "default" ? `default ${ui.dark}` : settings.terminalScheme);
  // A hidden tab takes it when it is shown, so switching the app theme costs the same with 1 and with 30 terminals.
  let appliedTheme = "";
  $effect(() => {
    if (!term || app.activeId !== tab.id || themeKey === appliedTheme) return;
    appliedTheme = themeKey;
    term.options.theme = untrack(xtermTheme);
  });

  // A hidden tab's size may have changed while it was in the background
  $effect(() => {
    if (app.activeId === tab.id && term) untrack(refit);
  });

  // Keyword highlighting exists only while it is on: no cost when off. Rule and theme changes redraw it.
  // A hidden tab is searched only for rules that notify.
  const highlighted = $derived(
    settings.keywordHighlight && (app.activeId === tab.id || settings.highlightRules.some((r) => r.enabled && r.notify)),
  );
  $effect(() => {
    const t = term;
    if (!t || !highlighted) return;
    const h = highlightTerminal(t, {
      onNotify: (_, text) => {
        if (document.hasFocus() && app.activeId === tab.id) return;
        if (app.activeId !== tab.id) setTabBell(tab, true);
        const clipped = text.length > 60 ? `${text.slice(0, 59)}…` : text;
        notifyKeyword(tab.id, paneContextName(tab, pane), tr("highlight.notifyBody", { text: clipped }), pane.id);
      },
      onSlow: markRuleSlow,
    });
    $effect(() => {
      void themeKey;
      h.setRules(compileRules(settings.highlightRules), paletteColors(xtermTheme()));
    });
    return () => h.dispose();
  });

  // OS-level CWD fallback: once a local terminal opens, if no OSC 7 arrives within 250ms, probe /proc/<pid>/cwd
  $effect(() => {
    const tid = pane.termId;
    if (!tid || !tracksCwd || pane.exited || pane.cwdState === "reported" || pane.remoteHost) return;
    const timer = setTimeout(() => probeOsCwd(), 250);
    return () => clearTimeout(timer);
  });

  // Low-confidence foreground process fallback for agents that do not emit OSC 7501 (e.g. Pi, Command Code, OpenCode without plugin).
  // Uses a single shared batched poller (Linux only, pauses when hidden/locked) and avoids re-registering on non-OSC-7501 agent updates.
  const isOsc7501Agent = $derived(pane.agent?.source === "osc7501");
  $effect(() => {
    const tid = pane.termId;
    if (!tid || !isLocal || pane.exited || isOsc7501Agent) return;
    return registerFgProc(tid, (proc) => {
      if (disposed || pane.termId !== tid || untrack(() => pane.agent?.source === "osc7501")) return;
      const matched = matchAgentProcess(proc);
      setProcessAgent(pane, matched ? matched.id : null);
    });
  });

  function endedText(): string {
    if (pane.exitCode !== null) return t("terminal.exited", { code: pane.exitCode });
    return t("terminal.sessionEnded") + (pane.exitReason ? `: ${errorText(pane.exitReason)}` : "");
  }
  $effect(() => {
    if (term && pane.exited && !exitShown && !retryingSerial) {
      exitShown = true;
      term.write(`\r\n\x1b[2m[${serial && autoReopen ? t("terminal.reconnecting") : endedText()}]\x1b[0m\r\n`);
    }
  });

  // In the active tab the focused pane takes keyboard focus (without stealing it from interactive controls or tab keyboard navigation)
  let lastFocusSeq = app.focusSeq;
  $effect(() => {
    const seq = app.focusSeq;
    const seqChanged = seq !== lastFocusSeq;
    lastFocusSeq = seq;
    if (!term || app.activeId !== tab.id || !focused || pendingPaste !== null) return;
    // Focus is not stolen while a dialog (settings, profile, command palette) is open
    if (document.querySelector("dialog[open]")) return;
    const active = document.activeElement;
    // Text fields outside the pane (e.g. the sidebar search) and tab bar buttons during arrow navigation keep their focus;
    // another pane's xterm input textarea does not count, or typing would keep going to the previously focused pane
    if (active instanceof HTMLElement && !root?.contains(active)) {
      if (active.closest("input, textarea, select, [contenteditable]") && !active.closest(".xterm")) return;
      if (!seqChanged && active.closest("header")) return;
    }
    if (active instanceof HTMLElement && root?.contains(active) && !host?.contains(active)) {
      if (active.closest("button, input, select, textarea, a, [tabindex]")) return;
      if (untrack(() => searchOpen) && active.closest('[role="search"]')) return;
    }
    term.focus();
  });
</script>

<div
  bind:this={root}
  class="dark relative flex min-h-0 min-w-0 flex-1 flex-col bg-term-bg"
  data-pane-color={paneTagColor}
  style:background-color={schemeBg}
  onfocusin={() => focusPane(tab, pane)}
>
  {#if paneTagColor}
    <span class="pointer-events-none absolute inset-x-0 top-0 z-20 h-[2px] {PANE_COLOR_CLASS[paneTagColor]}" aria-hidden="true"></span>
  {/if}
  {#if header}
    <div
      class="flex h-7 shrink-0 items-center gap-2 border-b border-hairline ps-2 pe-1 text-xs {multi
        ? 'bg-warning/15 text-warning'
        : focused
          ? 'bg-wash text-fg-2'
          : 'text-muted'}"
    >
      <!-- In a narrow pane this part is cut off, never the close button after it -->
      <div class="@container flex min-w-0 flex-1 items-center gap-2 overflow-hidden [&_:focus-visible]:-outline-offset-2">
      {#if app.multiExec}
        <label class="check gap-1.5 text-xs text-inherit" title={t("terminal.joinTitle")}>
          <input type="checkbox" class="size-3.5" checked={pane.joined} onchange={(e) => setJoined(pane, e.currentTarget.checked)} />
          {t("terminal.join")}
        </label>
      {/if}
      {#if editingName}
        <input
          bind:this={nameInput}
          bind:value={nameDraft}
          type="text"
          class="field h-5 min-w-0 flex-1 px-1 font-mono text-xs"
          aria-label={t("terminal.renamePane")}
          onblur={() => endPaneRename(true, false)}
          onkeydown={(e) => {
            if (e.isComposing) return;
            if (e.key === "Enter" || e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              endPaneRename(e.key === "Enter");
            }
          }}
        />
      {:else}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <span class="min-w-0 flex-1 truncate font-mono" dir="auto" ondblclick={() => void startPaneRename()}>
          {#if inProjects(tab) && pane.agent}
            <span class="me-1 inline-flex"><StatusDot state={pane.agent.state} size={8} /></span>
            {pane.name || agentName(pane.agent.app) || paneLabel(tab, pane)}
            <span class="ms-1 text-[11px] text-muted">{t(`status.agent.${pane.agent.state}`)}</span>
          {:else}{paneLabel(tab, pane)}{/if}
        </span>
        {#if inProjects(tab) && (tab.panes.length === 1 || movablePane(tab, pane))}
          <button type="button" class="btn-icon size-5" title={t("sidebar.moveToNewTab")}
            aria-label={t("sidebar.moveToNewTab")} onclick={() => void detachProjectPane(tab, pane)}>
            <Icon name="external-link" size={12} />
          </button>
        {/if}
        <button
          type="button"
          class="btn-icon size-5"
          aria-label={t("terminal.renamePane")}
          title={t("terminal.renamePane")}
          onclick={() => void startPaneRename()}
        >
          <Icon name="pencil" size={12} />
        </button>
      {/if}
      {#if tab.panes.length > 1}
        <button
          type="button"
          class="btn-icon size-5"
          aria-label={t(tab.zoomed ? "terminal.restorePane" : "terminal.zoomPane")}
          aria-pressed={tab.zoomed === pane.id}
          title={keyHint(t(tab.zoomed ? "terminal.restorePane" : "terminal.zoomPane"), shortcut("zoomPane"))}
          onclick={() => {
            focusPane(tab, pane);
            toggleZoom(tab);
          }}
        >
          <Icon name="maximize" size={12} />
        </button>
      {/if}
      {#if pane.logging}
        <span class="flex shrink-0 items-center gap-1.5 rounded bg-danger-soft px-1.5 py-0.5 text-[11px] font-medium text-danger" title={pane.logPath ? t("terminal.recordingTo", { path: pane.logPath }) : t("terminal.recordingTitle")}>
          <span class="size-1.5 animate-pulse rounded-full bg-danger-border" aria-hidden="true"></span><span class={app.multiExec ? "@max-[16rem]:sr-only" : "@max-[11.5rem]:sr-only"}>{t("terminal.recording")}</span>
        </span>
        <button
          type="button"
          class="btn-icon size-5"
          aria-label={t("terminal.stopRecording")}
          title={t("terminal.stopRecordingShort")}
          onclick={() => stopSessionLog(pane)}
        >
          <Icon name="stop" size={12} />
        </button>
      {/if}
      </div>
      <button
        type="button"
        class="btn-icon size-5"
        aria-label={t("terminal.closePane")}
        title={keyHint(t("terminal.closePane"), shortcut("closePane"))}
        onclick={() => void requestClosePane(tab, pane.id)}
      >
        <Icon name="x" size={12} />
      </button>
    </div>
  {/if}

  <!-- Padding is on .xterm: FitAddon ignores the parent's padding, which would overflow -->
  <div
    bind:this={host}
    class="min-h-0 flex-1 overflow-hidden [&>.xterm]:px-2 [&>.xterm]:pt-1 {hoverLink ? '[&_.xterm-screen]:cursor-pointer' : ''}"
    dir="ltr"
    role="presentation"
    onpastecapture={onNativePaste}
    onpointerdowncapture={pressInTerminal}
    onmousedowncapture={onTerminalMouseDownCapture}
    onmouseupcapture={onTerminalMouseUpCapture}
    onmouseenter={() => {
      pointerInside = true;
      invalidateScreenRect();
    }}
    onmousemove={onTerminalMouseMove}
    onmouseleave={() => {
      pointerInside = false;
      lastPointer = null;
      clearHoverLink();
    }}
    onmousedown={(e) => e.button === 1 && !isLinux && e.preventDefault()}
    onauxclick={(e) => {
      // Middle click pastes (mouse-tracking programs take the middle click themselves)
      if (e.button === 1 && !isLinux && (term?.modes?.mouseTrackingMode ?? "none") === "none") void paste();
    }}
    oncontextmenu={(e) => {
      e.preventDefault();
      // Mouse-tracking programs (tmux, vim, mc...) get the right click themselves; Shift+right-click always opens the menu
      if (!e.shiftKey && (term?.modes?.mouseTrackingMode ?? "none") !== "none") return;
      // PuTTY habit: with the setting on, right-click pastes directly (Shift+right-click still opens the menu)
      if (settings.rightClickPaste && !e.shiftKey) void paste();
      else openMenu(e.clientX, e.clientY, e);
    }}
  ></div>

  {#if searchOpen}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="absolute end-3 z-30 flex max-w-[calc(100%-1.5rem)] flex-wrap items-center justify-end gap-0.5 rounded-lg border border-line bg-raised p-1 text-fg-2 shadow-lg {header ? 'top-9' : 'top-2'}"
      role="search"
      aria-label={t("terminal.search")}
      onkeydown={(e) => {
        if (e.isComposing) return;
        if (e.key === "Escape") {
          e.preventDefault();
          closeSearch();
        } else if (e.key === "F3") {
          e.preventDefault();
          find(e.shiftKey ? -1 : 1);
        } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === "KeyF") {
          e.preventDefault();
          searchInput?.select();
        }
      }}
    >
      <input
        bind:this={searchInput}
        bind:value={query}
        class="field h-7 w-48 max-w-full text-xs"
        placeholder={t("terminal.searchPlaceholder")}
        aria-label={t("terminal.search")}
        aria-invalid={invalid}
        spellcheck="false"
        autocomplete="off"
        oninput={(e) => {
          if (!("isComposing" in e) || !e.isComposing) find(-1, true); // the newest match first
        }}
        onkeydown={(e) => {
          if (e.isComposing || e.key !== "Enter") return;
          e.preventDefault();
          find(e.shiftKey ? -1 : 1);
        }}
      />
      <span class="w-12 shrink-0 text-center font-mono text-[11px] text-muted" aria-live="polite">{invalid ? t("terminal.searchError") : resultText}</span>
      <button type="button" class="btn-icon size-6 font-mono text-xs" aria-label={t("terminal.caseSensitive")} title={t("terminal.caseSensitiveShort")} aria-pressed={caseSensitive} onclick={() => ((caseSensitive = !caseSensitive), refind())}>Aa</button>
      <button type="button" class="btn-icon size-6 font-mono text-xs underline" aria-label={t("terminal.wholeWord")} title={t("terminal.wholeWord")} aria-pressed={wholeWord} onclick={() => ((wholeWord = !wholeWord), refind())}>ab</button>
      <button type="button" class="btn-icon size-6 font-mono text-xs" aria-label={t("terminal.regex")} title={t("terminal.regexShort")} aria-pressed={regex} onclick={() => ((regex = !regex), refind())}>.*</button>
      <button type="button" class="btn-icon size-6" aria-label={t("terminal.prevMatch")} title={t("terminal.prevMatchTitle")} onclick={() => find(-1)}>
        <Icon name="arrow-up" size={14} />
      </button>
      <button type="button" class="btn-icon size-6" aria-label={t("terminal.nextMatch")} title={t("terminal.nextMatchTitle")} onclick={() => find(1)}>
        <Icon name="arrow-down" size={14} />
      </button>
      <button type="button" class="btn-icon size-6" aria-label={t("terminal.closeSearch")} title={t("terminal.closeSearchTitle")} onclick={closeSearch}>
        <Icon name="x" size={14} />
      </button>
    </div>
  {/if}

  {#if offer && offerShown}
    <div class="absolute inset-x-3 bottom-6 z-20 flex flex-wrap items-center gap-2 rounded-lg border border-warning-border bg-raised p-2 text-sm text-fg shadow-lg">
      <span role="status">ZMODEM · {offer.upload ? t("fm.upload") : t("fm.download")} · <bdi>{ownSource?.title ?? tab.title}</bdi></span>
      <button bind:this={declineButton} type="button" class="btn btn-sm" onclick={() => { if (offer) declineTransfer(offer.id); clearOffer(); term?.focus(); }}>{t("common.cancel")}</button>
      <button type="button" class="btn btn-primary btn-sm" onclick={acceptTransfer}>{offer.upload ? t("fm.upload") : t("fm.download")}…</button>
    </div>
  {:else if transferring && transferring.id === pane.termId && !ended}
    <div class="absolute bottom-6 end-3 z-20 flex items-center gap-2 rounded-lg bg-raised p-2 text-sm text-fg">
      <span role="status">ZMODEM · {transferring.upload ? t("fm.upload") : t("fm.download")}</span>
      <progress class="h-1.5 w-28" max="100" value={transferring.percent} aria-label="ZMODEM"></progress>
      <span class="w-10 text-end tabular-nums">{fmtNumber(transferring.percent / 100, { style: "percent" })}</span>
      <button type="button" class="btn btn-sm" onclick={stopTransfer}>{t("common.cancel")}</button>
    </div>
  {/if}

  {#if pendingPaste !== null}
    <!-- Overlay: while the confirmation is open the terminal cannot be clicked or typed into; focus stays in the dialog -->
    <div class="absolute inset-0 z-30 bg-black/30" role="presentation" onmousedown={(e) => e.preventDefault()}></div>
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      bind:this={pasteDialogEl}
      class="absolute inset-x-3 z-30 flex flex-col gap-2 rounded-lg border border-warning-border/50 bg-raised p-2.5 text-xs text-fg shadow-lg {header ? 'top-9' : 'top-2'}"
      role="alertdialog"
      aria-modal="true"
      tabindex="-1"
      aria-label={pasteLines > 1 ? t("terminal.multilinePasteTitle", { count: pasteLines }) : t("terminal.riskyPasteTitle")}
      onkeydown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancelPaste();
        } else if (e.key === "Tab" && pasteDialogEl) {
          const btns = [...pasteDialogEl.querySelectorAll<HTMLElement>("button:not([disabled])")];
          if (btns.length > 0) {
            const idx = btns.indexOf(document.activeElement as HTMLElement);
            const next = e.shiftKey
              ? btns[(idx - 1 + btns.length) % btns.length]
              : btns[(idx + 1) % btns.length];
            e.preventDefault();
            next.focus();
          }
        }
      }}
    >
      <div class="flex items-center gap-2">
        <Icon name="alert" size={14} class="text-warning" />
        <span class="min-w-0 flex-1 font-medium">
          {pasteLines > 1 ? t("terminal.multilinePasteTitle", { count: pasteLines }) : t("terminal.riskyPasteTitle")}
        </span>
        <button type="button" class="btn btn-primary btn-sm" onclick={() => confirmPaste()}>
          {t("termMenu.paste")}
        </button>
        {#if pasteLines > 1}
          <button type="button" class="btn btn-sm" onclick={() => confirmPaste(true)}>
            {t("terminal.pasteOneLine")}
          </button>
        {/if}
        <button bind:this={cancelPasteBtn} type="button" class="btn btn-sm" onclick={cancelPaste}>
          {t("common.cancel")}
        </button>
      </div>
      {#if pasteLines > 1}
        <p class="text-subtle" data-paste-join-note>{t("terminal.pasteOneLineNote")}</p>
      {/if}
      {#if pasteDanger}
        <p class="text-warning" data-paste-danger>{multi ? t("terminal.riskyPasteBody", { count: joinedCount() }) : t("terminal.riskyProdBody")}</p>
      {/if}
      <pre class="max-h-20 overflow-auto rounded bg-surface px-2 py-1 font-mono text-[11px] text-subtle">{pastePreview}</pre>
    </div>
  {/if}

  {#if sizeBadge}
    <div
      class="pointer-events-none absolute top-1/2 left-1/2 z-20 -translate-x-1/2 -translate-y-1/2 rounded-md bg-black/70 px-2 py-1 font-mono text-xs text-fg"
      dir="ltr"
      aria-hidden="true"
      data-size-badge
    >
      {sizeBadge}
    </div>
  {/if}

  {#if scrolledUp}
    <button
      type="button"
      class="btn-icon absolute end-4 bottom-4 z-20 size-8 rounded-full border border-line bg-raised/90 text-fg shadow-md hover:bg-raised"
      aria-label={t("terminal.scrollToBottom")}
      title={t("terminal.scrollToBottom")}
      onclick={() => {
        term?.scrollToBottom?.();
        scrolledUp = false;
        term?.focus();
      }}
    >
      <Icon name="arrow-down" size={14} />
    </button>
  {/if}

  {#if dragOver}
    <div class="pointer-events-none absolute inset-0 z-30 grid place-items-center bg-black/45 backdrop-blur-[1px] ring-2 ring-primary-500/70 ring-inset">
      <div class="flex items-center gap-2 rounded-lg border border-primary-500/40 bg-raised/95 px-4 py-2.5 text-xs font-medium text-fg shadow-lg">
        <Icon name="upload" size={16} class="text-primary-400" />
        <span>{t("terminal.dropToUpload", { dir: pane.cwd || "~" })}</span>
      </div>
    </div>
  {/if}

  {#if multi}
    <div class="pointer-events-none absolute inset-0 z-10 ring-2 ring-warning-border ring-inset"></div>
  {:else if focused && tab.panes.length > 1}
    <div class="pointer-events-none absolute inset-0 z-10 ring-1 ring-primary-500/50 ring-inset"></div>
  {/if}

  {#if pane.connecting || (pane.opening && !retryingSerial)}
    <div class="dark absolute inset-0 z-20 grid place-items-center bg-black/55 text-sm text-fg-2">
      <span class="flex items-center gap-2" role="status"><Icon name="refresh" size={14} class="animate-spin" />{t("terminal.connecting")}</span>
    </div>
  {:else if tab.reconnect && !ownSource}
    <div class="absolute inset-x-0 bottom-6 z-20 flex justify-center px-4">
      <ReconnectBar {tab} />
    </div>
  {:else if tab.connecting && tab.connId && !ownSource}
    <div class="dark absolute inset-0 z-20 grid place-items-center bg-black/55 text-sm text-fg-2">
      <span class="flex items-center gap-2"><Icon name="refresh" size={14} class="animate-spin" />{t("terminal.reconnecting")}</span>
    </div>
  {:else if lost || pane.exited}
    <div class="absolute inset-x-0 bottom-6 z-20 flex justify-center px-4">
      <div class="toast max-w-full flex-wrap items-center py-2 pe-2 text-fg-2" role="status">
        <Icon name={lost ? "unplug" : "info"} class={lost ? "text-danger" : "text-muted"} />
        <span>{lost ? t("terminal.connectionLost") : t("terminal.sessionEnded")}</span>
        <!-- While broadcasting the keys go to the other terminals -->
        {#if !multi}<span class="text-xs text-muted">{t(lost ? "terminal.reconnectHint" : "terminal.restartHint")}</span>{/if}
        <button type="button" class="btn btn-primary btn-sm ms-1" onclick={restart}>
          <Icon name="refresh" size={14} />
          {lost ? t("terminal.reconnect") : t("terminal.restart")}
        </button>
      </div>
    </div>
  {/if}
</div>

<Modal bind:open={dropConflictOpen} title={t("fm.overwriteTitle")} onclose={() => dropConflict && answerDrop("skip")}>
  {#if dropConflict}
    <p class="mb-3 text-fg-2">
      <Rich key="fm.overwriteText" params={{ name: dropConflict.name }} tagClass="font-mono font-medium break-all text-fg-strong" dir="auto" />
    </p>
    <label class="check">
      <input type="checkbox" bind:checked={dropConflict.all} />
      {t("fm.overwriteApplyAll")}
    </label>
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => answerDrop("skip")}>{t("fm.skip")}</button>
    <button type="button" class="btn" onclick={() => answerDrop("rename")}>{t("overwrite.rename")}</button>
    <button type="button" class="btn" onclick={() => answerDrop("newer")}>{t("overwrite.newer")}</button>
    <button type="button" class="btn btn-danger" onclick={() => answerDrop("overwrite")}>{t("fm.overwrite")}</button>
  {/snippet}
</Modal>

  {#if hoverLink}
    {@const tipMaxW = Math.min(448, Math.max(120, window.innerWidth - 16))}
    {@const tx = Math.max(8, Math.min(hoverLink.x + 12, window.innerWidth - tipMaxW - 8))}
    {@const ty = hoverLink.y < 44 ? Math.min(hoverLink.y + 18, Math.max(8, window.innerHeight - 36)) : hoverLink.y - 32}
    <div
      role="tooltip"
      class="pointer-events-none fixed top-0 left-0 z-50 max-w-[min(28rem,calc(100vw-16px))] truncate rounded-md border border-line bg-overlay px-2 py-1 text-[11px] text-fg shadow-pop will-change-transform"
      style="transform: translate3d({tx}px, {ty}px, 0);"
    >
      <span class="font-medium text-link">{linkActionLabel(hoverLink.match)}</span>
      <span class="ms-1.5 font-mono text-muted" dir="ltr">{hoverLink.match.raw}</span>
    </div>
  {/if}

  {#if LinkPickerComp && linkPickerOpen}
    <LinkPickerComp
      open={linkPickerOpen}
      links={linkPickerLinks}
      isRemote={isSsh}
      onopen={(item) => void activateTerminalLink(item)}
      onreveal={(item) => void activateTerminalLink(item, true)}
      oncopy={(item) =>
        void copyOut(item.kind === "web" ? item.target : item.raw)
          .then(() => toast(t("common.copied"), "success"))
          .catch((e) => toast(t("terminal.copyFailed", { error: errorText(e) }), "error"))}
      onclose={() => {
        linkPickerOpen = false;
        term?.focus();
      }}
    />
  {/if}

{#if menu}
  <!-- The launcher opens in the same place with new items: recompute position and initial focus -->
  {#key menu}
    <ContextMenu x={menu.x} y={menu.y} items={menu.items} onclose={closeMenu} />
  {/key}
{/if}
