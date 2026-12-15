<script lang="ts">
  import type { AgentState, PaneAgent } from "../lib/agentStatus";
  import { tabAgentState } from "../lib/agentStatus";
  import { app, focusedPane, otherWaiting, paneLabel, revealPane, type Pane, type Tab } from "../lib/app.svelte";
  import { fold } from "../lib/fold";
  import { isRtl, t } from "../lib/i18n.svelte";
  import { keyLabel, shortcut } from "../lib/settings.svelte";
  import ContextMenu, { type MenuItem } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import StatusDot from "./StatusDot.svelte";

  /** narrow: the second line (status and message) is hidden */
  let { narrow = false }: { narrow?: boolean } = $props();

  const WAITING_MAX = 3;
  const TEXT: Record<AgentState, string> = {
    blocked: "text-link",
    working: "text-info",
    done: "text-success",
    error: "text-danger",
    idle: "text-muted",
  };

  let filter = $state("");
  // shortcut: collapse state lives only as long as the view (tab ids change across restarts), persist it with Phase 3 project keys
  let collapsed = $state<Record<string, boolean>>({});
  let menu = $state<{ x: number; y: number; items: MenuItem[]; trigger: HTMLElement | null } | null>(null);
  let root = $state<HTMLElement>();

  const tabs = $derived(app.order.map((id) => app.tabs.find((x) => x.id === id)).filter((x): x is Tab => !!x));
  const waiting = $derived(tabs.flatMap((tab) => tab.panes.filter((p) => p.agent?.state === "blocked").map((pane) => ({ tab, pane }))));
  const elsewhere = $derived(otherWaiting());
  const hasAgents = $derived(tabs.some((tab) => tab.panes.some((p) => p.agent)) || elsewhere > 0);
  const nextKey = $derived(shortcut("nextWaitingAgent"));

  const agentName = (tab: Tab, pane: Pane): string => pane.agent?.app ?? paneLabel(tab, pane);
  const statusText = (a: PaneAgent): string =>
    t(a.state === "blocked" && a.kind ? `status.agentKind.${a.kind}` : `status.agent.${a.state}`);

  /** Tabs in tab bar order with their agent panes; a filter keeps tabs whose title matches, else the matching agent panes */
  const groups = $derived.by(() => {
    const q = fold(filter.trim());
    return tabs.flatMap((tab) => {
      const agents = tab.panes.filter((p) => p.agent);
      const plain = tab.panes.length - agents.length;
      if (!q || fold(tab.title).includes(q)) return [{ tab, agents, plain }];
      const hits = agents.filter((p) =>
        fold(`${agentName(tab, p)} ${statusText(p.agent!)} ${t(`status.agent.${p.agent!.state}`)}`).includes(q),
      );
      return hits.length ? [{ tab, agents: hits, plain: 0 }] : [];
    });
  });

  function showTab(tab: Tab): void {
    const pane = focusedPane(tab) ?? tab.panes[0];
    if (pane) revealPane(tab, pane);
  }

  function openMenu(tab: Tab, x: number, y: number, trigger: HTMLElement | null = null): void {
    menu = {
      x,
      y,
      trigger,
      items: [
        { label: t("sidebar.show"), icon: "eye", run: () => showTab(tab) },
        {
          label: t("sidebar.muteAgent"),
          icon: "volume-x",
          checked: !!tab.muted,
          toggle: true,
          run: () => (tab.muted = !tab.muted),
        },
      ],
    };
  }

  function menuAt(tab: Tab, el: HTMLElement): void {
    const r = el.getBoundingClientRect();
    openMenu(tab, isRtl() ? r.right - 24 : r.left + 24, r.bottom, el);
  }

  /** Arrow keys, Home and End move between every row of the view (Tab still reaches each one) */
  function moveFocus(e: KeyboardEvent): boolean {
    const rows = [...(root?.querySelectorAll<HTMLElement>("[data-row], [data-header]") ?? [])];
    const i = rows.indexOf(e.currentTarget as HTMLElement);
    const next =
      e.key === "ArrowDown" ? rows[i + 1] : e.key === "ArrowUp" ? rows[i - 1] : e.key === "Home" ? rows[0] : e.key === "End" ? rows.at(-1) : undefined;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return false;
    e.preventDefault();
    next?.focus();
    return true;
  }

  function headerKey(e: KeyboardEvent & { currentTarget: HTMLElement }, tab: Tab, expanded: boolean): void {
    if (moveFocus(e)) return;
    const back = isRtl() ? "ArrowRight" : "ArrowLeft";
    const forward = isRtl() ? "ArrowLeft" : "ArrowRight";
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      menuAt(tab, e.currentTarget);
    } else if (e.key === back && expanded && !filter.trim()) {
      e.preventDefault();
      collapsed[tab.id] = true;
    } else if (e.key === forward && !expanded) {
      e.preventDefault();
      collapsed[tab.id] = false;
    } else if (e.key === forward) {
      // Already open: into its first child
      e.preventDefault();
      const rows = [...(root?.querySelectorAll<HTMLElement>("[data-row], [data-header]") ?? [])];
      const next = rows[rows.indexOf(e.currentTarget) + 1];
      if (next?.dataset.tab === tab.id) next.focus();
    }
  }

  function rowKey(e: KeyboardEvent, tab: Tab): void {
    if (moveFocus(e)) return;
    if (e.key === (isRtl() ? "ArrowRight" : "ArrowLeft")) {
      // Back to the tab row
      e.preventDefault();
      root?.querySelector<HTMLElement>(`[data-header="${CSS.escape(tab.id)}"]`)?.focus();
    }
  }
