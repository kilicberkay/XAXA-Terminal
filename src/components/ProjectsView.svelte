<script lang="ts">
  import type { AgentState, PaneAgent } from "../lib/agentStatus";
  import { agentName as appName, rollUp } from "../lib/agentStatus";
  import { app, focusNextAgent, jumpToPane, openLocalIn, otherWaiting, paneLabel, readStore, writeStore, type Pane, type Tab } from "../lib/app.svelte";
  import { fold } from "../lib/fold";
  import { isRtl, locale, t } from "../lib/i18n.svelte";
  import { folderHead, groupProjects, shellDistro, type Project } from "../lib/projects.svelte";
  import { keyHint, keyLabel, shortcut } from "../lib/settings.svelte";
  import ContextMenu, { type MenuItem } from "./ContextMenu.svelte";
  import GitChangesBadge from "./GitChangesBadge.svelte";
  import GitDialogs, { gitMenu } from "./GitDialogs.svelte";
  import Icon from "./Icon.svelte";
  import StatusDot from "./StatusDot.svelte";

  /** narrow: the second line (status and message), the tab names and the branch are hidden */
  let { narrow = false }: { narrow?: boolean } = $props();

  const WAITING_MAX = 3;
  const COLLAPSED_KEY = "xaxa.projectsCollapsed";
  const TEXT: Record<AgentState, string> = {
    blocked: "text-link",
    working: "text-info",
    done: "text-success",
    error: "text-danger",
    idle: "text-muted",
  };

  let filter = $state("");
  let collapsed = $state<Record<string, true>>(loadCollapsed());
  let menu = $state<{ x: number; y: number; items: MenuItem[]; trigger: HTMLElement | null } | null>(null);
  let root = $state<HTMLElement>();
  // One ticker for every "2 min ago"
  let now = $state(Date.now());
  $effect(() => {
    const tick = setInterval(() => (now = Date.now()), 30_000);
    return () => clearInterval(tick);
  });
  const rtf = $derived(new Intl.RelativeTimeFormat(locale(), { numeric: "auto" }));
  function ago(at: number): string {
    const s = Math.round((at - now) / 1000);
    if (Math.abs(s) < 60) return rtf.format(0, "second");
    if (Math.abs(s) < 3600) return rtf.format(Math.round(s / 60), "minute");
    if (Math.abs(s) < 86400) return rtf.format(Math.round(s / 3600), "hour");
    return rtf.format(Math.round(s / 86400), "day");
  }

  const tabs = $derived(app.order.map((id) => app.tabs.find((x) => x.id === id)).filter((x): x is Tab => !!x));
  const waiting = $derived(tabs.flatMap((tab) => tab.panes.filter((p) => p.agent?.state === "blocked").map((pane) => ({ tab, pane }))));
  const elsewhere = $derived(otherWaiting());
  const hasAgents = $derived(tabs.some((tab) => tab.panes.some((p) => p.agent)) || elsewhere > 0);
  const nextKey = $derived(shortcut("nextWaitingAgent"));
  const grouped = $derived(groupProjects(tabs));

  const agentName = (tab: Tab, pane: Pane): string => appName(pane.agent?.app ?? null) ?? paneLabel(tab, pane);
  const statusText = (a: PaneAgent): string =>
    t(a.state === "blocked" && a.kind ? `status.agentKind.${a.kind}` : `status.agent.${a.state}`);

  /** A filter keeps projects whose name or branch matches, else the panes of matching tabs and the matching agents */
  function filtered(list: Project[]): Project[] {
    const q = fold(filter.trim());
    if (!q) return list;
    return list.flatMap((g) => {
      if (fold(`${g.name} ${g.branch ?? ""}`).includes(q)) return [g];
      const rows = g.rows.filter(
        ({ tab, pane }) =>
          fold(tab.title).includes(q) ||
          (pane.agent && fold(`${agentName(tab, pane)} ${statusText(pane.agent)} ${t(`status.agent.${pane.agent.state}`)}`).includes(q)),
      );
      return rows.length ? [{ ...g, rows }] : [];
    });
  }
  const projects = $derived(filtered(grouped.projects));
  const other = $derived(filtered(grouped.other));

  function loadCollapsed(): Record<string, true> {
    try {
      const keys: unknown = JSON.parse(readStore(COLLAPSED_KEY) ?? "[]");
      return Array.isArray(keys) ? Object.fromEntries(keys.filter((k) => typeof k === "string").map((k) => [k, true])) : {};
    } catch {
      return {};
    }
  }

  function setCollapsed(key: string, value: boolean): void {
    if (value) collapsed[key] = true;
    else delete collapsed[key];
    // shortcut: keeps the last 200 collapsed projects; groups keyed by tab are not kept (tab ids change across restarts)
    writeStore(COLLAPSED_KEY, JSON.stringify(Object.keys(collapsed).filter((k) => !k.startsWith("tab:")).slice(-200)));
  }

  const show = (g: Project): void => jumpToPane(g.rows[0].tab, g.rows[0].pane);

  /** "On branch main · 3 ahead, 19 behind upstream"; the counts come from the cached HEAD of the first pane's folder */
  function branchInfo(g: Project): { label: string; ahead: number; behind: number } {
    const cwd = g.rows[0].pane.localCwd;
    const head = cwd ? folderHead(cwd, shellDistro(g.shell ?? null)) : null;
    const ahead = head?.ahead ?? 0;
    const behind = head?.behind ?? 0;
    const counts = [
      ...(ahead > 0 ? [t("sidebar.ahead", { count: ahead })] : []),
      ...(behind > 0 ? [t("sidebar.behind", { count: behind })] : []),
    ];
    const label = t(g.detached ? "sidebar.detachedAt" : "sidebar.onBranch", { name: g.branch ?? "" });
    return { label: counts.length ? `${label} · ${t("sidebar.upstream", { counts: counts.join(", ") })}` : label, ahead, behind };
  }

  function projectMenu(g: Project): MenuItem[] {
    const groupTabs = [...new Set(g.rows.map((r) => r.tab))];
    const muted = groupTabs.every((tab) => tab.muted);
    return [
      ...(g.cwd
        ? [{ label: t("sidebar.newTabHere"), icon: "plus", run: () => openLocalIn(g.shell ?? null, g.cwd!) } satisfies MenuItem]
        : []),
      { label: t("sidebar.show"), icon: "eye", run: () => show(g) },
      {
        label: t("sidebar.muteAgent"),
        icon: "volume-x",
        checked: muted,
        toggle: true,
        run: () => groupTabs.forEach((tab) => (tab.muted = !muted)),
      },
      ...gitMenu(g),
    ];
  }

  function tabMenu(tab: Tab, pane: Pane): MenuItem[] {
    return [
      { label: t("sidebar.show"), icon: "eye", run: () => jumpToPane(tab, pane) },
      {
        label: t("sidebar.muteAgent"),
        icon: "volume-x",
        checked: !!tab.muted,
        toggle: true,
        run: () => (tab.muted = !tab.muted),
      },
    ];
  }

  function openMenu(items: MenuItem[], x: number, y: number, trigger: HTMLElement | null = null): void {
    menu = { x, y, trigger, items };
  }

  function menuAt(items: MenuItem[], el: HTMLElement): void {
    const r = el.getBoundingClientRect();
    openMenu(items, isRtl() ? r.right - 24 : r.left + 24, r.bottom, el);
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

  function headerKey(e: KeyboardEvent & { currentTarget: HTMLElement }, g: Project, expanded: boolean, expandable: boolean): void {
    if (moveFocus(e)) return;
    const back = isRtl() ? "ArrowRight" : "ArrowLeft";
    const forward = isRtl() ? "ArrowLeft" : "ArrowRight";
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      menuAt(projectMenu(g), e.currentTarget);
    } else if (!expandable) {
      return;
    } else if (e.key === back && expanded && !filter.trim()) {
      e.preventDefault();
      setCollapsed(g.key, true);
    } else if (e.key === forward && !expanded) {
      e.preventDefault();
      setCollapsed(g.key, false);
    } else if (e.key === forward) {
      // Already open: into its first child
      e.preventDefault();
      const rows = [...(root?.querySelectorAll<HTMLElement>("[data-row], [data-header]") ?? [])];
      const next = rows[rows.indexOf(e.currentTarget) + 1];
      if (next?.dataset.group === g.key) next.focus();
    }
  }

  function rowKey(e: KeyboardEvent & { currentTarget: HTMLElement }, g: Project, tab: Tab, pane: Pane): void {
    if (moveFocus(e)) return;
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      menuAt(tabMenu(tab, pane), e.currentTarget);
    } else if (e.key === (isRtl() ? "ArrowRight" : "ArrowLeft")) {
      // Back to the project row
      e.preventDefault();
      root?.querySelector<HTMLElement>(`[data-header="${CSS.escape(g.key)}"]`)?.focus();
    }
  }
