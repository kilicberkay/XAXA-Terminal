<script lang="ts">
  import { tick } from "svelte";
  import {
    activeTab,
    app,
    broadcastAll,
    broadcastNone,
    closedTabCount,
    requestCloseUnpinned,
    closeTab,
    confirmCloseTabs,
    hideProjectSpace,
    inProjects,
    cycleTab,
    deleteWorkspace,
    duplicateTab,
    focusNextAgent,
    hasTerminal,
    focusedPane,
    LAYOUTS,
    canJumpBack,
    jumpBack,
    jumpToPane,
    showProjects,
    lockVault,
    moveActiveTab,
    openForwards,
    openLocal,
    openProfile,
    openSearch,
    openTerminalIn,
    openWorkspace,
    otherWaiting,
    otherWindows,
    paneActions,
    profileTarget,
    quickConnect,
    reconnectState,
    requestReconnect,
    reopenClosedTab,
    requestClosePane,
    runSnippet,
    saveWorkspace,
    setLayout,
    setMultiExec,
    splitPane,
    tabProfile,
    toggleRecording,
    toggleSidePanel,
    toggleZoom,
    workspaces,
    type Tab,
  } from "../lib/app.svelte";
  import { version } from "../../package.json";
  import { countAgents } from "../lib/agentStatus";
  import { api } from "../lib/api";
  import { resolveProfile } from "../lib/credentials.svelte";
  import { openDrawer } from "../lib/drawer.svelte";
  import { getProtocolMeta, parseQuickConnectUri, tabKindIcon } from "../lib/protocols";
  import { errorText, toast, UNDO_MS } from "../lib/toast.svelte";
  import { bugReportUrl } from "../lib/updates.svelte";
  import { moveTabToWindow } from "../lib/tabWindows.svelte";
  import { MAIN_WINDOW, tabWindow } from "../lib/windowRole";
  import { fold } from "../lib/fold";
  import { rankSnippetsForProfile } from "../lib/snippets";
  import { t } from "../lib/i18n.svelte";
  import {
    FIXED_KEYS,
    keyLabel,
    settings,
    shortcut,
    SHORTCUT_IDS,
    SHORTCUT_LABELS,
    toggleTheme,
    ui,
    zoomFont,
    type ShortcutId,
  } from "../lib/settings.svelte";
  import { clearFinished, retryFailed, transfers, type TransferStatus } from "../lib/transfers.svelte";
  import { folderHead, groupProjects, projectKey, projectTab, shellDistro, tabDisplayTitle, type Project } from "../lib/projects.svelte";
  import { openSavedProject, pickAndOpenProjectFolder, pinnedIndex, pinnedProjects, recentProjects } from "../lib/projectPins.svelte";
  import { getRecipe } from "../lib/projectRecipes.svelte";
  import { openGitChanges, openGitWorktree } from "./GitDialogs.svelte";
  import { requestRestoreRecipe } from "./ProjectRecipeDialogs.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import { layoutLabel } from "./LayoutPicker.svelte";

  let {
    open = $bindable(false),
    mode = $bindable("commands"),
    onshortcut,
  }: {
    open?: boolean;
    /** shortcuts: the list of current key bindings (the cheat sheet) */
    mode?: "commands" | "shortcuts";
    /** Runs an app shortcut's action (App.svelte) */
    onshortcut?: (id: ShortcutId) => void;
  } = $props();

  type Category = "tab" | "project" | "profile" | "snippet" | "action" | "shortcut";

  interface PaletteItem {
    id: string;
    category: Category;
    categoryLabel: string;
    label: string;
    detail?: string;
    icon: IconName;
    shortcut?: string;
    confirmMultiExec?: boolean;
    run: (shift: boolean) => void;
  }

  let query = $state("");
  let selected = $state(0);
  let confirmSnippetId = $state<string | null>(null);
  let dialogEl = $state<HTMLDialogElement>();
  let inputEl = $state<HTMLInputElement>();
  let listEl = $state<HTMLDivElement>();
  let prevFocus: Element | null = null;

  /** A whole IPv4 or IPv6 address: nothing is left to type, unlike a host name that may be a search prefix */
  function fullAddress(host: string): boolean {
    if (host.includes(":")) return URL.canParse(`http://[${host}]`);
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) && host.split(".").every((n) => Number(n) <= 255);
  }

  function fuzzyScore(needle: string, haystack: string): number {
    const q = fold(needle);
    const h = fold(haystack);
    if (!q) return 1;
    if (h.startsWith(q)) return 1000 - h.length;
    const idx = h.indexOf(q);
    if (idx >= 0) return 500 - idx;
    let qi = 0;
    let score = 0;
    let streak = 0;
    for (let hi = 0; hi < h.length && qi < q.length; hi++) {
      if (h[hi] === q[qi]) {
        qi++;
        streak++;
        score += 10 + streak * 5 + (hi === 0 || /[\s/_@.:-]/.test(h[hi - 1]) ? 15 : 0);
      } else {
        streak = 0;
      }
    }
    return qi === q.length ? score : -1;
  }

  const fixedKeys = (combos: string[]): string => combos.map(keyLabel).join(" / ");

  /** Cheat sheet: every app shortcut with its current keys, then the fixed ones; Enter runs the action */
  function shortcutItems(): PaletteItem[] {
    const categoryLabel = t("palette.shortcuts");
    const item = (id: string, label: string, keys: string, run: () => void = () => {}): PaletteItem => ({
      id: `shortcut:${id}`,
      category: "shortcut",
      categoryLabel,
      label,
      icon: "zap",
      shortcut: keys,
      run,
    });
    return [
      ...SHORTCUT_IDS.map((id) =>
        item(
          id,
          t(SHORTCUT_LABELS[id]),
          // The palette's own key and the fixed Ctrl+K share one entry
          id === "palette" ? fixedKeys([shortcut(id), ...FIXED_KEYS.palette].filter(Boolean)) : keyLabel(shortcut(id)),
          () => {
            if (id !== "palette" && id !== "shortcutList") onshortcut?.(id);
          },
        ),
      ),
      // Ranges: the first combo of each kind with its last digit / every arrow
      item("switch-tab", t("settings.shortcutSwitchTab"), fixedKeys(FIXED_KEYS.switchTab.slice(0, 2)).replaceAll("1", "1…9")),
      item("switch-pinned-project", t("settings.shortcutSwitchPinnedProject"), keyLabel(FIXED_KEYS.pinnedProject[0]).replace("1", "1…9")),
      item("focus-pane", t("settings.shortcutFocusPane"), keyLabel(FIXED_KEYS.focusPane[0]).replace("ArrowUp", "←↑→↓")),
      item("copy-paste", t("settings.shortcutCopyPaste"), fixedKeys(FIXED_KEYS.copyPaste)),
      item("search", t("settings.shortcutSearch"), fixedKeys(FIXED_KEYS.search)),
      item("fm-switch", t("settings.shortcutFmSwitchPane"), "Tab"),
    ];
  }

  const allItems = $derived.by<PaletteItem[]>(() => {
    if (!open) return [];
    if (mode === "shortcuts") return shortcutItems();
    const items: PaletteItem[] = [];

    const tabCat = t("palette.tabs");
    for (const id of app.order) {
      const tab = app.tabs.find((x) => x.id === id);
      if (!tab) continue;
      items.push({
        id: `tab:${tab.id}`,
        category: "tab",
        categoryLabel: tabCat,
        label: tabDisplayTitle(tab),
        detail: tab.id === app.activeId ? t("palette.activeTab") : undefined,
        icon: tabKindIcon(tab.kind),
        run: () => {
          app.activeId = tab.id;
        },
      });
    }

    const projectCat = t("palette.projects");
    const orderedTabs = app.order.map((id) => app.tabs.find((x) => x.id === id)).filter((x): x is Tab => !!x);
    const { projects: openProjects } = groupProjects(orderedTabs);
    const seenProjectKeys = new Set<string>();
    const projectEntries: {
      key: string;
      name: string;
      path: string;
      distro: string | null;
      shell: string | null;
      branch?: string;
      openProject?: Project;
    }[] = [];
    for (const p of openProjects) {
      if (!p.cwd) continue;
      seenProjectKeys.add(p.key);
      const distro = shellDistro(p.shell ?? null);
      projectEntries.push({
        key: p.key,
        name: p.name,
        path: p.cwd,
        distro,
        shell: p.shell ?? null,
        branch: p.branch,
        openProject: p,
      });
    }
    for (const pin of pinnedProjects()) {
      const distro = pin.distro ?? shellDistro(pin.shell ?? null);
      const k = projectKey(pin.path, distro);
      if (seenProjectKeys.has(k)) continue;
      seenProjectKeys.add(k);
      // Avoid calling folderHead on inactive WSL projects (touching \\wsl.localhost wakes stopped WSL VMs)
      const head = distro ? null : folderHead(pin.path, distro);
      projectEntries.push({
        key: k,
        name: pin.name,
        path: pin.path,
        distro,
        shell: pin.shell ?? (distro ? `wsl:${distro}` : null),
        branch: head?.branch ?? head?.sha ?? undefined,
      });
    }
    // Recent ones without their branch: reading HEAD of every recent folder is not worth it here
    for (const r of recentProjects()) {
      const distro = r.distro ?? shellDistro(r.shell ?? null);
      const k = projectKey(r.path, distro);
      if (seenProjectKeys.has(k)) continue;
      seenProjectKeys.add(k);
      projectEntries.push({ key: k, name: r.name, path: r.path, distro, shell: r.shell ?? (distro ? `wsl:${distro}` : null) });
    }
    for (const p of projectEntries) {
      const pinIdx = pinnedIndex(p.path, p.distro);
      const pTab = p.openProject ? projectTab(p.openProject) : undefined;
      const startIn = (command?: string) =>
        p.openProject ? openTerminalIn(pTab, p.shell, p.path, { command }) : openSavedProject(p.path, p.shell, { command });
      items.push(
        {
          id: `project:show:${p.key}`,
          category: "project",
          categoryLabel: projectCat,
          label: t("palette.projectShow", { name: p.name }),
          detail: p.path,
          icon: "folder",
          shortcut: pinIdx >= 0 && pinIdx < 9 ? `Alt+${pinIdx + 1}` : undefined,
          run: () => {
            if (p.openProject && p.openProject.rows.length > 0) {
              const targetTab = pTab ?? p.openProject.rows[0].tab;
              const rows = p.openProject.rows.filter((r) => r.tab === targetTab);
              jumpToPane(targetTab, (rows.find((r) => r.pane.id === targetTab.focusedPane) ?? rows[0]).pane, false);
            } else {
              const winLabel = [...otherWindows].find(([, w]) => w.projects?.some((wp) => wp.key === p.key))?.[0];
              if (winLabel) api.tabWindowFocus(winLabel).catch((e: unknown) => toast(errorText(e), "error"));
              else openSavedProject(p.path, p.shell, { show: true });
            }
          },
        },
        {
          id: `project:new-terminal:${p.key}`,
          category: "project",
          categoryLabel: projectCat,
          label: t("palette.projectNewTerminal", { name: p.name }),
          detail: p.path,
          icon: "terminal",
          run: () => startIn(),
        },
        {
          id: `project:claude:${p.key}`,
          category: "project",
          categoryLabel: projectCat,
          label: t("palette.projectStartClaude", { name: p.name }),
          detail: p.path,
          icon: "zap",
          run: () => startIn("claude"),
        },
        {
          id: `project:codex:${p.key}`,
          category: "project",
          categoryLabel: projectCat,
          label: t("palette.projectStartCodex", { name: p.name }),
          detail: p.path,
          icon: "zap",
          run: () => startIn("codex"),
        },
      );
      if (p.branch) {
        const repo = { root: p.path, distro: p.distro, shell: p.shell, name: p.name, branch: p.branch };
        items.push(
          {
            id: `project:git-changes:${p.key}`,
            category: "project",
            categoryLabel: projectCat,
            label: t("palette.projectGitChanges", { name: p.name }),
            detail: p.branch,
            icon: "code",
            run: () => openGitChanges(repo),
          },
          {
            id: `project:git-worktree:${p.key}`,
            category: "project",
            categoryLabel: projectCat,
            label: t("palette.projectNewWorktree", { name: p.name }),
            detail: p.branch,
            icon: "git-branch",
            run: () => openGitWorktree(repo),
          },
        );
      }
      const recipe = getRecipe(p.path, p.distro);
      if (recipe) {
        items.push({
          id: `project:restore-recipe:${p.key}`,
          category: "project",
          categoryLabel: projectCat,
          label: t("palette.projectRestoreRecipe", { name: p.name }),
          detail: recipe.name,
          icon: "play",
          run: () => requestRestoreRecipe(recipe),
        });
      }
    }

    const profileCat = t("palette.profiles");
    for (const p of app.profiles) {
      const meta = getProtocolMeta(p.protocol);
      items.push({
        id: `profile:${p.id}`,
        category: "profile",
        categoryLabel: profileCat,
        label: p.name,
        detail: profileTarget(p),
        icon: meta.icon,
        shortcut: meta.canSftp ? t("palette.shiftSftp") : undefined,
        run: (shift) => {
          void openProfile(p, meta.canSftp && shift ? "sftp" : "ssh");
        },
      });
    }

    const snippetCat = t("palette.snippets");
    const curTab = activeTab();
    const rankedSnippets = rankSnippetsForProfile(app.snippets, curTab ? tabProfile(curTab) : null);
    for (const s of rankedSnippets) {
      const needsConfirm = app.multiExec && (s.execute || s.command.includes("\n"));
      items.push({
        id: `snippet:${s.id}`,
        category: "snippet",
        categoryLabel: snippetCat,
        label: s.name,
        detail: s.command,
        icon: "zap",
        confirmMultiExec: needsConfirm,
        run: () => void runSnippet(s.command, s.execute, s.name).then(() => app.focusSeq++),
      });
    }

    const actionCat = t("palette.actions");
    for (const ws of workspaces) {
      items.push({
        id: `workspace:${ws.id}`,
        category: "action",
        categoryLabel: actionCat,
        label: ws.name,
        detail: t("palette.workspaceTabs", { count: ws.session.tabs.length }),
        icon: "split-h",
        shortcut: "Shift+Enter: ✕",
        run: (shift) => {
          if (!shift) return void openWorkspace(ws.id);
          const undo = deleteWorkspace(ws.id);
          if (undo) toast(t("palette.workspaceDeleted", { name: ws.name }), "info", UNDO_MS, { label: t("common.undo"), run: undo });
        },
      });
    }
    if (app.tabs.length > 0 && !tabWindow) {
      items.push({
        id: "action:save-workspace",
        category: "action",
        categoryLabel: actionCat,
        label: t("palette.saveWorkspace"),
        detail: activeTab()?.title ?? undefined,
        icon: "split-h",
        run: () => {
          const saved = saveWorkspace(activeTab()?.title || t("palette.workspaceDefault", { n: workspaces.length + 1 }));
          if (!saved) return toast(t("palette.workspaceEmpty"), "info");
          const { ws, dropped, skipped, undo } = saved;
          const msg =
            t("palette.workspaceSaved", { name: ws.name, tabs: t("palette.workspaceTabs", { count: ws.session.tabs.length }) }) +
            (skipped ? ` ${t("palette.workspaceSkipped", { count: skipped })}` : "");
          // Dropping the oldest workspace at the limit is said, with Undo
          if (dropped) toast(`${msg} ${t("palette.workspaceDropped", { name: dropped.name })}`, "info", UNDO_MS, { label: t("common.undo"), run: undo });
          else toast(msg, "success", skipped ? 8000 : 2000);
        },
      });
    }
    items.push(
      {
        id: "action:new-local",
        category: "action",
        categoryLabel: actionCat,
        label: t("tabs.newLocal"),
        icon: "terminal",
        shortcut: shortcut("newTab"),
        run: () => openLocal(null),
      },
      {
        id: "action:open-folder",
        category: "action",
        categoryLabel: actionCat,
        label: t("palette.openFolder"),
        icon: "folder-plus",
        run: () => void pickAndOpenProjectFolder(t("sidebar.openFolder")),
      },
      {
        id: "action:new-profile",
        category: "action",
        categoryLabel: actionCat,
        label: t("sidebar.newSession"),
        icon: "plus",
        run: () => {
          app.editor = { profile: null };
        },
      },
      {
        id: "action:forwards",
        category: "action",
        categoryLabel: actionCat,
        label: t("tabs.forwards"),
        icon: "network",
        run: () => openForwards(),
      },
      {
        id: "action:multi-exec",
        category: "action",
        categoryLabel: actionCat,
        label: t("palette.toggleMultiExec"),
        detail: app.multiExec ? t("palette.on") : t("palette.off"),
        icon: "broadcast",
        run: () => setMultiExec(!app.multiExec),
      },
      {
        id: "action:keyword-highlight",
        category: "action",
        categoryLabel: actionCat,
        label: t("palette.toggleKeywordHighlight"),
        detail: settings.keywordHighlight ? t("palette.on") : t("palette.off"),
        icon: "eye",
        run: () => (settings.keywordHighlight = !settings.keywordHighlight),
      },
      {
        id: "action:theme",
        category: "action",
        categoryLabel: actionCat,
        label: ui.dark ? t("status.switchLight") : t("status.switchDark"),
        icon: ui.dark ? "sun" : "moon",
        run: () => toggleTheme(),
      },
      {
        id: "action:settings",
        category: "action",
        categoryLabel: actionCat,
        label: t("status.settings"),
        icon: "settings",
        shortcut: shortcut("settings"),
        run: () => {
          app.settingsOpen = true;
        },
      },
      {
        id: "action:import-ssh",
        category: "action",
        categoryLabel: actionCat,
        label: t("sidebar.importSshConfig"),
        icon: "import",
        run: () => {
          app.sshImportOpen = true;
        },
      },
      {
        id: "action:known-hosts",
        category: "action",
        categoryLabel: actionCat,
        label: t("security.khTitle"),
        icon: "shield",
        run: () => {
          app.knownHostsOpen = true;
        },
      },
      {
        id: "action:lock",
        category: "action",
        categoryLabel: actionCat,
        label: t("status.lockVault"),
        icon: "lock",
        shortcut: shortcut("lock"),
        run: () => lockVault(),
      },
      {
        id: "action:shortcuts",
        category: "action",
        categoryLabel: actionCat,
        label: t("palette.showShortcuts"),
        icon: "zap",
        shortcut: shortcut("shortcutList"),
        run: () => {},
      },
      {
        id: "action:snippets",
        category: "action",
        categoryLabel: actionCat,
        label: t("status.snippets"),
        icon: "code",
        run: () => openDrawer("snippets"),
      },
      {
        id: "action:history",
        category: "action",
        categoryLabel: actionCat,
        label: t("status.history"),
        icon: "clock",
        run: () => openDrawer("history"),
      },
      {
        id: "action:clipboard",
        category: "action",
        categoryLabel: actionCat,
        label: t("status.clipboard"),
        icon: "clipboard",
        shortcut: shortcut("clipboardHistory"),
        run: () => openDrawer("clipboard"),
      },
      {
        id: "action:transfers",
        category: "action",
        categoryLabel: actionCat,
        label: t("status.transfers"),
        icon: "upload",
        run: () => openDrawer("transfers"),
      },
      {
        id: "action:connections",
        category: "action",
        categoryLabel: actionCat,
        label: t("status.openConnections"),
        icon: "plug",
        run: () => openDrawer("connections"),
      },
      {
        id: "action:toggle-sidebar",
        category: "action",
        categoryLabel: actionCat,
        label: t("tabs.toggleSidebar"),
        icon: "panel-left",
        shortcut: keyLabel(shortcut("toggleSidebar")),
        run: () => (app.sidebarOpen = !app.sidebarOpen),
      },
      {
        id: "action:show-projects",
        category: "action",
        categoryLabel: actionCat,
        label: t("settings.shortcutShowProjects"),
        icon: "folder",
        shortcut: keyLabel(shortcut("showProjects")),
        run: showProjects,
      },
      {
        id: "action:report-bug",
        category: "action",
        categoryLabel: actionCat,
        label: t("palette.reportBug"),
        icon: "bug",
        run: () => void api.openExternalUrl(bugReportUrl(version)).catch((e) => toast(errorText(e), "error")),
      },
      {
        id: "action:copy-on-select",
        category: "action",
        categoryLabel: actionCat,
        label: t("palette.toggleCopyOnSelect"),
        detail: settings.copyOnSelect ? t("palette.on") : t("palette.off"),
        icon: "copy",
        run: () => (settings.copyOnSelect = !settings.copyOnSelect),
      },
      {
        id: "action:broadcast-all",
        category: "action",
        categoryLabel: actionCat,
        label: t("palette.broadcastAll"),
        icon: "broadcast",
        run: () => broadcastAll(),
      },
      {
        id: "action:broadcast-tab",
        category: "action",
        categoryLabel: actionCat,
        label: t("palette.broadcastTab"),
        icon: "broadcast",
        run: () => setMultiExec(true),
      },
    );
    if (app.multiExec)
      items.push({
        id: "action:broadcast-none",
        category: "action",
        categoryLabel: actionCat,
        label: t("palette.broadcastNone"),
        icon: "broadcast",
        run: () => broadcastNone(),
      });
    const agents = countAgents(app.tabs);
    if (agents.blocked + otherWaiting())
      items.push({
        id: "action:next-waiting-agent",
        category: "action",
        categoryLabel: actionCat,
        label: t("settings.shortcutNextWaitingAgent"),
        icon: "arrow-right",
        shortcut: shortcut("nextWaitingAgent"),
        run: () => focusNextAgent("blocked"),
      });
    if (agents.error)
      items.push({
        id: "action:next-agent-error",
        category: "action",
        categoryLabel: actionCat,
        label: t("status.nextError"),
        icon: "alert",
        run: () => focusNextAgent("error"),
      });
    if (canJumpBack())
      items.push({
        id: "action:agent-jump-back",
        category: "action",
        categoryLabel: actionCat,
        label: t("settings.shortcutAgentJumpBack"),
        icon: "arrow-left",
        shortcut: shortcut("agentJumpBack"),
        run: () => jumpBack(),
      });
    if (closedTabCount())
      items.push({
        id: "action:reopen-tab",
        category: "action",
        categoryLabel: actionCat,
        label: t("palette.reopenTab"),
        icon: "refresh",
        shortcut: shortcut("reopenTab"),
        run: () => reopenClosedTab(),
      });
    if (app.order.length > 1)
      items.push(
        {
          id: "action:next-tab",
          category: "action",
          categoryLabel: actionCat,
          label: t("settings.shortcutNextTab"),
          icon: "arrow-right",
          shortcut: shortcut("nextTab"),
          run: () => cycleTab(1),
        },
        {
          id: "action:prev-tab",
          category: "action",
          categoryLabel: actionCat,
          label: t("settings.shortcutPrevTab"),
          icon: "arrow-left",
          shortcut: shortcut("prevTab"),
          run: () => cycleTab(-1),
        },
        {
          id: "action:move-tab-left",
          category: "action",
          categoryLabel: actionCat,
          label: t("settings.shortcutMoveTabLeft"),
          icon: "arrow-left",
          shortcut: shortcut("moveTabLeft"),
          run: () => moveActiveTab(-1),
        },
        {
          id: "action:move-tab-right",
          category: "action",
          categoryLabel: actionCat,
          label: t("settings.shortcutMoveTabRight"),
          icon: "arrow-right",
          shortcut: shortcut("moveTabRight"),
          run: () => moveActiveTab(1),
        },
      );

    const connsWith = (...statuses: TransferStatus[]) =>
      new Set(transfers.filter((x) => statuses.includes(x.status)).map((x) => x.connId));
    const failedConns = connsWith("error");
    if (failedConns.size)
      items.push({
        id: "action:retry-transfers",
        category: "action",
        categoryLabel: actionCat,
        label: t("palette.retryFailedTransfers"),
        icon: "refresh",
        run: () => failedConns.forEach((c) => retryFailed(c)),
      });
    const finishedConns = connsWith("done", "error", "cancelled");
    if (finishedConns.size)
      items.push({
        id: "action:clear-transfers",
        category: "action",
        categoryLabel: actionCat,
        label: t("palette.clearFinishedTransfers"),
        icon: "trash",
        run: () => finishedConns.forEach((c) => clearFinished(c)),
      });

    const cur = activeTab();
    if (cur && (cur.kind === "local" || cur.kind === "ssh")) {
      items.push(
        {
          id: "action:split-pane",
          category: "action",
          categoryLabel: actionCat,
          label: t("settings.shortcutSplitPane"),
          icon: "split-h",
          shortcut: shortcut("splitPane"),
          run: () => splitPane(cur, "row"),
        },
        {
          id: "action:split-down",
          category: "action",
          categoryLabel: actionCat,
          label: t("settings.shortcutSplitDown"),
          icon: "split-v",
          shortcut: shortcut("splitDown"),
          run: () => splitPane(cur, "col"),
        },
        {
          id: "action:zoom-pane",
          category: "action",
          categoryLabel: actionCat,
          label: t("settings.shortcutZoomPane"),
          icon: "maximize",
          shortcut: shortcut("zoomPane"),
          run: () => toggleZoom(cur),
        },
        ...LAYOUTS.map(
          (l): PaletteItem => ({
            id: `action:layout-${l.cols}x${l.rows}${l.main ? "m" : ""}`,
            category: "action",
            categoryLabel: actionCat,
            label: t("palette.layout", { name: layoutLabel(l) }),
            icon: "layout-grid",
            run: () => setLayout(cur, l),
          }),
        ),
      );
    }
    const pane = cur ? focusedPane(cur) : undefined;
    if (cur && pane && paneActions.get(pane.id)?.hasCommands()) {
      items.push(
        {
          id: "action:prevCommand",
          category: "action",
          categoryLabel: actionCat,
          label: t("terminal.prevCommand"),
          icon: "chevron-up",
          shortcut: keyLabel(shortcut("prevCommand")),
          run: () => paneActions.get(pane.id)?.jumpCommand(-1),
        },
        {
          id: "action:nextCommand",
          category: "action",
          categoryLabel: actionCat,
          label: t("terminal.nextCommand"),
          icon: "chevron-down",
          shortcut: keyLabel(shortcut("nextCommand")),
          run: () => paneActions.get(pane.id)?.jumpCommand(1),
        },
        {
          id: "action:copyLastOutput",
          category: "action",
          categoryLabel: actionCat,
          label: t("terminal.copyLastOutput"),
          icon: "copy",
          run: () => paneActions.get(pane.id)?.copyLastOutput(),
        },
      );
    }
    if (cur && pane) {
      items.push(
        {
          id: "action:find",
          category: "action",
          categoryLabel: actionCat,
          label: t("terminal.search"),
          icon: "search",
          shortcut: keyLabel(FIXED_KEYS.search[0]),
          run: () => openSearch(pane),
        },
        {
          id: "action:clear",
          category: "action",
          categoryLabel: actionCat,
          label: t("palette.clearTerminal"),
          icon: "trash",
          run: () => paneActions.get(pane.id)?.clear(),
        },
        {
          id: "action:reset",
          category: "action",
          categoryLabel: actionCat,
          label: t("termMenu.reset"),
          icon: "refresh",
          run: () => paneActions.get(pane.id)?.reset(),
        },
      );
      if (pane.logging || (pane.termId && !pane.connecting && !pane.exited))
        items.push({
          id: "action:recording",
          category: "action",
          categoryLabel: actionCat,
          label: pane.logging ? t("terminal.stopRecordingShort") : t("palette.startRecording"),
          icon: pane.logging ? "stop" : "record",
          shortcut: shortcut("toggleRecording"),
          run: () => toggleRecording(cur, pane),
        });
      if (cur.panes.length > 1)
        items.push({
          id: "action:close-pane",
          category: "action",
          categoryLabel: actionCat,
          label: t("terminal.closePane"),
          icon: "x",
          shortcut: shortcut("closePane"),
          run: () => void requestClosePane(cur, pane.id),
        });
    }
    const reconnect = cur ? reconnectState(cur) : null;
    if (cur && reconnect) {
      const terminalOnly = cur.kind === "local" || cur.kind === "telnet" || cur.kind === "serial";
      items.push({
        id: "action:reconnect",
        category: "action",
        categoryLabel: actionCat,
        label: t(terminalOnly ? "tabMenu.restart" : reconnect === "force" ? "tabMenu.reconnectForce" : "tabMenu.reconnect"),
        icon: "refresh",
        run: () => void requestReconnect(cur),
      });
    }
    const fontItem = (id: ShortcutId, delta: number): PaletteItem => ({
      id: `action:${id}`,
      category: "action",
      categoryLabel: actionCat,
      label: t(SHORTCUT_LABELS[id]),
      icon: "terminal",
      shortcut: shortcut(id),
      run: () => zoomFont(delta),
    });
    items.push(fontItem("fontBigger", 1), fontItem("fontSmaller", -1), fontItem("fontReset", 0));
    if (cur && cur.kind === "ssh") {
      items.push({
        id: "action:toggle-files",
        category: "action",
        categoryLabel: actionCat,
        label: t("settings.shortcutTogglePanels"),
        icon: "folder",
        shortcut: shortcut("togglePanels"),
        run: () => toggleSidePanel(cur),
      });
    }
    if (cur && cur.kind !== "forwards" && cur.kind !== "serial") {
      items.push({
        id: "action:dup-tab",
        category: "action",
        categoryLabel: actionCat,
        label: t("tabMenu.duplicate"),
        icon: "copy",
        run: () => duplicateTab(cur),
      });
    }
    if (cur && hasTerminal(cur.kind) && (!tabWindow || app.order.length > 1))
      items.push({
        id: "action:move-tab-window",
        category: "action",
        categoryLabel: actionCat,
        label: t("tabMenu.moveToWindow"),
        icon: "maximize",
        run: () => void moveTabToWindow(cur),
      });
    if (cur && tabWindow && hasTerminal(cur.kind))
      items.push({
        id: "action:move-tab-main",
        category: "action",
        categoryLabel: actionCat,
        label: t("tabMenu.moveToMain"),
        icon: "monitor",
        run: () => void moveTabToWindow(cur, MAIN_WINDOW),
      });
    if (cur) {
      items.push({
        id: "action:rename-tab",
        category: "action",
        categoryLabel: actionCat,
        label: t("tabMenu.rename"),
        icon: "pencil",
        shortcut: shortcut("renameTab"),
        run: () => (app.renameId = cur.id),
      });
      items.push({
        id: "action:close-tab",
        category: "action",
        categoryLabel: actionCat,
        label: t("tabMenu.close"),
        icon: "x",
        shortcut: shortcut("closeTab"),
        run: () => inProjects(cur) ? hideProjectSpace() : void confirmCloseTabs([cur]).then((ok) => ok && closeTab(cur.id)),
      });
      const others = app.tabs.filter((x) => x.id !== cur.id && !x.pinned && !inProjects(x)); // pinned tabs stay open, as in closeOtherTabs
      if (others.length)
        items.push({
          id: "action:close-others",
          category: "action",
          categoryLabel: actionCat,
          label: t("tabMenu.closeOthers"),
          icon: "x",
          run: () => void requestCloseUnpinned(others),
        });
    }

    return items;
  });

  const filtered = $derived.by(() => {
    const q = query.trim();
    if (!q) return allItems;
    if (mode === "commands" && /^project:/i.test(q)) {
      const rest = q.slice("project:".length).trim();
      const projItems = allItems.filter((item) => item.category === "project");
      if (!rest) return projItems;
      return projItems
        .map((item) => ({ item, score: fuzzyScore(rest, `${item.label} ${item.detail ?? ""}`) }))
        .filter((x) => x.score >= 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.item);
    }
    const matches = allItems
      .map((item) => {
        const hay = `${item.label} ${item.detail ?? ""} ${item.categoryLabel}${item.category === "project" ? " project:" : ""}`;
        return { item, score: fuzzyScore(q, hay) };
      })
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.item);
    if (mode === "commands") {
      const parsed = parseQuickConnectUri(q);
      const full = !!parsed && fullAddress(parsed.host);
      if (parsed && (parsed.schemeGiven || parsed.username !== null || full)) {
        // A fuzzy match may be another host (…0.1 also matches …0.11): only a session for the same target replaces
        // Quick connect. SFTP, a path or a key file asks for more than the saved session opens.
        const same = new Set(
          parsed.sftp || parsed.path || parsed.keyPath
            ? []
            : app.profiles
                .filter(
                  (p) =>
                    (p.protocol ?? "ssh") === parsed.protocol &&
                    p.host.toLowerCase() === parsed.host.toLowerCase() &&
                    (p.port === parsed.port || (parsed.username === null && !parsed.portGiven)) &&
                    (parsed.username === null || resolveProfile(p).username === parsed.username),
                )
                .map((p) => `profile:${p.id}`),
        );
        const saved = [...matches, ...allItems].find((m) => same.has(m.id));
        if (saved) return [saved, ...matches.filter((m) => m !== saved)];
        const meta = getProtocolMeta(parsed.protocol);
        const protoLabel = parsed.sftp ? "SFTP" : meta.label;
        const target = parsed.username
          ? `${parsed.username}@${parsed.host}${parsed.portGiven ? `:${parsed.port}` : ""}`
          : `${parsed.host}${parsed.portGiven ? `:${parsed.port}` : ""}`;
        matches.splice(!full && matches.some((m) => m.category === "profile") ? 1 : 0, 0, {
          id: `quick:${q}`,
          category: "action",
          categoryLabel: t("palette.actions"),
          label: t("palette.quickConnect", { target }),
          detail: protoLabel,
          icon: parsed.sftp ? "sftp" : meta.icon,
          run: () => {
            quickConnect(q);
          },
        });
      }
    }
    return matches;
  });

  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    if (open) {
      prevFocus = document.activeElement;
      query = "";
      selected = 0;
      if (!dlg.open) dlg.showModal?.();
      void tick().then(() => inputEl?.focus());
    } else {
      if (dlg.open) dlg.close?.();
      // Closed from outside too (the palette shortcut): focus goes back where it was
      restoreFocus();
    }
  });

  // When the query changes, selection always resets to the best match (0)
  $effect(() => {
    void query;
    selected = 0;
    confirmSnippetId = null;
  });

  $effect(() => {
    if (selected >= filtered.length) selected = 0;
  });

  $effect(() => {
    if (!open) return;
    void filtered; // a new query keeps item 0 selected but may leave the list scrolled away from it
    const el = listEl?.querySelector<HTMLElement>(`#palette-item-${selected}`);
    el?.scrollIntoView?.({ block: "nearest" });
  });

  function restoreFocus(): void {
    const el = prevFocus;
    prevFocus = null;
    if (el instanceof HTMLElement && el.isConnected) void tick().then(() => el.focus());
  }

  function close(): void {
    confirmSnippetId = null;
    open = false;
    restoreFocus();
  }

  // The next open starts with the commands again
  $effect(() => {
    if (!open) mode = "commands";
  });

  /** Switches between the commands and the shortcut list without closing */
  function showMode(next: "commands" | "shortcuts"): void {
    mode = next;
    query = "";
    selected = 0;
    inputEl?.focus();
  }

  function execute(item: PaletteItem | undefined, shift = false): void {
    if (!item) return;
    if (item.confirmMultiExec && confirmSnippetId !== item.id) {
      confirmSnippetId = item.id;
      inputEl?.focus();
      return;
    }
    confirmSnippetId = null;
    if (item.id === "action:shortcuts") return showMode("shortcuts");
    if (item.id === "shortcut:palette") return showMode("commands");
    const prev = prevFocus;
    prevFocus = null;
    open = false;
    item.run(shift);
    void tick().then(() => {
      if (
        prev instanceof HTMLElement &&
        prev.isConnected &&
        !document.querySelector("dialog[open]") &&
        (document.activeElement === null || document.activeElement === document.body)
      ) {
        prev.focus();
      }
    });
  }

  function onInputKeyDown(e: KeyboardEvent): void {
    // Enter/Escape/arrows during an IME composition (CJK input) belong to the composition
    if (e.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (filtered.length) selected = (selected + 1) % filtered.length;
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (filtered.length) selected = (selected - 1 + filtered.length) % filtered.length;
    } else if (e.key === "Home") {
      e.preventDefault();
      selected = 0;
    } else if (e.key === "End") {
      e.preventDefault();
      selected = Math.max(0, filtered.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      execute(filtered[selected], e.shiftKey);
    }
  }
</script>

<dialog
  bind:this={dialogEl}
  aria-label={mode === "shortcuts" ? t("palette.shortcutsTitle") : t("palette.title")}
  class="modal fixed inset-x-0 top-[12vh] mx-auto mb-auto w-[calc(100%-2rem)] max-w-xl overflow-hidden rounded-xl border border-line bg-raised p-0 text-fg shadow-2xl backdrop:bg-black/50 not-open:hidden"
  oncancel={(e) => {
    e.preventDefault();
    close();
  }}
  onclose={() => {
    if (open && !dialogEl?.open) close();
  }}
  onmousedown={(e) => {
    if (e.target === e.currentTarget) close();
  }}
>
  {#if open}
    <div class="flex max-h-[70vh] flex-col">
      <div class="flex items-center gap-2 border-b border-line px-3 py-2.5">
        <Icon name="search" size={16} class="text-muted" />
        <input
          bind:this={inputEl}
          bind:value={query}
          type="text"
          role="combobox"
          aria-expanded={filtered.length > 0}
          aria-controls="command-palette-list"
          aria-autocomplete="list"
          aria-activedescendant={filtered[selected] ? `palette-item-${selected}` : undefined}
          aria-label={mode === "shortcuts" ? t("palette.shortcutsPlaceholder") : t("palette.placeholder")}
          placeholder={mode === "shortcuts" ? t("palette.shortcutsPlaceholder") : t("palette.placeholder")}
          class="min-w-0 flex-1 bg-transparent text-sm text-fg placeholder:text-muted focus:outline-none"
          spellcheck="false"
          autocomplete="off"
          onkeydown={onInputKeyDown}
        />
        <kbd class="rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[10px] text-muted">Esc</kbd>
      </div>

      {#if filtered.length === 0}
        <div class="px-4.5 py-7.5 text-center text-sm text-muted" role="status">
          {t("palette.noResults")}
        </div>
      {/if}
      <div
        bind:this={listEl}
        id="command-palette-list"
        role="listbox"
        aria-label={t("palette.results")}
        class="min-h-0 flex-1 overflow-y-auto p-1.5"
        hidden={filtered.length === 0}
      >
        {#each filtered as item, i (item.id)}
          {@const active = i === selected}
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <div
            id="palette-item-{i}"
            role="option"
            tabindex="-1"
            aria-selected={active}
            class="flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors {active
              ? 'bg-accent-soft text-fg-strong'
              : 'text-fg hover:bg-wash'}"
            onpointermove={(e) => {
              if (e.movementX || e.movementY) selected = i;
            }}
            onclick={(e) => execute(item, e.shiftKey && !item.id.startsWith("workspace:"))}
          >
            <Icon name={item.icon} size={15} class={active ? "text-link" : "text-muted"} />
            <div class="min-w-0 flex-1">
              <div class="truncate font-medium" title={item.label} aria-live={item.confirmMultiExec ? "polite" : undefined}>
                {confirmSnippetId === item.id ? t("snippets.confirmBroadcast") : item.label}
              </div>
              {#if item.detail}
                <!-- Hosts and commands read left to right; other details follow their own text -->
                {@const code = item.category === "profile" || item.category === "snippet" || item.category === "project"}
                <div class="truncate text-xs text-muted {code ? 'font-mono' : ''}" dir={code ? "ltr" : "auto"} title={item.detail}>{item.detail}</div>
              {/if}
            </div>
            <!-- In the shortcut list every item has the same category: not repeated on each row -->
            {#if mode !== "shortcuts"}
              <span class="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[11px] text-muted">
                {item.categoryLabel}
              </span>
            {/if}
            {#if item.shortcut}
              <kbd class="shrink-0 rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[11px] text-muted">
                {item.category === "profile" || mode === "shortcuts" || item.id === "action:find" || item.id === "action:toggle-sidebar"
                  ? item.shortcut
                  : keyLabel(item.shortcut)}
              </kbd>
            {/if}
          </div>
        {/each}
      </div>
    </div>
  {/if}
</dialog>
