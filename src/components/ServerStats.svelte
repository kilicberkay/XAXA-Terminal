<script lang="ts">
  import { untrack } from "svelte";
  import { api, type ServerStats } from "../lib/api";
  import { usagePct } from "./fm/util";
  import Icon from "./Icon.svelte";

  let { connId, active }: { connId: string; active: boolean } = $props();

  const INTERVAL = 5000;
  const HISTORY = 30;
  const SPARK_W = 48;
  const SPARK_H = 14;
  const MAX_USERS = 3;

  let stats = $state<ServerStats | null>(null);
  /** Son CPU örnekleri (çizgi grafik için) */
  let history = $state<number[]>([]);
  /** İlk çağrı başarısız (ör. Linux olmayan sunucu): connId değişene kadar gizli ve sessiz */
  let unsupported = $state(false);
  let visible = $state(document.visibilityState === "visible");
  let inflight: Promise<unknown> | null = null;

  $effect(() => {
    void connId;
    untrack(() => {
      stats = null;
      history = [];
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
        if (s.cpu !== null) history = [...history, s.cpu].slice(-HISTORY);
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

  const fmt = [0, 1, 2].map(
    (d) => new Intl.NumberFormat("tr-TR", { minimumFractionDigits: d, maximumFractionDigits: d }),
  );
  const UNITS = ["B", "KB", "MB", "GB", "TB"];
  const unitOf = (n: number) => Math.min(UNITS.length - 1, Math.max(0, Math.floor(Math.log(n) / Math.log(1024))));
  const inUnit = (n: number, u: number, d: number) => fmt[u === 0 ? 0 : d].format(n / 1024 ** u);
  /** "1,2 MB/s"; 100 ve üstü tam sayı */
  const rate = (n: number | null) => {
    if (n === null) return "—";
    const u = unitOf(n);
    const v = n / 1024 ** u;
    return `${fmt[u === 0 || v >= 100 ? 0 : 1].format(v)} ${UNITS[u]}/s`;
  };
  /** "5,47 / 15,31 GB": iki değer toplamın biriminde */
  const pair = (used: number, total: number) => {
    const u = unitOf(total);
    return `${inUnit(used, u, 2)} / ${inUnit(total, u, 2)} ${UNITS[u]}`;
  };
  const bytes = (n: number) => `${fmt[0].format(n)} bayt`;

  /** "137 gün", "3 sa 12 dk", "12 dk"; long=true ise gün + saat + dakika */
  function uptime(sec: number, long = false): string {
    const m = Math.floor(sec / 60);
    const h = Math.floor(m / 60);
    const d = Math.floor(h / 24);
    if (long) return [d && `${d} gün`, (d || h) && `${h % 24} sa`, `${m % 60} dk`].filter(Boolean).join(" ");
    if (d) return `${d} gün`;
    if (h) return `${h} sa ${m % 60} dk`;
    return `${m} dk`;
  }

  const level = (pct: number) => (pct >= 90 ? "danger" : pct >= 80 ? "warning" : "ok");
  const barColor = { ok: "bg-primary-500", warning: "bg-warning", danger: "bg-danger" };
  const textColor = { ok: "", warning: "text-warning", danger: "text-danger" };

  const mem = $derived(stats ? usagePct(stats.memUsed, stats.memTotal) : 0);
  const cpu = $derived(stats?.cpu == null ? null : Math.round(stats.cpu));

  /** Sağa yaslı: en yeni örnek en sağda, eski örnekler sola doğru */
  const spark = $derived.by(() => {
    if (history.length < 2) return null;
    const step = SPARK_W / (HISTORY - 1);
    const x0 = SPARK_W - (history.length - 1) * step;
    const pts = history.map((v, i) => `${(x0 + i * step).toFixed(1)},${(SPARK_H - 1 - (v / 100) * (SPARK_H - 2)).toFixed(1)}`);
    return { line: pts.join(" "), area: `M${x0.toFixed(1)},${SPARK_H} L${pts.join(" L")} L${SPARK_W},${SPARK_H} Z` };
  });

  const users = $derived(stats?.users ?? []);
  const usersTitle = $derived(users.map((u) => `${u.name} (${u.sessions})`).join(", "));
</script>

<svelte:document onvisibilitychange={() => (visible = document.visibilityState === "visible")} />

{#snippet bar(label: string, pct: number, text: string, cls = "w-10")}
  <span
    class="h-1 {cls} shrink-0 overflow-hidden rounded-full bg-line"
    role="meter"
    aria-label={label}
    aria-valuemin={0}
    aria-valuemax={100}
    aria-valuenow={pct}
    aria-valuetext={text}
  >
    <span class="block h-full rounded-full {barColor[level(pct)]}" style="width: {pct}%"></span>
  </span>
{/snippet}

{#if stats && !unsupported}
  <div
    class="flex h-7 shrink-0 items-stretch divide-x divide-hairline overflow-x-auto overflow-y-hidden border-t border-line bg-surface text-[11px] whitespace-nowrap text-fg-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>*]:flex [&>*]:shrink-0 [&>*]:items-center [&>*]:gap-1.5 [&>*]:px-2.5"
    role="group"
    aria-label="Sunucu durumu"
    onwheel={(e) => {
      if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY;
    }}
  >
    {#if stats.hostname}
      <span title="{stats.hostname} · {stats.cores} çekirdek">
        <Icon name="server" size={12} class="text-muted" />
        <span class="max-w-48 truncate font-medium text-fg">{stats.hostname}</span>
      </span>
    {/if}

    <span
      title="İşlemci: {stats.cpu === null ? 'ölçülüyor' : `%${fmt[1].format(stats.cpu)}`} · {stats.cores} çekirdek · yük (1 dk): {fmt[2].format(
        stats.load1,
      )}"
    >
      <span class="text-muted">CPU</span>
      <svg width={SPARK_W} height={SPARK_H} viewBox="0 0 {SPARK_W} {SPARK_H}" class="text-primary-500" aria-hidden="true">
        <line x1="0" y1={SPARK_H - 0.5} x2={SPARK_W} y2={SPARK_H - 0.5} class="stroke-line" stroke-width="1" />
        {#if spark}
          <path d={spark.area} fill="currentColor" fill-opacity="0.15" />
          <polyline points={spark.line} fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" />
        {/if}
      </svg>
      {#if cpu === null}
        <span class="inline-block min-w-[4ch] text-right text-muted">—</span>
      {:else}
        <span
          class="inline-block min-w-[4ch] text-right tabular-nums"
          role="meter"
          aria-label="İşlemci kullanımı"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={cpu}
          aria-valuetext="%{cpu}">%{cpu}</span
        >
      {/if}
    </span>

    <span title="Bellek: {bytes(stats.memUsed)} / {bytes(stats.memTotal)} (%{mem})">
      <span class="text-muted">RAM</span>
      {@render bar("Bellek kullanımı", mem, `%${mem}, ${pair(stats.memUsed, stats.memTotal)}`)}
      <span class="tabular-nums">{pair(stats.memUsed, stats.memTotal)}</span>
    </span>

    <span title="Gönderilen: {stats.netTx === null ? 'ölçülüyor' : `${bytes(Math.round(stats.netTx))}/sn`}">
      <Icon name="arrow-up" size={11} class="text-muted" />
      <span class="sr-only">Gönderilen</span>
      <span class="inline-block min-w-[9ch] tabular-nums">{rate(stats.netTx)}</span>
    </span>
    <span title="Alınan: {stats.netRx === null ? 'ölçülüyor' : `${bytes(Math.round(stats.netRx))}/sn`}">
      <Icon name="arrow-up" size={11} class="rotate-180 text-muted" />
      <span class="sr-only">Alınan</span>
      <span class="inline-block min-w-[9ch] tabular-nums">{rate(stats.netRx)}</span>
    </span>

    <span title="Çalışma süresi: {uptime(stats.uptime, true)}">
      <span class="text-muted">Açık</span>
      <span class="tabular-nums">{uptime(stats.uptime)}</span>
    </span>

    {#if users.length}
      <span title="Oturumlar: {usersTitle}">
        <span class="text-muted">Oturum</span>
        <span>
          {#each users.slice(0, MAX_USERS) as u, i (u.name)}
            {#if i}<span class="mx-1 text-muted">·</span>{/if}{u.name}{#if u.sessions > 1}<span class="text-muted tabular-nums"
                >&nbsp;×{u.sessions}</span
              >{/if}
          {/each}
          {#if users.length > MAX_USERS}<span class="ml-1 text-muted">+{users.length - MAX_USERS}</span>{/if}
        </span>
      </span>
    {/if}

    {#each stats.disks as d (d.mount)}
      {@const pct = usagePct(d.used, d.total)}
      <span title="{d.mount}: {pair(d.used, d.total)} kullanılıyor (%{pct}) · {bytes(d.used)} / {bytes(d.total)}">
        <span class="max-w-32 truncate text-muted">{d.mount}</span>
        {@render bar(`${d.mount} disk kullanımı`, pct, `%${pct}, ${pair(d.used, d.total)}`, "w-8")}
        <span class="inline-block min-w-[4ch] text-right tabular-nums {textColor[level(pct)]}">%{pct}</span>
      </span>
    {/each}
  </div>
{/if}
