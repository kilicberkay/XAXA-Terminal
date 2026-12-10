<script lang="ts">
  import { version } from "../../package.json";
  import {
    activeTab,
    app,
    broadcastScope,
    focusedPane,
    liveConnections,
    lockVault,
    paneTarget,
    setMultiExec,
  } from "../lib/app.svelte";
  import { keyLabel, settings, shortcut, termFontSize, toggleTheme, ui, zoom, zoomFont } from "../lib/settings.svelte";
  import { fmtNumber, locale, t } from "../lib/i18n.svelte";
  import { transferSummary } from "../lib/transfers.svelte";
  import { formatSize } from "./fm/util";
  import Icon from "./Icon.svelte";
  import UpdateNotice from "./UpdateNotice.svelte";

  const live = $derived(liveConnections().length);
  const scope = $derived(app.multiExec ? broadcastScope() : null);
  /** The active tab's focused session: where it runs and whether it is recorded */
  const session = $derived.by(() => {
    const tab = activeTab();
    if (!tab || tab.kind === "forwards") return null;
    const pane = focusedPane(tab);
    return { target: paneTarget(tab, pane), recording: !!pane?.logging };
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

<footer class="flex h-7 shrink-0 items-center gap-3 border-t border-line bg-surface px-2 text-xs text-subtle">
  <span class="flex items-center gap-1.5" title={t("status.openConnections")}>
    <Icon name="plug" size={13} class={live ? "text-success" : ""} />
    {t("status.connections", { count: live })}
  </span>

  {#if moving || failed}
    <span class="flex items-center gap-1.5 tabular-nums" title={xferText}>
      <span class="sr-only">{xferText}</span>
      {#if moving}<span aria-hidden="true">⇅ {fmtNumber(moving)} · {pct}</span>{/if}
      {#if failed}
        <!-- As the transfer panel's badge: red with a failed job, amber when only folders failed partly -->
        <span class="flex items-center gap-1 {xfer.failed ? 'text-danger' : 'text-warning'}" aria-hidden="true"
          ><Icon name="alert" size={13} />{fmtNumber(failed)}</span
        >
      {/if}
    </span>
  {/if}

  {#if session}
    <span class="flex min-w-0 items-center gap-1.5" data-session-info>
      <span class="truncate font-mono" dir="auto" title={session.target}>{session.target}</span>
      {#if session.recording}
        <span class="flex shrink-0 items-center gap-1 text-danger">
          <span class="size-1.5 rounded-full bg-danger-border" aria-hidden="true"></span>{t("terminal.recording")}
        </span>
      {/if}
    </span>
  {/if}

  {#if scope}
    <div class="flex items-center gap-2 rounded bg-primary-700 py-0.5 pe-0.5 ps-2 font-medium text-on-accent" role="status">
      <Icon name="broadcast" size={13} />
      {t("status.multiExecOn", { count: scope.panes })}
      {t("status.broadcastTabs", { count: scope.tabs })}
      {#if scope.hidden}
        <span class="rounded bg-white/20 px-1" title={t("status.broadcastHiddenTitle")}>{t("status.broadcastHidden", { count: scope.hidden })}</span>
      {/if}
      <button
        type="button"
        class="rounded px-1.5 py-px hover:bg-white/20 focus-visible:outline-white"
        onclick={() => setMultiExec(false)}
      >
        {t("common.close")}
      </button>
    </div>
  {/if}

  <div class="ms-auto flex items-center gap-1">
    {#if zoom.offset}
      <button
        type="button"
        class="btn btn-ghost btn-xs tabular-nums"
        aria-label={t("status.zoomReset", { pct: zoomPct })}
        title={t("status.zoomResetShortcut", { keys: keyLabel(shortcut("fontReset")) })}
        onclick={() => zoomFont(0)}
      >
        {zoomPct}
      </button>
    {/if}
    <UpdateNotice />
    <button
      type="button"
      class="btn-icon size-6"
      aria-label={t("status.lockVault")}
      aria-keyshortcuts={["Control", "Meta"].map((m) => shortcut("lock").replace(/^Ctrl\+/, `${m}+`)).join(" ")}
      title={t("status.lockVaultShortcut", { keys: keyLabel(shortcut("lock")) })}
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
    <span class="ps-1 font-mono text-muted">v{version}</span>
  </div>
</footer>
