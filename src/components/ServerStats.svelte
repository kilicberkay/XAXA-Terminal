<script lang="ts">
  import { untrack } from "svelte";
  import { api, type ServerStats } from "../lib/api";
  import { fmtNumber, isRtl, locale, t } from "../lib/i18n.svelte";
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

  const fmt = $derived(
    [0, 1, 2].map((d) => new Intl.NumberFormat(locale(), { minimumFractionDigits: d, maximumFractionDigits: d })),
  );
  /** Dile göre yüzde: tr "%42", en "42%" */
  const pct = (v: number, d = 0) => fmtNumber(v / 100, { style: "percent", minimumFractionDigits: d, maximumFractionDigits: d });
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
  const bytes = (n: number) => t("stats.bytes", { count: n, n: fmt[0].format(n) });

  const perSec = (n: number) => t("stats.bytesPerSec", { count: Math.round(n), n: fmt[0].format(Math.round(n)) });

  /** "137 gün", "3 sa 12 dk", "12 dk"; long=true ise gün + saat + dakika */
  function uptime(sec: number, long = false): string {
    const m = Math.floor(sec / 60);
    const h = Math.floor(m / 60);
    const d = Math.floor(h / 24);
    const days = t("stats.days", { count: d });
    const hours = t("stats.hours", { count: long ? h % 24 : h });
    const mins = t("stats.minutes", { count: m % 60 });
    if (long) return [d && days, (d || h) && hours, mins].filter(Boolean).join(" ");
    if (d) return days;
    if (h) return `${hours} ${mins}`;
    return t("stats.minutes", { count: m });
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
    aria-label={t("stats.group")}
    onwheel={(e) => {
      // RTL'de scrollLeft sıfırdan negatife gider
      if (!e.deltaX) e.currentTarget.scrollLeft += isRtl() ? -e.deltaY : e.deltaY;
    }}
  >
    {#if stats.hostname}
      <span title={t("stats.hostTitle", { hostname: stats.hostname, cores: stats.cores })}>
        <Icon name="server" size={12} class="text-muted" />
        <span class="max-w-48 truncate font-medium text-fg">{stats.hostname}</span>
      </span>
    {/if}

    <span
      title={t("stats.cpuTitle", {
        cpu: stats.cpu === null ? t("stats.measuring") : pct(stats.cpu, 1),
        cores: stats.cores,
        load: fmt[2].format(stats.load1),
      })}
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
        <span class="inline-block min-w-[4ch] text-end text-muted">—</span>
      {:else}
        <span
          class="inline-block min-w-[4ch] text-end tabular-nums"
          role="meter"
          aria-label={t("stats.cpuUsage")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={cpu}
          aria-valuetext={pct(cpu)}>{pct(cpu)}</span
        >
      {/if}
    </span>

    <span title={t("stats.memTitle", { used: bytes(stats.memUsed), total: bytes(stats.memTotal), pct: pct(mem) })}>
      <span class="text-muted">RAM</span>
      {@render bar(t("stats.memUsage"), mem, t("stats.meterText", { pct: pct(mem), value: pair(stats.memUsed, stats.memTotal) }))}
      <span class="tabular-nums" dir="ltr">{pair(stats.memUsed, stats.memTotal)}</span>
    </span>

    <span title={t("stats.sentTitle", { value: stats.netTx === null ? t("stats.measuring") : perSec(stats.netTx) })}>
      <Icon name="arrow-up" size={11} class="text-muted" />
      <span class="sr-only">{t("stats.sent")}</span>
      <span class="inline-block min-w-[9ch] tabular-nums" dir="ltr">{rate(stats.netTx)}</span>
    </span>
    <span title={t("stats.receivedTitle", { value: stats.netRx === null ? t("stats.measuring") : perSec(stats.netRx) })}>
      <Icon name="arrow-up" size={11} class="rotate-180 text-muted" />
      <span class="sr-only">{t("stats.received")}</span>
      <span class="inline-block min-w-[9ch] tabular-nums" dir="ltr">{rate(stats.netRx)}</span>
    </span>

    <span title={t("stats.uptimeTitle", { value: uptime(stats.uptime, true) })}>
      <span class="text-muted">{t("stats.up")}</span>
      <span class="tabular-nums">{uptime(stats.uptime)}</span>
    </span>

    {#if users.length}
      <span title={t("stats.sessionsTitle", { users: usersTitle })}>
        <span class="text-muted">{t("stats.sessions")}</span>
        <span>
          {#each users.slice(0, MAX_USERS) as u, i (u.name)}
            {#if i}<span class="mx-1 text-muted">·</span>{/if}{u.name}{#if u.sessions > 1}<span class="text-muted tabular-nums"
                >&nbsp;×{u.sessions}</span
              >{/if}
          {/each}
          {#if users.length > MAX_USERS}<span class="ms-1 text-muted">+{users.length - MAX_USERS}</span>{/if}
        </span>
      </span>
    {/if}

    {#each stats.disks as d (d.mount)}
      {@const used = usagePct(d.used, d.total)}
      <span
        title={t("stats.diskTitle", {
          mount: d.mount,
          value: pair(d.used, d.total),
          pct: pct(used),
          used: bytes(d.used),
          total: bytes(d.total),
        })}
      >
        <span class="max-w-32 truncate text-muted" dir="ltr">{d.mount}</span>
        {@render bar(
          t("stats.diskUsage", { mount: d.mount }),
          used,
          t("stats.meterText", { pct: pct(used), value: pair(d.used, d.total) }),
          "w-8",
        )}
        <span class="inline-block min-w-[4ch] text-end tabular-nums {textColor[level(used)]}">{pct(used)}</span>
      </span>
    {/each}
  </div>
{/if}
