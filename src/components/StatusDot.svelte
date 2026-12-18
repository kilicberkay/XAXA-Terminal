<script lang="ts">
  import type { AgentSource, AgentState, BlockedKind } from "../lib/agentStatus";
  import { t } from "../lib/i18n.svelte";
  import { settings } from "../lib/settings.svelte";

  let {
    state,
    size = 10,
    title,
    source,
    kind,
    animate = true,
  }: {
    state: AgentState;
    /** 10 in the sidebar and status bar, 8 in the tab bar (error is drawn as ✕ there) */
    size?: 10 | 8;
    /** Replaces the state label (screen reader text and tooltip) */
    title?: string;
    source?: AgentSource;
    kind?: BlockedKind;
    /** false where the design keeps dots still (status bar); the setting can still turn it off */
    animate?: boolean;
  } = $props();

  const COLOR: Record<AgentState, string> = {
    blocked: "text-primary-strong",
    working: "text-info-border",
    done: "text-success-border dark:text-success-border/80",
    error: "text-danger-border",
    idle: "text-muted",
  };
  const PERIOD: Partial<Record<AgentState, number>> = { blocked: 2000, working: 1600 };

  // Stroke widths in viewBox units so the line is 1.5px (1.75px for the ✕) at either size
  const sw = $derived(15 / size);
  const label = $derived(
    title ??
      [
        t(`status.agent.${state}`),
        ...(kind && state === "blocked" ? [t(`status.agentKind.${kind}`)] : []),
        ...(source && source !== "osc7501" ? [t(`status.agentSource.${source}`)] : []),
      ].join(" · "),
  );
  const moving = $derived(animate && settings.animateStatus && state in PERIOD);
  // Every dot starts at the same phase of the document clock, so all pulses and spins run in step
  const delay = $derived(moving ? `${-(performance.now() % PERIOD[state]!)}ms` : undefined);
</script>

<span class="inline-flex shrink-0 {COLOR[state]}" title={label} data-agent-state={state}>
  <svg
    width={size}
    height={size}
    viewBox="0 0 10 10"
    class="block overflow-visible"
    class:spin={moving && state === "working"}
    style:animation-delay={state === "working" ? delay : undefined}
    aria-hidden="true"
  >
    {#if state === "blocked"}
      {#if moving}
        <circle class="halo" style:animation-delay={delay} cx="5" cy="5" r="4.25" fill="none" stroke="currentColor" stroke-width={sw} />
      {/if}
      <circle cx="5" cy="5" r="4.25" fill="none" stroke="currentColor" stroke-width={sw} />
      <circle cx="5" cy="5" r={size === 8 ? 1.9 : 2} fill="currentColor" />
    {:else if state === "working"}
      <!-- ¾ arc, gap centred at the top: dash 20 of the 26.7 circumference, shifted so the gap spans 225°–315° -->
      <circle cx="5" cy="5" r="4.25" fill="none" stroke="currentColor" stroke-width={sw} stroke-dasharray="20 6.7" stroke-dashoffset="3.33" />
    {:else if state === "done"}
      <circle cx="5" cy="5" r="4" fill="currentColor" />
    {:else if state === "error" && size === 8}
      <path d="M2 2 8 8M8 2 2 8" fill="none" stroke="currentColor" stroke-width={17.5 / size} stroke-linecap="round" />
    {:else if state === "error"}
      <rect x="1" y="1" width="8" height="8" rx="1" fill="currentColor" />
    {:else}
      <circle cx="5" cy="5" r="4.25" fill="none" stroke="currentColor" stroke-width={sw} />
    {/if}
  </svg>
  <span class="sr-only">{label}</span>
</span>

<style>
  /* Reduced motion (app.css) ends both animations at once: the base styles below are the static shapes */
  .halo {
    transform-box: fill-box;
    transform-origin: center;
    opacity: 0;
    animation: halo 2s cubic-bezier(0.2, 0, 0, 1) infinite;
  }
  .spin {
    animation: spin 1.6s linear infinite;
  }
  @keyframes halo {
    from {
      transform: scale(1);
      opacity: 0.5;
    }
    to {
      transform: scale(1.8);
      opacity: 0;
    }
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
