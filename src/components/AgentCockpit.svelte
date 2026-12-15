<script lang="ts">
  import { onMount } from "svelte";
  import { agentName as appName, STATE_PRIORITY, type AgentState, type PaneAgent } from "../lib/agentStatus";
  import { app, focusOtherWaitingWindow, jumpToPane, otherWaiting, paneLabel, type Pane, type Tab } from "../lib/app.svelte";
  import { closeDrawer } from "../lib/drawer.svelte";
  import { fmtNumber, t } from "../lib/i18n.svelte";
  import { groupProjects, repoChanges, shellDistro, type Project } from "../lib/projects.svelte";
  import AgentPeek from "./AgentPeek.svelte";
  import Icon from "./Icon.svelte";
  import StatusDot from "./StatusDot.svelte";

  let { onclose = () => closeDrawer() }: { onclose?: () => void } = $props();

  const uid = $props.id();
  const TEXT: Record<AgentState, string> = {
    blocked: "text-link",
    working: "text-info",
    done: "text-success",
    error: "text-danger",
    idle: "text-muted",
  };

  interface CockpitRow {
    tab: Tab;
    pane: Pane;
    agent: PaneAgent;
    project: Project | null;
  }

  let listbox = $state<HTMLElement>();
  let selectedIdx = $state(0);
  let peek = $state<{ tab: Tab; pane: Pane; anchor: DOMRect | null } | null>(null);

  // Ticker for elapsed times
  let now = $state(Date.now());
  $effect(() => {
    const tick = setInterval(() => (now = Date.now()), 15_000);
    return () => clearInterval(tick);
  });

  const tabs = $derived(app.order.map((id) => app.tabs.find((x) => x.id === id)).filter((x): x is Tab => !!x));
  const grouped = $derived(groupProjects(tabs));
  const elsewhere = $derived(otherWaiting());

  const projectByPane = $derived.by(() => {
    const map = new Map<string, Project>();
    for (const g of [...grouped.projects, ...grouped.other]) {
      for (const r of g.rows) map.set(r.pane.id, g);
    }
    return map;
  });

  const rows = $derived.by((): CockpitRow[] => {
    const list: CockpitRow[] = [];
    for (const tab of tabs) {
      for (const pane of tab.panes) {
        if (!pane.agent) continue;
        list.push({ tab, pane, agent: pane.agent, project: projectByPane.get(pane.id) ?? null });
      }
    }
    return list.sort((a, b) => {
      const pa = STATE_PRIORITY.indexOf(a.agent.state);
      const pb = STATE_PRIORITY.indexOf(b.agent.state);
      if (pa !== pb) return pa - pb;
      // Longest waiting first for blocked; newest first for others
      return a.agent.state === "blocked" ? a.agent.since - b.agent.since : b.agent.since - a.agent.since;
    });
  });

  // Clamp selection when rows shrink or change
  $effect(() => {
    if (rows.length === 0) selectedIdx = 0;
    else if (selectedIdx >= rows.length) selectedIdx = rows.length - 1;
  });

  const activeRow = $derived(rows[selectedIdx] ?? null);
  const optionId = (paneId: string) => `${uid}-opt-${paneId}`;
  const activeDescendant = $derived(activeRow ? optionId(activeRow.pane.id) : undefined);

  const displayName = (r: CockpitRow): string => appName(r.agent.app) ?? paneLabel(r.tab, r.pane);
  const statusLabel = (a: PaneAgent): string =>
    t(a.state === "blocked" && a.kind ? `status.agentKind.${a.kind}` : `status.agent.${a.state}`);

  function elapsed(since: number): string {
    const s = Math.max(0, Math.floor((now - since) / 1000));
    const unit = (n: number, u: "second" | "minute" | "hour" | "day") => fmtNumber(n, { style: "unit", unit: u, unitDisplay: "narrow" });
    if (s < 60) return unit(s, "second");
    if (s < 3600) return unit(Math.floor(s / 60), "minute");
    if (s < 86400) return unit(Math.floor(s / 3600), "hour");
    return unit(Math.floor(s / 86400), "day");
  }

  function jump(r: CockpitRow): void {
    peek = null;
    jumpToPane(r.tab, r.pane, true);
    closeDrawer(false);
  }

  function openPeek(r: CockpitRow, anchorEl?: HTMLElement | null): void {
    if (peek?.pane.id === r.pane.id) {
      peek = null;
      listbox?.focus();
      return;
    }
    const el = anchorEl ?? (listbox?.querySelector<HTMLElement>(`#${CSS.escape(optionId(r.pane.id))}`) ?? null);
    peek = { tab: r.tab, pane: r.pane, anchor: el?.getBoundingClientRect() ?? null };
  }

  function scrollSelectedIntoView(): void {
    const row = rows[selectedIdx];
    if (!row) return;
    listbox?.querySelector<HTMLElement>(`#${CSS.escape(optionId(row.pane.id))}`)?.scrollIntoView?.({ block: "nearest" });
  }

  function onListKey(e: KeyboardEvent): void {
    if (peek) return;
    if (e.key === "ArrowDown" || e.key === "j") {
      if (!rows.length) return;
      e.preventDefault();
      selectedIdx = Math.min(rows.length - 1, selectedIdx + 1);
      scrollSelectedIntoView();
    } else if (e.key === "ArrowUp" || e.key === "k") {
      if (!rows.length) return;
      e.preventDefault();
      selectedIdx = Math.max(0, selectedIdx - 1);
      scrollSelectedIntoView();
    } else if (e.key === "Home") {
      if (!rows.length) return;
      e.preventDefault();
      selectedIdx = 0;
      scrollSelectedIntoView();
    } else if (e.key === "End") {
      if (!rows.length) return;
      e.preventDefault();
      selectedIdx = rows.length - 1;
      scrollSelectedIntoView();
    } else if (e.key === "Enter" && activeRow) {
      e.preventDefault();
      jump(activeRow);
    } else if (e.key === " " && activeRow) {
      e.preventDefault();
      openPeek(activeRow);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onclose();
    }
  }

  onMount(() => {
    listbox?.focus();
  });
