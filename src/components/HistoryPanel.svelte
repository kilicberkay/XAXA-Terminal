<script lang="ts">
  import { onMount } from "svelte";
  import { canRestore, clearHistory, history, loadHistory, restore, unloadHistory, type HistoryEvent } from "../lib/history.svelte";
  import { fold } from "../lib/fold";
  import { fmtDate, locale, t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import RestoreDialog from "./RestoreDialog.svelte";

  const FILTERS = ["all", "conn", "hosts", "snippets", "files", "settings", "tabs", "alerts"] as const;
  type Filter = (typeof FILTERS)[number];
  const FILTER_LABEL: Record<Filter, string> = {
    all: "history.filterAll",
    conn: "history.filterConn",
    hosts: "history.filterHosts",
    snippets: "history.filterSnippets",
    files: "history.filterFiles",
    settings: "history.filterSettings",
    tabs: "history.filterTabs",
    alerts: "history.filterAlerts",
  };
  const RANGES = ["today", "7", "30", "all"] as const;
  type Range = (typeof RANGES)[number];
  const RANGE_LABEL: Record<Range, string> = {
    today: "history.rangeToday",
    "7": "history.range7",
    "30": "history.range30",
    all: "history.rangeAll",
  };
  const PAGE = 200;
  const DAY = 86_400_000;

  /** Filter group and icon of an event type */
  function kindOf(type: string): { filter: Filter; icon: IconName } {
    if (type.startsWith("conn.")) return { filter: "conn", icon: type === "conn.open" ? "plug" : "unplug" };
    if (type.startsWith("profile.") || type.startsWith("group.") || type === "hosts.import" || type === "vault.import")
      return { filter: "hosts", icon: "server" };
    if (type.startsWith("snippet.")) return { filter: "snippets", icon: "terminal" };
    if (type.startsWith("transfer.")) return { filter: "files", icon: type === "transfer.fail" ? "alert" : "check" };
    if (type === "file.edit") return { filter: "files", icon: "edit" };
    if (type.startsWith("settings.") || type === "vault.export" || type === "vault.lock") return { filter: "settings", icon: "settings" };
    if (type === "tab.close") return { filter: "tabs", icon: "x" };
    if (type === "alert") return { filter: "alerts", icon: "alert" };
    return { filter: "all", icon: "refresh" };
  }

  const uid = $props.id();
  let query = $state("");
  let filter = $state<Filter>("all");
  let range = $state<Range>("all");
  let limit = $state(PAGE);
  let loadError = $state("");
  let confirmClear = $state(false);
  let busy = $state(false);
  /** The event whose Restore was clicked, waiting for confirmation */
  let pending = $state<HistoryEvent | null>(null);
  let confirmRestore = $state(false);
  let now = $state(Date.now());

  onMount(() => {
    loadHistory().catch((e) => (loadError = errorText(e)));
    const tick = setInterval(() => (now = Date.now()), 60_000);
    return () => {
      clearInterval(tick);
      unloadHistory();
    };
  });

  const startOfDay = (ms: number): number => new Date(ms).setHours(0, 0, 0, 0);

  // A transfer batch (count set) has its own counted text; a single transfer keeps "Transfer finished: name"
  const text = (e: HistoryEvent): string =>
    t(`history.ev.${e.type}${e.count && e.type.startsWith("transfer.") ? "Many" : ""}`, { name: e.label || (e.type.startsWith("group.") ? t("history.noGroup") : ""), count: e.count ?? 0 });
  const restoredIds = $derived(new Set(history.events.flatMap((x) => (x.type === "history.restore" && x.ref ? [x.ref] : []))));

  const matches = $derived.by(() => {
    const q = fold(query.trim());
    const since = range === "all" ? 0 : range === "today" ? startOfDay(now) : now - Number(range) * DAY;
    return history.events
      .filter(
        (e) =>
          e.at >= since &&
          (filter === "all" || kindOf(e.type).filter === filter) &&
          (!q || fold(`${text(e)} ${e.target ?? ""}`).includes(q)),
      )
      .reverse();
  });

  /** Newest first, grouped by calendar day */
  const days = $derived.by(() => {
    const out: { day: number; events: HistoryEvent[] }[] = [];
    for (const e of matches.slice(0, limit)) {
      const day = startOfDay(e.at);
      if (out.at(-1)?.day !== day) out.push({ day, events: [] });
      out.at(-1)!.events.push(e);
    }
    return out;
  });

  function dayTitle(day: number): string {
    const today = startOfDay(now);
    if (day === today) return t("history.today");
    if (day === startOfDay(today - 1)) return t("history.yesterday");
    return fmtDate(day, { dateStyle: "medium" });
  }

  const rtf = $derived(new Intl.RelativeTimeFormat(locale(), { numeric: "auto" }));

  function ago(at: number): string {
    const s = Math.round((at - now) / 1000);
    if (Math.abs(s) < 60) return rtf.format(0, "second");
    if (Math.abs(s) < 3600) return rtf.format(Math.round(s / 60), "minute");
    if (Math.abs(s) < 86400) return rtf.format(Math.round(s / 3600), "hour");
    return rtf.format(Math.round(s / 86400), "day");
  }

  /** Line stats of a file edit (or file restore) while its version is kept */
  const fileStats = (e: HistoryEvent) => (e.restore?.kind === "fileVersion" ? history.versions[e.restore.versionId] : undefined);

  function askRestore(e: HistoryEvent): void {
    pending = e;
    confirmRestore = true;
  }

  /** Taking the event first: a second click before the dialog closes finds none */
  function confirmPending(): void {
    const e = pending;
    pending = null;
    confirmRestore = false;
    if (e) void doRestore(e);
  }

  async function doRestore(e: HistoryEvent): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      await restore(e);
    } catch (err) {
      toast(errorText(err), "error");
    } finally {
      busy = false;
    }
  }

  async function doClear(): Promise<void> {
    confirmClear = false;
    try {
      await clearHistory();
      toast(t("history.cleared"), "success");
    } catch (err) {
      toast(errorText(err), "error");
    }
  }
