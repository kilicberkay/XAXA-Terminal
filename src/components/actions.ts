/**
 * The app's commands, once: the command palette and the key menu run them, the shortcut list and tooltips name their
 * keys (LEADER_KEYS). What cannot run now is left out.
 */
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
  showSessions,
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
  reconnectState,
  requestReconnect,
  reopenClosedTab,
  requestClosePane,
  resetPaneSizes,
  resizePanes,
  runSnippet,
  saveWorkspace,
  setLayout,
  setMultiExec,
  splitPane,
  tabProfile,
  toggleRecording,
  toggleSidePanel,
  toggleTabPin,
  toggleZoom,
  workspaces,
  type Tab,
} from "../lib/app.svelte";
import { ask } from "@tauri-apps/plugin-dialog";
import { version } from "../../package.json";
import { countAgents } from "../lib/agentStatus";
import { api } from "../lib/api";
import { closeDrawer, drawer, openDrawer } from "../lib/drawer.svelte";
import { fmtNumber, isRtl, t } from "../lib/i18n.svelte";
import { actionLabel, LEADER_KEYS, type ActionId } from "../lib/leaderKeys";
import { getRecipe } from "../lib/projectRecipes.svelte";
import { openSavedProject, pickAndOpenProjectFolder, pinnedIndex, pinnedProjects, recentProjects } from "../lib/projectPins.svelte";
import { folderHead, forceRefreshRepo, groupProjects, paneProject, projectKey, projectTab, shellDistro, tabDisplayTitle, type Project } from "../lib/projects.svelte";
import { getProtocolMeta, tabKindIcon } from "../lib/protocols";
import { FIXED_KEYS, settings, SHORTCUT_LABELS, toggleTheme, ui, zoomFont, type ShortcutId } from "../lib/settings.svelte";
import { rankSnippetsForProfile } from "../lib/snippets";
import { moveTabToWindow } from "../lib/tabWindows.svelte";
import { actionToast, dismiss, errorText, toast, toasts, UNDO_MS } from "../lib/toast.svelte";
import { cancelTransfers, canPauseTransfer, clearFinished, pauseAll, resumeAll, retryFailed, transfers, type TransferStatus } from "../lib/transfers.svelte";
import { bugReportUrl } from "../lib/updates.svelte";
import { MAIN_WINDOW, tabWindow } from "../lib/windowRole";
import { openGitBranch, openGitChanges, openGitWorktree, syncRepo } from "./GitDialogs.svelte";
import type { IconName } from "./Icon.svelte";
import { layoutLabel } from "./LayoutPicker.svelte";
import { requestRestoreRecipe } from "./ProjectRecipeDialogs.svelte";

export interface ActionItem {
  id: string;
  category: "tab" | "project" | "profile" | "snippet" | "action" | "shortcut";
  categoryLabel: string;
  label: string;
  detail?: string;
  icon: IconName;
  /** Links the item to its shortcut and its keys in the key menu */
  action?: ActionId;
  /** The key menu says once which project its git actions are about */
  project?: string;
  /** A key that is not an app shortcut */
  shortcut?: string;
  confirmMultiExec?: boolean;
  run: (shift: boolean) => void;
}

/** Actions that only a mounted view can run (file manager, remote desktop…); each view adds one function, [] while hidden */
export const viewItems = new Set<() => ActionItem[]>();
/** For onMount: the view's commands are listed until it goes */
export function addViewItems(items: () => ActionItem[]): () => void {
  viewItems.add(items);
  return () => void viewItems.delete(items);
}
/** A command of a view; without an action id it is in the palette only */
export const viewItem = (categoryLabel: string, icon: IconName, label: string, run: () => void, action?: ActionId): ActionItem => ({
  id: `action:${action ?? label}`,
  category: "action",
  categoryLabel,
  label,
  icon,
  action,
  run,
});

/** The project a git command is about: the one focused in the Projects view, else the focused pane's */
function currentProjectKey(from: Element | null): string | undefined {
  const row = from?.closest<HTMLElement>("[data-project-header], [data-inactive-project], [data-group]")?.dataset;
  const tab = activeTab();
  return row?.projectHeader ?? row?.inactiveProject ?? row?.group ?? (tab && paneProject(tab, focusedPane(tab))?.key);
}

