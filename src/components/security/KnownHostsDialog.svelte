<script lang="ts">
  import { api, type KnownHost } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import Rich from "../Rich.svelte";
  import { copyText, errorText, toast } from "../../lib/toast.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";

  let { open = $bindable(false) }: { open?: boolean } = $props();

  let hosts = $state<KnownHost[]>([]);
  // For hashed entries Rust returns the "err.knownHosts.hashed" key; the raw value stays as the id and is translated for display
  const hostName = (host: string): string => errorText(host);
  let loading = $state(false);
  let loadError = $state("");
  let query = $state("");
  let target = $state<KnownHost | null>(null);
  let confirmOpen = $state(false);
  let busy = $state(false);

  const shown = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return q ? hosts.filter((h) => `${hostName(h.host)} ${h.algorithm} ${h.fingerprint}`.toLowerCase().includes(q)) : hosts;
  });

  $effect(() => {
    if (open) void load();
    else {
      // Also closed by a lock: no host name may stay on screen or in memory
      hosts = [];
      target = null;
      confirmOpen = false;
    }
  });

  async function load(): Promise<void> {
    loading = true;
    try {
      const list = await api.knownHostsList();
      if (!open) return;
      hosts = list;
      loadError = "";
    } catch (e) {
      loadError = errorText(e);
      toast(t("security.khLoadFailed", { error: loadError }), "error");
    } finally {
      loading = false;
    }
  }

  function ask(h: KnownHost): void {
    target = h;
    confirmOpen = true;
  }

  async function remove(): Promise<void> {
    const h = target;
    if (!h || busy) return;
    busy = true;
    try {
      await api.knownHostsRemove(h.host, h.fingerprint);
      toast(t("security.khRemoved", { host: hostName(h.host) }), "success");
      // Another host may have been asked about meanwhile
      if (target === h) confirmOpen = false;
      await load();
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      busy = false;
    }
  }
</script>

<Modal bind:open title={t("security.khTitle")} width="max-w-2xl" onclose={() => (query = "")}>
  <div class="space-y-3">
    <div class="flex items-center gap-2">
      <div class="relative flex-1">
        <Icon name="search" size={14} class="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
        <input
          class="field ps-8"
          type="search"
          placeholder={t("security.khSearch")}
          aria-label={t("security.khSearchLabel")}
          bind:value={query}
        />
      </div>
      {#if hosts.length}
        <span class="badge shrink-0" data-testid="kh-count">
          {query.trim() ? `${shown.length} / ${hosts.length}` : hosts.length}
        </span>
      {/if}
    </div>
    {#if loading && !hosts.length}
      <p class="empty" role="status"><Icon name="refresh" class="animate-spin" />{t("common.loading")}</p>
    {:else if loadError && !hosts.length}
      <div class="empty" role="alert">
        <Icon name="alert" class="text-danger" />
        <p class="text-danger">{t("security.khLoadFailed", { error: loadError })}</p>
        <button type="button" class="btn btn-sm mt-1" onclick={load}>{t("common.retry")}</button>
      </div>
    {:else if !hosts.length}
      <div class="empty">
        <Icon name="shield" />
        <p>{t("security.khEmpty")}</p>
      </div>
    {:else if !shown.length}
      <p class="empty">{t("security.khNoMatch")}</p>
    {:else}
      <div class="overflow-x-auto">
        <table class="table table-dense">
        <thead>
          <tr>
            <th>{t("security.khHost")}</th>
            <th>{t("security.khAlgorithm")}</th>
            <th>{t("security.khFingerprint")}</th>
            <th><span class="sr-only">{t("security.khActions")}</span></th>
          </tr>
        </thead>
        <tbody>
          {#each shown as h, i (`${h.host} ${h.fingerprint} ${i}`)}
            <tr>
              <td class="font-mono text-xs">
                <div class="max-w-40 truncate" dir="ltr" title={hostName(h.host)}>{hostName(h.host)}</div>
              </td>
              <td class="text-xs text-subtle">
                <div class="max-w-32 truncate" title={h.algorithm}>{h.algorithm}</div>
              </td>
              <td>
                <div class="flex max-w-44 items-center gap-1">
                  <span class="min-w-0 truncate font-mono text-xs" dir="ltr" title={h.fingerprint}>{h.fingerprint}</span>
                  <button
                    type="button"
                    class="btn-icon"
                    aria-label={t("security.khCopyLabel", { host: hostName(h.host) })}
                    title={t("security.khCopy")}
                    onclick={() => copyText(h.fingerprint, t("security.khCopied"), "app", hostName(h.host))}
                  >
                    <Icon name="copy" size={14} />
                  </button>
                </div>
              </td>
              <td class="text-end">
                <button
                  type="button"
                  class="btn btn-sm"
                  aria-label={t("security.khRemoveLabel", { host: hostName(h.host) })}
                  onclick={() => ask(h)}
                >
                  <Icon name="trash" size={12} />{t("security.khRemove")}
                </button>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
      </div>
    {/if}
  </div>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (open = false)}>{t("security.close")}</button>
  {/snippet}
</Modal>

<Modal bind:open={confirmOpen} title={t("security.khRemoveTitle")} describedby="kh-remove-body">
  {#if target}
    <div id="kh-remove-body" class="space-y-2">
      <p>
        <Rich key="security.khRemoveConfirm" params={{ host: hostName(target.host), algorithm: target.algorithm }} tag="code" tagClass="font-mono text-fg-strong" />
      </p>
      <p class="font-mono text-xs break-all text-muted" dir="ltr">{target.fingerprint}</p>
      <p class="help">{t("security.khRemoveHelp")}</p>
    </div>
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (confirmOpen = false)}>{t("common.cancel")}</button>
    <button type="button" class="btn btn-danger" disabled={busy} onclick={remove}>
      <Icon name={busy ? "refresh" : "trash"} size={14} class={busy ? "animate-spin" : ""} />{t("security.khRemove")}
    </button>
  {/snippet}
</Modal>
