<script lang="ts">
  import { onMount } from "svelte";
  import { agentReview } from "../lib/agentReview.svelte";
  import { agentName as appName, STATE_PRIORITY, type AgentState, type PaneAgent } from "../lib/agentStatus";
  import {
    app,
    clearAgentStatus,
    focusOtherWaitingWindow,
    isPaneMuted,
    jumpToPane,
    otherAgentCounts,
    otherWaiting,
    paneLabel,
    type Pane,
    type Tab,
  } from "../lib/app.svelte";
  import { closeDrawer } from "../lib/drawer.svelte";
  import { fmtNumber, t } from "../lib/i18n.svelte";
  import { groupProjects, paneContextName, repoChanges, shellDistro, type Project } from "../lib/projects.svelte";
  import AgentPeek from "./AgentPeek.svelte";
  import { openChangesDialog } from "./GitDialogs.svelte";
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
  // Selection follows the pane, not the position: rows re-sort as agent states change
  let selectedId = $state<string | null>(null);
  let stateFilter = $state<"blocked" | "working" | "error" | "done" | null>(null);
  let peek = $state<{ tab: Tab; pane: Pane; anchor: DOMRect | null } | null>(null);

  // Ticker for elapsed times: 1s while any agent is working or waiting (seconds are shown), 15s otherwise;
  // pauses when unfocused, refreshes immediately on focus
  let now = $state(Date.now());
  const hasLiveTimer = $derived(app.tabs.some((tab) => tab.panes.some((p) => p.agent?.state === "working" || p.agent?.state === "blocked")));
  $effect(() => {
    const tick = setInterval(
      () => {
        if (typeof document !== "undefined" && !document.hasFocus()) return;
        now = Date.now();
      },
      hasLiveTimer ? 1_000 : 15_000,
    );
    const onFocus = () => (now = Date.now());
    addEventListener("focus", onFocus);
    return () => {
      clearInterval(tick);
      removeEventListener("focus", onFocus);
    };
  });

  const tabs = $derived(app.order.map((id) => app.tabs.find((x) => x.id === id)).filter((x): x is Tab => !!x));
  const grouped = $derived(groupProjects(tabs));
  const elsewhere = $derived(otherWaiting());
  const otherCounts = $derived(otherAgentCounts());
  const anyElsewhere = $derived(otherCounts.blocked + otherCounts.working + otherCounts.error + otherCounts.done);

  const projectByPane = $derived.by(() => {
    const map = new Map<string, Project>();
    for (const g of [...grouped.projects, ...grouped.other]) {
      for (const r of g.rows) map.set(r.pane.id, g);
    }
    return map;
  });

  const allRows = $derived.by((): CockpitRow[] => {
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

  const rows = $derived(stateFilter ? allRows.filter((r) => r.agent.state === stateFilter) : allRows);

  const selectedIdx = $derived(Math.max(0, rows.findIndex((r) => r.pane.id === selectedId)));
  const select = (i: number) => (selectedId = rows[i]?.pane.id ?? null);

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
      select(Math.min(rows.length - 1, selectedIdx + 1));
      scrollSelectedIntoView();
    } else if (e.key === "ArrowUp" || e.key === "k") {
      if (!rows.length) return;
      e.preventDefault();
      select(Math.max(0, selectedIdx - 1));
      scrollSelectedIntoView();
    } else if (e.key === "Home") {
      if (!rows.length) return;
      e.preventDefault();
      select(0);
      scrollSelectedIntoView();
    } else if (e.key === "End") {
      if (!rows.length) return;
      e.preventDefault();
      select(rows.length - 1);
      scrollSelectedIntoView();
    } else if (e.key === "Enter" && activeRow) {
      e.preventDefault();
      jump(activeRow);
    } else if (e.key === " " && activeRow) {
      e.preventDefault();
      openPeek(activeRow);
    } else if (e.key === "d" && activeRow) {
      const rev = agentReview(activeRow.pane.id);
      if (rev) {
        e.preventDefault();
        openChangesDialog({
          root: rev.root,
          distro: rev.distro,
          name: activeRow.project?.name ?? paneContextName(activeRow.tab, activeRow.pane),
          agentPane: { paneId: activeRow.pane.id, termId: activeRow.pane.termId ?? null, label: displayName(activeRow) },
          review: { base: rev.base, paths: rev.paths },
        });
      }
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
  {#if allRows.length > 1 || stateFilter}
    <div class="flex flex-wrap items-center gap-1 border-b border-line px-2 py-1.5" role="group" aria-label={t("sidebar.filterStatus")}>
      {#each [
        { state: "blocked" as const, dot: "bg-primary-strong" },
        { state: "working" as const, dot: "bg-info-border" },
        { state: "error" as const, dot: "bg-danger-border" },
        { state: "done" as const, dot: "bg-success" },
      ] as chip (chip.state)}
        {@const active = stateFilter === chip.state}
        {@const count = allRows.filter((r) => r.agent.state === chip.state).length}
        {#if count > 0 || active}
          <button
            type="button"
            class="inline-flex h-5 items-center gap-1 rounded-full border px-2 text-[11px] transition-colors {active
              ? 'border-primary-500/40 bg-accent-soft font-medium text-fg'
              : 'border-line bg-transparent text-muted hover:bg-wash hover:text-fg'}"
            aria-pressed={active}
            onclick={() => (stateFilter = active ? null : chip.state)}
          >
            <span class="size-1.5 shrink-0 rounded-full {chip.dot}" aria-hidden="true"></span>
            <span>{t(`status.agent.${chip.state}`)}</span>
            <span class="text-[10px] tabular-nums opacity-80">{count}</span>
          </button>
        {/if}
      {/each}
    </div>
  {/if}

  <div
    bind:this={listbox}
    role="listbox"
    tabindex="0"
    aria-label={t("drawer.cockpitTitle")}
    aria-activedescendant={activeDescendant}
    data-agent-cockpit
    class="group/list min-h-0 flex-1 overflow-y-auto p-1.5 focus-visible:outline-none"
    onkeydown={onListKey}
  >
    {#if rows.length}
      {#each rows as row, i (row.pane.id)}
        {@const selected = i === selectedIdx}
        {@const review = agentReview(row.pane.id)}
        {@const changes = row.project?.cwd ? repoChanges(row.project.cwd, shellDistro(row.project.shell ?? null)) : null}
        {@const totalFiles = changes ? changes.files + changes.untracked : 0}
        {@const hasDiff = !!changes && (changes.insertions > 0 || changes.deletions > 0 || totalFiles > 0)}
        {@const muted = isPaneMuted(row.tab, row.pane)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <div
          id={optionId(row.pane.id)}
          role="option"
          tabindex="-1"
          aria-selected={selected}
          data-cockpit-row
          class="group mb-0.5 flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-sm {selected
            ? 'bg-wash ring-1 ring-primary-500/40 ring-inset group-focus-visible/list:ring-primary-500'
            : 'hover:bg-wash/60'}"
          onclick={() => {
            select(i);
            jump(row);
          }}
        >
          <span class="mt-0.5 flex shrink-0 items-center">
            <StatusDot state={row.agent.state} kind={row.agent.kind} source={row.agent.source} animate={row.agent.state === "working"} />
          </span>
          <div class="min-w-0 flex-1">
            <div class="flex items-baseline gap-1.5">
              <span class="truncate text-[13px] font-medium text-fg">{displayName(row)}</span>
              <span class="shrink-0 text-[11px] {TEXT[row.agent.state]}" aria-hidden="true">{statusLabel(row.agent)}</span>
              {#if row.pane.unread}
                <span class="size-1.5 shrink-0 self-center rounded-full bg-primary-500" title={t("sidebar.unread")} aria-hidden="true"></span>
                <span class="sr-only">{t("sidebar.unread")}</span>
              {/if}
              {#if muted}
                <span class="shrink-0 self-center text-muted" title={t("sidebar.muted")}>
                  <Icon name="volume-x" size={11} />
                  <span class="sr-only">{t("sidebar.muted")}</span>
                </span>
              {/if}
              <span class="ms-auto shrink-0 font-mono text-[11px] text-muted tabular-nums">{elapsed(row.agent.since)}</span>
            </div>
            <div class="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-muted">
              <span class="min-w-0 truncate">{row.project?.name ?? paneContextName(row.tab, row.pane)}</span>
              {#if row.project?.branch}
                <span dir="ltr" class="flex max-w-[50%] min-w-0 shrink items-center gap-0.5 font-mono">
                  <Icon name="git-branch" size={10} class="shrink-0" />
                  <span class="truncate">{row.project.branch}</span>
                </span>
              {/if}
              {#if review}
                {@const revTitle = t("git.reviewDeltaTitle", { files: review.files, insertions: review.insertions, deletions: review.deletions })}
                <button
                  type="button"
                  tabindex="-1"
                  dir="ltr"
                  class="ms-auto inline-flex shrink-0 items-center gap-1 rounded border border-line bg-surface px-1 py-px font-mono text-[10px] tabular-nums hover:bg-wash"
                  title={revTitle}
                  aria-label={revTitle}
                  data-cockpit-diff
                  onclick={(e) => {
                    e.stopPropagation();
                    openChangesDialog({
                      root: review.root,
                      distro: review.distro,
                      name: row.project?.name ?? paneContextName(row.tab, row.pane),
                      agentPane: { paneId: row.pane.id, termId: row.pane.termId ?? null, label: displayName(row) },
                      review: { base: review.base, paths: review.paths },
                    });
                  }}
                >
                  {#if review.insertions || review.deletions}
                    <span class="text-success">+{review.insertions}</span>
                    <span class="text-danger">−{review.deletions}</span>
                  {:else}
                    <span>{t("git.fileCount", { count: review.files })}</span>
                  {/if}
                </button>
              {:else if hasDiff && changes}
                <span dir="ltr" class="ms-auto inline-flex shrink-0 items-center gap-0.5 font-mono tabular-nums" data-cockpit-diff>
                  {#if changes.insertions || changes.deletions}
                    <span class="text-success">+{changes.insertions}</span>
                    <span class="text-danger">−{changes.deletions}</span>
                  {:else}
                    <span>{t("git.fileCount", { count: totalFiles })}</span>
                  {/if}
                </span>
              {/if}
            </div>
            {#if row.agent.msg}
              <p class="mt-0.5 truncate text-[11px] text-subtle" title={row.agent.msg}>{row.agent.msg}</p>
            {/if}
          </div>
          <div class="mt-0.5 flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              tabindex="-1"
              aria-hidden="true"
              class="btn-icon size-6 shrink-0 {selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}"
              title={t("drawer.cockpitPeek")}
              onclick={(e) => {
                e.stopPropagation();
                select(i);
                openPeek(row, e.currentTarget.closest<HTMLElement>("[data-cockpit-row]"));
              }}
            >
              <Icon name="eye" size={13} />
            </button>
            {#if row.agent.state !== "idle"}
              <button
                type="button"
                tabindex="-1"
                aria-hidden="true"
                class="btn-icon size-6 shrink-0 {selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}"
                title={t("sidebar.clearAgentStatus")}
                onclick={(e) => {
                  e.stopPropagation();
                  clearAgentStatus(row.pane);
                }}
              >
                <Icon name="x" size={12} />
              </button>
            {/if}
          </div>
        </div>
      {/each}
    {:else if stateFilter}
      <!-- The chosen state has no agents left (its chip above clears it): not "no active agents" while others run -->
      <p class="px-4 py-8 text-center text-sm text-muted">{t("drawer.cockpitNoMatch")}</p>
    {:else if anyElsewhere}
      <div class="flex flex-col items-center justify-center gap-1.5 px-4 py-8 text-center">
        <Icon name="monitors" size={18} class="text-muted" />
        <p class="text-sm font-medium text-fg">{t("sidebar.inOtherWindow")}</p>
        <p class="text-xs text-muted">{t("sidebar.waitingElsewhere", { count: anyElsewhere })}</p>
      </div>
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
