<script lang="ts">
  import { fmtDate, fmtNumber, isRtl, locale, t } from "../../lib/i18n.svelte";
  import {
    cancelTransfer,
    clearFinished,
    moveTransfer,
    pauseAll,
    pauseTransfer,
    resumeAll,
    resumeTransfer,
    retryFailed,
    transfers,
    transferLog,
    type Transfer,
    type TransferLogEntry,
  } from "../../lib/transfers.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";
  import { formatSize } from "./util";

  let { connId }: { connId: string } = $props();

  const list = $derived(transfers.filter((x) => x.connId === connId));
  const active = $derived(list.filter((x) => x.status === "queued" || x.status === "running").length);
  const paused = $derived(list.some((x) => x.status === "paused"));
  const failed = $derived(list.some((x) => x.status === "error"));
  const finished = $derived(list.some((x) => x.status === "done" || x.status === "error" || x.status === "cancelled"));
  const overallPct = $derived.by(() => {
    const activeItems = list.filter((x) => x.status === "running" || x.status === "queued");
    const total = activeItems.reduce((sum, x) => sum + x.total, 0);
    if (total <= 0) return 0;
    const done = activeItems.reduce((sum, x) => sum + x.done, 0);
    return Math.min(100, Math.round((done / total) * 100));
  });
  let collapsed = $state(false);
  let logOpen = $state(false);
  const log = $derived(transferLog.filter((x) => x.connId === connId));
  let detailsOpen = $state(false);
  let detailsId = $state("");
  const details = $derived(transfers.find((x) => x.id === detailsId));

  // Unit abbreviations come from Intl per language (en: 3m 15s, tr: 3d 15sn)
  const unit = (n: number, u: "second" | "minute" | "hour") => fmtNumber(n, { style: "unit", unit: u, unitDisplay: "narrow" });

  function formatEta(secs: number): string {
    if (secs < 60) return unit(secs, "second");
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    if (h > 0) return m > 0 ? `${unit(h, "hour")} ${unit(m, "minute")}` : unit(h, "hour");
    return s > 0 ? `${unit(m, "minute")} ${unit(s, "second")}` : unit(m, "minute");
  }

  // LRI…PDI: keep a size with Latin units ("1,0 MiB") from being reversed in a right-to-left sentence
  const size = (n: number) =>
    isRtl() ? String.fromCodePoint(0x2066) + formatSize(n, locale()) + String.fromCodePoint(0x2069) : formatSize(n, locale());

  /** A transfer or a log entry */
  type Stats = Omit<TransferLogEntry, "at">;

  const statusText = (x: Stats) =>
    x.status === "paused" ? t("transferQueue.status.paused") : t(`fmTransfers.status.${x.status}`);

  /** Seconds of the last run (running: so far); none for a paused, waiting or cancelled one */
  function seconds(x: Stats): number | null {
    if (!x.startedAt) return null;
    if (x.status === "running") return (Date.now() - x.startedAt) / 1000;
    if ((x.status === "done" || x.status === "error") && x.finishedAt) return (x.finishedAt - x.startedAt) / 1000;
    return null;
  }

  /** Average bytes per second of the last run, counting only bytes it transferred itself (not resumed ones) */
  function rate(x: Stats): number | null {
    const secs = seconds(x);
    return secs ? Math.max(0, x.done - (x.resumedDone ?? 0)) / secs : null;
  }

  /** Finished: "12 files · 340 MB · 41s"; the file count only once the backend reported the final one */
  function summary(x: Stats): string {
    const secs = seconds(x);
    return [
      x.paths && x.files !== undefined ? t("fmTransfers.files", { count: x.files }) : "",
      x.total ? size(x.total) : "",
      secs !== null ? formatEta(Math.ceil(secs)) : "",
    ].filter(Boolean).join(" · ");
  }

  function detail(x: Transfer): string {
    if (x.status === "running" && !x.total && x.files !== undefined) return t("fm.scanning", { count: x.files });
    if (x.status === "done") return [statusText(x), summary(x)].filter(Boolean).join(" · ");
    if (x.status !== "running" || !x.total) return statusText(x);
    const speed = rate(x) ?? 0;
    const eta = speed > 0 ? Math.ceil((x.total - x.done) / speed) : null;
    const progress = t("fmTransfers.progress", { done: size(x.done), total: size(x.total), rate: size(speed) });
    return eta !== null ? `${progress} · ${formatEta(eta)}` : progress;
  }

  /** A planned path relative to the transferred folder (paths are remote: the source of a download, the target of an upload) */
  function relative(x: Transfer, path: string): string {
    for (const root of [x.from, x.to]) {
      const prefix = root.endsWith("/") ? root : `${root}/`;
      if (path.startsWith(prefix)) return path.slice(prefix.length);
    }
    return path;
  }
</script>