</script>

<div bind:this={root} class="flex min-h-0 flex-1 flex-col">
  <div class="border-b border-line p-1.5">
    <div class="relative">
      <Icon name="search" size={13} class="pointer-events-none absolute start-2 top-1/2 -translate-y-1/2 text-muted" />
      <input
        id="projects-filter"
        class="field field-sm ps-7"
        type="search"
        placeholder={t("sidebar.filter")}
        aria-label={t("sidebar.filterProjects")}
        title={t("sidebar.filterProjects")}
        bind:value={filter}
      />
    </div>
  </div>

  <div class="min-h-0 flex-1 overflow-y-auto p-1.5 text-sm">
    {#if waiting.length || elsewhere}
      <section class="mb-2 rounded-md border-s-2 border-primary-strong bg-wash py-1" aria-labelledby="projects-waiting">
        <div class="flex h-6 items-center gap-2 pe-1.5 ps-2">
          <h2 id="projects-waiting" class="eyebrow flex-1 truncate text-link">
            {t("sidebar.waitingForYou", { count: waiting.length + elsewhere })}
          </h2>
          {#if nextKey}
            <kbd class="kbd shrink-0" title={t("settings.shortcutNextWaitingAgent")}>{keyLabel(nextKey)}</kbd>
          {/if}
        </div>
        <ul>
          {#each waiting.slice(0, WAITING_MAX) as { tab, pane } (pane.id)}
            <li>
              <button
                type="button"
                class="flex h-6 w-full items-center gap-1.5 rounded-md pe-2 ps-2 text-[13px] hover:bg-surface focus-visible:-outline-offset-2"
                title={pane.agent?.msg}
                data-row
                onclick={() => revealPane(tab, pane)}
                onkeydown={moveFocus}
              >
                <StatusDot state="blocked" kind={pane.agent?.kind} animate={false} />
                <span class="min-w-0 flex-1 truncate text-start">
                  <span class="text-fg">{agentName(tab, pane)}</span>
                  <span class="text-muted">· {tab.title}</span>
                </span>
                {#if pane.agent?.kind}
                  <span class="shrink-0 text-[11px] text-link" aria-hidden="true">{t(`sidebar.reason.${pane.agent.kind}`)}</span>
                {/if}
              </button>
            </li>
          {/each}
        </ul>
        {#if waiting.length > WAITING_MAX}
          <p class="ps-2 text-xs text-muted">{t("sidebar.waitingMore", { count: waiting.length - WAITING_MAX })}</p>
        {/if}
        {#if elsewhere}
          <p class="ps-2 text-xs text-muted">{t("sidebar.waitingElsewhere", { count: elsewhere })}</p>
        {/if}
      </section>
    {/if}

    {#if !hasAgents}
      <div class="mb-2 flex gap-2 px-1.5 py-1">
        <Icon name="activity" size={14} class="mt-0.5 shrink-0 text-muted" />
        <div class="min-w-0">
          <p class="text-[13px] font-medium text-fg">{t("sidebar.noAgents")}</p>
          <p class="text-xs text-muted">{t("sidebar.noAgentsHint")}</p>
        </div>
      </div>
    {/if}

    <nav aria-label={t("sidebar.tabList")}>
      {#each groups as { tab, agents, plain } (tab.id)}
        {@const expanded = !!filter.trim() || !collapsed[tab.id]}
        {@const rolled = tabAgentState(tab)}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="flex h-7 items-center rounded-md hover:bg-wash"
          oncontextmenu={(e) => {
            e.preventDefault();
            openMenu(tab, e.clientX, e.clientY);
          }}
        >
          <!-- The chevron is the mouse's collapse toggle; the keyboard uses the arrow keys on the row -->
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <span class="flex size-6 shrink-0 cursor-pointer items-center justify-center" onclick={() => (collapsed[tab.id] = expanded)}>
            <Icon name={expanded ? "chevron-down" : "chevron-right"} size={14} class="text-muted rtl:-scale-x-100" />
          </span>
          <button
            type="button"
            class="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md pe-1.5 focus-visible:-outline-offset-2"
            aria-expanded={expanded}
            data-header={tab.id}
            onclick={() => showTab(tab)}
            onkeydown={(e) => headerKey(e, tab, expanded)}
          >
            {#if rolled}
              <StatusDot state={rolled} animate={false} />
            {:else}
              <span class="size-2.5 shrink-0" aria-hidden="true"></span>
            {/if}
            <span class="truncate text-[13px] font-medium text-fg">{tab.title}</span>
            {#if tab.muted}
              <span class="shrink-0 text-muted" title={t("sidebar.muted")}>
                <Icon name="volume-x" size={12} />
                <span class="sr-only">{t("sidebar.muted")}</span>
              </span>
            {/if}
            <span class="ms-auto shrink-0 text-xs tabular-nums text-muted" title={t("sidebar.paneCount", { count: tab.panes.length })}>
              <span aria-hidden="true">{tab.panes.length}</span>
              <span class="sr-only">{t("sidebar.paneCount", { count: tab.panes.length })}</span>
            </span>
          </button>
        </div>
        {#if expanded}
          <ul class="mb-1">
            {#each agents as pane (pane.id)}
              {@const agent = pane.agent!}
              <li>
                <button
                  type="button"
                  class="flex w-full min-w-0 items-start gap-1.5 rounded-md py-0.5 pe-2 ps-6 text-start hover:bg-wash focus-visible:-outline-offset-2 {app.activeId ===
                    tab.id && tab.focusedPane === pane.id
                    ? 'bg-wash'
                    : ''}"
                  title={paneLabel(tab, pane)}
                  data-row
                  data-tab={tab.id}
                  onclick={() => revealPane(tab, pane)}
                  onkeydown={(e) => rowKey(e, tab)}
                  oncontextmenu={(e) => {
                    e.preventDefault();
                    openMenu(tab, e.clientX, e.clientY);
                  }}
                >
                  <span class="flex h-5 shrink-0 items-center">
                    <StatusDot state={agent.state} kind={agent.kind} source={agent.source} />
                  </span>
                  <span class="min-w-0 flex-1">
                    <span class="block truncate text-[13px] leading-5 text-fg">{agentName(tab, pane)}</span>
                    {#if !narrow}
                      <span class="block truncate text-[11px] leading-4">
                        <span class={TEXT[agent.state]} aria-hidden="true">{statusText(agent)}</span>
                        {#if agent.msg}
                          <span class="text-muted" title={agent.msg}>· {agent.msg}</span>
                        {/if}
                      </span>
                    {/if}
                  </span>
                </button>
              </li>
            {/each}
            {#if plain}
              <li class="flex h-6 items-center gap-1.5 ps-6 text-xs text-muted">
                <Icon name="terminal" size={12} />{t("sidebar.plainTerminals", { count: plain })}
              </li>
            {/if}
          </ul>
        {/if}
      {:else}
        {#if filter.trim()}
          <p class="empty">{t("sidebar.noTabMatch")}</p>
        {/if}
      {/each}
    </nav>
  </div>
</div>

{#if menu}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    items={menu.items}
    onclose={() => {
      menu?.trigger?.focus();
      menu = null;
    }}
  />
{/if}
