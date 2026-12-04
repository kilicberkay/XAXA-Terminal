<script lang="ts">
  import { onMount } from "svelte";
  import { api, onForwardClosed, type ActiveForward, type ForwardKind, type ForwardSpec } from "../lib/api";
  import { errorText, toast } from "../lib/toast.svelte";
  import { isLoopback, parsePort } from "./fm/util";
  import Icon from "./Icon.svelte";

  let { connections }: { connections: { connId: string; label: string }[] } = $props();

  let connId = $state("");
  let kind = $state<ForwardKind>("local");
  let bindHost = $state("127.0.0.1");
  let bindPort = $state("");
  let destHost = $state("");
  let destPort = $state("");
  let busy = $state(false);
  let submitted = $state(false);
  let forwards = $state<ActiveForward[]>([]);
  let loadError = $state<string | null>(null);

  // Seçili bağlantı kapandıysa ilkine geç
  $effect(() => {
    if (!connections.some((c) => c.connId === connId)) connId = connections[0]?.connId ?? "";
  });

  const errors = $derived({
    bindHost: bindHost.trim() ? null : "Adres gerekli.",
    bindPort: parsePort(bindPort) ? null : "1–65535 arası bir port girin.",
    destHost: kind === "dynamic" || destHost.trim() ? null : "Hedef adres gerekli.",
    destPort: kind === "dynamic" || parsePort(destPort) ? null : "1–65535 arası bir port girin.",
  });
  const valid = $derived(Object.values(errors).every((e) => e === null));
  const exposed = $derived(bindHost.trim() !== "" && !isLoopback(bindHost));

  const addr = (host: string, port: number | null) => `${host.includes(":") ? `[${host}]` : host}:${port}`;
  const labelOf = (id: string) => connections.find((c) => c.connId === id)?.label ?? `${id.slice(0, 8)} (kapalı)`;

  async function load() {
    try {
      forwards = await api.forwardList();
      loadError = null;
    } catch (e) {
      loadError = errorText(e);
    }
  }

  async function start(e: SubmitEvent) {
    e.preventDefault();
    submitted = true;
    if (!valid || !connId || busy) return;
    const spec: ForwardSpec = {
      kind,
      bindHost: bindHost.trim(),
      bindPort: parsePort(bindPort)!,
      destHost: kind === "local" ? destHost.trim() : null,
      destPort: kind === "local" ? parsePort(destPort) : null,
    };
    busy = true;
    try {
      await api.forwardStart(connId, spec);
      toast(`Tünel başlatıldı: ${addr(spec.bindHost, spec.bindPort)}`, "success");
      submitted = false;
      bindPort = "";
    } catch (err) {
      toast(errorText(err), "error");
    } finally {
      busy = false;
      void load();
    }
  }

  async function stop(f: ActiveForward) {
    try {
      await api.forwardStop(f.id);
    } catch (e) {
      toast(errorText(e), "error");
    }
    void load();
  }

  onMount(() => {
    void load();
    let unlisten: (() => void) | undefined;
    let destroyed = false;
    onForwardClosed((ev) => {
      if (ev.error) toast(`Tünel kapandı: ${ev.error}`, "error");
      void load();
    }).then(
      (fn) => (destroyed ? fn() : (unlisten = fn)),
      (e) => console.error("forward-closed dinlenemedi:", e),
    );
    return () => {
      destroyed = true;
      unlisten?.();
    };
  });
</script>

