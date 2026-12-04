<script lang="ts">
  import { untrack } from "svelte";
  import { api, type ServerStats } from "../lib/api";
  import { formatSize, formatUptime, usagePct } from "./fm/util";

  let { connId, active }: { connId: string; active: boolean } = $props();

  const INTERVAL = 5000;

  let stats = $state<ServerStats | null>(null);
  /** İlk çağrı başarısız (ör. Linux olmayan sunucu): connId değişene kadar gizli ve sessiz */
  let unsupported = $state(false);
  let visible = $state(document.visibilityState === "visible");
  let inflight: Promise<unknown> | null = null;

  $effect(() => {
    void connId;
    untrack(() => {
      stats = null;
      unsupported = false;
    });
  });

  $effect(() => {
    if (!active || !visible || unsupported) return;
    const id = connId;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function tick() {
      // Önceki istek hâlâ sürüyorsa (ör. sekme hızla gizlenip açıldı) üst üste binmesin
      await inflight;
      if (stopped) return;
      const req = api.sshStats(id);
      inflight = req.catch(() => {});
      try {
        const s = await req;
        if (stopped) return;
        stats = s;
      } catch (e) {
        if (stopped) return;
        if (!stats) {
          unsupported = true;
          return;
        }
        console.warn("Sunucu durumu alınamadı:", e);
      }
      timer = setTimeout(tick, INTERVAL);
    }

    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  });

  const mem = $derived(stats ? usagePct(stats.memUsed, stats.memTotal) : 0);
  const disk = $derived(stats ? usagePct(stats.diskUsed, stats.diskTotal) : 0);
  const level = (pct: number) => (pct >= 90 ? "bg-danger" : pct >= 80 ? "bg-warning" : "bg-primary-500");
</script>

<svelte:document onvisibilitychange={() => (visible = document.visibilityState === "visible")} />

{#snippet meter(label: string, pct: number, used: number, total: number)}
  <span class="inline-flex items-center gap-1.5" title="{label}: %{pct}">
    <span class="text-muted">{label}</span>
    <span
      class="h-1.5 w-12 overflow-hidden rounded-full bg-line"
      role="meter"
      aria-label="{label} kullanımı"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      aria-valuetext="%{pct}, {formatSize(used)} / {formatSize(total)}"
    >
      <span class="block h-full rounded-full {level(pct)}" style="width: {pct}%"></span>
    </span>
    <span class="tabular-nums">{formatSize(used)} / {formatSize(total)}</span>
  </span>
{/snippet}

{#if stats && !unsupported}
  <div
    class="flex h-6 shrink-0 items-center gap-4 overflow-hidden border-t border-line bg-surface px-3 text-[11px] whitespace-nowrap text-fg-2"
    role="group"
    aria-label="Sunucu durumu"
  >
    <span title="İşlemci kullanımı ({stats.cores} çekirdek)">
      <span class="text-muted">CPU</span>
      <span class="tabular-nums">{stats.cpu === null ? "—" : `%${Math.round(stats.cpu)}`}</span>
    </span>
    <span title="1 dakikalık yük ortalaması ({stats.cores} çekirdek)">
      <span class="text-muted">Yük</span>
      <span class="tabular-nums">{stats.load1.toFixed(2)}</span>
    </span>
    {@render meter("RAM", mem, stats.memUsed, stats.memTotal)}
    {@render meter("Disk", disk, stats.diskUsed, stats.diskTotal)}
    <span title="Çalışma süresi">
      <span class="text-muted">Açık</span>
      <span class="tabular-nums">{formatUptime(stats.uptime)}</span>
    </span>
  </div>
{/if}
