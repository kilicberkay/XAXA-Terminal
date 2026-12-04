<script lang="ts">
  import { isRtl, locale, t } from "../../lib/i18n.svelte";
  import { cancelTransfer, clearFinished, transfers, type Transfer } from "../../lib/transfers.svelte";
  import Icon from "../Icon.svelte";
  import { formatSize } from "./util";

  let { connId }: { connId: string } = $props();

  const list = $derived(transfers.filter((x) => x.connId === connId));
  const active = $derived(list.filter((x) => x.status === "queued" || x.status === "running").length);
  let collapsed = $state(false);

  function detail(x: Transfer): string {
    if (x.status !== "running" || !x.total) return t(`fmTransfers.status.${x.status}`);
    const secs = (Date.now() - x.startedAt) / 1000;
    const rate = secs > 0 ? x.done / secs : 0;
    const eta = rate > 0 ? Math.ceil((x.total - x.done) / rate) : null;
    // LRI…PDI: Latin birimli boyut ("1,0 MiB") sağdan sola cümlede ters dizilmesin
    const size = (n: number) =>
      isRtl() ? String.fromCodePoint(0x2066) + formatSize(n, locale()) + String.fromCodePoint(0x2069) : formatSize(n, locale());
    const progress = t("fmTransfers.progress", { done: size(x.done), total: size(x.total), rate: size(rate) });
    return eta !== null ? `${progress} · ${t("fmTransfers.eta", { count: eta })}` : progress;
  }
</script>

{#if list.length}
  <section class="shrink-0 border-t border-line bg-surface text-xs" aria-label={t("fmTransfers.title")}>
    <div class="flex h-8 items-center gap-1 ps-1 pe-1.5">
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
      <h3 class="eyebrow flex-1">{t("fmTransfers.title")}</h3>
      {#if active}<span class="badge">{t("fmTransfers.active", { count: active })}</span>{/if}
      <button type="button" class="btn btn-ghost btn-xs" onclick={() => clearFinished(connId)} disabled={active === list.length}>
        {t("fmTransfers.clearFinished")}
      </button>
    </div>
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
              {:else if x.status === "running" || x.status === "queued"}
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
            {#if x.status === "running" || x.status === "queued"}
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