{#snippet err(id: string, msg: string | null)}
  {#if submitted && msg}<p id="{id}-err" class="field-error" role="alert">{msg}</p>{/if}
{/snippet}

<div class="h-full overflow-auto bg-page p-4">
  <div class="mx-auto max-w-4xl space-y-4">
    <section class="card p-4" aria-labelledby="fw-new">
      <h2 id="fw-new" class="mb-4 flex items-center gap-2 text-sm font-semibold text-fg-strong">
        <Icon name="network" size={16} class="text-muted" /> Yeni tünel
      </h2>

      {#if !connections.length}
        <p class="flex items-center gap-2 rounded-lg border border-line bg-wash p-3 text-sm text-subtle">
          <Icon name="info" size={16} class="text-muted" />
          Tünel oluşturmak için önce açık bir SSH bağlantısı gerekir. Bir sunucuya bağlanıp bu sekmeye dönün.
        </p>
      {:else}
        <form onsubmit={start} class="space-y-4" novalidate>
          <div class="grid gap-4 sm:grid-cols-2">
            <div>
              <label class="label" for="fw-conn">Bağlantı</label>
              <select id="fw-conn" class="field" bind:value={connId}>
                {#each connections as c (c.connId)}<option value={c.connId}>{c.label}</option>{/each}
              </select>
            </div>
            <fieldset>
              <legend class="label">Tür</legend>
              <div class="segmented w-full">
                {#each [["local", "Yerel (-L)"], ["dynamic", "Dinamik SOCKS (-D)"]] as [v, l] (v)}
                  <label class="segment">
                    <input type="radio" class="sr-only" name="fw-kind" value={v} bind:group={kind} />
                    {l}
                  </label>
                {/each}
              </div>
            </fieldset>
          </div>

          <p class="-mt-1 text-xs leading-4 text-muted">
            {kind === "local"
              ? "Bu bilgisayardaki bir portu SSH sunucusu üzerinden hedef adrese iletir (ör. uzak veritabanına yerelden erişim)."
              : "Yerel bir SOCKS5 proxy açar; tarayıcı ve uygulamaların trafiği SSH sunucusu üzerinden çıkar."}
          </p>

          <div class="grid gap-x-3 gap-y-4 sm:grid-cols-[1fr_7rem_1fr_7rem]">
            <div>
              <label class="label" for="fw-bhost">Dinlenecek adres</label>
              <input
                id="fw-bhost"
                class="field font-mono"
                aria-invalid={submitted && !!errors.bindHost}
                aria-describedby={submitted && errors.bindHost ? "fw-bhost-err" : undefined}
                spellcheck="false"
                bind:value={bindHost}
              />
              {@render err("fw-bhost", errors.bindHost)}
            </div>
            <div>
              <label class="label" for="fw-bport">Yerel port</label>
              <input
                id="fw-bport"
                class="field font-mono"
                aria-invalid={submitted && !!errors.bindPort}
                aria-describedby={submitted && errors.bindPort ? "fw-bport-err" : undefined}
                inputmode="numeric"
                placeholder="8080"
                bind:value={bindPort}
              />
              {@render err("fw-bport", errors.bindPort)}
            </div>
            {#if kind === "local"}
              <div>
                <label class="label" for="fw-dhost">Hedef adres</label>
                <input
                  id="fw-dhost"
                  class="field font-mono"
                  aria-invalid={submitted && !!errors.destHost}
                  aria-describedby={submitted && errors.destHost ? "fw-dhost-err" : undefined}
                  spellcheck="false"
                  placeholder="localhost"
                  bind:value={destHost}
                />
                {@render err("fw-dhost", errors.destHost)}
              </div>
              <div>
                <label class="label" for="fw-dport">Hedef port</label>
                <input
                  id="fw-dport"
                  class="field font-mono"
                  aria-invalid={submitted && !!errors.destPort}
                  aria-describedby={submitted && errors.destPort ? "fw-dport-err" : undefined}
                  inputmode="numeric"
                  placeholder="5432"
                  bind:value={destPort}
                />
                {@render err("fw-dport", errors.destPort)}
              </div>
            {/if}
          </div>

          {#if exposed}
            <p class="flex items-start gap-2 rounded-lg border border-warn-line bg-warn-soft p-3 text-xs leading-4 text-warn-fg" role="alert">
              <Icon name="shield-alert" size={16} />
              <span>
                <strong>{bindHost.trim()}</strong> yerel döngü (loopback) adresi değil: ağdaki diğer makineler de bu tüneli kullanabilir.
                Yalnızca bu bilgisayar için 127.0.0.1 kullanın.
              </span>
            </p>
          {/if}

          <div class="flex justify-end">
            <button type="submit" class="btn btn-primary" disabled={busy || !connId}>
              <Icon name="play" size={14} /> Tüneli başlat
            </button>
          </div>
        </form>
      {/if}
    </section>

    <section class="card" aria-labelledby="fw-active">
      <div class="flex h-11 items-center justify-between border-b border-line pr-2 pl-4">
        <h2 id="fw-active" class="flex items-center gap-2 text-sm font-semibold text-fg-strong">
          Etkin tüneller
          {#if forwards.length}<span class="badge">{forwards.length}</span>{/if}
        </h2>
        <button type="button" class="btn-icon" aria-label="Yenile" title="Yenile" onclick={load}>
          <Icon name="refresh" />
        </button>
      </div>
      {#if loadError}
        <div class="empty" role="alert">
          <Icon name="alert" class="text-danger" />
          <p class="text-danger">Tüneller alınamadı: {loadError}</p>
        </div>
      {:else if !forwards.length}
        <p class="empty">Etkin tünel yok.</p>
      {:else}
        <table class="table">
          <thead>
            <tr>
              <th class="pl-4">Tür</th>
              <th>Yerel adres</th>
              <th>Hedef</th>
              <th>Bağlantı</th>
              <th class="pr-4"><span class="sr-only">İşlemler</span></th>
            </tr>
          </thead>
          <tbody>
            {#each forwards as f (f.id)}
              <tr>
                <td class="pl-4"><span class="badge">{f.spec.kind === "local" ? "-L" : "-D"}</span> {f.spec.kind === "local" ? "Yerel" : "Dinamik"}</td>
                <td class="font-mono text-xs">
                  {addr(f.spec.bindHost, f.spec.bindPort)}
                  {#if !isLoopback(f.spec.bindHost)}
                    <span class="ml-1 text-warning" title="Ağa açık"><Icon name="shield-alert" size={12} class="inline" /><span class="sr-only">ağa açık</span></span>
                  {/if}
                </td>
                <td class="font-mono text-xs">
                  {f.spec.kind === "dynamic" ? "SOCKS5" : addr(f.spec.destHost ?? "", f.spec.destPort)}
                </td>
                <td class="max-w-48 truncate text-subtle">{labelOf(f.connId)}</td>
                <td class="pr-4 text-right">
                  <button
                    type="button"
                    class="btn btn-sm"
                    aria-label="{addr(f.spec.bindHost, f.spec.bindPort)} tünelini durdur"
                    onclick={() => stop(f)}
                  >
                    <Icon name="stop" size={12} /> Durdur
                  </button>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </section>
  </div>
</div>
