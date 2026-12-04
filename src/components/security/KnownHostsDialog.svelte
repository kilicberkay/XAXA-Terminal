<script lang="ts">
  import { api, type KnownHost } from "../../lib/api";
  import { errorText, toast } from "../../lib/toast.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";

  let { open = $bindable(false) }: { open?: boolean } = $props();

  let hosts = $state<KnownHost[]>([]);
  let loading = $state(false);
  let loadError = $state("");
  let query = $state("");
  let target = $state<KnownHost | null>(null);
  let confirmOpen = $state(false);
  let busy = $state(false);

  const shown = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return q ? hosts.filter((h) => `${h.host} ${h.algorithm} ${h.fingerprint}`.toLowerCase().includes(q)) : hosts;
  });

  $effect(() => {
    if (open) load();
  });

  async function load(): Promise<void> {
    loading = true;
    try {
      hosts = await api.knownHostsList();
      loadError = "";
    } catch (e) {
      loadError = errorText(e);
      toast(`Sunucu anahtarları alınamadı: ${loadError}`, "error");
    } finally {
      loading = false;
    }
  }

  async function copy(fp: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(fp);
      toast("Parmak izi kopyalandı", "success");
    } catch (e) {
      toast(`Kopyalanamadı: ${errorText(e)}`, "error");
    }
  }

  function ask(h: KnownHost): void {
    target = h;
    confirmOpen = true;
  }

  async function remove(): Promise<void> {
    if (!target || busy) return;
    busy = true;
    try {
      await api.knownHostsRemove(target.host, target.fingerprint);
      toast(`${target.host} anahtarı kaldırıldı`, "success");
      confirmOpen = false;
      await load();
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      busy = false;
    }
  }
</script>

<Modal bind:open title="Güvenilen sunucu anahtarları" width="max-w-2xl" onclose={() => (query = "")}>
  <div class="space-y-3">
    <div class="relative">
      <Icon name="search" size={14} class="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
      <input class="field pl-8" type="search" placeholder="Ara" aria-label="Sunucu anahtarlarında ara" bind:value={query} />
    </div>
    {#if loading && !hosts.length}
      <p class="empty" role="status"><Icon name="refresh" class="animate-spin" />Yükleniyor…</p>
    {:else if loadError && !hosts.length}
      <div class="empty" role="alert">
        <Icon name="alert" class="text-danger" />
        <p class="text-danger">Sunucu anahtarları alınamadı: {loadError}</p>
      </div>
    {:else if !hosts.length}
      <div class="empty">
        <Icon name="shield" />
        <p>Henüz güvenilen sunucu anahtarı yok. İlk bağlantıda onayladığınız anahtarlar burada listelenir.</p>
      </div>
    {:else if !shown.length}
      <p class="empty">Aramayla eşleşen kayıt yok.</p>
    {:else}
      <table class="table table-dense">
        <thead>
          <tr>
            <th>Sunucu</th>
            <th>Algoritma</th>
            <th>Parmak izi</th>
            <th><span class="sr-only">İşlemler</span></th>
          </tr>
        </thead>
        <tbody>
          {#each shown as h (`${h.host} ${h.fingerprint}`)}
            <tr>
              <td class="max-w-48 truncate font-mono text-xs" title={h.host}>{h.host}</td>
              <td class="text-xs whitespace-nowrap text-subtle">{h.algorithm}</td>
              <td class="max-w-56">
                <div class="flex items-center gap-1">
                  <span class="min-w-0 truncate font-mono text-xs" title={h.fingerprint}>{h.fingerprint}</span>
                  <button
                    type="button"
                    class="btn-icon"
                    aria-label="{h.host} parmak izini kopyala"
                    title="Kopyala"
                    onclick={() => copy(h.fingerprint)}
                  >
                    <Icon name="copy" size={14} />
                  </button>
                </div>
              </td>
              <td class="text-right">
                <button type="button" class="btn btn-sm" aria-label="{h.host} anahtarını kaldır" onclick={() => ask(h)}>
                  <Icon name="trash" size={12} />Kaldır
                </button>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </div>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (open = false)}>Kapat</button>
  {/snippet}
</Modal>

<Modal bind:open={confirmOpen} title="Anahtarı kaldır">
  {#if target}
    <div class="space-y-2">
      <p>
        <span class="font-mono text-fg-strong">{target.host}</span> için kayıtlı
        <span class="font-mono">{target.algorithm}</span> anahtarı kaldırılsın mı?
      </p>
      <p class="font-mono text-xs break-all text-muted">{target.fingerprint}</p>
      <p class="help">
        Bu sunucuya bir sonraki bağlantıda anahtar yeniden sorulur; parmak izini sunucu yöneticisinden doğrulayarak onaylamanız
        gerekir.
      </p>
    </div>
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (confirmOpen = false)}>Vazgeç</button>
    <button type="button" class="btn btn-danger" disabled={busy} onclick={remove}>
      <Icon name={busy ? "refresh" : "trash"} size={14} class={busy ? "animate-spin" : ""} />Kaldır
    </button>
  {/snippet}
</Modal>
