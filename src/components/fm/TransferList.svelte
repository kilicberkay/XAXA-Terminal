<script lang="ts">
  import { cancelTransfer, clearFinished, transfers, type Transfer } from "../../lib/transfers.svelte";
  import Icon from "../Icon.svelte";
  import { formatSize } from "./util";

  let { connId }: { connId: string } = $props();

  const list = $derived(transfers.filter((t) => t.connId === connId));
  const active = $derived(list.filter((t) => t.status === "queued" || t.status === "running").length);
  let collapsed = $state(false);

  const STATUS: Record<Transfer["status"], string> = {
    queued: "Sırada",
    running: "Aktarılıyor",
    done: "Tamamlandı",
    error: "Hata",
    cancelled: "İptal edildi",
  };

  function detail(t: Transfer): string {
    if (t.status !== "running" || !t.total) return STATUS[t.status];
    const secs = (Date.now() - t.startedAt) / 1000;
    const rate = secs > 0 ? t.done / secs : 0;
    const eta = rate > 0 ? Math.ceil((t.total - t.done) / rate) : null;
    return `${formatSize(t.done)} / ${formatSize(t.total)} · ${formatSize(rate)}/s${eta !== null ? ` · ${eta} sn` : ""}`;
  }
</script>

{#if list.length}
  <section class="shrink-0 border-t border-line bg-surface text-xs" aria-label="Aktarımlar">
    <div class="flex h-8 items-center gap-1 pr-1.5 pl-1">
      <button
        type="button"
        class="btn-icon size-6"
        aria-expanded={!collapsed}
        aria-label={collapsed ? "Aktarımları göster" : "Aktarımları gizle"}
        title={collapsed ? "Aktarımları göster" : "Aktarımları gizle"}
        onclick={() => (collapsed = !collapsed)}
      >
        <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={14} />
      </button>
      <h3 class="eyebrow flex-1">Aktarımlar</h3>
      {#if active}<span class="badge">{active} etkin</span>{/if}
      <button type="button" class="btn btn-ghost btn-xs" onclick={() => clearFinished(connId)} disabled={active === list.length}>
        Bitenleri temizle
      </button>
    </div>
    {#if !collapsed}
      <ul class="max-h-36 overflow-auto border-t border-hairline">
        {#each list as t (t.id)}
          {@const pct = t.total ? Math.min(100, Math.round((t.done / t.total) * 100)) : t.status === "done" ? 100 : 0}
          <li class="flex items-center gap-2 px-2 py-1.5">
            <Icon name={t.direction === "upload" ? "upload" : "download"} size={14} class="text-muted" />
            <div class="min-w-0 flex-1">
              <div class="flex gap-2">
                <span class="min-w-0 flex-1 truncate text-fg-2" title="{t.from} → {t.to}">{t.name}</span>
                <span
                  class="shrink-0 tabular-nums {t.status === 'error' ? 'text-danger' : t.status === 'done' ? 'text-success' : 'text-muted'}"
                >
                  {detail(t)}
                </span>
              </div>
              {#if t.status === "error"}
                <p class="truncate text-danger" title={t.error}>{t.error}</p>
              {:else if t.status === "running" || t.status === "queued"}
                <div
                  class="mt-1 h-1 overflow-hidden rounded-full bg-line"
                  role="progressbar"
                  aria-label="{t.name} ilerleme"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={pct}
                >
                  <div class="h-full bg-primary-500 transition-[width]" style="width: {pct}%"></div>
                </div>
                {#if t.current && t.current !== t.name}<p class="truncate text-muted" title={t.current}>{t.current}</p>{/if}
              {/if}
            </div>
            {#if t.status === "running" || t.status === "queued"}
              <button
                type="button"
                class="btn-icon size-6"
                aria-label="{t.name} aktarımını iptal et"
                title="İptal"
                onclick={() => cancelTransfer(t.id)}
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
