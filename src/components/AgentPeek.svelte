<script lang="ts">
  import { onMount } from "svelte";
  import { agentName } from "../lib/agentStatus";
  import { api } from "../lib/api";
  import { app, markAgentSeen, paneLabel, type Pane, type Tab } from "../lib/app.svelte";
  import { isRtl, t } from "../lib/i18n.svelte";
  import { PEEK_DEFAULT_LINES, paneTailLines } from "../lib/peek";
  import { paneContextName } from "../lib/projects.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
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
  let reply = $state("");
  let sending = $state(false);

  const title = $derived(agentName(pane.agent?.app ?? null) ?? paneLabel(tab, pane));
  const context = $derived(paneContextName(tab, pane));
  const statusLabel = $derived(
    pane.agent
      ? t(pane.agent.state === "blocked" && pane.agent.kind ? `status.agentKind.${pane.agent.kind}` : `status.agent.${pane.agent.state}`)
      : null,
  );

  // Auto-close Peek if the pane/tab is closed while Peek is open (including when the last tab closes)
  let seenInTabs = false;
  let replyRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const present = app.tabs.some((tb) => tb.panes.some((p) => p.id === pane.id));
    if (present) {
      seenInTabs = true;
    } else if (seenInTabs || app.tabs.length > 0) {
      onclose();
    }
  });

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
    return () => {
      clearInterval(timer);
      clearTimeout(replyRefreshTimer);
    };
  });

  onMount(() => {
    panel?.focus();
  });

  async function sendReply(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (!pane.termId || pane.exited || sending) return;
    const text = reply;
    sending = true;
    try {
      await api.termWrite(pane.termId, `${text}\r`);
      markAgentSeen(pane);
      reply = "";
      clearTimeout(replyRefreshTimer);
      replyRefreshTimer = setTimeout(refresh, 150);
    } catch (err) {
      toast(errorText(err), "error");
    } finally {
      sending = false;
    }
  }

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
    if (e.isComposing) return;
    const inInput = e.target instanceof Element && !!e.target.closest("input, textarea");
    const onButton = e.target instanceof Element && !!e.target.closest("button");
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onclose();
    } else if (e.key === " " && !onButton && !inInput) {
      e.preventDefault();
      e.stopPropagation();
      onclose();
    } else if (e.key === "Enter" && !onButton && !inInput) {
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
  class="fixed z-50 flex max-h-[380px] flex-col overflow-hidden rounded-lg border border-line bg-raised shadow-[var(--shadow-pop)] focus:outline-none"
>
  <header class="flex h-8 shrink-0 items-center gap-1.5 border-b border-line px-2.5 text-xs">
    {#if pane.agent}
      <StatusDot state={pane.agent.state} kind={pane.agent.kind} source={pane.agent.source} animate={false} />
    {:else}
      <Icon name="terminal" size={12} class="shrink-0 text-muted" />
    {/if}
    <span class="max-w-[55%] shrink-0 truncate font-medium text-fg-strong">{title}</span>
    {#if context !== title}
      <span class="min-w-0 flex-1 truncate text-muted">· {context}</span>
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

  {#if pane.termId && !pane.exited}
    <form class="flex items-center gap-1.5 border-t border-line bg-surface px-2 py-1" onsubmit={sendReply}>
      <input
        type="text"
        class="field field-sm h-6 min-w-0 flex-1 text-xs"
        bind:value={reply}
        placeholder={t("git.sendToAgentPlaceholder", { agent: title })}
        aria-label={t("git.sendToAgentLabel")}
        autocomplete="off"
        disabled={sending}
      />
      <button type="submit" class="btn btn-primary btn-xs h-6 shrink-0 px-2" disabled={sending}>
        {t("git.sendToAgent")}
      </button>
    </form>
  {/if}

  <footer class="flex h-7 shrink-0 items-center justify-between gap-2 border-t border-line bg-surface px-2.5 text-[11px] text-muted">
    <span class="truncate">{t("drawer.peekHint")}</span>
    <button type="button" class="btn btn-xs h-5 shrink-0 px-2" onclick={onjump}>
      {t("drawer.peekJump")}
    </button>
  </footer>
</div>
