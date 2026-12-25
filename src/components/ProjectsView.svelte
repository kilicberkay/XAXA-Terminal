<script lang="ts" module>
  import { SvelteMap } from "svelte/reactivity";

  /** Open projects already recorded as recent, with their panes. Module-level so toggling the sidebar or switching tabs never re-records/shuffles recent projects */
  const recordedRecent = new Map<string, string[]>();
  /** Projects whose last terminal closed this session → their place in the list, where they stay as a dimmed row */
  const closedProjects = new SvelteMap<string, number>();
  /** Keys of the unfiltered list as last shown: a project that closes keeps its place in it */
  let lastShown: string[] = [];
  export function resetRecordedRecent(): void {
    recordedRecent.clear();
    lastShown = [];
    closedProjects.clear();
  }
</script>

<script lang="ts">
  import { isTauri } from "@tauri-apps/api/core";
  import { getCurrentWebview } from "@tauri-apps/api/webview";
  import { onMount, tick, untrack } from "svelte";
  import { BUILTIN_AGENTS, detectInstalledAgents } from "../lib/agentRegistry";
  import { agentReview, clearAgentReview } from "../lib/agentReview.svelte";
  import type { AgentState, PaneAgent } from "../lib/agentStatus";
  import { agentName as appName, countAgents, rollUp } from "../lib/agentStatus";
  import { api, PROFILE_COLORS } from "../lib/api";
  import {
    activeTab,
    app,
    clearAgentStatus,
    closePane,
    COLOR_CLASS,
    confirmCloseTabs,
    effectivePaneShell,
    enableCwdReport,
    focusedPane,
    focusNextAgent,
    focusOtherWaitingWindow,
    isLocalPane,
    inProjects,
    detachProjectPane,
    isPaneMuted,
    jumpToPane,
    movablePane,
    movePaneToTab,
    openLocalIn,
    openTerminalIn,
    otherWaiting,
    otherWindows,
    paneLabel,
    paneShell,
    readStore,
    requestClosePane,
    restartPane,
    setPaneMuted,
    writeStore,
    type Pane,
    type PaneDrop,
    type Tab,
  } from "../lib/app.svelte";
  import { fold } from "../lib/fold";
  import { dropPoint } from "../lib/dropPosition";
  import { fmtNumber, isRtl, locale, t } from "../lib/i18n.svelte";
  import { openLocalPort, panePorts, projectPorts, setPortTermIds } from "../lib/ports.svelte";
  import {
    folderHead,
    paneHead,
    groupProjects,
    missingFolders,
    mixedTabs,
    paneContextName,
    projectColor,
    projectKey,
    projectTab,
    resumeClaude,
    separateTab,
    setProjectColor,
    shellDistro,
    tabDisplayTitle,
    type Project,
  } from "../lib/projects.svelte";
  import {
    isPinned,
    movePinnedProject,
    openProjectFolder,
    openSavedProject,
    pickAndOpenProjectFolder,
    pinnedIndex,
    pinnedProjects,
    recentProjects,
    recordRecentProject,
    removeRecentProject,
    resolveProjectShell,
    togglePinProject,
    unpinProject,
    type PinnedProject,
  } from "../lib/projectPins.svelte";
  import { getRecipe } from "../lib/projectRecipes.svelte";
  import { actionKeys, viewAction } from "../lib/leaderKeys";
  import { keyHint, keyLabel, settings, shortcut } from "../lib/settings.svelte";
  import { copyText, errorText, toast } from "../lib/toast.svelte";
  import { runAction } from "./actions";
  import ContextMenu, { closedByPress, type MenuItem } from "./ContextMenu.svelte";
  import DragChip from "./DragChip.svelte";
  import GitChangesBadge from "./GitChangesBadge.svelte";
  import GitDialogs, { gitMenu, openChangesDialog } from "./GitDialogs.svelte";
  import Icon from "./Icon.svelte";
  import { capturePointer } from "./pointerDrag";
  import ProjectRecipeDialogs, { recipeMenu, requestRestoreRecipe } from "./ProjectRecipeDialogs.svelte";
  import StatusDot from "./StatusDot.svelte";

  /** narrow: the second line (status and message), the tab names and the branch are hidden */
  let { narrow = false }: { narrow?: boolean } = $props();

  const WAITING_MAX = 3;
  /** On a project row: a new terminal in its folder, like its + */
  const NEW_TERMINAL_KEY = "Ctrl+Enter";
  const isWindows = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
  const COLLAPSED_KEY = "xaxa.projectsCollapsed";
  const RECENT_COLLAPSED_KEY = "xaxa.recentCollapsed";
  const CWD_HINT_DISMISSED_KEY = "xaxa.dismissCwdHint";
  const TEXT: Record<AgentState, string> = {
    blocked: "text-link",
    working: "text-info",
    done: "text-muted",
    error: "text-danger",
    idle: "text-muted",
  };

  let filter = $state("");
  let statusFilter = $state<"working" | "blocked" | "error" | "done" | null>(null);
  let collapsed = $state<Record<string, true>>(loadCollapsed());
  let recentCollapsed = $state(readStore(RECENT_COLLAPSED_KEY) === "1");
  let cwdHintDismissed = $state(readStore(CWD_HINT_DISMISSED_KEY) === "1");
  let menu = $state<{ x: number; y: number; items: MenuItem[]; trigger: HTMLElement | null } | null>(null);
  let root = $state<HTMLElement>();
  // The filtered list: the unfiltered Waiting for you rows above it also have data-row
  let nav = $state<HTMLElement>();
  const tabs = $derived(app.order.map((id) => app.tabs.find((x) => x.id === id)).filter((x): x is Tab => !!x));
  // Live 1s ticker while any agent is working or waiting; 30s otherwise for "2 min ago"; refresh immediately on focus
  let now = $state(Date.now());
  const hasLiveTimer = $derived(tabs.some((tab) => tab.panes.some((p) => p.agent?.state === "working" || p.agent?.state === "blocked")));
  $effect(() => {
    const tick = setInterval(() => {
      // Shown without the focus too: agents are often watched on a second screen
      if (document.visibilityState !== "visible") return;
      now = Date.now();
    }, hasLiveTimer ? 1_000 : 30_000);
    const onFocus = () => (now = Date.now());
    addEventListener("focus", onFocus);
    return () => {
      clearInterval(tick);
      removeEventListener("focus", onFocus);
    };
  });
  const rtf = $derived(new Intl.RelativeTimeFormat(locale(), { numeric: "auto" }));
  const unit = (n: number, u: "second" | "minute" | "hour" | "day") => fmtNumber(n, { style: "unit", unit: u, unitDisplay: "narrow" });
  function shortAgo(at: number): string {
    const s = Math.max(0, Math.floor((now - at) / 1000));
    if (s < 60) return rtf.format(0, "second");
    if (s < 3600) return unit(Math.floor(s / 60), "minute");
    if (s < 86400) return unit(Math.floor(s / 3600), "hour");
    return unit(Math.floor(s / 86400), "day");
  }
  function elapsed(since: number): string {
    const s = Math.max(0, Math.floor((now - since) / 1000));
    if (s < 60) return unit(s, "second");
    if (s < 3600) return unit(Math.floor(s / 60), "minute");
    if (s < 86400) return unit(Math.floor(s / 3600), "hour");
    return unit(Math.floor(s / 86400), "day");
  }
  const FILTER_CHIPS = [
    { state: "blocked" as const, dot: "bg-primary-strong" },
    { state: "working" as const, dot: "bg-info-border" },
    { state: "error" as const, dot: "bg-danger-border" },
    { state: "done" as const, dot: "bg-success" },
  ];
  // Only this window's agents: the filter can only show these rows (other windows' waiting agents have their own line)
  const agentTotals = $derived(countAgents(tabs));
  const visibleFilterChips = $derived(FILTER_CHIPS.filter((chip) => agentTotals[chip.state] > 0 || statusFilter === chip.state));
  const hasFilter = $derived(!!filter.trim() || statusFilter !== null);

  $effect(() => {
    setPortTermIds(tabs.flatMap((tab) => tab.panes.filter((p) => isLocalPane(tab, p) && p.termId && !p.exited).map((p) => p.termId!)));
  });

  // Longest waiting first
  const waiting = $derived(
    tabs
      .flatMap((tab) => tab.panes.filter((p) => p.agent?.state === "blocked").map((pane) => ({ tab, pane, since: pane.agent!.since })))
      .sort((x, y) => x.since - y.since),
  );
  const elsewhere = $derived(otherWaiting());
  const hasAgents = $derived(tabs.some((tab) => tab.panes.some((p) => p.agent)) || elsewhere > 0);
  const nextKey = $derived(shortcut("nextWaitingAgent"));
  const grouped = $derived(groupProjects(tabs));
  /** Groups by key with every row: a filter shows only some, tab ownership needs them all */
  const byKey = $derived(new Map([...grouped.projects, ...grouped.other].map((g) => [g.key, g])));
  const whole = (g: Project): Project => byKey.get(g.key) ?? g;

  const agentName = (tab: Tab, pane: Pane): string => appName(pane.agent?.app ?? null) ?? paneLabel(tab, pane);
  const statusText = (a: PaneAgent): string =>
    t(a.state === "blocked" && a.kind ? `status.agentKind.${a.kind}` : `status.agent.${a.state}`);

  /** A filter keeps projects whose name, path, parent, or branch matches, else the panes of matching tabs/labels and agents */
  function filtered(list: Project[]): Project[] {
    const q = fold(filter.trim());
    const sf = statusFilter;
    if (!q && !sf) return list;
    const matched = list.flatMap((g) => {
      const statusRows = sf ? g.rows.filter(({ pane }) => pane.agent?.state === sf) : g.rows;
      if (!statusRows.length) return [];
      if (!q || fold(`${g.name} ${g.parent ?? ""} ${g.cwd ?? ""} ${g.branch ?? ""}`).includes(q)) return [{ ...g, rows: statusRows }];
      const rows = statusRows.filter(
        ({ tab, pane }) =>
          fold(`${tabDisplayTitle(tab)} ${tab.title} ${paneLabel(tab, pane)}`).includes(q) ||
          (pane.agent &&
            fold(`${agentName(tab, pane)} ${statusText(pane.agent)} ${t(`status.agent.${pane.agent.state}`)} ${pane.agent.msg ?? ""}`).includes(q)),
      );
      return rows.length ? [{ ...g, rows }] : [];
    });
    // Strip orphaned worktree indentation if the parent repository was filtered out
    const kept = new Set(matched.map((g) => g.key));
    return matched.map((g) => (g.worktreeOf && !kept.has(g.worktreeOf) ? { ...g, worktreeOf: undefined } : g));
  }
  const projects = $derived(filtered(grouped.projects));
  const other = $derived(filtered(grouped.other));
  /** Other groups of tabs with the same name (two "Ubuntu" tabs) are told apart by their tab's position */
  const tabNumber = $derived.by(() => {
    const count = new Map<string, number>();
    for (const g of grouped.other) count.set(g.name, (count.get(g.name) ?? 0) + 1);
    return new Map(
      grouped.other.filter((g) => g.key.startsWith("tab:") && count.get(g.name)! > 1).map((g) => [g.key, tabs.indexOf(g.rows[0].tab) + 1]),
    );
  });

  /**
   * A local shell whose folder is unknown or unsure and that can take the OSC 7 hook: bash, Git Bash, zsh, fish, or a WSL distro.
   * Never with an agent running: the hook would be typed into it.
   */
  function canReportCwd(tab: Tab, pane: Pane): boolean {
    const shell = effectivePaneShell(tab, pane);
    const hookShell =
      shellDistro(shell) !== null ||
      /(?:^|[\\/])(?:bash|zsh|fish)(?:\.exe)?$/i.test(shell ?? "");
    return (
      isLocalPane(tab, pane) &&
      !!pane.termId &&
      !pane.exited &&
      !pane.agent &&
      (!pane.localCwd || pane.cwdState === "unsure") &&
      !pane.remoteHost &&
      hookShell
    );
  }
  /** The terminal in view, when its folder can be reported (the hint's action — never types into an off-screen tab) */
  const reportable = $derived.by(() => {
    const tab = activeTab();
    const pane = tab && focusedPane(tab);
    return tab && pane && canReportCwd(tab, pane) ? { tab, pane } : null;
  });

  /** The open projects with the ones closed this session (their keys) in their old places */
  function withClosed(open: Project[]): (Project | string)[] {
    const list: (Project | string)[] = [...open];
    for (const [k, place] of [...closedProjects].sort((x, y) => x[1] - y[1])) {
      if (openProjectKeys.has(k)) continue;
      let at = Math.min(place, list.length);
      // Not between a repository and its worktrees
      for (let x = list[at]; typeof x === "object" && x.worktreeOf; x = list[at]) at++;
      list.splice(at, 0, k);
    }
    return list;
  }

  // Remembers where a project whose terminals all closed was in the list (App.svelte records the recent projects).
  // Module-level recordedRecent outlives a sidebar unmount; waits for git root resolution.
  $effect(() => {
    if (app.vault === "locked") return;
    const open = grouped.projects.filter((g) => {
      if (!g.cwd || !g.rows.some((r) => r.pane.termId)) return false;
      const d = shellDistro(g.shell ?? null);
      // Skip while a fresh subdirectory's git root lookup is still in flight
      const first = g.rows[0]?.pane;
      if (first?.localCwd && paneHead(first, d) === undefined) return false;
      return true;
    });
    untrack(() => {
      for (const g of open) {
        if (!recordedRecent.has(g.key)) recordedRecent.set(g.key, []);
      }
      const livePanes = new Set(app.tabs.flatMap((x) => x.panes.map((p) => p.id)));
      const openAll = new Set(grouped.projects.map((g) => g.key));
      const gone = [...recordedRecent].filter(([k]) => !openAll.has(k));
      for (const [k, panes] of gone) {
        recordedRecent.delete(k);
        // Its terminals closed; one that only left the folder (cd) leaves no row behind
        if (!panes.some((id) => livePanes.has(id))) closedProjects.set(k, Math.max(0, lastShown.indexOf(k)));
      }
      for (const g of grouped.projects) {
        closedProjects.delete(g.key);
        if (recordedRecent.has(g.key)) recordedRecent.set(g.key, g.rows.map((r) => r.pane.id));
      }
      lastShown = withClosed(grouped.projects).map((x) => (typeof x === "string" ? x : x.key));
    });
  });

  /** Projects open here or in a tab window (those have their own rows) */
  const openProjectKeys = $derived(
    new Set([...grouped.projects.map((p) => p.key), ...[...otherWindows.values()].flatMap((w) => (w.projects ?? []).map((p) => p.key))]),
  );
  const matchesEntry = (entry: { name: string; path?: string }): boolean => {
    if (statusFilter !== null) return false;
    const q = fold(filter.trim());
    return !q || fold(`${entry.name} ${entry.path ?? ""}`).includes(q);
  };
  const entryKey = (p: PinnedProject): string => projectKey(p.path, p.distro ?? null);
  const inactivePinned = $derived(
    pinnedProjects().filter((p) => !openProjectKeys.has(entryKey(p)) && !closedProjects.has(entryKey(p)) && matchesEntry(p)),
  );
  const inactiveRecent = $derived(
    recentProjects().filter(
      (p) => !openProjectKeys.has(entryKey(p)) && !closedProjects.has(entryKey(p)) && !isPinned(p.path, p.distro ?? null) && matchesEntry(p),
    ),
  );
  /** The list as drawn. A closed project is looked up in pinned and recent, so removing it there removes its row */
  const shown = $derived(
    withClosed(projects).flatMap((x): { key: string; g?: Project; entry?: PinnedProject; pinned?: boolean }[] => {
      if (typeof x === "object") return [{ key: x.key, g: x }];
      const pinned = pinnedProjects().find((p) => entryKey(p) === x);
      const entry = pinned ?? recentProjects().find((p) => entryKey(p) === x);
      return entry && matchesEntry(entry) ? [{ key: x, entry, pinned: !!pinned }] : [];
    }),
  );
  /** Projects open only in tab windows (main window): a click focuses that window */
  const windowProjects = $derived.by(() => {
    const here = new Set(grouped.projects.map((p) => p.key));
    const rows = new Map<string, { key: string; name: string; path?: string; branch?: string | null; label: string }>();
    for (const [label, w] of otherWindows)
      for (const p of w.projects ?? []) if (!here.has(p.key) && !rows.has(p.key) && matchesEntry(p)) rows.set(p.key, { ...p, label });
    return [...rows.values()];
  });
  const isEmptyState = $derived(grouped.projects.length === 0 && grouped.other.length === 0 && !windowProjects.length && !hasFilter);

  /** Only the entries shown go; open projects and those a filter hides are kept */
  function clearRecent(): void {
    for (const p of inactiveRecent) removeRecentProject(p.path, p.distro);
  }

  function openInactiveProject(entry: PinnedProject): void {
    openSavedProject(entry.path, resolveProjectShell(entry), { show: true });
  }

  function focusWindow(label: string): void {
    api.tabWindowFocus(label).catch((e: unknown) => toast(errorText(e), "error"));
  }

  let installedBins = $state<Set<string>>(new Set());
  const extraAgentItems = (launch: (cmd: string) => void): MenuItem[] => {
    const extras = BUILTIN_AGENTS.filter(
      (a) => a.featured && a.id !== "claude-code" && a.id !== "codex" && installedBins.has(a.bin.toLowerCase()),
    );
    if (!extras.length) return [];
    return extras.map((a) => ({
      label: t("sidebar.startAgent", { name: a.name }),
      icon: "zap",
      run: () => launch(a.launchCmd),
    }));
  };
  onMount(() => {
    void detectInstalledAgents().then((set) => {
      installedBins = set;
    });
  });

  function inactiveProjectMenu(entry: PinnedProject, kind: "pinned" | "recent"): MenuItem[] {
    const distro = entry.distro ?? shellDistro(entry.shell ?? null);
    const idx = pinnedIndex(entry.path, distro);
    const pinned = idx >= 0;
    const recipe = getRecipe(entry.path, distro);
    const shell = entry.shell ?? (distro ? `wsl:${distro}` : null);
    // Like a click on the row: a shell of the path's namespace when the default one switched between Windows and WSL
    const startIn = (command?: string) => openSavedProject(entry.path, resolveProjectShell(entry), { command });
    return [
      { label: t("sidebar.openTerminalHere"), icon: "terminal", run: () => startIn() },
      { label: t("sidebar.startClaude"), icon: "zap", run: () => startIn("claude") },
      { label: t("sidebar.startCodex"), icon: "zap", run: () => startIn("codex") },
      ...extraAgentItems((cmd) => startIn(cmd)),
      ...(recipe
        ? [{ label: t("sidebar.restoreRecipe"), icon: "play", sep: true, run: () => requestRestoreRecipe(recipe) } satisfies MenuItem]
        : []),
      {
        label: pinned ? t("sidebar.unpinProject") : t("sidebar.pinProject"),
        icon: "pin",
        sep: !recipe,
        run: () => togglePinProject({ path: entry.path, name: entry.name, distro, shell }),
      },
      ...(pinned && idx > 0
        ? [{ label: t("sidebar.movePinUp"), icon: "arrow-up", run: () => movePinnedProject(entry.path, distro, -1) } satisfies MenuItem]
        : []),
      ...(pinned && idx < pinnedProjects().length - 1
        ? [{ label: t("sidebar.movePinDown"), icon: "arrow-down", run: () => movePinnedProject(entry.path, distro, 1) } satisfies MenuItem]
        : []),
      { label: t("fmMenu.copyPath"), icon: "copy", sep: true, run: () => void copyText(entry.path, t("fm.pathCopied"), "app") },
      {
        label: t("fmMenu.reveal"),
        icon: "folder",
        run: () => void api.folderReveal(entry.path, distro).catch((e: unknown) => toast(errorText(e), "error")),
      },
      ...(kind === "recent"
        ? [{ label: t("sidebar.removeRecent"), icon: "trash", danger: true, sep: true, run: () => removeRecentProject(entry.path, distro) } satisfies MenuItem]
        : []),
    ];
  }

  function loadCollapsed(): Record<string, true> {
    try {
      const keys: unknown = JSON.parse(readStore(COLLAPSED_KEY) ?? "[]");
      return Array.isArray(keys) ? Object.fromEntries(keys.filter((k) => typeof k === "string").map((k) => [k, true])) : {};
    } catch {
      return {};
    }
  }

  function setCollapsed(key: string, value: boolean): void {
    if (value) collapsed[key] = true;
    else delete collapsed[key];
    // shortcut: keeps the last 200 collapsed projects; groups keyed by tab are not kept (tab ids change across restarts)
    writeStore(COLLAPSED_KEY, JSON.stringify(Object.keys(collapsed).filter((k) => !k.startsWith("tab:")).slice(-200)));
  }

  function isExpandableGroup(g: Project): boolean {
    return g.rows.length > 1 || g.rows.some((r) => !!r.pane.agent || !!r.pane.resumeAgent);
  }

  function setAllCollapsed(value: boolean): void {
    for (const g of [...grouped.projects, ...grouped.other]) {
      if (!isExpandableGroup(g)) continue;
      if (value) collapsed[g.key] = true;
      else delete collapsed[g.key];
    }
    writeStore(COLLAPSED_KEY, JSON.stringify(Object.keys(collapsed).filter((k) => !k.startsWith("tab:")).slice(-200)));
  }

  function toggleRecentCollapsed(): void {
    recentCollapsed = !recentCollapsed;
    writeStore(RECENT_COLLAPSED_KEY, recentCollapsed ? "1" : "0");
  }

  function dismissCwdHint(): void {
    cwdHintDismissed = true;
    writeStore(CWD_HINT_DISMISSED_KEY, "1");
  }

  function selectProject(g: Project, tab: Tab, pane: Pane, zoom: boolean): void {
    if (g.cwd && tab.kind === "local" && tab.projectSpace === undefined && !tab.pinned) {
      tab.projectSpace = true;
    }
    jumpToPane(tab, pane, zoom);
  }

  /** The project's tab with all its terminals side by side: its own tab, else the first row's; its focused pane if it is the project's */
  function show(g: Project): void {
    const all = whole(g);
    const current = activeTab();
    const tab = current && all.rows.some((r) => r.tab === current) && inProjects(current)
      ? current : projectTab(all) ?? g.rows[0].tab;
    const rows = all.rows.filter((r) => r.tab === tab);
    selectProject(g, tab, (rows.find((r) => r.pane.id === tab.focusedPane) ?? rows[0]).pane, false);
  }

  const newTerminal = (g: Project, o: { tab?: Tab; at?: PaneDrop; command?: string } = {}): void =>
    openTerminalIn(o.tab ?? projectTab(whole(g)), g.shell ?? null, g.cwd!, o);

  /** Each mixed tab of the project: every other project in it moves to its own tab */
  async function separate(mixed: Tab[]): Promise<void> {
    // Read anew for each tab: the one before may have given a project its own tab
    for (const tab of mixed) await separateTab(tab, grouped.projects);
  }

  /** "On branch main · 3 ahead, 19 behind upstream"; the counts come from the cached HEAD of the first pane's folder */
  function branchInfo(g: Project): { label: string; ahead: number; behind: number } {
    const { pane } = g.rows[0];
    const head = pane.localCwd ? paneHead(pane, shellDistro(g.shell ?? null)) : null;
    const ahead = head?.ahead ?? 0;
    const behind = head?.behind ?? 0;
    const counts = [
      ...(ahead > 0 ? [t("sidebar.ahead", { count: ahead })] : []),
      ...(behind > 0 ? [t("sidebar.behind", { count: behind })] : []),
    ];
    const label = [
      t(g.detached ? "sidebar.detachedAt" : "sidebar.onBranch", { name: g.branch ?? "" }),
      ...(counts.length ? [t("sidebar.upstream", { counts: counts.join(", ") })] : []),
      t("git.showChanges"),
    ].join(" · ");
    return { label, ahead, behind };
  }

  /** "2 working · 1 waiting · 1 error · 1 done": only the counts that are not zero */
  function agentCounts(g: Project): string {
    const n = countAgents([{ panes: g.rows.map((r) => r.pane) }]);
    return [
      ...(n.working ? [t("sidebar.agentsWorking", { count: n.working })] : []),
      ...(n.blocked ? [t("sidebar.agentsWaiting", { count: n.blocked })] : []),
      ...(n.error ? [t("status.agentsError", { count: n.error })] : []),
      ...(n.done ? [t("status.agentsDone", { count: n.done })] : []),
    ].join(" · ");
  }

  /** The waiting agent after the focused one (wrapping), else the first; like the next waiting agent shortcut, in one project */
  function nextWaitingIn(rows: Project["rows"]): void {
    const cur = activeTab();
    const i = rows.findIndex((r) => r.tab === cur && r.pane.id === cur.focusedPane);
    const next = rows[(i + 1) % rows.length];
    jumpToPane(next.tab, next.pane);
  }

  /** Every terminal of the project: its own tabs close, a shared tab keeps the other projects' panes */
  async function closeTerminals(g: Project): Promise<void> {
    const rows = whole(g).rows;
    if (!(await confirmCloseTabs([...new Set(rows.map((r) => r.tab))]))) return;
    // The tabs may have changed while the dialog was open
    for (const { tab, pane } of rows) if (app.tabs.includes(tab) && tab.panes.includes(pane)) closePane(tab, pane.id);
  }

  /** The project's only terminal when it has no row of its own: its header takes the row's actions */
  const soleRow = (g: Project): Project["rows"][number] | null =>
    whole(g).rows.length === 1 && !isExpandableGroup(g) ? g.rows[0] : null;

  const closeRow = (tab: Tab, pane: Pane): Promise<void> => requestClosePane(tab, pane.id, true);

  /** Delete on a row: closes its terminal, the focus goes to the next row */
  async function closeByKey(e: KeyboardEvent, tab: Tab, pane: Pane): Promise<void> {
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    const rows = [...(nav?.querySelectorAll<HTMLElement>("[data-row], [data-header], [data-inactive-project]") ?? [])];
    const i = rows.indexOf(el);
    await closeRow(tab, pane);
    await tick();
    // The project's last terminal: its header came back as another row
    if (!el.isConnected) ([rows[i + 1], rows[i - 1]].find((x) => x?.isConnected) ??
      nav?.querySelector<HTMLElement>("[data-row], [data-header], [data-inactive-project]"))?.focus();
  }

  const closeItem = (tab: Tab, pane: Pane): MenuItem => ({
    label: t("sidebar.closeTerminal"),
    icon: "x",
    keys: "Delete",
    danger: true,
    sep: true,
    run: () => void closeRow(tab, pane),
  });

  /** A shell's title is often "~/path/to/project - fish": under its project only the program is news */
  const shortLabel = (label: string, g: Project): string =>
    label.replace(/^[~/](?:.*\/)?([^/]+) - (?=[^/]+ #\d+$)/, (title: string, folder: string) =>
      folder === g.cwd?.split(/[\\/]/).filter(Boolean).at(-1) ? "" : title,
    );

  function projectMenu(g: Project): MenuItem[] {
    const allRows = whole(g).rows;
    const muted = allRows.every((r) => isPaneMuted(r.tab, r.pane));
    const waitingRows = allRows.filter((r) => r.pane.agent?.state === "blocked");
    const currentColor = projectColor(g.key) ?? null;
    const distro = shellDistro(g.shell ?? null);
    const pinIdx = g.cwd ? pinnedIndex(g.cwd, distro) : -1;
    const pinned = pinIdx >= 0;
    return [
      ...(g.cwd
        ? [
            { label: t("sidebar.newTerminalIn", { name: g.name }), icon: "plus", keys: NEW_TERMINAL_KEY, run: () => newTerminal(g) } satisfies MenuItem,
            { label: t("sidebar.newTabHere"), icon: "terminal", run: () => openLocalIn(g.shell ?? null, g.cwd!, false) } satisfies MenuItem,
            { label: t("sidebar.startClaude"), icon: "zap", run: () => newTerminal(g, { command: "claude" }) } satisfies MenuItem,
            { label: t("sidebar.startCodex"), icon: "zap", run: () => newTerminal(g, { command: "codex" }) } satisfies MenuItem,
            ...extraAgentItems((cmd) => newTerminal(g, { command: cmd })),
          ]
        : []),
      { label: t("sidebar.show"), icon: "eye", run: () => show(g) },
      ...(waitingRows.length
        ? [{ label: t("sidebar.nextWaitingInProject"), icon: "activity", run: () => nextWaitingIn(waitingRows) } satisfies MenuItem]
        : []),
      {
        label: t("sidebar.muteAgent"),
        icon: "volume-x",
        checked: muted,
        toggle: true,
        run: () => {
          for (const { tab, pane } of allRows) {
            if (muted && tab.muted) tab.muted = false;
            setPaneMuted(pane, !muted);
          }
        },
      },
      ...(g.cwd
        ? [
            {
              label: t("profile.color"),
              icon: "palette",
              sep: true,
              children: [
                { label: t("tabMenu.colorDefault"), icon: "x", checked: currentColor === null, run: () => setProjectColor(g.key, null) },
                ...PROFILE_COLORS.map((c): MenuItem => ({
                  label: t(`profile.color_${c}`),
                  icon: "dot",
                  swatch: COLOR_CLASS[c],
                  checked: currentColor === c,
                  run: () => setProjectColor(g.key, c),
                })),
              ],
            } satisfies MenuItem,
            {
              label: pinned ? t("sidebar.unpinProject") : t("sidebar.pinProject"),
              icon: "pin",
              sep: true,
              run: () => togglePinProject({ path: g.cwd!, name: g.name, distro, shell: g.shell ?? null }),
            } satisfies MenuItem,
            ...(pinned && pinIdx > 0
              ? [{ label: t("sidebar.movePinUp"), icon: "arrow-up", run: () => movePinnedProject(g.cwd!, distro, -1) } satisfies MenuItem]
              : []),
            ...(pinned && pinIdx < pinnedProjects().length - 1
              ? [{ label: t("sidebar.movePinDown"), icon: "arrow-down", run: () => movePinnedProject(g.cwd!, distro, 1) } satisfies MenuItem]
              : []),
            { label: t("fmMenu.copyPath"), icon: "copy", sep: true, run: () => void copyText(g.cwd!, t("fm.pathCopied"), "app") } satisfies MenuItem,
            {
              label: t("fmMenu.reveal"),
              icon: "folder",
              run: () => void api.folderReveal(g.cwd!, distro).catch((e: unknown) => toast(errorText(e), "error")),
            } satisfies MenuItem,
          ]
        : []),
      // A single terminal's group is its row
      ...(!g.cwd && g.rows.length === 1 && canReportCwd(g.rows[0].tab, g.rows[0].pane)
        ? [{ label: t("sidebar.enableCwdReport"), icon: "locate", run: () => enableCwdReport(g.rows[0].tab, g.rows[0].pane) } satisfies MenuItem]
        : []),
      // The recipe saves the whole project, not only the rows a filter shows
      ...recipeMenu(whole(g)),
      ...gitMenu(g),
      ...(() => {
        const expandableKeys = [...grouped.projects, ...grouped.other].filter(isExpandableGroup).map((p) => p.key);
        if (expandableKeys.length < 2) return [];
        const anyOpen = expandableKeys.some((k) => !collapsed[k]);
        const anyClosed = expandableKeys.some((k) => !!collapsed[k]);
        return [
          ...(anyOpen ? [{ label: t("sidebar.collapseAll"), icon: "chevron-right", sep: true, run: () => setAllCollapsed(true) } satisfies MenuItem] : []),
          ...(anyClosed ? [{ label: t("sidebar.expandAll"), icon: "chevron-down", sep: !anyOpen, run: () => setAllCollapsed(false) } satisfies MenuItem] : []),
        ];
      })(),
      ...(allRows.length === 1
        ? [closeItem(allRows[0].tab, allRows[0].pane)]
        : g.cwd
        ? [{ label: t("sidebar.closeProjectTerminals"), icon: "x", danger: true, sep: true, run: () => void closeTerminals(g) } satisfies MenuItem]
        : []),
    ];
  }

  function tabMenu(g: Project, tab: Tab, pane: Pane): MenuItem[] {
    const movable = movablePane(tab, pane);
    const mixed = movable && !!g.cwd && mixedTabs(whole(g), grouped.projects).includes(tab);
    const muted = isPaneMuted(tab, pane);
    // The keyboard's way to drag the terminal onto another project
    const targets = movable ? grouped.projects.filter((p) => p.key !== g.key) : [];
    return [
      { label: t("sidebar.show"), icon: "eye", run: () => jumpToPane(tab, pane) },
      { label: t("sidebar.showOnly"), icon: "maximize", run: () => jumpToPane(tab, pane, true) },
      ...(pane.exited
        ? [{ label: t("sidebar.restartPane"), icon: "refresh", run: () => restartPane(tab, pane) } satisfies MenuItem]
        : []),
      ...(pane.agent && pane.agent.state !== "idle"
        ? [{ label: t("sidebar.clearAgentStatus"), icon: "x", run: () => clearAgentStatus(pane) } satisfies MenuItem]
        : []),
      ...(!pane.agent && pane.resumeAgent === "claude-code"
        ? [{ label: t("termMenu.resumeClaude"), icon: "refresh", run: () => { jumpToPane(tab, pane, true); resumeClaude(pane); } } satisfies MenuItem]
        : []),
      ...(mixed
        ? [{ label: t("sidebar.moveToProjectTab"), icon: "folder", run: () => void movePaneToTab(pane, tab, projectTab(whole(g)) ?? null) } satisfies MenuItem]
        : []),
      ...(targets.length
        ? [
            {
              label: t("sidebar.moveToProject"),
              icon: "folder",
              children: targets.map((p): MenuItem => ({
                label: p.name,
                hint: p.parent,
                icon: "folder",
                run: () => void movePaneToTab(pane, tab, projectTab(whole(p)) ?? null),
              })),
            } satisfies MenuItem,
          ]
        : []),
      ...(inProjects(tab) && tab.panes.length === 1
        ? [{ label: t("sidebar.moveToNewTab"), icon: "external-link", run: () => void detachProjectPane(tab, pane) } satisfies MenuItem]
        : []),
      ...(movable && tab.panes.length > 1
        ? [{ label: t("sidebar.moveToNewTab"), icon: "plus", run: () => void movePaneToTab(pane, tab, null) } satisfies MenuItem]
        : []),
      ...(canReportCwd(tab, pane)
        ? [{ label: t("sidebar.enableCwdReport"), icon: "locate", run: () => enableCwdReport(tab, pane) } satisfies MenuItem]
        : []),
      {
        label: t("sidebar.muteAgent"),
        icon: "volume-x",
        checked: muted,
        toggle: true,
        run: () => {
          if (muted && tab.muted) tab.muted = false;
          setPaneMuted(pane, !muted);
        },
      },
      closeItem(tab, pane),
    ];
  }

  function filterKey(e: KeyboardEvent & { currentTarget: HTMLInputElement }): void {
    if (e.isComposing) return;
    if (e.key === "ArrowDown") {
      const first = nav?.querySelector<HTMLElement>("[data-header], [data-row], [data-inactive-project], [data-window-project]");
      if (first) {
        e.preventDefault();
        first.focus();
      }
    } else if (e.key === "Enter") {
      const first = nav?.querySelector<HTMLElement>("[data-header], [data-row], [data-inactive-project], [data-window-project]");
      if (first) {
        e.preventDefault();
        first.click();
      }
    } else if (e.key === "Escape") {
      if (filter || statusFilter !== null) {
        e.preventDefault();
        filter = "";
        statusFilter = null;
      } else {
        e.currentTarget.blur();
      }
    }
  }

  /** The filter chips: one row that the arrows walk, Home and End jump, Down goes into the list */
  function chipKey(e: KeyboardEvent & { currentTarget: HTMLElement }): void {
    const chips = [...e.currentTarget.querySelectorAll<HTMLElement>("button")];
    const i = chips.indexOf(document.activeElement as HTMLElement);
    const step = (e.key === "ArrowRight") !== isRtl() ? 1 : -1;
    const next =
      e.key === "Home" ? chips[0]
      : e.key === "End" ? chips.at(-1)
      : e.key === "ArrowLeft" || e.key === "ArrowRight" ? chips[(i + step + chips.length) % chips.length]
      : e.key === "ArrowDown" ? nav?.querySelector<HTMLElement>("[data-header], [data-row], [data-inactive-project], [data-window-project]")
      : null;
    if (!next) return;
    e.preventDefault();
    next.focus();
  }

  function openMenu(items: MenuItem[], x: number, y: number, trigger: HTMLElement | null = null): void {
    menu = { x, y, trigger, items };
  }

  function menuAt(items: MenuItem[], el: HTMLElement): void {
    const r = el.getBoundingClientRect();
    openMenu(items, isRtl() ? r.right - 24 : r.left + 24, r.bottom, el);
  }

  /** Arrow keys, Home and End move between every row of the view (Tab still reaches each one) */
  function moveFocus(e: KeyboardEvent): boolean {
    const rows = [...(root?.querySelectorAll<HTMLElement>("[data-row], [data-header], [data-inactive-project], [data-window-project]") ?? [])];
    const i = rows.indexOf(e.currentTarget as HTMLElement);
    const next =
      e.key === "ArrowDown" ? rows[i + 1] : e.key === "ArrowUp" ? rows[i - 1] : e.key === "Home" ? rows[0] : e.key === "End" ? rows.at(-1) : undefined;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return false;
    e.preventDefault();
    next?.focus();
    return true;
  }

  /** The key menu's git letters on a focused row: they are about its project (actions.ts reads the focus) */
  const GIT_KEYS = "G C P Shift+P F A N B W R";
  function gitKey(e: KeyboardEvent, branch: string | null | undefined): boolean {
    const id = branch && e.target === e.currentTarget && viewAction(e, "G");
    if (!id) return false;
    e.preventDefault();
    runAction(id);
    return true;
  }

  function headerKey(e: KeyboardEvent & { currentTarget: HTMLElement }, g: Project, expanded: boolean, expandable: boolean): void {
    if (moveFocus(e) || gitKey(e, g.branch)) return;
    const back = isRtl() ? "ArrowRight" : "ArrowLeft";
    const forward = isRtl() ? "ArrowLeft" : "ArrowRight";
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      menuAt(projectMenu(g), e.currentTarget);
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && g.cwd) {
      e.preventDefault();
      newTerminal(g);
    } else if (e.key === "Delete" && soleRow(g)) {
      void closeByKey(e, g.rows[0].tab, g.rows[0].pane);
    } else if (!expandable) {
      return;
    } else if (e.key === back && expanded && !hasFilter) {
      e.preventDefault();
      setCollapsed(g.key, true);
    } else if (e.key === forward && !expanded) {
      e.preventDefault();
      setCollapsed(g.key, false);
    } else if (e.key === forward) {
      // Already open: into its first child
      e.preventDefault();
      const rows = [...(root?.querySelectorAll<HTMLElement>("[data-row], [data-header]") ?? [])];
      const next = rows[rows.indexOf(e.currentTarget) + 1];
      if (next?.dataset.group === g.key) next.focus();
    }
  }

  function rowKey(e: KeyboardEvent & { currentTarget: HTMLElement }, g: Project, tab: Tab, pane: Pane): void {
    if (moveFocus(e) || gitKey(e, g.branch)) return;
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      menuAt(tabMenu(g, tab, pane), e.currentTarget);
    } else if (e.key === "Delete") {
      void closeByKey(e, tab, pane);
    } else if (e.key === (isRtl() ? "ArrowRight" : "ArrowLeft")) {
      // Back to the project row
      e.preventDefault();
      root?.querySelector<HTMLElement>(`[data-header="${CSS.escape(g.key)}"]`)?.focus();
    }
  }

  // ---- Drag a terminal (or the + of a project) onto a pane, another project or the tab bar ----
  const DRAG_THRESHOLD = 4;
  type DragSource = { kind: "pane"; g: Project; tab: Tab; pane: Pane } | { kind: "new"; g: Project };
  type Drop =
    | { kind: "pane"; tab: Tab; at: PaneDrop; rect: { left: number; top: number; width: number; height: number } }
    | { kind: "project"; g: Project }
    | { kind: "tabs" };
  let drag = $state.raw<{ src: DragSource; x: number; y: number; drop: Drop | null } | null>(null);
  /** Bumped by Escape: the drag in progress is dropped */
  let dragSeq = 0;
  /** A drag ends with a click on the dragged row or button: that click does nothing */
  let suppressClick = false;

  function startDrag(e: PointerEvent, src: DragSource): void {
    if (e.button !== 0) return;
    const id = ++dragSeq;
    const from = { x: e.clientX, y: e.clientY };
    let moved = false;
    capturePointer(
      e,
      (ev) => {
        if (id !== dragSeq || (!moved && Math.hypot(ev.clientX - from.x, ev.clientY - from.y) < DRAG_THRESHOLD)) return;
        moved = true;
        drag = { src, x: ev.clientX, y: ev.clientY, drop: dropAt(ev, src) };
      },
      (ev) => {
        const done = id === dragSeq && ev.type === "pointerup" ? drag : null;
        if (id === dragSeq) drag = null;
        if (!moved) return;
        suppressClick = true;
        setTimeout(() => (suppressClick = false));
        if (done?.drop) dropOn(done.src, done.drop);
      },
    );
  }

  /** What is under the pointer: a pane of the shown tab (its end half: beside, bottom half: below), a project, the tab bar */
  function dropAt(ev: PointerEvent, src: DragSource): Drop | null {
    const el = document.elementFromPoint?.(ev.clientX, ev.clientY);
    const paneEl = el?.closest<HTMLElement>("[data-pane]");
    const tab = activeTab();
    const target = paneEl && tab?.panes.find((p) => p.id === paneEl.dataset.pane);
    if (paneEl && tab && target) {
      if (src.kind === "pane" ? tab.kind !== "local" || target === src.pane : tab.kind !== "local" && tab.kind !== "ssh") return null;
      const r = paneEl.getBoundingClientRect();
      const across = (isRtl() ? r.right - ev.clientX : ev.clientX - r.left) / r.width;
      const dir = across > (ev.clientY - r.top) / r.height ? "row" : "col";
      const rect =
        dir === "row"
          ? { left: isRtl() ? r.left : r.left + r.width / 2, top: r.top, width: r.width / 2, height: r.height }
          : { left: r.left, top: r.top + r.height / 2, width: r.width, height: r.height / 2 };
      return { kind: "pane", tab, at: { after: target, dir }, rect };
    }
    const header = el?.closest<HTMLElement>("[data-header]");
    if (header && root?.contains(header)) {
      const g = byKey.get(header.dataset.header ?? "");
      return src.kind === "pane" && g?.cwd && g.key !== src.g.key ? { kind: "project", g } : null;
    }
    if (el?.closest("[data-tab-bar]")) return src.kind === "new" || src.tab.panes.length > 1 || inProjects(src.tab) ? { kind: "tabs" } : null;
    return null;
  }

  function dropOn(src: DragSource, d: Drop): void {
    if (src.kind === "new") {
      if (d.kind === "pane") newTerminal(src.g, { tab: d.tab, at: d.at });
      else if (d.kind === "tabs") openLocalIn(src.g.shell ?? null, src.g.cwd!, false);
      return;
    }
    if (d.kind === "tabs" && inProjects(src.tab)) return void detachProjectPane(src.tab, src.pane);
    const to = d.kind === "pane" ? d.tab : d.kind === "project" ? (projectTab(whole(d.g)) ?? null) : null;
    void movePaneToTab(src.pane, src.tab, to, d.kind === "pane" ? d.at : undefined);
  }

  // ---- Folders dropped from the OS open a terminal (Tauri only); the view has its own area, so no pane also takes them ----
  let osDrop = $state<{ x: number; y: number } | null>(null);

  /** The drop point in this view (CSS pixels), else null */
  function osDropAt(position: { x: number; y: number; toLogical?: (dpr: number) => { x: number; y: number } }): { x: number; y: number } | null {
    if (!root || app.vault !== "unlocked" || document.querySelector("dialog[open]")) return null;
    if (getComputedStyle(root).visibility === "hidden") return null;
    const r = root.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const pt = dropPoint(position);
    return pt.x >= r.left && pt.x <= r.right && pt.y >= r.top && pt.y <= r.bottom ? pt : null;
  }

  onMount(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let destroyed = false;
    getCurrentWebview()
      .onDragDropEvent(({ payload: p }) => {
        if (p.type === "enter" || p.type === "over") osDrop = osDropAt(p.position);
        else if (p.type === "leave") osDrop = null;
        else if (p.type === "drop") {
          osDrop = null;
          // Each path is checked to be a folder before a terminal opens (a file is refused with a toast)
          if (osDropAt(p.position)) for (const path of p.paths) void openProjectFolder(path);
        }
      })
      .then(
        (fn) => (destroyed ? fn() : (unlisten = fn)),
        (e) => console.error("Failed to listen for drag-and-drop:", e),
      );
    return () => {
      destroyed = true;
      osDrop = null;
      unlisten?.();
    };
  });

  function dragText(src: DragSource, d: Drop | null): string {
    if (d?.kind === "pane") return t(d.at.dir === "row" ? "sidebar.dropBeside" : "sidebar.dropBelow");
    if (d?.kind === "project") return t("sidebar.dropToProject", { name: d.g.name });
    if (d?.kind === "tabs") return t("sidebar.dropNewTab");
    return src.kind === "pane" ? paneLabel(src.tab, src.pane) : t("sidebar.newTerminalIn", { name: src.g.name });
  }