</script>

{#snippet group(g: Project)}
  {@const agents = g.rows.filter((r) => r.pane.agent)}
  <!-- Only agent rows unfold; a group of plain terminals is its header and count -->
  {@const expanded = agents.length > 0 && (!!filter.trim() || !collapsed[g.key])}
  {@const rolled = !expanded || agents.length > 1 ? rollUp(g.rows.map((r) => r.pane.agent?.state)) : null}
  {@const names = agents.map(({ tab, pane }) => agentName(tab, pane))}
  {@const plain = g.rows.length - agents.length}
  {@const muted = g.rows.every((r) => r.tab.muted)}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="flex h-7 items-center rounded-md hover:bg-wash"
    oncontextmenu={(e) => {
      e.preventDefault();
      openMenu(projectMenu(g), e.clientX, e.clientY);
    }}
  >
    {#if agents.length}
      <!-- The chevron is the mouse's collapse toggle; the keyboard uses the arrow keys on the row -->
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <span class="flex size-6 shrink-0 cursor-pointer items-center justify-center" onclick={() => setCollapsed(g.key, expanded)}>
        <Icon name={expanded ? "chevron-down" : "chevron-right"} size={14} class="text-muted rtl:-scale-x-100" />
      </span>
    {:else}
      <span class="size-6 shrink-0" aria-hidden="true"></span>
    {/if}
    <button
      type="button"
      class="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md pe-1.5 focus-visible:-outline-offset-2"
      aria-expanded={agents.length ? expanded : undefined}
      title={g.cwd}
      data-header={g.key}
      onclick={() => show(g)}
      onkeydown={(e) => headerKey(e, g, expanded, agents.length > 0)}
    >
      {#if rolled}
        <StatusDot state={rolled} animate={false} />
      {:else}
        <span class="size-2.5 shrink-0" aria-hidden="true"></span>
      {/if}
      <!-- The name has priority: the branch chip truncates first -->
      <span class="truncate text-[13px] font-medium text-fg {g.branch && !narrow ? 'max-w-[65%] shrink-0' : 'shrink'}">
        {#if g.parent}<span class="font-normal text-muted">{g.parent}/</span>{/if}{g.name}
      </span>
      {#if g.branch && !narrow}
        {@const info = branchInfo(g)}
        <span dir="ltr" class="flex min-w-0 shrink-[3] items-center gap-0.5 font-mono text-[11px] text-muted tabular-nums" title={info.label}>
          <Icon name="git-branch" size={11} class="shrink-0" />
          <span class="truncate" aria-hidden="true">{g.branch}</span>
          {#if info.ahead}<span class="ms-0.5 shrink-0" aria-hidden="true">↑{info.ahead}</span>{/if}
          {#if info.behind}<span class="ms-0.5 shrink-0" aria-hidden="true">↓{info.behind}</span>{/if}
          <span class="sr-only">{info.label}</span>
        </span>
        <GitChangesBadge root={g.cwd!} distro={shellDistro(g.shell ?? null)} />
      {/if}
      {#if muted}
        <span class="shrink-0 text-muted" title={t("sidebar.muted")}>
          <Icon name="volume-x" size={12} />
          <span class="sr-only">{t("sidebar.muted")}</span>
        </span>
      {/if}
      {#if !expanded}
        <span class="ms-auto shrink-0 text-xs tabular-nums text-muted" title={t("sidebar.paneCount", { count: g.rows.length })}>
          <span aria-hidden="true">{g.rows.length}</span>
          <span class="sr-only">{t("sidebar.paneCount", { count: g.rows.length })}</span>
        </span>
      {/if}
    </button>
  </div>
  {#if expanded}
    <ul class="mb-1">
      {#each agents as { tab, pane }, i (pane.id)}
        {@const agent = pane.agent!}
        <!-- Two agents of the same name are told apart by their pane (also when narrow), others by their tab -->
        {@const meta =
          names.indexOf(names[i]) !== names.lastIndexOf(names[i])
            ? paneLabel(tab, pane)
            : !narrow && tab.title !== g.name
              ? t("sidebar.tabMeta", { title: tab.title })
              : null}
        <li>
          <button
            type="button"
            class="flex w-full min-w-0 items-start gap-1.5 rounded-md py-0.5 pe-2 ps-6 text-start hover:bg-wash focus-visible:-outline-offset-2 {app.activeId ===
              tab.id && tab.focusedPane === pane.id
              ? 'bg-wash'
              : ''}"
            title={paneLabel(tab, pane)}
            data-row
            data-group={g.key}
            onclick={() => jumpToPane(tab, pane)}
            onkeydown={(e) => rowKey(e, g, tab, pane)}
            oncontextmenu={(e) => {
              e.preventDefault();
              openMenu(tabMenu(tab, pane), e.clientX, e.clientY);
            }}
          >
            <span class="flex h-5 shrink-0 items-center">
              <StatusDot state={agent.state} kind={agent.kind} source={agent.source} />
            </span>
            <span class="min-w-0 flex-1">
              <span class="flex items-baseline gap-1.5">
                <span class="truncate text-[13px] leading-5 text-fg {meta ? 'max-w-[60%] shrink-0' : 'min-w-0 flex-1'}">{names[i]}</span>
                {#if meta}
                  <span class="min-w-0 truncate text-[11px] text-muted">{meta}</span>
                {/if}
              </span>
              {#if !narrow}
                <span class="block truncate text-[11px] leading-4">
                  <span class={TEXT[agent.state]} aria-hidden="true">{statusText(agent)}</span>
                  {#if agent.state === "done" || agent.state === "error"}
                    <span class="text-muted">· {ago(agent.since)}</span>
                  {/if}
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
{/snippet}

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

  {#if waiting.length || elsewhere}
    <section class="border-b border-line p-1.5 text-sm" aria-labelledby="projects-waiting">
      <div class="flex h-7 items-center gap-1 px-1.5">
        <h2 id="projects-waiting" class="eyebrow flex-1 truncate" title={keyHint(t("settings.shortcutNextWaitingAgent"), nextKey)}>
          {t("sidebar.waitingForYou", { count: waiting.length + elsewhere })}
        </h2>
        {#if nextKey && !narrow}
          <kbd class="kbd shrink-0" title={t("settings.shortcutNextWaitingAgent")}>{keyLabel(nextKey)}</kbd>
        {/if}
      </div>
      <ul>
        {#each waiting.slice(0, WAITING_MAX) as { tab, pane } (pane.id)}
          <li>
            <button
              type="button"
              class="flex h-7 w-full items-center gap-2 rounded-md px-1.5 text-fg-2 hover:bg-wash focus-visible:-outline-offset-2"
              title={pane.agent?.msg}
              data-row
              onclick={() => jumpToPane(tab, pane)}
              onkeydown={moveFocus}
            >
              <StatusDot state="blocked" kind={pane.agent?.kind} animate={false} />
              <span class="min-w-0 flex-1 truncate text-start">
                {agentName(tab, pane)}
                <span class="text-muted">· {tab.title}</span>
              </span>
              {#if pane.agent?.kind}
                <span class="shrink-0 text-xs text-muted" aria-hidden="true">{t(`sidebar.reason.${pane.agent.kind}`)}</span>
              {/if}
            </button>
          </li>
        {/each}
      </ul>
      {#if waiting.length > WAITING_MAX}
        <p class="px-1.5 text-xs text-muted">{t("sidebar.waitingMore", { count: waiting.length - WAITING_MAX })}</p>
      {/if}
      {#if elsewhere}
        <!-- Jumps here first if this window has a waiting agent, else says which window (focusNextAgent) -->
        <button
          type="button"
          class="flex h-6 w-full items-center rounded-md px-1.5 text-start text-xs text-muted hover:bg-wash hover:text-fg focus-visible:-outline-offset-2"
          title={t("status.nextWaiting")}
          data-row
          onclick={() => focusNextAgent("blocked")}
          onkeydown={moveFocus}
        >
          <span class="truncate">{t("sidebar.waitingElsewhere", { count: elsewhere })}</span>
        </button>
      {/if}
    </section>
  {/if}

  <div class="min-h-0 flex-1 overflow-y-auto p-1.5 text-sm">

    {#if !hasAgents}
      <div class="mb-2 flex gap-2 px-1.5 py-1">
        <Icon name="activity" size={14} class="mt-0.5 shrink-0 text-muted" />
        <div class="min-w-0">
          <p class="text-[13px] font-medium text-fg">{t("sidebar.noAgents")}</p>
          <p class="text-xs text-muted" title={t("sidebar.noAgentsVersions")}>{t("sidebar.noAgentsHint")}</p>
        </div>
      </div>
    {/if}

    <nav aria-label={t("sidebar.tabList")}>
      {#each projects as g (g.key)}
        {@render group(g)}
      {/each}
      {#if other.length}
        <h2 class="eyebrow mb-0.5 mt-2 flex items-center gap-2 px-1.5 text-muted">
          {t("sidebar.other")}<span class="h-px flex-1 bg-line" aria-hidden="true"></span>
        </h2>
        {#each other as g (g.key)}
          {@render group(g)}
        {/each}
      {/if}
      {#if filter.trim() && !projects.length && !other.length}
        <p class="empty">{t("sidebar.noTabMatch")}</p>
      {/if}
      {#if grouped.unknownCwd && !filter.trim()}
        <p class="mt-2 flex gap-1.5 px-1.5 text-xs text-muted">
          <Icon name="info" size={12} class="mt-0.5 shrink-0" />{t("sidebar.cwdHint")}
        </p>
      {/if}
    </nav>
  </div>
</div>

<GitDialogs />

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