/** Moves the focused pane's divider one step in the arrow's direction (the one after it, or before it at the end) */
export function resizeFocusedPane(tab: Tab, key: "←" | "→" | "↑" | "↓"): void {
  const i = tab.panes.findIndex((p) => p.id === tab.focusedPane);
  if (i < 0 || tab.zoomed) return;
  const { cols, rows, main } = tab.layout;
  const across = key === "←" || key === "→";
  const cell = across ? (main ? Math.min(i, 1) : i % cols) : main ? Math.max(0, i - 1) : Math.floor(i / cols);
  const forward = key === "↓" || key === (isRtl() ? "←" : "→");
  resizePanes(tab, across ? "cols" : "rows", Math.min(cell, (across ? cols : rows) - 2), forward ? 0.05 : -0.05);
}

/** Runs an action by its id, if it is available now */
export function runAction(id: ActionId): void {
  const item = commandItems(document.activeElement).find((i) => i.action === id);
  if (item) item.run(false);
  else toast(LEADER_KEYS[id]?.startsWith("G ") ? t("err.git.noRepo") : t("palette.notHere", { name: actionLabel(id) }));
}

/** from: the element that had the focus (it may sit on a project) */
export function commandItems(from: Element | null = null): ActionItem[] {
  const items: ActionItem[] = [];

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
  const currentKey = currentProjectKey(from);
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
  // Recent ones without their branch, but for the focused one: reading HEAD of every recent folder is not worth it here
  for (const r of recentProjects()) {
    const distro = r.distro ?? shellDistro(r.shell ?? null);
    const k = projectKey(r.path, distro);
    if (seenProjectKeys.has(k)) continue;
    seenProjectKeys.add(k);
    const head = k === currentKey && !distro ? folderHead(r.path, distro) : null;
    projectEntries.push({
      key: k,
      name: r.name,
      path: r.path,
      distro,
      shell: r.shell ?? (distro ? `wsl:${distro}` : null),
      branch: head?.branch ?? head?.sha ?? undefined,
    });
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
    const current = p.key === currentKey;
    if (p.branch) {
      const repo = { root: p.path, distro: p.distro, shell: p.shell, name: p.name, branch: p.branch };
      items.push(
        {
          id: `project:git-changes:${p.key}`,
          action: current ? "gitChanges" : undefined,
          project: p.name,
          category: "project",
          categoryLabel: projectCat,
          label: t("palette.projectGitChanges", { name: p.name }),
          detail: p.branch,
          icon: "code",
          run: () => openGitChanges(repo),
        },
        {
          id: `project:git-worktree:${p.key}`,
          action: current ? "newWorktree" : undefined,
          project: p.name,
          category: "project",
          categoryLabel: projectCat,
          label: t("palette.projectNewWorktree", { name: p.name }),
          detail: p.branch,
          icon: "git-branch",
          run: () => openGitWorktree(repo),
        },
      );
      // Only for the current project: the same for every project would bury the rest of the list
      if (current) {
        const item = (action: ActionId, icon: IconName, run: () => void): ActionItem => ({
          id: `project:${action}:${p.key}`,
          category: "project",
          categoryLabel: projectCat,
          action,
          project: p.name,
          label: `${p.name}: ${actionLabel(action)}`,
          detail: p.branch,
          icon,
          run,
        });
        items.push(
          item("commit", "check", () => openGitChanges(repo, "commit")),
          item("stageAll", "plus", () => openGitChanges(repo, "stageAll")),
          item("switchBranch", "git-branch", () => openGitChanges(repo, "switchBranch")),
          item("gitRefresh", "refresh", () => openGitChanges(repo)),
          item("newBranch", "git-branch", () => openGitBranch(repo)),
          item("gitFetch", "refresh", () => void syncRepo(repo, "fetch")),
          item("gitPull", "arrow-down", () => void syncRepo(repo, "pull")),
          item("gitPush", "arrow-up", () => void syncRepo(repo, "push")),
        );
      }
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
      action: "newTab",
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
      action: "newSession",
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
      action: "forwards",
      category: "action",
      categoryLabel: actionCat,
      label: t("tabs.forwards"),
      icon: "network",
      run: () => openForwards(),
    },
    {
      id: "action:multi-exec",
      action: "toggleBroadcast",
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
      action: "settings",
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
      action: "lock",
      run: () => lockVault(),
    },
    {
      id: "action:shortcuts",
      category: "action",
      categoryLabel: actionCat,
      label: t("palette.showShortcuts"),
      icon: "zap",
      action: "shortcutList",
      run: () => {},
    },
    {
      id: "action:snippets",
      action: "snippets",
      category: "action",
      categoryLabel: actionCat,
      label: t("status.snippets"),
      icon: "code",
      run: () => openDrawer("snippets"),
    },
    {
      id: "action:history",
      action: "history",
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
      action: "clipboardHistory",
      run: () => openDrawer("clipboard"),
    },
    {
      id: "action:transfers",
      action: "transfers",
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
  // A tab window has no sidebar
  if (!tabWindow)
    items.push(
      {
        id: "action:toggle-sidebar",
        category: "action",
        categoryLabel: actionCat,
        label: t("tabs.toggleSidebar"),
        icon: "panel-left",
        action: "toggleSidebar",
        run: () => (app.sidebarOpen = !app.sidebarOpen),
      },
      {
        id: "action:show-projects",
        category: "action",
        categoryLabel: actionCat,
        label: t("settings.shortcutShowProjects"),
        icon: "folder",
        action: "showProjects",
        run: showProjects,
      },
      viewItem(t("sidebar.sessions"), "search", actionLabel("sessionSearch"), () => showSessions("sessions-search"), "sessionSearch"),
      viewItem(t("sidebar.sessions"), "zap", actionLabel("quickConnect"), () => showSessions("quick-connect"), "quickConnect"),
    );
  if (drawer.open)
    items.push({
      id: "action:close-drawer",
      action: "closeDrawer",
      category: "action",
      categoryLabel: actionCat,
      label: t("drawer.close"),
      icon: "x",
      run: () => closeDrawer(),
    });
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
      action: "nextWaitingAgent",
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
      action: "agentJumpBack",
      run: () => jumpBack(),
    });
  if (closedTabCount())
    items.push({
      id: "action:reopen-tab",
      category: "action",
      categoryLabel: actionCat,
      label: t("palette.reopenTab"),
      icon: "refresh",
      action: "reopenTab",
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
        action: "nextTab",
        run: () => cycleTab(1),
      },
      {
        id: "action:prev-tab",
        category: "action",
        categoryLabel: actionCat,
        label: t("settings.shortcutPrevTab"),
        icon: "arrow-left",
        action: "prevTab",
        run: () => cycleTab(-1),
      },
      {
        id: "action:move-tab-left",
        category: "action",
        categoryLabel: actionCat,
        label: t("settings.shortcutMoveTabLeft"),
        icon: "arrow-left",
        action: "moveTabLeft",
        run: () => moveActiveTab(-1),
      },
      {
        id: "action:move-tab-right",
        category: "action",
        categoryLabel: actionCat,
        label: t("settings.shortcutMoveTabRight"),
        icon: "arrow-right",
        action: "moveTabRight",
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
      action: "clearTransfers",
      category: "action",
      categoryLabel: actionCat,
      label: t("palette.clearFinishedTransfers"),
      icon: "trash",
      run: () => finishedConns.forEach((c) => clearFinished(c)),
    });

  const active = transfers.filter((x) => (x.status === "queued" || x.status === "running") && canPauseTransfer(x));
  if (active.length || transfers.some((x) => x.status === "paused"))
    items.push({
      id: "action:pause-transfers",
      action: "pauseTransfers",
      category: "action",
      categoryLabel: actionCat,
      label: t(active.length ? "transferQueue.pauseAll" : "transferQueue.resumeAll"),
      detail: t("status.transfers"),
      icon: active.length ? "pause" : "play",
      run: () => connsWith("queued", "running", "paused").forEach((c) => (active.length ? pauseAll(c) : resumeAll(c))),
    });

  const cancellable = () => transfers.filter((x) => ["running", "queued", "paused"].includes(x.status) || (x.status === "error" && x.retryAt !== null));
  if (cancellable().length)
    items.push({
      id: "action:cancel-transfers",
      action: "cancelTransfers",
      category: "action",
      categoryLabel: actionCat,
      label: t("fmTransfers.cancelAll"),
      detail: t("status.transfers"),
      icon: "x",
      run: () =>
        void ask(t("fmTransfers.cancelAllConfirm", { count: fmtNumber(cancellable().length) }), { title: t("fmTransfers.cancelAll"), kind: "warning" }).then(
          (ok) => ok && cancelTransfers(cancellable()),
          (e: unknown) => toast(errorText(e), "error"),
        ),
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
        action: "splitPane",
        run: () => splitPane(cur, "row"),
      },
      {
        id: "action:split-down",
        category: "action",
        categoryLabel: actionCat,
        label: t("settings.shortcutSplitDown"),
        icon: "split-v",
        action: "splitDown",
        run: () => splitPane(cur, "col"),
      },
      {
        id: "action:zoom-pane",
        category: "action",
        categoryLabel: actionCat,
        label: t("settings.shortcutZoomPane"),
        icon: "maximize",
        action: "zoomPane",
        run: () => toggleZoom(cur),
      },
      ...(cur.sizes
        ? [
            {
              id: "action:equal-panes",
              action: "equalPanes",
              category: "action",
              categoryLabel: actionCat,
              label: t("terminal.equalPanes"),
              icon: "layout-grid",
              run: () => resetPaneSizes(cur),
            } satisfies ActionItem,
          ]
        : []),
      ...LAYOUTS.map(
        (l): ActionItem => ({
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
        action: "prevCommand",
        run: () => paneActions.get(pane.id)?.jumpCommand(-1),
      },
      {
        id: "action:nextCommand",
        category: "action",
        categoryLabel: actionCat,
        label: t("terminal.nextCommand"),
        icon: "chevron-down",
        action: "nextCommand",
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
        action: "find",
        shortcut: FIXED_KEYS.search[0],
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
        action: "toggleRecording",
        run: () => toggleRecording(cur, pane),
      });
    if (cur.panes.length > 1)
      items.push({
        id: "action:close-pane",
        category: "action",
        categoryLabel: actionCat,
        label: t("terminal.closePane"),
        icon: "x",
        action: "closePane",
        run: () => void requestClosePane(cur, pane.id),
      });
  }
  const reconnect = cur ? reconnectState(cur) : null;
  if (cur && reconnect) {
    const terminalOnly = cur.kind === "local" || cur.kind === "telnet" || cur.kind === "serial";
    items.push({
      id: "action:reconnect",
      action: "reconnect",
      category: "action",
      categoryLabel: actionCat,
      label: t(terminalOnly ? "tabMenu.restart" : reconnect === "force" ? "tabMenu.reconnectForce" : "tabMenu.reconnect"),
      icon: "refresh",
      run: () => void requestReconnect(cur),
    });
  }
  const fontItem = (id: ShortcutId, delta: number): ActionItem => ({
    id: `action:${id}`,
    category: "action",
    categoryLabel: actionCat,
    label: t(SHORTCUT_LABELS[id]),
    icon: "terminal",
    action: id,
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
      action: "togglePanels",
      run: () => toggleSidePanel(cur),
    });
  }
  if (cur && cur.kind !== "forwards" && cur.kind !== "serial") {
    items.push({
      id: "action:dup-tab",
      action: "duplicateTab",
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
      action: "renameTab",
      run: () => (app.renameId = cur.id),
    });
    items.push({
      id: "action:close-tab",
      category: "action",
      categoryLabel: actionCat,
      label: t("tabMenu.close"),
      icon: "x",
      action: "closeTab",
      run: () => inProjects(cur) ? hideProjectSpace() : void confirmCloseTabs([cur]).then((ok) => ok && closeTab(cur.id)),
    });
    if (!inProjects(cur))
      items.push({
        id: "action:pin-tab",
        action: "pinTab",
        category: "action",
        categoryLabel: actionCat,
        label: t(cur.pinned ? "tabMenu.unpin" : "tabMenu.pin"),
        icon: "pin",
        run: () => toggleTabPin(cur.id),
      });
    const profile = tabProfile(cur);
    if (profile)
      items.push({
        id: "action:edit-session",
        action: "editSession",
        category: "action",
        categoryLabel: actionCat,
        label: t("app.editProfile"),
        detail: profile.name,
        icon: "pencil",
        run: () => (app.editor = { profile }),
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

  // Undo and the like go with their toast, which a key must reach in time
  const last = actionToast();
  if (last?.action) {
    const { id, action, message } = last;
    items.push({
      ...viewItem(actionCat, "undo", action.label, () => {
        // It may be gone by now, and its action with it
        if (!toasts.some((x) => x.id === id)) return;
        action.run();
        dismiss(id);
      }, "toastAction"),
      detail: message,
    });
  }

  for (const view of viewItems) items.push(...view());
  return items;
}