</script>

<div class="flex h-full min-h-0 flex-col text-sm">
  <div class="space-y-2 border-b border-line p-2.5">
    <div class="relative">
      <Icon name="search" size={12} class="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
      <input
        type="search"
        class="field field-sm ps-7"
        placeholder={t("history.search")}
        aria-label={t("history.search")}
        bind:value={query}
        oninput={() => (limit = PAGE)}
      />
    </div>
    <div class="flex items-center gap-1.5">
      <select
        class="field field-sm min-w-0 flex-1"
        aria-label={t("history.filters")}
        bind:value={filter}
        onchange={() => (limit = PAGE)}
      >
        {#each FILTERS as f (f)}<option value={f}>{t(FILTER_LABEL[f])}</option>{/each}
      </select>
      <select
        class="field field-sm min-w-0 flex-1"
        aria-label={t("history.range")}
        bind:value={range}
        onchange={() => (limit = PAGE)}
      >
        {#each RANGES as r (r)}<option value={r}>{t(RANGE_LABEL[r])}</option>{/each}
      </select>
      <button
        type="button"
        class="btn-icon size-7 shrink-0 hover:text-danger"
        aria-label={t("history.clear")}
        title={t("history.clear")}
        disabled={!history.events.length}
        onclick={() => (confirmClear = true)}
      >
        <Icon name="trash" size={14} />
      </button>
    </div>
  </div>

  <div class="min-h-0 flex-1 overflow-y-auto p-1">
    {#if loadError && !history.events.length}
      <div class="empty">
        <Icon name="alert" size={20} class="mb-2 text-danger opacity-80" />
        <p class="text-xs text-danger" role="alert">{t("history.loadFailed", { error: loadError })}</p>
      </div>
    {:else if !history.loaded}
      <p class="empty" role="status">{t("common.loading")}</p>
    {:else if !history.events.length}
      <div class="empty">
        <Icon name="clock" size={20} class="mb-2 opacity-50" />
        <p class="text-xs text-muted">{t("history.empty")}</p>
      </div>
    {:else if !matches.length}
      <div class="empty">
        <Icon name="search" size={20} class="mb-2 opacity-50" />
        <p class="text-xs text-muted">{t("history.noMatch")}</p>
      </div>
    {:else}
      {#each days as d (d.day)}
        <section aria-labelledby="{uid}-d{d.day}">
          <h3 id="{uid}-d{d.day}" class="px-2 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-muted">{dayTitle(d.day)}</h3>
          <ul>
            {#each d.events as e (e.id)}
              {@const k = kindOf(e.type)}
              {@const stats = fileStats(e)}
              <li class="flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-wash">
                <Icon name={k.icon} size={13} class="mt-0.5 shrink-0 {e.type === 'alert' || e.type === 'transfer.fail' ? 'text-danger' : 'text-muted'}" />
                <div class="min-w-0 flex-1">
                  <p class="break-words text-fg">{text(e)}</p>
                  {#if e.target}<p class="truncate font-mono text-[11px] text-muted" dir="ltr" title={e.target}>{e.target}</p>{/if}
                  {#if stats}
                    <!-- 0/0: only line endings or the BOM changed; "+0 −0 lines" says nothing -->
                    {#if stats.added || stats.removed}
                      <p class="text-[11px] text-muted tabular-nums">{t("history.lines", { added: stats.added, removed: stats.removed })}</p>
                    {/if}
                  {:else if e.restore?.kind === "fileVersion"}
                    <!-- Also said here: the disabled Restore's tooltip is not reachable by keyboard -->
                    <p class="text-[11px] text-muted">{t("history.versionGone")}</p>
                  {:else if e.tooLarge}
                    <p class="text-[11px] text-muted">{t("history.versionTooLarge")}</p>
                  {/if}
                  <time class="text-[11px] text-muted" datetime={new Date(e.at).toISOString()} title={fmtDate(e.at, { dateStyle: "medium", timeStyle: "medium" })}
                    >{ago(e.at)}</time
                  >
                </div>
                {#if e.restore && restoredIds.has(e.id)}
                  <span class="shrink-0 text-[11px] text-muted">{t("history.restored")}</span>
                {:else if e.restore}
                  <!-- Not restored yet (restoredIds): canRestore needs no list, scanning it per row froze long histories -->
                  {@const restorable = canRestore(e, [])}
                  <button
                    type="button"
                    class="btn btn-xs shrink-0"
                    disabled={busy || !restorable}
                    title={restorable
                      ? undefined
                      : t(e.restore.kind === "fileVersion" ? "history.versionGone" : "history.restoreUnavailable")}
                    aria-label={t("history.restoreFor", { name: text(e) })}
                    onclick={() => askRestore(e)}>{t("history.restore")}</button
                  >
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {/each}
      {#if matches.length > limit}
        <div class="p-2 text-center">
          <button type="button" class="btn btn-ghost btn-xs" onclick={() => (limit += PAGE)}>
            {t("history.showMore", { count: matches.length - limit })}
          </button>
        </div>
      {/if}
    {/if}
  </div>
</div>

<RestoreDialog bind:open={confirmRestore} event={pending} onconfirm={confirmPending} onclose={() => (pending = null)} />

<ConfirmDialog bind:open={confirmClear} title={t("history.clearTitle")} action={t("history.clearConfirm")} onconfirm={doClear}>
  <p class="text-fg-2">{t("history.clearBody")}</p>
</ConfirmDialog>