</script>

<div class="flex min-h-0 flex-1 flex-col">
  {#if elsewhere}
    <div class="border-b border-line px-2 py-1.5">
      <button
        type="button"
        class="flex w-full items-center gap-1.5 rounded-md bg-wash px-2 py-1 text-start text-xs text-fg hover:bg-wash/80"
        title={t("sidebar.focusOtherWindow")}
        onclick={() => focusOtherWaitingWindow()}
      >
        <StatusDot state="blocked" animate={false} />
        <span class="min-w-0 flex-1 truncate">{t("sidebar.waitingElsewhere", { count: elsewhere })}</span>
      </button>
    </div>
  {/if}

  <div
    bind:this={listbox}
    role="listbox"
    tabindex="0"
    aria-label={t("drawer.cockpitTitle")}
    aria-activedescendant={activeDescendant}
    data-agent-cockpit
    class="min-h-0 flex-1 overflow-y-auto p-1.5 focus:outline-none"
    onkeydown={onListKey}
  >
    {#if rows.length}
      {#each rows as row, i (row.pane.id)}
        {@const selected = i === selectedIdx}
        {@const changes = row.project?.cwd ? repoChanges(row.project.cwd, shellDistro(row.project.shell ?? null)) : null}
        {@const hasDiff = !!changes && (changes.insertions > 0 || changes.deletions > 0)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <div
          id={optionId(row.pane.id)}
          role="option"
          tabindex="-1"
          aria-selected={selected}
          data-cockpit-row
          class="group mb-0.5 flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-sm {selected
            ? 'bg-wash ring-1 ring-primary-500/40 ring-inset'
            : 'hover:bg-wash/60'}"
          onclick={() => {
            selectedIdx = i;
            jump(row);
          }}
        >
          <span class="mt-0.5 flex shrink-0 items-center">
            <StatusDot state={row.agent.state} kind={row.agent.kind} source={row.agent.source} animate={row.agent.state === "working"} />
          </span>
          <div class="min-w-0 flex-1">
            <div class="flex items-baseline gap-1.5">
              <span class="truncate text-[13px] font-medium text-fg">{displayName(row)}</span>
              <span class="shrink-0 text-[11px] {TEXT[row.agent.state]}">{statusLabel(row.agent)}</span>
              <span class="ms-auto shrink-0 font-mono text-[11px] text-muted tabular-nums">{elapsed(row.agent.since)}</span>
            </div>
            <div class="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-muted">
              <span class="truncate">{row.project?.name ?? row.tab.title}</span>
              {#if row.project?.branch}
                <span dir="ltr" class="flex min-w-0 shrink items-center gap-0.5 font-mono">
                  <Icon name="git-branch" size={10} class="shrink-0" />
                  <span class="truncate">{row.project.branch}</span>
                </span>
              {/if}
              {#if hasDiff && changes}
                <span dir="ltr" class="ms-auto shrink-0 font-mono tabular-nums" data-cockpit-diff>
                  +{changes.insertions} −{changes.deletions}
                </span>
              {/if}
            </div>
            {#if row.agent.msg}
              <p class="mt-0.5 truncate text-[11px] text-subtle" title={row.agent.msg}>{row.agent.msg}</p>
            {/if}
          </div>
          <button
            type="button"
            tabindex="-1"
            class="btn-icon mt-0.5 size-6 shrink-0 opacity-0 group-hover:opacity-100 {selected ? 'opacity-100' : ''}"
            aria-label={t("drawer.cockpitPeek")}
            title={t("drawer.cockpitPeek")}
            onclick={(e) => {
              e.stopPropagation();
              selectedIdx = i;
              openPeek(row, e.currentTarget.closest<HTMLElement>("[data-cockpit-row]"));
            }}
          >
            <Icon name="eye" size={13} />
          </button>
        </div>
      {/each}
    {:else}
      <div class="flex flex-col items-center justify-center gap-1.5 px-4 py-8 text-center">
        <Icon name="activity" size={18} class="text-muted" />
        <p class="text-sm font-medium text-fg">{t("drawer.cockpitEmpty")}</p>
        <p class="text-xs text-muted">{t("drawer.cockpitEmptyHint")}</p>
      </div>
    {/if}
  </div>

  <footer class="flex h-7 shrink-0 items-center border-t border-line bg-surface px-2.5 text-[11px] text-muted">
    <span class="truncate">{t("drawer.cockpitHint")}</span>
  </footer>
</div>

{#if peek}
  <AgentPeek
    tab={peek.tab}
    pane={peek.pane}
    anchor={peek.anchor}
    onclose={() => {
      peek = null;
      listbox?.focus();
    }}
    onjump={() => {
      const target = peek;
      peek = null;
      if (target) {
        jumpToPane(target.tab, target.pane, true);
        closeDrawer(false);
      }
    }}
  />
{/if}
