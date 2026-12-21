<script lang="ts">
  import { cancelReconnect, RECONNECT_TRIES, reconnectNow, type Tab } from "../lib/app.svelte";
  import { t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";

  /** A tab whose automatic reconnect is running: attempt, countdown, Try now and Cancel */
  let { tab }: { tab: Tab } = $props();

  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => (now = Date.now()), 500);
    return () => clearInterval(timer);
  });
  const secs = $derived(tab.reconnect?.at ? Math.max(0, Math.ceil((tab.reconnect.at - now) / 1000)) : null);
</script>

{#if tab.reconnect}
  <div class="toast max-w-full flex-wrap items-center py-2 pe-2 text-fg-2">
    <Icon name="refresh" size={14} class="animate-spin text-muted" />
    <span role="status">
      {tab.reconnect.offline ? t("terminal.waitingNetwork") : t("terminal.reconnecting")} ({t("terminal.attempt", {
        attempt: tab.reconnect.attempt,
        total: RECONNECT_TRIES,
      })}<span aria-hidden="true">{secs !== null ? t("terminal.inSeconds", { count: secs }) : ""}</span
      >)
    </span>
    <button
      type="button"
      class="btn btn-primary btn-sm ms-1"
      disabled={tab.connecting || tab.reconnect.offline}
      onclick={() => reconnectNow(tab)}
    >
      {t("terminal.retryNow")}
    </button>
    <button type="button" class="btn btn-sm" onclick={() => cancelReconnect(tab)}>{t("common.cancel")}</button>
  </div>
{/if}
