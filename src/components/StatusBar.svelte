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
    liveSessions,
    lockVault,
    otherWaiting,
    paneTarget,
    setMultiExec,
  } from "../lib/app.svelte";
  import { keyHint, settings, shortcut, termFontSize, toggleTheme, ui, zoom, zoomFont } from "../lib/settings.svelte";
  import { fmtNumber, locale, t } from "../lib/i18n.svelte";
  import { speedLimit, transferSummary } from "../lib/transfers.svelte";
  import { api } from "../lib/api";
  import { drawer, toggleDrawer, type DrawerId } from "../lib/drawer.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import { bugReportUrl, releaseUrl, REPO_URL } from "../lib/updates.svelte";
  import { formatSize } from "./fm/util";
  import Icon from "./Icon.svelte";
  import UpdateNotice from "./UpdateNotice.svelte";
  import { tabWindow } from "../lib/windowRole";
  import { countAgents } from "../lib/agentStatus";
  import StatusDot from "./StatusDot.svelte";

  const live = $derived(liveSessions().length);
  const openUrl = (url: string) => api.openExternalUrl(url).catch((e) => toast(errorText(e), "error"));
  /** Props shared by the footer buttons that open a drawer view */
  const toggle = (id: DrawerId) => ({
    "aria-expanded": drawer.open === id,
    "aria-controls": "app-drawer",
    "data-drawer-toggle": id,
    onclick: (e: MouseEvent) => toggleDrawer(id, e.currentTarget as Element),
  });
  const agents = $derived(countAgents(app.tabs));
  // As the sidebar's Projects badge: waiting agents in tab windows count too
  const waiting = $derived(agents.blocked + otherWaiting());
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
      ...(failed ? [t("status.transfersFailed", { count: fmtNumber(failed) })] : []),
    ].join(" · "),
  );
</script>

<!-- Narrow windows (tab windows go down to 480 px): text truncates and secondary buttons hide, nothing spills out -->
<footer class="@container flex h-7 min-w-0 shrink-0 items-center gap-3 overflow-hidden border-t border-line bg-surface px-2 text-xs whitespace-nowrap text-subtle">
  <button
    type="button"
    class="flex shrink-0 items-center gap-1.5 rounded px-1 hover:bg-wash hover:text-fg {drawer.open === 'connections' ? 'bg-wash text-fg' : ''}"
    title={t("status.openConnections")}
    {...toggle("connections")}
  >
    <Icon name="plug" size={13} class={live ? "text-success" : ""} />
    {t("status.connections", { count: live })}
  </button>

  <!-- Agent counters: static dots (motion stays in the tabs and sidebar); waiting and error jump to the next one -->
  {#snippet counter(state: "blocked" | "working" | "error", text: string)}
    <StatusDot {state} animate={false} title={text} />
    <span aria-hidden="true">{text}</span>
  {/snippet}
  {#if waiting}
    {@const text = t("status.agentsWaiting", { count: waiting })}
    <button
      type="button"
      class="flex h-6 min-w-6 shrink-0 items-center gap-1.5 rounded px-1 tabular-nums hover:bg-wash hover:text-fg"
      aria-label={`${text} · ${t("status.nextWaiting")}`}
      title={t("status.nextWaiting")}
      onclick={() => focusNextAgent("blocked")}
    >
      {@render counter("blocked", text)}
    </button>
  {/if}
  {#if agents.working}
    <span class="flex shrink-0 items-center gap-1.5 px-1 tabular-nums">
      {@render counter("working", t("status.agentsWorking", { count: agents.working }))}
    </span>
  {/if}
  {#if agents.error}
    {@const text = t("status.agentsError", { count: agents.error })}
    <button
      type="button"
      class="flex h-6 min-w-6 shrink-0 items-center gap-1.5 rounded px-1 tabular-nums hover:bg-wash hover:text-fg"
      aria-label={`${text} · ${t("status.nextError")}`}
      title={t("status.nextError")}
      onclick={() => focusNextAgent("error")}
    >
      {@render counter("error", text)}
    </button>
  {/if}

  {#if moving || failed}
    <button
      type="button"
      class="flex shrink-0 items-center gap-1.5 rounded px-1 tabular-nums hover:bg-wash hover:text-fg {drawer.open === 'transfers' ? 'bg-wash text-fg' : ''}"
      title={xferText}
      {...toggle("transfers")}
    >
      <span class="sr-only">{xferText}</span>
      {#if moving}<span aria-hidden="true">⇅ {fmtNumber(moving)} · {pct}</span>{/if}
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
