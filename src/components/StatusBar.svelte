<script lang="ts">
  import { version } from "../../package.json";
  import {
    activeTab,
    app,
    broadcastAll,
    broadcastNone,
    broadcastScope,
    focusedPane,
    focusNextAgent,
    focusOtherWaitingWindow,
    jumpToPane,
    liveSessions,
    lockVault,
    otherAgentCounts,
    otherWaiting,
    paneLabel,
    paneTarget,
    setMultiExec,
    showProjects,
    type Pane,
    type Tab,
  } from "../lib/app.svelte";
  import { keyHint, settings, shortcut, termFontSize, toggleTheme, ui, zoom, zoomFont } from "../lib/settings.svelte";
  import { fmtNumber, isRtl, locale, t } from "../lib/i18n.svelte";
  import { speedLimit, transferSummary } from "../lib/transfers.svelte";
  import { api } from "../lib/api";
  import { drawer, toggleDrawer, type DrawerId } from "../lib/drawer.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import { bugReportUrl, releaseUrl, REPO_URL } from "../lib/updates.svelte";
  import { formatSize } from "./fm/util";
  import Icon from "./Icon.svelte";
  import UpdateNotice from "./UpdateNotice.svelte";
  import { tabWindow } from "../lib/windowRole";
  import { agentName, countAgents } from "../lib/agentStatus";
  import { agentNotices } from "../lib/notify";
  import { paneContextName } from "../lib/projects.svelte";
  import ContextMenu, { type MenuItem } from "./ContextMenu.svelte";
  import StatusDot from "./StatusDot.svelte";

  const live = $derived(liveSessions().length);
  let visible = $state(document.visibilityState === "visible");
  interface LocalRow {
    termId: string;
    cpu: number | null;
    rss: number;
    processes: number;
  }
  interface LocalPane {
    tab: Tab;
    pane: Pane;
    termId: string;
  }
  const localPanes = $derived.by(() => {
    const out: LocalPane[] = [];
    for (const tab of app.tabs) {
      for (const pane of tab.panes) {
        const kind = pane.source?.kind ?? tab.kind;
        if (kind === "local" && pane.termId && !pane.exited) out.push({ tab, pane, termId: pane.termId });
      }
    }
    return out;
  });
  let localUsage = $state<{ cpu: number | null; rss: number; processes: number; rows: LocalRow[] } | null>(null);
  let localPrevious = new Map<string, number>();
  let localPreviousTotal: number | null = null;
  $effect(() => {
    const ids = localPanes.map((entry) => entry.termId);
    if (!ids.length || !visible || app.vault !== "unlocked") {
      localUsage = null;
      localPrevious.clear();
      localPreviousTotal = null;
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function sample() {
      try {
        const current = await api.localStats(ids);
        if (stopped) return;
        if (!current) {
          localUsage = null;
        } else {
          const totalDelta = localPreviousTotal === null ? 0 : current.totalTicks - localPreviousTotal;
          let currentTicks = 0;
          let previousTicks = 0;
          let compared = false;
          const rows: LocalRow[] = current.terminals.map((term) => {
            const before = localPrevious.get(term.termId);
            const cpu = before !== undefined && totalDelta > 0 && term.cpuTicks >= before ? (term.cpuTicks - before) / totalDelta : null;
            if (before !== undefined) {
              currentTicks += term.cpuTicks;
              previousTicks += before;
              compared = true;
            }
            return { termId: term.termId, cpu, rss: term.rss, processes: term.processes };
          });
          const cpu = compared && totalDelta > 0 && currentTicks >= previousTicks ? (currentTicks - previousTicks) / totalDelta : null;
          localUsage = {
            cpu,
            rss: current.terminals.reduce((sum, term) => sum + term.rss, 0),
            processes: current.terminals.reduce((sum, term) => sum + term.processes, 0),
            rows,
          };
          localPrevious = new Map(current.terminals.map((term) => [term.termId, term.cpuTicks]));
          localPreviousTotal = current.totalTicks;
        }
      } catch (e) {
        if (stopped) return;
        localUsage = null;
        localPrevious.clear();
        localPreviousTotal = null;
        console.warn("Could not get local shell statistics", e);
      }
      // 5 s also keeps the short-lived wsl.exe probe used for WSL terminals from becoming a steady CPU cost.
      if (!stopped) timer = setTimeout(sample, 5000);
    }
    void sample();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  });
  const pctText = (cpu: number | null) => (cpu === null ? "—" : fmtNumber(cpu, { style: "percent", maximumFractionDigits: 1 }));
  const openUrl = (url: string) => api.openExternalUrl(url).catch((e) => toast(errorText(e), "error"));
  /** Props shared by the footer buttons that open a drawer view */
  const toggle = (id: DrawerId) => ({
    "aria-expanded": drawer.open === id,
    "aria-controls": "app-drawer",
    "data-drawer-toggle": id,
    onclick: (e: MouseEvent) => toggleDrawer(id, e.currentTarget as Element),
  });
  const agents = $derived(countAgents(app.tabs));
  const otherAgents = $derived(otherAgentCounts());
  // Include cross-window agent counts across all open tab windows
  const waiting = $derived(agents.blocked + otherWaiting());
  const workingCount = $derived(agents.working + otherAgents.working);
  const errorCount = $derived(agents.error + otherAgents.error);
  const doneCount = $derived(agents.done + otherAgents.done);
  const hasAnyAgent = $derived(waiting + workingCount + errorCount + doneCount + agents.idle > 0);
  const scope = $derived(app.multiExec ? broadcastScope() : null);
  /** The active tab's focused session: where it runs and whether it is recorded */
  const session = $derived.by(() => {
    const tab = activeTab();
    if (!tab || tab.kind === "forwards") return null;
    const pane = focusedPane(tab);
    // Terminal tabs show the target in their own toolbar (TerminalTab): not repeated here
    const toolbar = tab.kind === "local" || tab.kind === "ssh" || tab.kind === "serial" || tab.kind === "telnet";
    return { target: toolbar ? null : paneTarget(tab, pane), recording: !!pane?.logging };
  });
  /** The open popup menu and the button that opened it (focus returns there) */
  let menu = $state<{ kind: "agents" | "notices" | "local"; x: number; y: number; items: MenuItem[]; opener: HTMLElement } | null>(null);
  function openMenu(kind: "agents" | "notices" | "local", el: HTMLElement, items: MenuItem[]): void {
    const r = el.getBoundingClientRect();
    menu = { kind, x: isRtl() ? r.right : r.left, y: r.top, items, opener: el };
  }
  /** All local terminals in this window, largest CPU/RAM first; a row jumps to its pane */
  function localResourceItems(): MenuItem[] {
    const usage = localUsage;
    if (!usage) return [];
    const byTerm = new Map(usage.rows.map((row) => [row.termId, row]));
    const rows = localPanes.flatMap((entry) => {
      const row = byTerm.get(entry.termId);
      return row ? [{ ...entry, row }] : [];
    });
    rows.sort((a, b) => (b.row.cpu ?? -1) - (a.row.cpu ?? -1) || b.row.rss - a.row.rss);
    const items: MenuItem[] = [
      {
        label: `${t("status.localTerminals", { count: fmtNumber(rows.length) })} · ${t("status.localProcesses", { count: fmtNumber(usage.processes) })}`,
        icon: "terminal",
        hint: `CPU ${pctText(usage.cpu)} · ${formatSize(usage.rss, locale())}`,
        heading: true,
      },
    ];
    for (const { tab, pane, row } of rows) {
      items.push({
        label: paneLabel(tab, pane),
        icon: "terminal",
        hint: `CPU ${pctText(row.cpu)} · ${formatSize(row.rss, locale())} · ${t("status.localProcesses", { count: fmtNumber(row.processes) })}`,
        run: () => jumpToPane(tab, pane),
      });
    }
    return items;
  }
  const SWATCH = { blocked: "bg-primary-strong", error: "bg-danger-border", working: "bg-info-border", done: "bg-success-border", idle: "bg-muted" };
  /** Every agent here, most urgent state first (as the counters), each state after a separator; then the Projects view */
  function agentItems(): MenuItem[] {
    const rows = app.order.flatMap((id) => {
      const tab = app.tabs.find((x) => x.id === id);
      return tab ? tab.panes.map((pane) => ({ tab, pane })) : [];
    });
    const now = Date.now();
    const items: MenuItem[] = [];
    for (const state of ["blocked", "error", "working", "done", "idle"] as const)
      for (const [i, { tab, pane }] of rows.filter((r) => r.pane.agent?.state === state).entries())
        items.push({
          label: `${agentName(pane.agent!.app) ?? paneLabel(tab, pane)} · ${paneContextName(tab, pane)}`,
          icon: "activity",
          swatch: SWATCH[state],
          hint: `${t(state === "blocked" && pane.agent!.kind ? `status.agentKind.${pane.agent!.kind}` : `status.agent.${state}`)} · ${eta(Math.max(0, now - pane.agent!.since) / 1000)}`,
          sep: i === 0 && items.length > 0,
          run: () => jumpToPane(tab, pane),
        });
    // Agents in other windows are counted in the bar but not listed: one line brings their window to the front
    const elsewhere = otherAgents.blocked + otherAgents.error + otherAgents.working + otherAgents.done;
    if (elsewhere) {
      const state = (["blocked", "error", "working", "done"] as const).find((s) => otherAgents[s] > 0)!;
      items.push({
        label: t("sidebar.waitingElsewhere", { count: elsewhere }),
        icon: "activity",
        swatch: SWATCH[state],
        sep: items.length > 0,
        run: () => focusOtherWaitingWindow(state),
      });
    }
    items.push({ label: t("settings.shortcutShowProjects"), icon: "folder", sep: true, run: showProjects });
    return items;
  }
  /** Recent agent notifications, newest first; dynamically locates moved panes by paneId across all tabs */
  function noticeItems(): MenuItem[] {
    const now = Date.now();
    return [
      ...[...agentNotices.values()].reverse().map((n): MenuItem => {
        let targetTab = app.tabs.find((x) => x.id === n.tabId);
        let targetPane = targetTab?.panes.find((p) => p.id === n.paneId);
        if (!targetPane) {
          for (const t of app.tabs) {
            const p = t.panes.find((x) => x.id === n.paneId);
            if (p) {
              targetTab = t;
              targetPane = p;
              break;
            }
          }
        }
        return {
          label: `${n.app} · ${n.tab}`,
          icon: "activity",
          swatch: SWATCH[n.state as keyof typeof SWATCH],
          hint: `${t(`status.agent.${n.state}`)} · ${eta(Math.max(0, now - n.at) / 1000)}`,
          disabled: !targetPane,
          run: () => {
            if (targetTab && targetPane) jumpToPane(targetTab, targetPane);
          },
        };
      }),
      { label: t("status.noticesClear"), icon: "trash", sep: true, run: () => agentNotices.clear() },
    ];
  }
  const zoomPct = $derived(fmtNumber(termFontSize() / settings.fontSize, { style: "percent", maximumFractionDigits: 0 }));

  const xfer = $derived(transferSummary());
  const moving = $derived(xfer.active + xfer.queued);
  const failed = $derived(xfer.failed + xfer.partial);
  const pct = $derived(fmtNumber(xfer.pct / 100, { style: "percent", maximumFractionDigits: 0 }));
  const unit = (n: number, u: "second" | "minute" | "hour") => fmtNumber(n, { style: "unit", unit: u, unitDisplay: "narrow" });
  // shortcut: ETA rounded to its largest unit; the transfer list shows the exact one
  const eta = (s: number) =>
    s < 60 ? unit(Math.ceil(s), "second") : s < 3600 ? unit(Math.round(s / 60), "minute") : unit(Math.round(s / 3600), "hour");
  const xferText = $derived(
    [
      t("status.transfers"),
      ...(moving
        ? [
            t("status.transfersActive", { count: fmtNumber(moving) }),
            t("status.transfersDone", { pct }),
            ...(xfer.rate > 0 ? [`${formatSize(xfer.rate, locale())}/s`] : []),
            ...(xfer.eta !== null ? [t("status.transfersLeft", { time: eta(xfer.eta) })] : []),
          ]
        : []),
      ...(xfer.paused ? [t("status.transfersPaused", { count: fmtNumber(xfer.paused) })] : []),
      ...(failed ? [t("status.transfersFailed", { count: fmtNumber(failed) })] : []),
    ].join(" · "),
  );
</script>

<svelte:document onvisibilitychange={() => (visible = document.visibilityState === "visible")} />

<!-- Narrow windows (tab windows go down to 480 px): text truncates and secondary buttons hide, nothing spills out -->
<footer class="@container flex h-7 min-w-0 shrink-0 items-center gap-3 overflow-hidden border-t border-line bg-surface px-2 text-xs whitespace-nowrap text-subtle [&_:focus-visible]:-outline-offset-2">
  <button
    type="button"
    class="flex shrink-0 items-center gap-1.5 rounded px-1 hover:bg-wash hover:text-fg {drawer.open === 'connections' ? 'bg-wash text-fg' : ''}"
    title={t("status.openConnections")}
    {...toggle("connections")}
  >
    <Icon name="plug" size={13} class={live ? "text-success" : ""} />
    {t("status.connections", { count: live })}
  </button>

  <!-- Agent counters: waiting, error and done jump to the next one; working (the only moving dot) lists every agent -->
  {#snippet counter(state: "blocked" | "working" | "error" | "done", text: string)}
    <StatusDot {state} animate={state === "working"} title="" />
    <span aria-hidden="true">{text}</span>
  {/snippet}
  {#snippet jump(state: "blocked" | "error" | "done", text: string, hint: string)}
    <button
      type="button"
      class="flex h-6 min-w-6 shrink-0 items-center gap-1.5 rounded px-1 tabular-nums hover:bg-wash hover:text-fg"
      aria-label={`${text} · ${hint}`}
      title={hint}
      onclick={() => focusNextAgent(state)}
    >
      {@render counter(state, text)}
    </button>
  {/snippet}
  {#if waiting || workingCount || errorCount || doneCount || hasAnyAgent || agentNotices.size}
    <div class="flex shrink-0 items-center gap-1">
      {#if waiting}
        {@render jump("blocked", t("status.agentsWaiting", { count: waiting }), t("status.nextWaiting"))}
      {/if}
      {#if workingCount}
        {@const text = t("status.agentsWorking", { count: workingCount })}
        <button
          type="button"
          class="flex h-6 min-w-6 shrink-0 items-center gap-1.5 rounded px-1 tabular-nums hover:bg-wash hover:text-fg"
          aria-label={`${text} · ${t("status.agentList")}`}
          aria-haspopup="menu"
          aria-expanded={menu?.kind === "agents"}
          title={t("status.agentList")}
          onclick={(e) => openMenu("agents", e.currentTarget, agentItems())}
        >
          {@render counter("working", text)}
        </button>
      {/if}
      {#if errorCount}
        {@render jump("error", t("status.agentsError", { count: errorCount }), t("status.nextError"))}
      {/if}
      {#if doneCount}
        {@render jump("done", t("status.agentsDone", { count: doneCount }), t("status.nextDone"))}
      {/if}
      {#if hasAnyAgent && !workingCount}
        <button
          type="button"
          class="btn-icon size-6 shrink-0"
          aria-label={t("status.agentList")}
          aria-haspopup="menu"
          aria-expanded={menu?.kind === "agents"}
          title={t("status.agentList")}
          data-agent-list-trigger
          onclick={(e) => openMenu("agents", e.currentTarget, agentItems())}
        >
          <Icon name="chevron-up" size={14} />
        </button>
      {/if}
      {#if agentNotices.size}
        {@const text = `${t("status.notices")} (${fmtNumber(agentNotices.size)})`}
        <button
          type="button"
          class="btn-icon size-6 shrink-0"
          aria-label={text}
          aria-haspopup="menu"
          aria-expanded={menu?.kind === "notices"}
          title={text}
          onclick={(e) => openMenu("notices", e.currentTarget, noticeItems())}
        >
          <Icon name="bell" size={14} />
        </button>
      {/if}
    </div>
  {/if}

  {#if moving || xfer.paused || failed}
    <button
      type="button"
      class="flex shrink-0 items-center gap-1.5 rounded px-1 tabular-nums hover:bg-wash hover:text-fg {drawer.open === 'transfers' ? 'bg-wash text-fg' : ''}"
      title={xferText}
      {...toggle("transfers")}
    >
      <span class="sr-only">{xferText}</span>
      {#if moving}<span aria-hidden="true">⇅ {fmtNumber(moving)} · {pct}</span>{/if}
      {#if xfer.paused}
        <span class="flex items-center gap-1" aria-hidden="true"><Icon name="pause" size={13} />{fmtNumber(xfer.paused)}</span>
      {/if}
      {#if failed}
        <!-- As the transfer panel's badge: red with a failed job, amber when only folders failed partly -->
        <span class="flex items-center gap-1 {xfer.failed ? 'text-danger' : 'text-warning'}" aria-hidden="true"
          ><Icon name="alert" size={13} />{fmtNumber(failed)}</span
        >
      {/if}
    </button>
  {/if}

  <!-- Quick toggle of the saved speed limits (Settings > Transfers): pausing them keeps the values -->
  {#if settings.limitDownKBps || settings.limitUpKBps}
    <button
      type="button"
      class="btn-icon size-6 shrink-0 {speedLimit.paused ? '' : 'bg-wash text-fg'}"
      aria-label={t("status.speedLimit")}
      aria-pressed={!speedLimit.paused}
      title={t(speedLimit.paused ? "status.speedLimitPaused" : "status.speedLimitOn")}
      onclick={() => (speedLimit.paused = !speedLimit.paused)}
    >
      <Icon name="zap" size={14} />
    </button>
  {/if}

  {#if session && (session.target || session.recording)}
    <span class="flex min-w-0 items-center gap-1.5" data-session-info>
      {#if session.target}<span class="truncate font-mono" dir="auto" title={session.target}>{session.target}</span>{/if}
      {#if session.recording}
        <span class="flex shrink-0 items-center gap-1 text-danger">
          <span class="size-1.5 rounded-full bg-danger-border" aria-hidden="true"></span>{t("terminal.recording")}
        </span>
      {/if}
    </span>
  {/if}

  {#if localUsage && localUsage.rows.length}
    <button
      type="button"
      class="hidden h-6 min-w-0 shrink-0 items-center gap-1.5 rounded px-1 tabular-nums hover:bg-wash hover:text-fg @2xl:flex {menu?.kind === 'local' ? 'bg-wash text-fg' : ''}"
      title={t("stats.localShells")}
      dir="ltr"
      aria-haspopup="menu"
      aria-expanded={menu?.kind === "local"}
      data-local-usage
      onclick={(e) => openMenu("local", e.currentTarget, localResourceItems())}
    >
      <span class="sr-only">{t("stats.localShells")}</span>
      <Icon name="terminal" size={13} class="shrink-0 text-muted" />
      <span class="text-muted" aria-hidden="true">{fmtNumber(localUsage.rows.length)} ·</span>
      <span aria-hidden="true">
        CPU {pctText(localUsage.cpu)} · RAM {formatSize(localUsage.rss, locale())}
      </span>
    </button>
  {/if}

  {#if scope}
    {@const scopeText = `${t("status.multiExecOn", { count: scope.panes })} ${t("status.broadcastTabs", { count: scope.tabs })}`}
    <div class="flex min-w-0 items-center gap-1.5">
      <div class="flex min-w-0 items-center gap-2 rounded border border-warn-line bg-warn-soft py-0.5 pe-0.5 ps-2 font-medium text-warn-fg" role="status">
        <Icon name="broadcast" size={13} class="shrink-0" />
        <span class="truncate" title={scopeText}>{scopeText}</span>
        {#if scope.hidden}
          <span class="shrink-0 rounded bg-warning/15 px-1" title={t("status.broadcastHiddenTitle")}>{t("status.broadcastHidden", { count: scope.hidden })}</span>
        {/if}
        <button
          type="button"
          class="shrink-0 rounded px-1.5 py-px hover:bg-warning/20"
          aria-label={t("status.multiExecOff")}
          title={t("status.multiExecOff")}
          onclick={() => setMultiExec(false)}
        >
          {t("status.multiExecOffShort")}
        </button>
      </div>
      <button type="button" class="btn btn-xs h-5 shrink-0 px-1.5 @max-xl:hidden" aria-label={t("palette.broadcastAll")} title={t("palette.broadcastAll")} onclick={broadcastAll}>
        {t("status.broadcastAllShort")}
      </button>
      <button type="button" class="btn btn-xs h-5 shrink-0 px-1.5 @max-xl:hidden" aria-label={t("palette.broadcastNone")} title={t("palette.broadcastNone")} onclick={broadcastNone}>
        {t("status.broadcastNoneShort")}
      </button>
    </div>
  {/if}

  <div class="ms-auto flex shrink-0 items-center gap-1">
    {#if zoom.offset}
      <button
        type="button"
        class="btn btn-ghost btn-xs tabular-nums"
        aria-label={t("status.zoomReset", { pct: zoomPct })}
        title={keyHint(t("status.zoomResetShortcut"), shortcut("fontReset"))}
        onclick={() => zoomFont(0)}
      >
        {zoomPct}
      </button>
    {/if}
    <!-- Updates are the main window's (tab windows have no updater permission) -->
    {#if !tabWindow}<UpdateNotice />{/if}
    <button
      type="button"
      class="btn-icon size-6 {drawer.open === 'snippets' ? 'bg-wash text-fg' : ''}"
      aria-label={t("status.snippets")}
      title={t("status.snippets")}
      {...toggle("snippets")}
    >
      <Icon name="code" size={14} />
    </button>
    <button
      type="button"
      class="btn-icon size-6 {drawer.open === 'history' ? 'bg-wash text-fg' : ''}"
      aria-label={t("status.history")}
      title={t("status.history")}
      {...toggle("history")}
    >
      <Icon name="clock" size={14} />
    </button>
    <button
      type="button"
      class="btn-icon size-6 {drawer.open === 'clipboard' ? 'bg-wash text-fg' : ''}"
      aria-label={t("status.clipboard")}
      aria-keyshortcuts={shortcut("clipboardHistory")
        ? ["Control", "Meta"].map((m) => shortcut("clipboardHistory").replace(/^Ctrl\+/, `${m}+`)).join(" ")
        : undefined}
      title={keyHint(t("status.clipboard"), shortcut("clipboardHistory"))}
      {...toggle("clipboard")}
    >
      <Icon name="clipboard" size={14} />
    </button>
    <span class="mx-1 h-4 w-px bg-line" aria-hidden="true"></span>
    <button
      type="button"
      class="btn-icon size-6"
      aria-label={t("status.lockVault")}
      aria-keyshortcuts={["Control", "Meta"].map((m) => shortcut("lock").replace(/^Ctrl\+/, `${m}+`)).join(" ")}
      title={keyHint(t("status.lockVaultShortcut"), shortcut("lock"))}
      onclick={lockVault}
    >
      <Icon name="lock" size={14} />
    </button>
    <button
      type="button"
      class="btn-icon size-6"
      aria-label={t(ui.dark ? "status.switchLight" : "status.switchDark")}
      title={t(ui.dark ? "status.lightTheme" : "status.darkTheme")}
      onclick={(e) => toggleTheme(e.currentTarget)}
    >
      <Icon name={ui.dark ? "sun" : "moon"} size={14} />
    </button>
    <button
      type="button"
      class="btn-icon size-6"
      aria-label={t("status.settings")}
      title={t("status.settings")}
      onclick={() => (app.settingsOpen = true)}
    >
      <Icon name="settings" size={14} />
    </button>
    <!-- Secondary links hide in a narrow window (bug report: command palette, version: Settings > About); so do All/None (palette) -->
    <button type="button" class="btn-icon size-6 @max-2xl:hidden" aria-label={t("status.github")} title={t("status.github")} onclick={() => openUrl(REPO_URL)}>
      <Icon name="github" size={14} />
    </button>
    <button
      type="button"
      class="btn-icon size-6 @max-2xl:hidden"
      aria-label={t("palette.reportBug")}
      title={t("palette.reportBug")}
      onclick={() => openUrl(bugReportUrl(version))}
    >
      <Icon name="bug" size={14} />
    </button>
    <button
      type="button"
      class="rounded px-1 font-mono text-muted underline-offset-2 @max-2xl:hidden hover:bg-wash hover:text-link hover:underline focus-visible:text-link focus-visible:underline"
      title={t("status.releaseNotes", { version })}
      onclick={() => openUrl(releaseUrl(version))}
    >
      v{version}
    </button>
  </div>
</footer>

{#if menu}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    items={menu.items}
    onclose={() => {
      const el = menu?.opener;
      menu = null;
      if (el?.isConnected) el.focus();
    }}
  />
{/if}
