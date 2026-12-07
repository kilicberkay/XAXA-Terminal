<script lang="ts">
  import { onMount } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import { onTransferScan } from "../../lib/api";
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
  } from "../../lib/transfers.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";
  import { formatSize } from "./util";

  let { connId }: { connId: string } = $props();

  /** Number of files found while scanning a folder (by transfer id) */
  const scanned = new SvelteMap<string, number>();
  onMount(() => {
    let unlisten: (() => void) | undefined;
    let destroyed = false;
    onTransferScan((e) => scanned.set(e.transferId, e.files)).then(
      (fn) => (destroyed ? fn() : (unlisten = fn)),
      (e) => console.error("transfer-scan dinlenemedi:", e),
    );
    return () => {
      destroyed = true;
      unlisten?.();
    };
  });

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

  function detail(x: Transfer): string {
    if (x.status === "paused") return t("transferQueue.status.paused");
    const files = scanned.get(x.id);
    if (x.status === "running" && !x.total && files !== undefined) return t("fm.scanning", { count: files });
    if (x.status !== "running" || !x.total) return t(`fmTransfers.status.${x.status}`);
    const secs = (Date.now() - x.startedAt) / 1000;
    const transferred = Math.max(0, x.done - (x.resumedDone ?? 0));
    const rate = secs > 0 ? transferred / secs : 0;
    const eta = rate > 0 ? Math.ceil((x.total - x.done) / rate) : null;
    // LRI…PDI: keep a size with Latin units ("1,0 MiB") from being reversed in a right-to-left sentence
    const size = (n: number) =>
      isRtl() ? String.fromCodePoint(0x2066) + formatSize(n, locale()) + String.fromCodePoint(0x2069) : formatSize(n, locale());
    const progress = t("fmTransfers.progress", { done: size(x.done), total: size(x.total), rate: size(rate) });
    return eta !== null ? `${progress} · ${formatEta(eta)}` : progress;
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
              <div class="flex gap-2">
                <span class="min-w-0 flex-1 truncate text-fg-2" dir="auto" title="{x.from} → {x.to}">{x.name}</span>
                <span
                  class="shrink-0 tabular-nums {x.status === 'error' ? 'text-danger' : x.status === 'done' ? 'text-success' : 'text-muted'}"
                >
                  {detail(x)}
                </span>
              </div>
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
            <span>{t(`fmTransfers.status.${entry.status}`)}</span>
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