{#if list.length || log.length}
  <section class="shrink-0 border-t border-line bg-surface text-xs" aria-label={t("fmTransfers.title")}>
    <div class="flex min-h-8 flex-wrap items-center gap-1 ps-1 pe-1.5 py-0.5">
      <button
        type="button"
        class="btn-icon size-6"
        aria-expanded={!collapsed}
        aria-label={t(collapsed ? "fmTransfers.show" : "fmTransfers.hide")}
        title={t(collapsed ? "fmTransfers.show" : "fmTransfers.hide")}
        onclick={() => (collapsed = !collapsed)}
      >
        <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={14} class="rtl:-scale-x-100" />
      </button>
      <h3 class="eyebrow min-w-0 flex-1 truncate">{t("fmTransfers.title")}</h3>
      {#if active}<span class="badge">{t("fmTransfers.active", { count: active })}</span>{/if}
      {#if active}
        <button
          type="button"
          class="btn-icon size-6"
          aria-label={t("transferQueue.pauseAll")}
          title={t("transferQueue.pauseAll")}
          onclick={() => pauseAll(connId)}
        >
          <Icon name="pause" size={14} />
        </button>
      {/if}
      {#if paused}
        <button
          type="button"
          class="btn-icon size-6"
          aria-label={t("transferQueue.resumeAll")}
          title={t("transferQueue.resumeAll")}
          onclick={() => resumeAll(connId)}
        >
          <Icon name="play" size={14} class="rtl:-scale-x-100" />
        </button>
      {/if}
      {#if failed}
        <button
          type="button"
          class="btn btn-ghost btn-xs"
          onclick={() => retryFailed(connId)}
        >
          <Icon name="refresh" size={12} />
          {t("transferQueue.retryFailed")}
        </button>
      {/if}
      <button type="button" class="btn btn-ghost btn-xs" onclick={() => (logOpen = true)}>{t("fmTransfers.log")}</button>
      <button type="button" class="btn btn-ghost btn-xs" onclick={() => clearFinished(connId)} disabled={!finished}>
        {t("fmTransfers.clearFinished")}
      </button>
    </div>
    {#if collapsed && active}
      <div
        class="h-1 w-full overflow-hidden bg-line"
        role="progressbar"
        aria-label={t("fmTransfers.overallProgress")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={overallPct}
      >
        <div class="h-full bg-primary-500 transition-[width]" style="inline-size: {overallPct}%"></div>
      </div>
    {/if}
    {#if !collapsed}
      <ul class="max-h-36 overflow-auto border-t border-hairline">
        {#each list as x (x.id)}
          {@const pct = x.total ? Math.min(100, Math.round((x.done / x.total) * 100)) : x.status === "done" ? 100 : 0}
          <li class="flex items-center gap-2 px-2 py-1.5">
            <Icon name={x.direction === "upload" ? "upload" : "download"} size={14} class="text-muted" />
            <div class="min-w-0 flex-1">
              <button
                type="button"
                class="group flex w-full gap-2 rounded text-start"
                aria-haspopup="dialog"
                onclick={() => {
                  detailsId = x.id;
                  detailsOpen = true;
                }}
              >
                <span class="min-w-0 flex-1 truncate text-fg-2 group-hover:underline" dir="auto" title="{x.from} → {x.to}">{x.name}</span>
                <span
                  class="shrink-0 tabular-nums {x.status === 'error' ? 'text-danger' : x.status === 'done' ? 'text-success' : 'text-muted'}"
                >
                  {detail(x)}
                </span>
              </button>
              {#if x.status === "error"}
                <p class="truncate text-danger" title={x.error}>{x.error}</p>
              {:else if x.status === "running" || x.status === "queued" || x.status === "paused"}
                <div
                  class="mt-1 h-1 overflow-hidden rounded-full bg-line"
                  role="progressbar"
                  aria-label={t("fmTransfers.progressLabel", { name: x.name })}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={pct}
                >
                  <div class="h-full bg-primary-500 transition-[width]" style="inline-size: {pct}%"></div>
                </div>
                {#if x.current && x.current !== x.name}<p class="truncate text-muted" title={x.current}>{x.current}</p>{/if}
              {/if}
            </div>
            {#if x.status === "queued"}
              <button
                type="button"
                class="btn-icon size-6"
                aria-label={t("transferQueue.moveUpLabel", { name: x.name })}
                title={t("transferQueue.moveUp")}
                onclick={() => moveTransfer(x.id, -1)}
              >
                <Icon name="arrow-up" size={14} />
              </button>
              <button
                type="button"
                class="btn-icon size-6"
                aria-label={t("transferQueue.moveDownLabel", { name: x.name })}
                title={t("transferQueue.moveDown")}
                onclick={() => moveTransfer(x.id, 1)}
              >
                <Icon name="arrow-down" size={14} />
              </button>
            {/if}
            {#if x.status === "running" || x.status === "queued"}
              <button
                type="button"
                class="btn-icon size-6"
                aria-label={t("transferQueue.pauseLabel", { name: x.name })}
                title={t("transferQueue.pause")}
                onclick={() => pauseTransfer(x.id)}
              >
                <Icon name="pause" size={14} />
              </button>
            {:else if x.status === "paused" || x.status === "error"}
              {@const retry = x.status === "error"}
              <button
                type="button"
                class="btn-icon size-6"
                aria-label={t(retry ? "transferQueue.retryLabel" : "transferQueue.resumeLabel", { name: x.name })}
                title={t(retry ? "transferQueue.retry" : "transferQueue.resume")}
                onclick={() => resumeTransfer(x.id)}
              >
                <Icon name={retry ? "refresh" : "play"} size={14} class={retry ? "" : "rtl:-scale-x-100"} />
              </button>
            {/if}
            {#if x.status === "running" || x.status === "queued" || x.status === "paused"}
              <button
                type="button"
                class="btn-icon size-6"
                aria-label={t("fmTransfers.cancelLabel", { name: x.name })}
                title={t("fmTransfers.cancel")}
                onclick={() => cancelTransfer(x.id)}
              >
                <Icon name="x" size={14} />
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>
{/if}

<Modal bind:open={logOpen} title={t("fmTransfers.log")}>
  {#if log.length}
    <ul class="max-h-72 divide-y divide-line overflow-auto text-xs">
      {#each log as entry (entry)}
        <li class="py-2">
          <p class="flex flex-wrap items-center gap-x-2">
            <Icon name={entry.direction === "upload" ? "upload" : "download"} size={14} />
            <strong class="break-all" dir="auto">{entry.name}</strong>
            <span>{[statusText(entry), entry.status === "done" ? summary(entry) : ""].filter(Boolean).join(" · ")}</span>
            <time datetime={new Date(entry.at).toISOString()}>
              {fmtDate(entry.at, { dateStyle: "short", timeStyle: "medium" })}
            </time>
          </p>
          <p class="break-all" dir="ltr">{entry.from} → {entry.to}</p>
          {#if entry.error}<p class="text-danger">{entry.error}</p>{/if}
        </li>
      {/each}
    </ul>
  {:else}
    <p>{t("fmTransfers.noLog")}</p>
  {/if}
</Modal>

<Modal bind:open={detailsOpen} title={details?.name ?? ""} width="max-w-lg">
  {#if details}
    {@const x = details}
    {@const secs = seconds(x)}
    {@const speed = rate(x)}
    <dl class="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1.5 rounded-lg bg-wash px-3 py-2 text-xs">
      <dt class="text-muted">{t("fmTransfers.statusLabel")}</dt>
      <dd class={x.status === "error" ? "text-danger" : x.status === "done" ? "text-success" : "text-fg-2"}>{statusText(x)}</dd>
      {#if x.error}
        <dt class="text-muted">{t("fmTransfers.status.error")}</dt>
        <dd class="break-all text-danger">{x.error}</dd>
      {/if}
      <dt class="text-muted">{t("fm.transferFrom")}</dt>
      <dd class="min-w-0 break-all font-mono text-fg-strong" dir="ltr">{x.from}</dd>
      <dt class="text-muted">{t("fm.transferTo")}</dt>
      <dd class="min-w-0 break-all font-mono text-fg-strong" dir="ltr">{x.to}</dd>
      {#if x.total}
        <dt class="text-muted">{t("fmTransfers.transferred")}</dt>
        <dd class="tabular-nums">{x.status === "done" ? size(x.total) : `${size(x.done)} / ${size(x.total)}`}</dd>
      {/if}
      {#if x.files !== undefined}
        <dt class="text-muted">{t("fmTransfers.fileList")}</dt>
        <dd class="tabular-nums">{fmtNumber(x.files)}</dd>
      {/if}
      {#if secs !== null}
        <dt class="text-muted">{t("fmTransfers.duration")}</dt>
        <dd class="tabular-nums">{formatEta(Math.ceil(secs))}</dd>
      {/if}
      {#if speed}
        <dt class="text-muted">{t("fmTransfers.speed")}</dt>
        <dd class="tabular-nums">{size(speed)}/s</dd>
      {/if}
    </dl>
    {#if x.paths?.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrollable list must be reachable by keyboard) -->
      <ul
        class="mt-3 max-h-48 space-y-0.5 overflow-auto rounded-lg border border-line bg-wash p-2 font-mono text-xs text-fg-2"
        aria-label={t("fmTransfers.fileList")}
        tabindex="0"
      >
        {#each x.paths as path (path)}
          <li class="truncate" dir="auto" title={path}>{relative(x, path)}</li>
        {/each}
        {#if (x.files ?? 0) > x.paths.length}
          <li class="text-muted">{t("fm.andMore", { count: (x.files ?? 0) - x.paths.length })}</li>
        {/if}
      </ul>
    {/if}
  {/if}
</Modal>
