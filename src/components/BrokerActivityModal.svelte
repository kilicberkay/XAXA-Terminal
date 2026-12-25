<script lang="ts">
  import {
    brokerState,
    killAllBrokerConnections,
    refreshBrokerStatus,
    revokeBrokerLease,
  } from "../lib/broker.svelte";
  import { fmtDate, fmtNumber, isRtl, t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let { open, onclose }: { open: boolean; onclose: () => void } = $props();

  let busy = $state(false);
  let revokingId = $state<string | null>(null);

  $effect(() => {
    if (open) void refreshBrokerStatus();
  });

  const st = $derived(brokerState.status);
  const recent = $derived(brokerState.recent);
  const hasKillable = $derived(
    !!st && (st.running || st.activeConns > 0 || st.leases.length > 0 || st.tunnels.length > 0),
  );

  function fmtTime(ms: number): string {
    try {
      return fmtDate(ms, { timeStyle: "medium" });
    } catch {
      return "";
    }
  }

  async function killAll(): Promise<void> {
    if (busy || !hasKillable) return;
    busy = true;
    try {
      await killAllBrokerConnections();
      toast(t("broker.killedToast"), "info");
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      busy = false;
    }
  }

  async function revoke(profileId: string): Promise<void> {
    if (busy || revokingId) return;
    revokingId = profileId;
    try {
      await revokeBrokerLease(profileId);
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      revokingId = null;
    }
  }
</script>

<Modal {open} title={t("broker.activityTitle")} {onclose} width="max-w-xl">
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-raised px-3 py-2 text-xs">
      <div class="flex items-center gap-2">
        <span
          class="size-2 shrink-0 rounded-full {st?.running ? 'bg-success-border' : 'bg-muted'}"
          aria-hidden="true"
        ></span>
        <span class="font-medium text-fg-strong">
          {st?.running ? t("broker.statusRunning") : t("broker.statusStopped")}
        </span>
        {#if st?.activeConns}
          <span class="text-muted">· {t("broker.activeConns", { count: fmtNumber(st.activeConns) })}</span>
        {/if}
      </div>
      <button
        type="button"
        class="btn btn-danger btn-sm"
        disabled={busy || !hasKillable}
        onclick={() => void killAll()}
      >
        <Icon name="unplug" size={13} />
        {t("broker.killAll")}
      </button>
    </div>

    {#if st?.leases.length}
      <section class="space-y-1.5">
        <h3 class="text-xs font-semibold text-fg-strong">{t("broker.activeLeases")}</h3>
        <ul class="divide-y divide-hairline rounded-md border border-line bg-surface text-xs">
          {#each st.leases as lease (lease.profileId)}
            <li class="flex items-center justify-between gap-2 px-2.5 py-1.5">
              <span class="min-w-0 truncate" title={lease.profileName}>
                <strong class="text-fg-strong">{lease.profileName}</strong>
                <span class="ms-2 text-muted"
                  >{lease.readOnly ? `${t("broker.leaseReadOnly")} · ` : ""}{t("broker.expiresAt", { time: fmtTime(lease.expiresAt) })}</span
                >
              </span>
              <button
                type="button"
                class="btn btn-ghost btn-xs shrink-0"
                aria-label={`${t("broker.revoke")}: ${lease.profileName}`}
                disabled={busy || revokingId === lease.profileId}
                onclick={() => void revoke(lease.profileId)}
              >
                {t("broker.revoke")}
              </button>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if st?.tunnels.length}
      <section class="space-y-1.5">
        <h3 class="text-xs font-semibold text-fg-strong">{t("broker.activeTunnels")}</h3>
        <ul class="divide-y divide-hairline rounded-md border border-line bg-surface font-mono text-xs">
          {#each st.tunnels as tun (tun.id)}
            {@const route = `${tun.profileName}: ${tun.localHost}:${tun.localPort} → ${tun.remoteHost}:${tun.remotePort}`}
            <li class="flex items-center justify-between gap-2 px-2.5 py-1.5" dir="ltr">
              <span class="truncate" title={route}>{route}</span>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    <section class="space-y-1.5">
      <h3 class="text-xs font-semibold text-fg-strong">{t("broker.recentActivity")}</h3>
      {#if !recent.length}
        <p class="py-4 text-center text-xs text-muted">{t("broker.noActivity")}</p>
      {:else}
        <ul class="max-h-64 divide-y divide-hairline overflow-y-auto rounded-md border border-line bg-surface text-xs">
          {#each recent as item (item.id)}
            <li class="flex items-start justify-between gap-2 px-2.5 py-1.5">
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span
                    class="inline-flex items-center gap-1"
                    title={t(item.ok ? "broker.statusOk" : "broker.statusFailed")}
                  >
                    <span
                      class="size-1.5 shrink-0 rounded-full {item.ok ? 'bg-success-border' : 'bg-danger-border'}"
                      aria-hidden="true"
                    ></span>
                    <Icon
                      name={item.ok ? "check" : "x"}
                      size={11}
                      class={item.ok ? "text-success" : "text-danger"}
                    />
                    <span class="sr-only">{t(item.ok ? "broker.statusOk" : "broker.statusFailed")}</span>
                  </span>
                  <span class="font-medium text-fg-strong">{item.client}</span>
                  <span class="rounded bg-wash px-1 py-0.5 font-mono text-[10px] text-muted" dir="ltr">{item.tool}</span>
                  <span class="truncate text-muted" title={item.target}>
                    <span aria-hidden="true">{isRtl() ? "←" : "→"}</span>
                    <bdi>{item.target}</bdi>
                  </span>
                </div>
                {#if item.summary}
                  <p class="mt-0.5 truncate font-mono text-[11px] text-fg-2" dir="ltr" title={item.summary}>{item.summary}</p>
                {/if}
              </div>
              <span class="shrink-0 font-mono text-[10px] tabular-nums text-muted">
                <bdi dir="ltr">{fmtNumber(item.durationMs)}ms</bdi> · <bdi>{fmtTime(item.at)}</bdi>
              </span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>
</Modal>
