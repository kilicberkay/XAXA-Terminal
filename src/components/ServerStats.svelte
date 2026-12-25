<script lang="ts">
  import { untrack } from "svelte";
  import { api, type ActiveForward, type ContainerInfo, type ServerStats, type ServiceInfo } from "../lib/api";
  import { startForward } from "../lib/forwards.svelte";
  import { fmtNumber, isRtl, locale, t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import { windowView } from "../lib/windowView.svelte";
  import { usagePct } from "./fm/util";
  import Icon from "./Icon.svelte";

  let { connId, active, onRunCommand }: { connId: string; active: boolean; onRunCommand?: (cmd: string) => void } = $props();
  const uid = $props.id();

  const INTERVAL = 5000;
  const MAX_INTERVAL = 60_000;
  /** Each poll forks several processes on the server; a slow reply stretches the interval so polling stays under ~5% of the time. */
  const SLOW_FACTOR = 20;
  const HISTORY = 30;
  const SPARK_W = 48;
  const SPARK_H = 14;
  const MAX_USERS = 3;

  let stats = $state<ServerStats | null>(null);
  let responseMs = $state(0);
  /** Recent CPU samples (for the line chart) */
  let history = $state<number[]>([]);
  /** If the server reported it does not support the stats command, wait for a new connection. */
  let unsupported = $state(false);
  let expanded = $state(false);
  let toggleBtn: HTMLButtonElement | undefined = $state();
  let refreshSeq = $state(0);
  let refreshing = $state(false);
  let tunnels = $state<ActiveForward[]>([]);
  let forwarding = $state<number | null>(null);
  let rootEl: HTMLDivElement | undefined = $state();
  let inflight: { started: number; ports: boolean; response: Promise<ServerStats> } | null = null;

  type PopoverTab = "overview" | "containers" | "services";
  const STATS_TABS: readonly { id: PopoverTab; label: string }[] = [
    { id: "overview", label: "stats.tabOverview" },
    { id: "containers", label: "stats.tabContainers" },
    { id: "services", label: "stats.tabServices" },
  ];
  let popoverTab = $state<PopoverTab>("overview");
  let containers = $state<ContainerInfo[] | null>(null);
  let containersLoading = $state(false);
  let containersError = $state<string | null>(null);
  let services = $state<ServiceInfo[] | null>(null);
  let servicesLoading = $state(false);
  let servicesError = $state<string | null>(null);

  $effect(() => {
    void connId;
    untrack(() => {
      stats = null;
      history = [];
      unsupported = false;
      expanded = false;
      tunnels = [];
      forwarding = null;
      inflight = null;
      popoverTab = "overview";
      containers = null;
      containersLoading = false;
      containersError = null;
      services = null;
      servicesLoading = false;
      servicesError = null;
    });
  });

  // The ports are measured only while the panel shows them
  $effect(() => {
    if (expanded) untrack(() => refreshSeq++);
  });

  $effect(() => {
    void refreshSeq;
    if (!active || !windowView.shown || unsupported) return;
    const id = connId;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryIn = INTERVAL;

    async function tick() {
      // When the tab becomes visible again, share the same connection's measurement still in flight.
      const ports = untrack(() => expanded);
      if (!inflight || (ports && !inflight.ports))
        inflight = { started: performance.now(), ports, response: api.sshStats(id, ports) };
      const req = inflight;
      let next: number;
      try {
        const s = await req.response;
        if (stopped) return;
        responseMs = Math.round(performance.now() - req.started);
        next = Math.min(Math.max(INTERVAL, SLOW_FACTOR * responseMs), MAX_INTERVAL);
        retryIn = INTERVAL;
        stats = req.ports ? s : { ...s, ports: untrack(() => stats?.ports) ?? [] };
        if (s.cpu !== null) history = [...history, s.cpu].slice(-HISTORY);
      } catch (e) {
        if (stopped) return;
        if (e === "err.stats.unsupported") {
          unsupported = true;
          return;
        }
        console.warn("Failed to get server status:", e);
        timer = setTimeout(tick, retryIn);
        retryIn = Math.min(retryIn * 2, MAX_INTERVAL);
        return;
      } finally {
        if (inflight === req) inflight = null;
        if (!stopped) refreshing = false;
      }
      timer = setTimeout(tick, next);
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
  /** Locale-aware percent: tr "%42", en "42%" */
  const pct = (v: number, d = 0) => fmtNumber(v / 100, { style: "percent", minimumFractionDigits: d, maximumFractionDigits: d });
  const UNITS = ["B", "KiB", "MiB", "GiB", "TiB"];
  const unitOf = (n: number) => (n <= 0 ? 0 : Math.min(UNITS.length - 1, Math.max(0, Math.floor(Math.log(n) / Math.log(1024)))));
  const inUnit = (n: number, u: number, d: number) => fmt[u === 0 ? 0 : d].format(n / 1024 ** u);
  /** "1.2 MiB/s"; integer at 100 and above */
  const rate = (n: number | null) => {
    if (n === null) return "—";
    const u = unitOf(n);
    const v = n / 1024 ** u;
    return `${fmt[u === 0 || v >= 100 ? 0 : 1].format(v)} ${UNITS[u]}/s`;
  };
  /** "5.47 / 15.31 GiB": both values in the total's unit */
  const pair = (used: number, total: number) => {
    const u = unitOf(total);
    return `${inUnit(used, u, 2)} / ${inUnit(total, u, 2)} ${UNITS[u]}`;
  };
  const bytes = (n: number) => t("stats.bytes", { count: n, n: fmt[0].format(n) });

  const perSec = (n: number) => t("stats.bytesPerSec", { count: Math.round(n), n: fmt[0].format(Math.round(n)) });

  /** "137 days", "3 h 12 min", "12 min"; long=true gives days + hours + minutes */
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
  const barColor = { ok: "bg-primary-500", warning: "bg-warning-border", danger: "bg-danger-border" };
  const textColor = { ok: "", warning: "text-warning", danger: "text-danger" };

  const mem = $derived(stats ? usagePct(stats.memUsed, stats.memTotal) : 0);
  const cpu = $derived(stats?.cpu == null ? null : Math.round(stats.cpu));

  /** Right-aligned: the newest sample is rightmost, older ones go left */
  const spark = $derived.by(() => {
    if (history.length < 2) return null;
    const step = SPARK_W / (HISTORY - 1);
    const x0 = SPARK_W - (history.length - 1) * step;
    const pts = history.map((v, i) => `${(x0 + i * step).toFixed(1)},${(SPARK_H - 1 - (v / 100) * (SPARK_H - 2)).toFixed(1)}`);
    return { line: pts.join(" "), area: `M${x0.toFixed(1)},${SPARK_H} L${pts.join(" L")} L${SPARK_W},${SPARK_H} Z` };
  });

  const users = $derived(stats?.users ?? []);
  const ports = $derived(stats?.ports ?? []);
  const usersTitle = $derived(users.map((u) => `${u.name} (${u.sessions})`).join(", "));

  /** Where the server reaches the service itself: a wildcard address listens on loopback too, others only on their own */
  const reach = (bind: string): string => {
    const host = bind.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
    return ["", "*", "0.0.0.0", "::"].includes(host) ? "127.0.0.1" : host;
  };
  /** The local port the service's -L tunnel listens on, if it is open */
  const forwarded = (p: NonNullable<ServerStats["ports"]>[number]): number | undefined =>
    tunnels.find((f) => f.connId === connId && f.spec.kind === "local" && f.spec.destPort === p.port && f.spec.destHost === reach(p.bind))
      ?.spec.bindPort;

  async function loadTunnels(): Promise<void> {
    const id = connId;
    const list = await api.forwardList().catch((): ActiveForward[] => []);
    if (id === connId) tunnels = list;
  }
  // Another view may stop a tunnel: read again with every measurement while the ports are shown
  $effect(() => {
    void stats;
    if (expanded) void untrack(loadTunnels);
  });

  async function forwardPort(p: NonNullable<ServerStats["ports"]>[number]): Promise<void> {
    const { port } = p;
    if (forwarding === port || forwarded(p) !== undefined) return;
    forwarding = port;
    try {
      // The same port if possible. Below 1024 it needs root on Linux, and it may be in use here: 8080/8443-style, then others
      const candidates = [port, port + 8000, port + 10000, port + 20000].filter((x) => x <= 65535);
      let local = port;
      for (const [i, bindPort] of candidates.entries()) {
        try {
          await startForward(connId, { kind: "local", bindHost: "127.0.0.1", bindPort, destHost: reach(p.bind), destPort: port });
          local = bindPort;
          break;
        } catch (e) {
          if (i === candidates.length - 1 || !/^err\.forward\.(permission|inUse)/.test(String(e))) throw e;
        }
      }
      await loadTunnels();
      toast(t("forwards.started", { addr: `127.0.0.1:${local}` }), "success");
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      if (forwarding === port) forwarding = null;
    }
  }

  async function loadContainers(force = false): Promise<void> {
    if (containersLoading || (!force && containers !== null)) return;
    const id = connId;
    containersLoading = true;
    containersError = null;
    try {
      const list = await api.sshListContainers(id);
      if (id === connId) containers = list;
    } catch (e) {
      if (id === connId) containersError = errorText(e);
    } finally {
      if (id === connId) containersLoading = false;
    }
  }

  async function loadServices(force = false): Promise<void> {
    if (servicesLoading || (!force && services !== null)) return;
    const id = connId;
    servicesLoading = true;
    servicesError = null;
    try {
      const list = await api.sshListServices(id);
      if (id === connId) services = list;
    } catch (e) {
      if (id === connId) servicesError = errorText(e);
    } finally {
      if (id === connId) servicesLoading = false;
    }
  }

  function selectTab(next: PopoverTab): void {
    popoverTab = next;
    if (next === "containers") void loadContainers();
    else if (next === "services") void loadServices();
  }

  /** Horizontal tablist: arrows follow reading direction, Home/End jump to the ends, Enter or Down goes into the panel */
  function tabKey(e: KeyboardEvent, current: PopoverTab): void {
    if (e.isComposing) return;
    if (e.key === "Enter" || e.key === "ArrowDown") {
      e.preventDefault();
      const panel = rootEl?.querySelector<HTMLElement>('[role="tabpanel"]');
      (panel?.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled)") ?? panel)?.focus();
      return;
    }
    const i = STATS_TABS.findIndex((x) => x.id === current);
    const forward = isRtl() ? "ArrowLeft" : "ArrowRight";
    const back = isRtl() ? "ArrowRight" : "ArrowLeft";
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? STATS_TABS.length - 1
          : e.key === forward
            ? (i + 1) % STATS_TABS.length
            : e.key === back
              ? (i - 1 + STATS_TABS.length) % STATS_TABS.length
              : undefined;
    if (next === undefined) return;
    e.preventDefault();
    const target = STATS_TABS[next];
    selectTab(target.id);
    rootEl?.querySelector<HTMLElement>(`[role="tab"][id="${uid}-stats-tab-${target.id}"]`)?.focus();
  }

  const safeArg = (v: string) => (/^[a-zA-Z0-9_.:/@-]+$/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`);

  function runTerminalCmd(cmd: string): void {
    onRunCommand?.(cmd);
    expanded = false;
  }

  function refreshNow(): void {
    if (popoverTab === "containers") {
      void loadContainers(true);
      return;
    }
    if (popoverTab === "services") {
      void loadServices(true);
      return;
    }
    refreshing = true;
    refreshSeq++;
  }

  function handleWindowKey(e: KeyboardEvent): void {
    if (e.isComposing) return;
    // A popover left open in a background tab must not swallow the active tab's Escape
    if (expanded && active && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      // If focus was left in the closed popover, it returns to the toggle button
      const inside = rootEl?.contains(document.activeElement);
      expanded = false;
      if (inside) toggleBtn?.focus();
    }
  }

  function handleWindowPointerDown(e: PointerEvent): void {
    if (expanded && rootEl && !rootEl.contains(e.target as Node)) {
      expanded = false;
    }
  }
</script>

<svelte:window onkeydowncapture={handleWindowKey} onpointerdown={handleWindowPointerDown} />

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
  <div bind:this={rootEl} class="relative shrink-0">
    {#if expanded}
      <div
        class="@container absolute inset-x-2 bottom-full z-40 mb-1.5 max-h-80 max-w-md overflow-y-auto rounded-xl border border-line bg-raised p-3 text-xs text-fg-2"
        style="box-shadow: var(--shadow-pop)"
        role="region"
        aria-label={t("stats.details")}
      >
        <div class="mb-2.5 flex items-center justify-between gap-2 border-b border-hairline pb-2">
          <div class="flex min-w-0 items-center gap-1.5">
            <Icon name="server" size={13} class="text-muted" />
            <span class="truncate font-semibold text-fg-strong">{stats.hostname || t("stats.group")}</span>
            <span class="shrink-0 text-muted">· {stats.cores}c</span>
          </div>
          <div class="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              class="btn-icon size-6"
              aria-label={t("stats.refresh")}
              title={t("stats.refresh")}
              onclick={refreshNow}
            >
              <Icon name="refresh" size={13} class={refreshing || containersLoading || servicesLoading ? "animate-spin" : ""} />
            </button>
            <button
              type="button"
              class="btn-icon size-6"
              aria-label={t("common.close")}
              title={t("common.close")}
              onclick={() => {
                expanded = false;
                toggleBtn?.focus();
              }}
            >
              <Icon name="x" size={13} />
            </button>
          </div>
        </div>

        <div class="mb-2.5 flex items-center gap-1 rounded-lg bg-wash p-0.5" role="tablist" aria-label={t("stats.details")}>
          {#each STATS_TABS as tab (tab.id)}
            <button
              type="button"
              role="tab"
              id="{uid}-stats-tab-{tab.id}"
              aria-selected={popoverTab === tab.id}
              aria-controls="{uid}-stats-tabpanel"
              tabindex={popoverTab === tab.id ? 0 : -1}
              class="flex-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors {popoverTab === tab.id
                ? 'bg-raised text-fg-strong shadow-xs'
                : 'text-muted hover:text-fg'}"
              onclick={() => selectTab(tab.id)}
              onkeydown={(e) => tabKey(e, tab.id)}
            >
              {t(tab.label)}
            </button>
          {/each}
        </div>

        <div id="{uid}-stats-tabpanel" role="tabpanel" tabindex="-1" aria-labelledby="{uid}-stats-tab-{popoverTab}">
        {#if popoverTab === "overview"}
        <div class="grid grid-cols-1 gap-x-4 gap-y-2 @xs:grid-cols-2">
          <div>
            <div class="text-[11px] text-muted">CPU</div>
            <div class="mt-0.5 flex items-baseline gap-2 tabular-nums">
              <span class="font-medium {cpu !== null ? textColor[level(cpu)] : 'text-muted'}">
                {stats.cpu === null ? "—" : pct(stats.cpu, 1)}
              </span>
              <span class="text-[11px] text-muted">
                {t("stats.load1m")}: {fmt[2].format(stats.load1)}
              </span>
            </div>
          </div>

          <div>
            <div class="text-[11px] text-muted">RAM</div>
            <div class="mt-0.5 flex items-center gap-1.5 tabular-nums">
              <span class="font-medium {textColor[level(mem)]}" dir="ltr">{pair(stats.memUsed, stats.memTotal)}</span>
              <span class="text-[11px] {textColor[level(mem)] || 'text-muted'}">({pct(mem)})</span>
            </div>
            <div class="mt-1 h-1 w-full overflow-hidden rounded-full bg-line">
              <div class="h-full rounded-full {barColor[level(mem)]}" style="width: {mem}%"></div>
            </div>
          </div>

          <div>
            <div class="text-[11px] text-muted">{t("stats.network")}</div>
            <div class="mt-0.5 flex items-center gap-2.5 tabular-nums" dir="ltr">
              <span class="inline-flex items-center gap-1">
                <Icon name="arrow-up" size={11} class="text-muted" />{rate(stats.netTx)}
              </span>
              <span class="inline-flex items-center gap-1">
                <Icon name="arrow-up" size={11} class="rotate-180 text-muted" />{rate(stats.netRx)}
              </span>
            </div>
          </div>

          <div>
            <div class="text-[11px] text-muted">{t("stats.uptimeLabel")}</div>
            <div class="mt-0.5 tabular-nums">{uptime(stats.uptime, true)}</div>
          </div>
          <div>
            <div class="text-[11px] text-muted">{t("stats.sshResponse")}</div>
            <div class="mt-0.5 tabular-nums" dir="ltr">{fmt[0].format(responseMs)} ms</div>
          </div>
        </div>

        {#if stats.disks.length}
          <div class="mt-3 border-t border-hairline pt-2">
            <div class="mb-1.5 text-[11px] text-muted">{t("stats.disks")}</div>
            <div class="space-y-1.5">
              {#each stats.disks as d (d.mount)}
                {@const used = usagePct(d.used, d.total)}
                <div class="flex items-center gap-2">
                  <span class="min-w-0 flex-1 truncate font-mono text-[11px] text-fg" dir="ltr">{d.mount}</span>
                  <span class="shrink-0 tabular-nums text-[11px] text-muted" dir="ltr">{pair(d.used, d.total)}</span>
                  <span class="h-1 w-14 shrink-0 overflow-hidden rounded-full bg-line">
                    <span class="block h-full rounded-full {barColor[level(used)]}" style="width: {used}%"></span>
                  </span>
                  <span class="w-9 shrink-0 text-end tabular-nums {textColor[level(used)]}">{pct(used)}</span>
                </div>
              {/each}
            </div>
          </div>
        {/if}

        {#if ports.length}
          <div class="mt-3 border-t border-hairline pt-2">
            <div class="mb-1.5 text-[11px] text-muted">TCP · {t("forwards.kindLocal")}</div>
            <div class="space-y-1">
              {#each ports as p (p.port)}
                {@const local = forwarded(p)}
                <div class="flex items-center gap-2">
                  <span class="shrink-0 font-mono text-[11px] font-medium text-fg" dir="ltr">:{p.port}</span>
                  <span class="min-w-0 flex-1 truncate font-mono text-[11px] text-muted" dir="ltr">
                    {p.process ? `${p.process} (${p.bind})` : p.bind}
                  </span>
                  <button
                    type="button"
                    class="btn btn-xs shrink-0"
                    disabled={forwarding === p.port || local !== undefined}
                    title={t("forwards.start")}
                    onclick={() => void forwardPort(p)}
                  >
                    <Icon name={local !== undefined ? "check" : "link"} size={11} />
                    <span>{local !== undefined ? `127.0.0.1:${local}` : "-L"}</span>
                  </button>
                </div>
              {/each}
            </div>
          </div>
        {/if}

        {#if users.length}
          <div class="mt-3 border-t border-hairline pt-2">
            <div class="mb-1 text-[11px] text-muted">{t("stats.sessions")}</div>
            <div class="flex flex-wrap gap-1.5">
              {#each users as u (u.name)}
                <span class="badge">
                  {u.name}{#if u.sessions > 1}<span class="text-muted tabular-nums">×{u.sessions}</span>{/if}
                </span>
              {/each}
            </div>
          </div>
        {/if}
        {:else if popoverTab === "containers"}
          {#if containersLoading && !containers}
            <div class="flex items-center justify-center gap-1.5 py-6 text-muted">
              <Icon name="refresh" size={13} class="animate-spin" />
              <span>{t("common.loading")}</span>
            </div>
          {:else if containersError}
            <p class="py-4 text-center text-muted">{containersError}</p>
          {:else if !containers?.length}
            <p class="py-4 text-center text-muted">{t("stats.noContainers")}</p>
          {:else}
            <div class="space-y-1.5">
              {#each containers as c (c.id || c.name)}
                {@const rt = c.runtime === "podman" ? "podman" : "docker"}
                {@const running = c.state.toLowerCase() === "running"}
                <div class="flex items-center gap-2 rounded-lg border border-hairline bg-surface/60 px-2 py-1.5">
                  <span
                    class="size-1.5 shrink-0 rounded-full {running ? 'bg-success' : 'bg-muted'}"
                    title={c.state}
                  ></span>
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1.5">
                      <span class="truncate font-mono text-[11px] font-medium text-fg" dir="ltr">{c.name}</span>
                      <span class="shrink-0 rounded bg-wash px-1 text-[10px] uppercase text-muted">{rt}</span>
                    </div>
                    <div class="truncate text-[10px] text-muted" dir="ltr" title="{c.image} · {c.status}">
                      {c.image}{#if c.status} · {c.status}{/if}
                    </div>
                  </div>
                  <div class="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      class="btn btn-xs"
                      disabled={!onRunCommand || !running}
                      title={`${rt} exec -it ${c.name} sh`}
                      onclick={() => runTerminalCmd(`${rt} exec -it ${safeArg(c.name)} sh`)}
                    >
                      <Icon name="terminal" size={11} />
                      <span>{t("stats.shell")}</span>
                    </button>
                    <button
                      type="button"
                      class="btn btn-xs"
                      disabled={!onRunCommand}
                      title={`${rt} logs -f --tail 100 ${c.name}`}
                      onclick={() => runTerminalCmd(`${rt} logs -f --tail 100 ${safeArg(c.name)}`)}
                    >
                      <Icon name="file" size={11} />
                      <span>{t("stats.logs")}</span>
                    </button>
                  </div>
                </div>
              {/each}
            </div>
          {/if}
        {:else if popoverTab === "services"}
          {#if servicesLoading && !services}
            <div class="flex items-center justify-center gap-1.5 py-6 text-muted">
              <Icon name="refresh" size={13} class="animate-spin" />
              <span>{t("common.loading")}</span>
            </div>
          {:else if servicesError}
            <p class="py-4 text-center text-muted">{servicesError}</p>
          {:else if !services?.length}
            <p class="py-4 text-center text-muted">{t("stats.noServices")}</p>
          {:else}
            <div class="space-y-1.5">
              {#each services as s (s.unit)}
                {@const isActive = s.active === "active"}
                {@const isFailed = s.active === "failed"}
                <div class="flex items-center gap-2 rounded-lg border border-hairline bg-surface/60 px-2 py-1.5">
                  <span
                    class="size-1.5 shrink-0 rounded-full {isActive ? 'bg-success' : isFailed ? 'bg-danger' : 'bg-muted'}"
                    title="{s.active} ({s.sub})"
                  ></span>
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1.5">
                      <span class="truncate font-mono text-[11px] font-medium text-fg" dir="ltr">{s.unit}</span>
                      <span class="shrink-0 text-[10px] {isFailed ? 'text-danger' : 'text-muted'}">{s.sub || s.active}</span>
                    </div>
                    {#if s.description}
                      <div class="truncate text-[10px] text-muted" title={s.description}>{s.description}</div>
                    {/if}
                  </div>
                  <button
                    type="button"
                    class="btn btn-xs shrink-0"
                    disabled={!onRunCommand}
                    title={`journalctl -u ${s.unit} -f -n 100`}
                    onclick={() => runTerminalCmd(`journalctl -u ${safeArg(s.unit)} -f -n 100`)}
                  >
                    <Icon name="file" size={11} />
                    <span>{t("stats.logs")}</span>
                  </button>
                </div>
              {/each}
            </div>
          {/if}
        {/if}
        </div>
      </div>
    {/if}

    <div class="flex h-7 shrink-0 items-stretch border-t border-line bg-surface text-[11px] text-fg-2">
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div
        class="flex min-w-0 flex-1 cursor-pointer flex-wrap content-start items-stretch divide-x divide-hairline overflow-hidden whitespace-nowrap [&>*]:flex [&>*]:h-7 [&>*]:shrink-0 [&>*]:items-center [&>*]:gap-1.5 [&>*]:px-2.5"
        role="group"
        aria-label={t("stats.group")}
        onclick={() => (expanded = !expanded)}
      >
      <!-- Items that do not fit wrap to a second line that is clipped, so whole items disappear (in priority order) instead of being cut in half; the details popover lists everything -->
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
        <svg width={SPARK_W} height={SPARK_H} viewBox="0 0 {SPARK_W} {SPARK_H}" class={cpu !== null && level(cpu) !== "ok" ? textColor[level(cpu)] : "text-primary-500"} aria-hidden="true">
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
            class="inline-block min-w-[4ch] text-end tabular-nums {textColor[level(cpu)]}"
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
        <span class="tabular-nums {textColor[level(mem)]}" dir="ltr">{pair(stats.memUsed, stats.memTotal)}</span>
      </span>

      <span title={t("stats.sshResponse")} class="tabular-nums" dir="ltr">
        <span class="sr-only">{t("stats.sshResponse")}</span>SSH {fmt[0].format(responseMs)} ms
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
      <button
        bind:this={toggleBtn}
        type="button"
        class="flex shrink-0 items-center border-s border-hairline px-2 text-muted hover:bg-wash hover:text-fg focus-visible:-outline-offset-2"
        aria-expanded={expanded}
        aria-label={t("stats.toggleDetails")}
        onclick={(e) => {
          e.stopPropagation();
          expanded = !expanded;
        }}
      >
        <Icon name="chevron-down" size={12} class={expanded ? "" : "rotate-180"} />
      </button>
    </div>
  </div>
{/if}
