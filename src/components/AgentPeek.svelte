<script lang="ts">
  import { onMount } from "svelte";
  import { agentName } from "../lib/agentStatus";
  import { paneLabel, type Pane, type Tab } from "../lib/app.svelte";
  import { isRtl, t } from "../lib/i18n.svelte";
  import { PEEK_DEFAULT_LINES, paneTailLines } from "../lib/peek";
  import Icon from "./Icon.svelte";
  import StatusDot from "./StatusDot.svelte";

  const POLL_MS = 500;
  const POPOVER_W = 460;
  const POPOVER_H = 340;
  const GAP = 8;

  let {
    tab,
    pane,
    anchor = null,
    onclose,
    onjump,
  }: {
    tab: Tab;
    pane: Pane;
    anchor?: DOMRect | null;
    onclose: () => void;
    onjump: () => void;
  } = $props();

  let panel = $state<HTMLElement>();
  let lines = $state<string[]>([]);

  const title = $derived(agentName(pane.agent?.app ?? null) ?? paneLabel(tab, pane));
  const statusLabel = $derived(
    pane.agent
      ? t(pane.agent.state === "blocked" && pane.agent.kind ? `status.agentKind.${pane.agent.kind}` : `status.agent.${pane.agent.state}`)
      : null,
  );

  function refresh(): void {
    lines = paneTailLines(pane.id, PEEK_DEFAULT_LINES);
  }

  $effect(() => {
    void pane.id;
    refresh();
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && !document.hasFocus()) return;
      refresh();
    }, POLL_MS);
    return () => clearInterval(timer);
  });

  onMount(() => {
    panel?.focus();
  });

  const posStyle = $derived.by(() => {
    const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const w = Math.min(POPOVER_W, vw - GAP * 2);
    if (!anchor) {
      const left = Math.max(GAP, Math.round((vw - w) / 2));
      const top = Math.max(GAP, Math.round((vh - POPOVER_H) / 3));
      return `left:${left}px;top:${top}px;width:${w}px`;
    }
    // Prefer opening beside the anchor row (to the right in LTR, left in RTL), flipping if not enough room
    let left = isRtl() ? anchor.left - w - GAP : anchor.right + GAP;
    if (left + w > vw - GAP) left = anchor.left - w - GAP;
    if (left < GAP) left = Math.max(GAP, Math.min(vw - w - GAP, anchor.left));
    const top = Math.max(GAP, Math.min(vh - POPOVER_H - GAP, anchor.top));
    return `left:${Math.round(left)}px;top:${Math.round(top)}px;width:${w}px`;
  });

  function onKey(e: KeyboardEvent): void {
    const onButton = e.target instanceof Element && !!e.target.closest("button");
    if (e.key === "Escape" || (e.key === " " && !onButton)) {
      e.preventDefault();
      e.stopPropagation();
      onclose();
    } else if (e.key === "Enter" && !onButton) {
      e.preventDefault();
      e.stopPropagation();
      onjump();
    }
  }
</script>

<svelte:window
  onkeydowncapture={onKey}
  onpointerdown={(e) => {
    if (panel && e.target instanceof Node && !panel.contains(e.target)) onclose();
  }}
/>

<div
  bind:this={panel}
  role="dialog"
  aria-modal="false"
  aria-label={t("drawer.peekTitle", { name: title })}
  tabindex="-1"
  data-agent-peek
  style={posStyle}
  class="fixed z-50 flex max-h-[360px] flex-col overflow-hidden rounded-lg border border-line bg-raised shadow-[var(--shadow-pop)] focus:outline-none"
>
  <header class="flex h-8 shrink-0 items-center gap-1.5 border-b border-line px-2.5 text-xs">
    {#if pane.agent}
      <StatusDot state={pane.agent.state} kind={pane.agent.kind} source={pane.agent.source} animate={false} />
    {:else}
      <Icon name="terminal" size={12} class="shrink-0 text-muted" />
    {/if}
    <span class="truncate font-medium text-fg-strong">{title}</span>
    {#if tab.title !== title}
      <span class="truncate text-muted">· {tab.title}</span>
    {/if}
    {#if statusLabel}
      <span class="shrink-0 rounded bg-wash px-1.5 py-px text-[11px] text-subtle">{statusLabel}</span>
    {/if}
    <button
      type="button"
      class="btn-icon ms-auto size-6 shrink-0"
      aria-label={t("drawer.peekClose")}
      title={t("drawer.peekClose")}
      onclick={onclose}
    >
      <Icon name="x" size={13} />
    </button>
  </header>

  <div class="min-h-0 flex-1 overflow-y-auto bg-page p-2.5 font-mono text-xs leading-relaxed text-fg">
    {#if lines.length}
      <pre dir="ltr" class="m-0 whitespace-pre-wrap break-words font-mono text-xs leading-[1.45]" data-peek-output>{lines.join("\n")}</pre>
    {:else}
      <p class="py-4 text-center font-sans text-xs text-muted">{t("drawer.peekEmpty")}</p>
    {/if}
  </div>

  <footer class="flex h-7 shrink-0 items-center justify-between gap-2 border-t border-line bg-surface px-2.5 text-[11px] text-muted">
    <span class="truncate">{t("drawer.peekHint")}</span>
    <button type="button" class="btn btn-xs h-5 shrink-0 px-2" onclick={onjump}>
      {t("drawer.peekJump")}
    </button>
  </footer>
</div>