</script>

<svelte:window
  onkeydowncapture={(e) => {
    // Only while dragging: Escape stays the terminal's otherwise
    if (!drag || e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    dragSeq++;
    drag = null;
  }}
/>

{#snippet closeButton(tab: Tab, pane: Pane, cls: string)}
  <button
    type="button"
    class="btn-icon shrink-0 focus-visible:-outline-offset-2 {cls}"
    aria-label={t("sidebar.closeTerminal")}
    title={t("sidebar.closeTerminal")}
    data-close-terminal
    onclick={() => void closeRow(tab, pane)}
  >
    <Icon name="x" size={12} />
  </button>
{/snippet}

{#snippet group(g: Project)}
  {@const sole = soleRow(g)}
  {@const inSpace = g.rows.some((r) => inProjects(r.tab))}
  {@const agents = g.rows.filter((r) => r.pane.agent)}
  <!-- A single plain terminal stays a compact 1-row project; unfold when it has an agent, resumable agent, or multiple panes -->
  {@const expandable = isExpandableGroup(g)}
  {@const expanded = expandable && (hasFilter || !collapsed[g.key])}
  {@const rolled = !expanded ? rollUp(g.rows.map((r) => r.pane.agent?.state)) : null}
  {@const names = agents.map(({ tab, pane }) => agentName(tab, pane))}
  {@const muted = g.rows.every((r) => isPaneMuted(r.tab, r.pane))}
  {@const projColor = projectColor(g.key)}
  {@const mixed = g.cwd ? mixedTabs(whole(g), grouped.projects) : []}
  {@const pinIdx = g.cwd ? pinnedIndex(g.cwd, shellDistro(g.shell ?? null)) : -1}
  {@const gPorts = !expanded && !narrow ? projectPorts(g.rows) : []}
  {@const distro = shellDistro(g.shell ?? null)}
  {@const activeGroup = g.rows.some((r) => app.activeId === r.tab.id && r.tab.focusedPane === r.pane.id)}
  {@const active = g.cwd ? countAgents([{ panes: whole(g).rows.map((r) => r.pane) }]) : null}
  {@const concurrentCount = active ? active.working + active.blocked : 0}
  {@const collapsedCounts = !expanded ? agentCounts(g) : ""}
  {@const hasExtraMeta = !!g.gitState || concurrentCount > 1 || gPorts.length > 0}
  {@const openChanges = () =>
    g.cwd && openChangesDialog({ root: g.cwd, distro, name: g.name })}
  <div class={g.worktreeOf ? "ms-3 mb-0.5 border-s border-hairline ps-1" : "mb-1.5 last:mb-0"} data-worktree-child={g.worktreeOf ? "true" : undefined}>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    data-project-header={g.key}
    class="group relative flex flex-col overflow-hidden rounded-md transition-colors {activeGroup && !expanded ? 'bg-wash-2 ring-1 ring-inset ring-hairline [--faint:var(--fg-3)] [--muted:var(--fg-3)]' : 'hover:bg-wash focus-within:bg-wash'} {drag?.drop?.kind === 'project' && drag.drop.g.key === g.key
      ? 'ring-2 ring-primary-500 ring-inset'
      : ''}"
    oncontextmenu={(e) => {
      e.preventDefault();
      openMenu(projectMenu(g), e.clientX, e.clientY, e.currentTarget as HTMLElement);
    }}
  >
    <div class="relative flex h-7 items-center">
      {#if expandable}
        <!-- The chevron is the mouse's collapse toggle; guarded by !hasFilter so filtered clicks never silently persist collapse -->
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <span
          class="flex size-6 shrink-0 items-center justify-center {hasFilter ? 'opacity-40' : 'cursor-pointer'}"
          onclick={() => !hasFilter && setCollapsed(g.key, expanded)}
        >
          <Icon name={expanded ? "chevron-down" : "chevron-right"} size={13} class="text-faint transition-colors group-hover:text-muted rtl:-scale-x-100" />
        </span>
      {:else}
        <span class="size-6 shrink-0" aria-hidden="true"></span>
      {/if}
      <!-- The hover actions cover the end of the name only, never the branch and the changes badge after it.
           before: asks for room for them next to a short name -->
      <div class="relative flex h-full min-w-0 flex-auto flex-col overflow-hidden before:w-26">
        <button
          type="button"
          class="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md pe-1.5 text-start focus-visible:-outline-offset-2"
          aria-expanded={expandable ? expanded : undefined}
          title={g.cwd ?? g.name}
          data-header={g.key}
          aria-keyshortcuts={g.branch ? GIT_KEYS : undefined}
          onclick={() => show(g)}
          onmousedown={(e) => e.button === 1 && e.preventDefault()}
          onauxclick={(e) => e.button === 1 && sole && void closeRow(sole.tab, sole.pane)}
          onkeydown={(e) => headerKey(e, g, expanded, expandable)}
        >
          {#if rolled}
            <!-- Collapsed: this dot stands in for the agent rows inside -->
            <StatusDot state={rolled} animate={!expanded} />
          {:else if projColor}
            <span class="size-2 shrink-0 rounded-full {COLOR_CLASS[projColor]}" data-project-color={projColor} aria-hidden="true"></span>
          {:else if g.worktreeOf}
            <Icon name="git-branch" size={11} class="shrink-0 text-faint" />
          {:else if !g.cwd}
            <Icon name="terminal" size={12} class="shrink-0 text-muted" />
          {/if}
          {#if rolled && projColor}
            <span class="size-1.5 shrink-0 rounded-full {COLOR_CLASS[projColor]}" data-project-color={projColor} aria-hidden="true"></span>
          {/if}
          <span dir="auto" class="min-w-[min(3.5rem,100%)] flex-1 truncate text-[13px] rtl:text-right font-medium tracking-[-0.01em] {activeGroup && !expanded ? 'text-fg-strong' : 'text-fg'}">
            {#if g.parent}<span class="font-normal text-muted">{g.parent}/</span>{/if}{g.name}{#if tabNumber.has(g.key)}<span class="font-normal text-muted">{` #${tabNumber.get(g.key)}`}</span>{/if}
          </span>
          {#if muted}
            <span class="shrink-0 text-muted" title={t("sidebar.muted")}>
              <Icon name="volume-x" size={12} />
              <span class="sr-only">{t("sidebar.muted")}</span>
            </span>
          {/if}
          {#if pinIdx >= 0 && !narrow && !collapsedCounts}
            <span class="shrink-0 text-muted" title={pinIdx < 9 ? keyHint(t("sidebar.pinnedProjectKey"), `Alt+${pinIdx + 1}`) : t("sidebar.pinnedProject")}>
              {#if pinIdx < 9}
                <kbd class="kbd">{keyLabel(`Alt+${pinIdx + 1}`)}</kbd>
              {:else}
                <Icon name="pin" size={11} />
              {/if}
            </span>
          {/if}
          {#if !expanded}
            {#if collapsedCounts}
              <!-- Narrow: read out only. Never truncated mid-word -->
              <span class="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-muted {narrow ? 'sr-only' : ''}" data-agent-counts>{collapsedCounts}</span>
            {/if}
            {#if g.rows.length > 1 || agents.length > 0}
              <span class="shrink-0 text-[11px] font-mono tabular-nums text-faint" title={t("sidebar.paneCount", { count: g.rows.length })}>
                <span aria-hidden="true">{g.rows.length}</span>
                <span class="sr-only">{t("sidebar.paneCount", { count: g.rows.length })}</span>
              </span>
            {/if}
          {/if}
        </button>
        {#if g.cwd}
          <div
            class="pointer-events-none absolute inset-y-0 inset-e-0 flex items-center rounded-e-md {activeGroup && !expanded
              ? 'bg-[linear-gradient(var(--wash-2),var(--wash-2)),linear-gradient(var(--surface),var(--surface))]'
              : 'bg-[linear-gradient(var(--wash),var(--wash)),linear-gradient(var(--surface),var(--surface))]'} pe-0.5 ps-4 opacity-0 transition-opacity [mask-image:linear-gradient(to_left,#000_calc(100%-1rem),transparent)] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 rtl:[mask-image:linear-gradient(to_right,#000_calc(100%-1rem),transparent)]"
          >
            <!-- Dragged onto a pane, it opens the terminal there -->
            <button
              type="button"
              class="btn-icon size-6 focus-visible:-outline-offset-2"
              aria-label={t("sidebar.newTerminalIn", { name: g.name })}
              title={keyHint(t("sidebar.newTerminalIn", { name: g.name }), NEW_TERMINAL_KEY)}
              data-new-terminal
              onclick={() => !suppressClick && newTerminal(g)}
              onpointerdown={(e) => startDrag(e, { kind: "new", g })}
            >
              <Icon name="plus" size={13} />
            </button>
            <button
              type="button"
              class="btn-icon size-6 focus-visible:-outline-offset-2"
              aria-label={t("sidebar.moreActions")}
              title={t("sidebar.moreActions")}
              data-project-more
              onclick={(e) => { if (!closedByPress(e.currentTarget)) menuAt(projectMenu(g), e.currentTarget); }}
            >
              <Icon name="more" size={13} />
            </button>
            {#if sole}
              {@render closeButton(sole.tab, sole.pane, "size-6")}
            {/if}
          </div>
        {:else if sole}
          <div
            class="pointer-events-none absolute inset-y-0 inset-e-0 flex items-center rounded-e-md bg-[linear-gradient(var(--wash),var(--wash)),linear-gradient(var(--surface),var(--surface))] pe-0.5 ps-4 opacity-0 transition-opacity [mask-image:linear-gradient(to_left,#000_calc(100%-1rem),transparent)] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 rtl:[mask-image:linear-gradient(to_right,#000_calc(100%-1rem),transparent)]"
          >
            {#if canReportCwd(sole.tab, sole.pane)}
              <button
                type="button"
                class="btn-icon size-6 focus-visible:-outline-offset-2"
                title={t("terminal.enableFollowTitle")}
                aria-label={`${t("sidebar.enableCwdReport")} · ${g.name}`}
                onclick={() => enableCwdReport(sole.tab, sole.pane)}
              >
                <Icon name="locate" size={13} />
              </button>
            {/if}
            {@render closeButton(sole.tab, sole.pane, "size-6")}
          </div>
        {/if}
      </div>
      {#if g.branch && !narrow && !(!expanded && collapsedCounts)}
        {@const info = branchInfo(g)}
        <!-- Short of space, the branch gives way (down to 4ch) before the project name does; a worktree's line counts too: its row is
             narrower, and worktree names differ at the end -->
        <div class="flex shrink-99999 items-center gap-1 pe-1.5">
          <button
            type="button"
            dir="ltr"
            class="grid h-6 shrink-99999 auto-cols-max grid-flow-col grid-cols-[minmax(4ch,max-content)] items-center gap-0.5 rounded px-1 text-start font-mono text-[11px] leading-none text-faint tabular-nums transition-colors hover:bg-wash-2 hover:text-fg focus-visible:-outline-offset-2"
            title={keyHint(info.label, actionKeys("gitChanges"))}
            onclick={(e) => {
              e.stopPropagation();
              openChanges();
            }}
          >
            <span class="truncate" aria-hidden="true">{g.branch}</span>
            {#if info.ahead}<span class="ms-0.5" aria-hidden="true">↑{info.ahead}</span>{/if}
            {#if info.behind}<span class="ms-0.5" aria-hidden="true">↓{info.behind}</span>{/if}
            <span class="sr-only">{info.label}</span>
          </button>
          <GitChangesBadge root={g.cwd!} {distro} onclick={openChanges} yields={!!g.worktreeOf} />
        </div>
      {/if}
    </div>
    {#if hasExtraMeta && !narrow}
      <div class="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 pb-1 pe-1.5 ps-6 text-[11px] leading-4 text-faint">
        {#if g.gitState}
          <span class="shrink-0 rounded bg-warn-soft px-1 font-mono text-[10px] font-medium uppercase text-warn-fg">
            {g.gitState}
          </span>
        {/if}
        {#if concurrentCount > 1}
          <span
            class="shrink-0 rounded bg-warn-soft px-1 text-[10px] font-medium text-warn-fg"
            title={t("sidebar.sharedWorktreeWarn", { count: concurrentCount })}
            data-shared-worktree-warn
          >
            {concurrentCount}×
          </span>
        {/if}
        {#if gPorts.length}
          <span class="flex shrink-0 items-center gap-0.5">
            {#each gPorts.slice(0, 2) as port (port)}
              <button
                type="button"
                dir="ltr"
                class="rounded bg-wash px-1 font-mono text-[11px] leading-4 text-link tabular-nums hover:underline focus-visible:-outline-offset-2"
                title={t("sidebar.openPort", { port })}
                aria-label={t("sidebar.openPort", { port })}
                data-port-chip={port}
                onclick={(e) => {
                  e.stopPropagation();
                  openLocalPort(port);
                }}
              >
                :{port}
              </button>
            {/each}
            {#if gPorts.length > 2}
              <span class="text-[10px] text-faint tabular-nums">+{gPorts.length - 2}</span>
            {/if}
          </span>
        {/if}
      </div>
    {/if}
  </div>
  {#if mixed.length}
    <p class="flex h-5 min-w-0 items-center gap-1 pe-1.5 ps-6 text-[11px] text-muted" data-mixed>
      <span class="truncate">{t("sidebar.sharesTab")}</span>
      <span class="shrink-0" aria-hidden="true">·</span>
      <button
        type="button"
        class="shrink-0 rounded text-link hover:underline"
        title={t("sidebar.separateTitle")}
        onclick={() => void separate(mixed)}
      >
        {t("sidebar.separate")}
      </button>
    </p>
  {/if}
  {#if expanded}
    <ul class="relative mt-0.5 mb-0.5 space-y-0.5 before:pointer-events-none before:absolute before:inset-y-1 before:start-[11px] before:border-s before:border-hairline">
      {#each g.rows as row, rowIndex (row.pane.id)}
        {@const { tab, pane } = row}
        {@const agent = pane.agent}
        {@const review = agent ? agentReview(pane.id) : null}
        {@const i = agents.indexOf(row)}
        {@const dispTitle = tabDisplayTitle(tab)}
        {@const defaultShellTitle =
          !tab.renamed &&
          (() => {
            const t0 = tab.title.toLowerCase();
            const d = shellDistro(tab.shell)?.toLowerCase();
            if (d && t0 === d) return true;
            if (app.shells.some((s) => s.name.toLowerCase() === t0)) return true;
            return t0 === "local" || t0 === "terminal" || t0 === "bash" || t0 === "zsh" || t0 === "fish" || t0 === "sh" || t0 === "pwsh" || t0 === "powershell" || t0 === "cmd";
          })()}
        {@const tabMetaTitle = defaultShellTitle ? dispTitle : tab.title}
        {@const sameAgentIdx = agent && i >= 0 ? names.slice(0, i + 1).filter((n) => n === names[i]).length : 0}
        <!-- Two agents of the same name are told apart by pane name or #1/#2; otherwise hide redundant default shell titles -->
        {@const meta = !agent
          ? null
          : names.indexOf(names[i]) !== names.lastIndexOf(names[i])
            ? pane.name || `#${sameAgentIdx}`
            : !narrow && tabMetaTitle !== g.name
              ? t("sidebar.tabMeta", { title: tabMetaTitle })
              : null}
        {@const rowMuted = isPaneMuted(tab, pane)}
        {@const rowPorts = !narrow ? panePorts(pane.termId) : []}
        {@const label = paneLabel(tab, pane)}
        {@const fullLabel = inSpace && !pane.name ? label.replace(/#\d+$/, `#${rowIndex + 1}`) : label}
        {@const rowLabel = pane.name ? fullLabel : shortLabel(fullLabel, g)}
        {@const selected = app.activeId === tab.id && tab.focusedPane === pane.id}
        {@const showSecondLine = !!agent && !narrow && (!!agent.msg || agent.state === "blocked" || agent.state === "error" || agent.state === "working")}
        {@const rowTitle = agent ? [names[i], meta, statusText(agent), agent.msg].filter(Boolean).join(" — ") : fullLabel}
        <li class="group/row relative z-10 ms-4 flex flex-col overflow-hidden rounded-md transition-colors hover:bg-wash {selected ? 'bg-wash-2 ring-1 ring-inset ring-hairline [--faint:var(--fg-3)] [--muted:var(--fg-3)]' : ''}">
          <div class="relative flex items-center gap-1">
          <!-- A click shows only this terminal; dragged, it moves (shell running) to a pane, project or new tab -->
          <button
            type="button"
            class="relative flex min-w-0 flex-1 items-start gap-1.5 rounded-md px-2 py-1 text-start focus-visible:-outline-offset-2 {pane.exited ? 'opacity-60' : ''}"
            title={rowTitle}
            data-row
            aria-current={selected ? "true" : undefined}
            data-group={g.key}
            onclick={() => !suppressClick && selectProject(g, tab, pane, true)}
            onmousedown={(e) => e.button === 1 && e.preventDefault()}
            onauxclick={(e) => e.button === 1 && void closeRow(tab, pane)}
            onkeydown={(e) => rowKey(e, g, tab, pane)}
            onpointerdown={(e) => movablePane(tab, pane) && startDrag(e, { kind: "pane", g, tab, pane })}
            oncontextmenu={(e) => {
              e.preventDefault();
              openMenu(tabMenu(g, tab, pane), e.clientX, e.clientY, e.currentTarget as HTMLElement);
            }}
          >
            {#if agent}
              <span class="flex h-5 shrink-0 items-center">
                <StatusDot state={agent.state} kind={agent.kind} source={agent.source} />
              </span>
              <span class="min-w-0 flex-1">
                <span class="flex items-center gap-1.5">
                  <span class="truncate text-[12.5px] leading-5 {selected ? 'font-medium text-fg-strong' : 'text-fg-2'} {meta ? 'max-w-[60%] shrink-0' : 'min-w-0 flex-1'}">{names[i]}</span>
                  {#if meta}
                    <span class="min-w-0 truncate font-mono text-[11px] text-faint" title={meta}>{meta}</span>
                  {/if}
                  {#if pane.unread}
                    <span class="ms-auto size-1.5 shrink-0 rounded-full bg-primary-500" data-unread-dot title={t("sidebar.unread")}></span>
                    <span class="sr-only">{t("sidebar.unread")}</span>
                  {/if}
                  {#if rowMuted && !muted}
                    <span class="shrink-0 text-muted {pane.unread ? '' : 'ms-auto'}" data-pane-muted title={t("sidebar.muted")}>
                      <Icon name="volume-x" size={11} />
                      <span class="sr-only">{t("sidebar.muted")}</span>
                    </span>
                  {/if}
                  {#if !narrow}
                    {#if agent.state === "working" || agent.state === "blocked"}
                      <span class="{pane.unread || (rowMuted && !muted) ? '' : 'ms-auto'} shrink-0 font-mono text-[11px] tabular-nums text-faint" data-elapsed>{elapsed(agent.since)}</span>
                    {:else if agent.state === "done" || agent.state === "error"}
                      <span class="{pane.unread || (rowMuted && !muted) ? '' : 'ms-auto'} shrink-0 font-mono text-[11px] tabular-nums text-faint">{shortAgo(agent.since)}</span>
                    {:else if !showSecondLine}
                      <span class="{pane.unread || (rowMuted && !muted) ? '' : 'ms-auto'} shrink-0 text-[11px] text-faint">{statusText(agent)}</span>
                    {/if}
                  {/if}
                </span>
                {#if showSecondLine}
                  <span class="block truncate text-[11px] leading-4 text-muted">
                    {#if agent.state !== "done"}
                      <span class={TEXT[agent.state]} aria-hidden="true">{statusText(agent)}</span>
                    {/if}
                    {#if agent.msg}
                      <span title={agent.msg}>{agent.state !== "done" ? `· ${agent.msg}` : agent.msg}</span>
                    {/if}
                  </span>
                {/if}
              </span>
              {#if agent.state === "working"}
                <span
                  class="pointer-events-none absolute inset-x-2 bottom-0 h-[1.5px] overflow-hidden rounded-full bg-info-border/15"
                  aria-hidden="true"
                  data-agent-progress
                >
                  <span
                    class="block h-full rounded-full bg-info-border/70 {settings.animateStatus ? 'agent-progress-move w-1/3' : 'w-full opacity-50'}"
                  ></span>
                </span>
              {/if}
            {:else}
              <span class="flex h-5 shrink-0 items-center text-faint" data-plain-row>
                <Icon name="terminal" size={12} />
              </span>
              <span class="min-w-0 flex-1 truncate text-[12.5px] leading-5 {selected ? 'font-medium text-fg-strong' : 'text-fg-2'}">{rowLabel}</span>
              {#if pane.exited}
                <span class="shrink-0 text-[10px] text-faint" data-pane-exited>{t("sidebar.exited")}</span>
              {/if}
              {#if rowMuted && !muted}
                <span class="flex h-5 shrink-0 items-center text-muted" data-pane-muted title={t("sidebar.muted")}>
                  <Icon name="volume-x" size={11} />
                  <span class="sr-only">{t("sidebar.muted")}</span>
                </span>
              {/if}
            {/if}
          </button>
          {#if !agent && pane.resumeAgent === "claude-code" && !narrow}
            <button
              type="button"
              class="btn-icon size-5 shrink-0 focus-visible:-outline-offset-2"
              title={t("termMenu.resumeClaude")}
              data-resume-claude
              onclick={() => {
                jumpToPane(tab, pane, true);
                resumeClaude(pane);
              }}
            >
              <Icon name="play" size={12} />
              <span class="sr-only">{t("sidebar.resumeClaude")}</span>
            </button>
          {/if}
          {#if rowPorts.length}
            {@const portLimit = !agent && pane.resumeAgent === "claude-code" ? 1 : 2}
            <span class="flex shrink-0 items-center gap-0.5 pe-1">
              {#each rowPorts.slice(0, portLimit) as port (port)}
                <button
                  type="button"
                  dir="ltr"
                  class="rounded bg-wash px-1 font-mono text-[11px] leading-4 text-link tabular-nums hover:underline focus-visible:-outline-offset-2"
                  title={t("sidebar.openPort", { port })}
                  aria-label={t("sidebar.openPort", { port })}
                  data-port-chip={port}
                  onclick={() => openLocalPort(port)}
                >
                  :{port}
                </button>
              {/each}
              {#if rowPorts.length > portLimit}
                <span class="text-[10px] text-muted tabular-nums">+{rowPorts.length - portLimit}</span>
              {/if}
            </span>
          {/if}
          <!-- Keeps its room while hidden, so nothing moves under the pointer -->
          {@render closeButton(
            tab,
            pane,
            `me-1 size-5 focus-visible:opacity-100 ${selected ? "" : "opacity-0 group-hover/row:opacity-100"}`,
          )}
          </div>
          {#if review && !narrow}
            <div class="flex items-center gap-1 pb-1 pe-1.5 ps-6" data-agent-review>
              <button
                type="button"
                class="group/review inline-flex h-6 items-center gap-1 rounded focus-visible:-outline-offset-2"
                data-review-changes
                onclick={() =>
                  openChangesDialog({
                    root: review.root,
                    distro: review.distro,
                    name: g.name,
                    agentPane: { paneId: pane.id, termId: pane.termId ?? null, label: names[i] },
                    review: { base: review.base, paths: review.paths },
                  })}
              >
                <span
                  dir="ltr"
                  class="font-mono text-[11px] tabular-nums"
                  title={t("git.reviewDeltaTitle", { files: review.files, insertions: review.insertions, deletions: review.deletions })}
                >
                  {#if review.insertions || review.deletions}
                    <span class="text-success">+{review.insertions}</span>
                    <span class="ms-0.5 text-danger">−{review.deletions}</span>
                  {:else}
                    <span class="text-muted">{t("git.fileCount", { count: review.files })}</span>
                  {/if}
                </span>
                <span class="rounded border border-line bg-surface px-1.5 py-0.5 text-[11px] font-medium text-fg-2 group-hover/review:bg-wash group-hover/review:text-fg">{t("git.review")}</span>
              </button>
              <button
                type="button"
                class="btn-icon ms-auto size-6 focus-visible:-outline-offset-2"
                title={t("common.close")}
                aria-label={t("common.close")}
                data-dismiss-review
                onclick={() => clearAgentReview(pane.id)}
              >
                <Icon name="x" size={11} />
              </button>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
  </div>
{/snippet}

{#snippet clearRecentButton()}
  <button
    type="button"
    class="rounded px-1 font-mono text-[11px] lowercase text-faint hover:bg-wash hover:text-fg focus-visible:-outline-offset-2"
    data-clear-recent
    onclick={clearRecent}
  >
    {t("sidebar.clearRecent")}
  </button>
{/snippet}

<!-- closed: its last terminal closed this session, it stays among the open projects -->
{#snippet inactiveRow(entry: PinnedProject, kind: "pinned" | "recent", closed = false)}
  {@const small = kind === "recent" && !closed}
  {@const distro = entry.distro ?? shellDistro(entry.shell ?? null)}
  {@const pinIdx = kind === "pinned" ? pinnedIndex(entry.path, distro) : -1}
  {@const recipe = getRecipe(entry.path, distro)}
  {@const missing = missingFolders.has(projectKey(entry.path, distro))}
  {@const forget = kind === "pinned" ? t("sidebar.unpinNamed", { name: entry.name }) : t("sidebar.removeRecentNamed", { name: entry.name })}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="group relative flex items-center rounded-md hover:bg-wash {small ? 'h-6' : closed ? 'mb-1.5 h-7' : 'h-7'}"
    data-closed-project={closed ? "" : undefined}
    oncontextmenu={(e) => {
      e.preventDefault();
      openMenu(inactiveProjectMenu(entry, kind), e.clientX, e.clientY, e.currentTarget as HTMLElement);
    }}
  >
    <span class="flex size-6 shrink-0 items-center justify-center {small ? 'text-faint' : 'text-muted'}" aria-hidden="true">
      {#if kind === "pinned" || !closed}
        <Icon name={kind === "pinned" ? "pin" : "clock"} size={small ? 11 : 12} />
      {/if}
    </span>
    <button
      type="button"
      class="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md pe-1.5 text-start focus-visible:-outline-offset-2"
      title={entry.path}
      data-inactive-project={projectKey(entry.path, distro)}
      data-project-kind={kind}
      onfocus={() => !distro && !missing && void folderHead(entry.path, distro)}
      onclick={() => openInactiveProject(entry)}
      onkeydown={(e) => {
        if (moveFocus(e)) return;
        // A stopped WSL distro is not started to find out whether this is a repository
        const head = distro || missing ? null : folderHead(entry.path, distro);
        if (gitKey(e, head?.branch ?? head?.sha)) return;
        if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
          e.preventDefault();
          menuAt(inactiveProjectMenu(entry, kind), e.currentTarget);
        }
      }}
    >
      <span class="min-w-0 grow truncate text-muted {small ? 'text-[12px] font-normal' : 'text-[13px] font-medium'}">{entry.name}</span>
      {#if missing}
        <span class="min-w-0 shrink-[2] truncate text-xs text-muted" data-folder-missing>{t("sidebar.folderMissing")}</span>
      {:else if pinIdx >= 0 && pinIdx < 9 && !narrow}
        <kbd class="kbd shrink-0" title={keyHint(t("sidebar.pinnedProjectKey"), `Alt+${pinIdx + 1}`)}>{keyLabel(`Alt+${pinIdx + 1}`)}</kbd>
      {/if}
    </button>
    {#if missing}
      <!-- The folder is gone (opening it fell back to home): dropping the entry is the likely next step -->
      <button
        type="button"
        class="btn-icon me-0.5 shrink-0"
        aria-label={forget}
        title={forget}
        data-forget-project
        onclick={() => (kind === "pinned" ? unpinProject(entry.path, distro) : removeRecentProject(entry.path, distro))}
      >
        <Icon name="x" size={13} />
      </button>
    {:else if recipe || closed}
      <div
        class="pointer-events-none absolute inset-y-0 inset-e-0 flex items-center rounded-e-md ps-4 opacity-0 transition-opacity [mask-image:linear-gradient(to_left,#000_calc(100%-1rem),transparent)] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 rtl:[mask-image:linear-gradient(to_right,#000_calc(100%-1rem),transparent)] bg-[linear-gradient(var(--wash),var(--wash)),linear-gradient(var(--surface),var(--surface))]"
      >
        {#if recipe}
          <button
            type="button"
            class="btn-icon"
            aria-label={t("sidebar.restoreRecipeFor", { name: entry.name })}
            title={t("sidebar.restoreRecipeFor", { name: entry.name })}
            data-restore-recipe
            onclick={() => requestRestoreRecipe(recipe)}
          >
            <Icon name="play" size={13} />
          </button>
        {/if}
        {#if closed}
          <button
            type="button"
            class="btn-icon size-6 focus-visible:-outline-offset-2"
            aria-label={t("sidebar.newTerminalIn", { name: entry.name })}
            title={t("sidebar.newTerminalIn", { name: entry.name })}
            data-new-terminal
            onclick={() => openInactiveProject(entry)}
          >
            <Icon name="plus" size={13} />
          </button>
          {#if kind === "recent"}
            <button
              type="button"
              class="btn-icon size-6 focus-visible:-outline-offset-2"
              aria-label={forget}
              title={forget}
              data-forget-project
              onclick={() => removeRecentProject(entry.path, distro)}
            >
              <Icon name="x" size={13} />
            </button>
          {/if}
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

{#snippet projectRows()}
  {#each shown as row (row.key)}
    {#if row.g}
      {@render group(row.g)}
    {:else if row.entry}
      {@render inactiveRow(row.entry, row.pinned ? "pinned" : "recent", true)}
    {/if}
  {/each}
{/snippet}

<div bind:this={root} class="flex min-h-0 flex-1 flex-col">
  <div class="border-b border-line p-1.5">
    <div class="flex items-center gap-1">
      <div class="relative min-w-0 flex-1">
        <Icon name="search" size={13} class="pointer-events-none absolute start-2 top-1/2 -translate-y-1/2 text-muted" />
        <input
          id="projects-filter"
          class="field field-sm ps-7"
          type="search"
          placeholder={t("sidebar.filter")}
          aria-label={t("sidebar.filterProjects")}
          title={t("sidebar.filterProjects")}
          bind:value={filter}
          onkeydown={filterKey}
        />
      </div>
      <button
        type="button"
        class="btn-icon size-7 shrink-0"
        aria-label={t("sidebar.openFolder")}
        title={t("sidebar.openFolder")}
        data-open-folder-icon
        onclick={() => void pickAndOpenProjectFolder(t("sidebar.openFolder"))}
      >
        <Icon name="folder-plus" size={14} />
      </button>
    </div>
    {#if visibleFilterChips.length > 0}
      <div class="mt-1.5 flex flex-wrap items-center gap-1" role="toolbar" tabindex="-1" aria-label={t("sidebar.filterStatus")} onkeydown={chipKey}>
        {#each visibleFilterChips as chip (chip.state)}
          {@const active = statusFilter === chip.state}
          {@const n = agentTotals[chip.state]}
          <button
            type="button"
            class="inline-flex h-5 items-center gap-1 rounded-full border px-1.5 text-[11px] transition-colors {active
              ? 'border-primary-500/40 bg-accent-soft font-medium text-fg'
              : 'border-transparent bg-wash text-muted hover:border-line hover:text-fg'}"
            aria-pressed={active}
            data-status-filter={chip.state}
            onclick={() => (statusFilter = active ? null : chip.state)}
          >
            <span class="size-1.5 shrink-0 rounded-full {chip.dot}" aria-hidden="true"></span>
            <span>{t(`status.agent.${chip.state}`)}</span>
            {#if n > 0}
              <span class="font-mono text-[10px] tabular-nums opacity-80">{n}</span>
            {/if}
          </button>
        {/each}
      </div>
    {/if}
  </div>

  {#if waiting.length || elsewhere}
    <section class="border-b border-line p-1.5 text-sm" aria-labelledby="projects-waiting">
      <div class="flex h-7 items-center gap-1 px-1.5">
        <h2 id="projects-waiting" class="eyebrow flex-1 truncate" title={keyHint(t("settings.shortcutNextWaitingAgent"), nextKey)}>
          {t("sidebar.waitingForYou", { count: waiting.length + elsewhere })}
        </h2>
        {#if nextKey && !narrow}
          <kbd class="kbd shrink-0" title={t("settings.shortcutNextWaitingAgent")}>{keyLabel(nextKey)}</kbd>
        {/if}
      </div>
      <ul>
        {#each waiting.slice(0, WAITING_MAX) as { tab, pane, since } (pane.id)}
          <li>
            <button
              type="button"
              class="flex h-7 w-full items-center gap-2 rounded-md px-1.5 text-fg-2 hover:bg-wash focus-visible:-outline-offset-2"
              title={pane.agent?.msg}
              data-row
              onclick={() => jumpToPane(tab, pane)}
              onkeydown={moveFocus}
            >
              <StatusDot state="blocked" kind={pane.agent?.kind} animate={false} />
              <span class="min-w-0 flex-1 truncate text-start">
                {agentName(tab, pane)}
                <span class="text-muted">· {paneContextName(tab, pane)}</span>
              </span>
              {#if pane.agent?.kind}
                <span class="shrink-0 text-xs text-muted" aria-hidden="true">{t(`sidebar.reason.${pane.agent.kind}`)}</span>
              {/if}
              <!-- The agent rows' short live timer: "2 minutes ago" cut the name in a narrow sidebar -->
              <span class="shrink-0 text-xs text-muted tabular-nums">{elapsed(since)}</span>
            </button>
          </li>
        {/each}
      </ul>
      {#if waiting.length > WAITING_MAX}
        <button
          type="button"
          class="flex h-6 w-full items-center rounded-md px-1.5 text-start text-xs text-link hover:bg-wash hover:underline focus-visible:-outline-offset-2"
          onclick={() => {
            filter = "";
            statusFilter = "blocked";
            void tick().then(() => nav?.querySelector<HTMLElement>("[data-row]")?.focus());
          }}
        >
          {t("sidebar.waitingMore", { count: waiting.length - WAITING_MAX })}
        </button>
      {/if}
      {#if elsewhere}
        <!-- Focuses and unminimizes the tab window holding a waiting agent -->
        <button
          type="button"
          class="flex h-6 w-full items-center rounded-md px-1.5 text-start text-xs text-muted hover:bg-wash hover:text-fg focus-visible:-outline-offset-2"
          title={t("sidebar.focusOtherWindow")}
          data-row
          onclick={() => focusOtherWaitingWindow()}
          onkeydown={moveFocus}
        >
          <span class="truncate">{t("sidebar.waitingElsewhere", { count: elsewhere })}</span>
        </button>
      {/if}
    </section>
  {/if}

  <div class="min-h-0 flex-1 overflow-y-auto p-1.5 text-sm">

    {#if !isEmptyState && !hasAgents && !grouped.projects.length && !windowProjects.length && !hasFilter}
      <div class="mb-2 flex gap-2 px-1.5 py-1">
        <Icon name="activity" size={14} class="mt-0.5 shrink-0 text-muted" />
        <div class="min-w-0">
          <p class="text-[13px] font-medium text-fg">{t("sidebar.noAgents")}</p>
          <p class="text-xs text-muted" title={t("sidebar.noAgentsVersions")}>{t("sidebar.noAgentsHint")}</p>
        </div>
      </div>
    {/if}

    <nav bind:this={nav} aria-label={t("sidebar.tabList")}>
      {#if isEmptyState}
        {@render projectRows()}
        <div class="flex flex-col gap-3 px-2 py-4" data-projects-empty>
          <div class="flex flex-col items-center gap-2 text-center">
            <Icon name="folder" size={24} class="text-muted" />
            <p class="text-[13px] font-medium text-fg">{t("sidebar.noProjectsOpen")}</p>
            <p class="text-xs text-muted">{t("sidebar.noProjectsHint")}</p>
            <button
              type="button"
              class="btn btn-primary btn-sm mt-1"
              data-open-folder
              onclick={() => void pickAndOpenProjectFolder(t("sidebar.openFolder"))}
            >
              <Icon name="folder-plus" size={14} />{t("sidebar.openFolder")}
            </button>
          </div>

          {#if inactivePinned.length}
            <section aria-label={t("sidebar.pinnedProjects")}>
              <h2 class="eyebrow mb-1 px-1.5 text-muted">{t("sidebar.pinnedProjects")}</h2>
              {#each inactivePinned as entry (projectKey(entry.path, entry.distro ?? null))}
                {@render inactiveRow(entry, "pinned")}
              {/each}
            </section>
          {/if}

          {#if inactiveRecent.length}
            <section aria-label={t("sidebar.recentProjects")}>
              <div class="mb-1 flex items-center gap-2 px-1.5 text-muted">
                <h2 class="eyebrow flex-1">{t("sidebar.recentProjects")}</h2>
                {@render clearRecentButton()}
              </div>
              {#each inactiveRecent as entry (projectKey(entry.path, entry.distro ?? null))}
                {@render inactiveRow(entry, "recent")}
              {/each}
            </section>
          {/if}
        </div>
      {:else}
        {@render projectRows()}
        {#each windowProjects as p (p.key)}
          <div class="flex h-7 items-center rounded-md hover:bg-wash">
            <span class="flex size-6 shrink-0 items-center justify-center text-muted" aria-hidden="true">
              <Icon name="monitors" size={12} />
            </span>
            <button
              type="button"
              class="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md pe-1.5 text-start focus-visible:-outline-offset-2"
              title={p.path}
              data-window-project={p.key}
              onclick={() => focusWindow(p.label)}
              onkeydown={moveFocus}
            >
              <span class="min-w-0 truncate text-[13px] font-medium text-fg">{p.name}</span>
              <span class="min-w-0 shrink-[2] truncate text-xs text-muted">{t("sidebar.inOtherWindow")}</span>
            </button>
          </div>
        {/each}
        {#if inactivePinned.length}
          {#each inactivePinned as entry (projectKey(entry.path, entry.distro ?? null))}
            {@render inactiveRow(entry, "pinned")}
          {/each}
        {/if}
        {#if other.length}
          <h2 class="eyebrow mb-0.5 mt-2 flex items-center gap-2 px-1.5 text-muted">
            {t("sidebar.other")}<span class="h-px flex-1 bg-line" aria-hidden="true"></span>
          </h2>
          {#each other as g (g.key)}
            {@render group(g)}
          {/each}
        {/if}
        {#if inactiveRecent.length}
          {@const recentOpen = !recentCollapsed || hasFilter}
          <div class="mb-0.5 mt-2.5 flex items-center gap-1 px-1 text-faint">
            <h2 class="min-w-0 flex-1">
              <button
                type="button"
                class="flex w-full min-w-0 items-center gap-1 rounded px-0.5 py-0.5 text-start hover:bg-wash hover:text-fg focus-visible:-outline-offset-2"
                aria-expanded={recentOpen}
                data-recent-toggle
                onclick={toggleRecentCollapsed}
              >
                <Icon name={recentOpen ? "chevron-down" : "chevron-right"} size={12} class="shrink-0 rtl:-scale-x-100" />
                <span class="eyebrow truncate">{t("sidebar.recentProjects")}</span>
                <span class="shrink-0 font-mono text-[10px] tabular-nums text-faint">{inactiveRecent.length}</span>
              </button>
            </h2>
            {#if recentOpen}
              {@render clearRecentButton()}
            {/if}
          </div>
          {#if recentOpen}
            {#each inactiveRecent as entry (projectKey(entry.path, entry.distro ?? null))}
              {@render inactiveRow(entry, "recent")}
            {/each}
          {/if}
        {/if}
        {#if hasFilter && !shown.length && !other.length && !windowProjects.length && !inactivePinned.length && !inactiveRecent.length}
          <div class="flex flex-col items-center gap-2 py-4">
            <p class="empty py-0">{t("sidebar.noTabMatch")}</p>
            <button
              type="button"
              class="btn btn-sm"
              data-clear-filter
              onclick={() => {
                filter = "";
                statusFilter = null;
              }}
            >
              {t("sidebar.clearFilter")}
            </button>
          </div>
        {/if}
        {#if grouped.unknownCwd && !hasFilter && !cwdHintDismissed && (reportable || grouped.projects.length === 0)}
          <div class="mt-2 flex items-start gap-1.5 rounded-md bg-wash px-2 py-1.5 text-[11px] leading-4 text-muted" data-cwd-hint>
            <Icon name="info" size={12} class="mt-0.5 shrink-0 text-faint" />
            <span class="min-w-0 flex-1">
              {t("sidebar.cwdHint")}
              {#if reportable}
                {@const { tab, pane } = reportable}
                <!-- Only on click: the hook is typed into the terminal -->
                <button
                  type="button"
                  class="rounded text-start text-link hover:underline"
                  title={t("terminal.enableFollowTitle")}
                  data-enable-cwd-report
                  onclick={() => enableCwdReport(tab, pane)}
                >
                  {t("sidebar.enableCwdReport")}
                </button>
              {/if}
            </span>
            <button
              type="button"
              class="btn-icon -me-1 -mt-0.5 size-5 shrink-0 focus-visible:-outline-offset-2"
              title={t("common.close")}
              aria-label={t("common.close")}
              data-dismiss-cwd-hint
              onclick={dismissCwdHint}
            >
              <Icon name="x" size={11} />
            </button>
          </div>
        {/if}
      {/if}
    </nav>
  </div>
</div>

{#if drag}
  {#if drag.drop?.kind === "pane"}
    {@const r = drag.drop.rect}
    <!-- The half of the pane the terminal goes to -->
    <div
      class="pointer-events-none fixed z-40 rounded-sm bg-primary-500/15 ring-2 ring-primary-500 ring-inset"
      style="left: {r.left}px; top: {r.top}px; width: {r.width}px; height: {r.height}px"
      data-drop-zone={drag.drop.at.dir}
    ></div>
  {/if}
  <DragChip x={drag.x} y={drag.y} text={dragText(drag.src, drag.drop)} live data-drag-chip="" />
{/if}
{#if osDrop}
  <DragChip x={osDrop.x} y={osDrop.y} text={t("sidebar.dropOpenFolder")} live data-os-drop="" />
{/if}

<GitDialogs />
<ProjectRecipeDialogs />

{#if menu}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    items={menu.items}
    button={menu.trigger?.hasAttribute("data-project-more") ? menu.trigger : undefined}
    onclose={() => {
      menu?.trigger?.focus();
      menu = null;
    }}
  />
{/if}

<style>
  .agent-progress-move {
    animation: agent-indeterminate 1.6s ease-in-out infinite;
  }
  @keyframes agent-indeterminate {
    0% {
      transform: translateX(-100%);
    }
    100% {
      transform: translateX(300%);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .agent-progress-move {
      animation: none;
      width: 100%;
      opacity: 0.5;
    }
  }
</style>
