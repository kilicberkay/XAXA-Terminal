<script lang="ts">
  import { app, type Tab } from "../lib/app.svelte";
  import { desktopPreviews } from "../lib/desktopRenderer";
  import { t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let {
    tabs,
    activeTabId,
    onselect,
    onclose,
  }: {
    tabs: Tab[];
    activeTabId: string | null;
    onselect: (tabId: string) => void;
    onclose: () => void;
  } = $props();

  let open = $state(true);


  const desktopTabs = $derived(tabs.filter((tab) => tab.kind === "rdp" || tab.kind === "vnc"));

  function tabStatus(tab: Tab): "connected" | "connecting" | "closed" {
    if (tab.connecting) return "connecting";
    if (tab.connId && (app.connections[tab.connId]?.status ?? "connected") === "connected") return "connected";
    return "closed";
  }

  function tabHost(tab: Tab): string {
    const req = tab.kind === "rdp" ? tab.rdpReq : tab.vncReq;
    if (!req?.host) return "";
    const defaultPort = tab.kind === "rdp" ? 3389 : 5900;
    return req.port && req.port !== defaultPort ? `${req.host}:${req.port}` : req.host;
  }

  function tabResolution(tab: Tab): string {
    const meta = tab.vncMeta;
    return meta && meta.width > 0 && meta.height > 0 ? `${meta.width}×${meta.height}` : "";
  }

  function preview(canvas: HTMLCanvasElement, id: string) {
    const draw = () => desktopPreviews.get(id)?.(canvas);
    draw();
    const timer = setInterval(draw, 1500);
    return { destroy: () => clearInterval(timer) };
  }

  function selectTab(tabId: string): void {
    open = false;
    onselect(tabId);
    onclose();
  }
</script>

<Modal bind:open title={t("desktop.desktopWallTitle")} width="max-w-5xl" onclose={onclose}>
  {#if desktopTabs.length === 0}
    <div class="flex flex-col items-center justify-center gap-2 py-12 text-center text-muted">
      <Icon name="monitors" size={28} />
      <p class="text-sm">{t("desktop.desktopWallTitle")}</p>
    </div>
  {:else}
    <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {#each desktopTabs as tab (tab.id)}
        {@const status = tabStatus(tab)}
        {@const active = tab.id === activeTabId}
        {@const host = tabHost(tab)}
        {@const resolution = tabResolution(tab)}
        <button
          type="button"
          class="group flex flex-col overflow-hidden rounded-lg border text-start transition-colors {active
            ? 'border-primary-500 bg-accent-soft/40 ring-1 ring-primary-500/40'
            : 'border-line bg-raised hover:border-line-strong hover:bg-wash'}"
          onclick={() => selectTab(tab.id)}
        >
          <div class="relative aspect-video w-full overflow-hidden border-b border-line bg-page">
            {#if status === "connected"}
              <canvas width="320" height="180" aria-hidden="true" class="h-full w-full bg-black" use:preview={tab.id}></canvas>
            {:else}
              <div class="flex h-full w-full flex-col items-center justify-center gap-1.5 text-muted">
                <Icon name="monitor" size={26} />
                {#if host}
                  <span class="max-w-[85%] truncate font-mono text-[11px]" dir="ltr">{host}</span>
                {/if}
              </div>
            {/if}

            <span
              class="absolute start-2 top-2 inline-flex items-center gap-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-white backdrop-blur-xs"
            >
              <span
                class="h-1.5 w-1.5 rounded-full {status === 'connected'
                  ? 'bg-success-border'
                  : status === 'connecting'
                    ? 'bg-warning-border animate-pulse'
                    : 'bg-danger-border'}"
              ></span>
              <span>{tab.kind.toUpperCase()}</span>
            </span>

            {#if resolution}
              <span
                class="absolute bottom-2 end-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-white/90 backdrop-blur-xs"
                dir="ltr"
              >
                {resolution}
              </span>
            {/if}
          </div>

          <div class="flex min-w-0 flex-col gap-0.5 px-3 py-2">
            <span class="truncate text-xs font-semibold text-fg-strong group-hover:text-link" title={tab.title}>
              {tab.title}
            </span>
            {#if host}
              <span class="truncate font-mono text-[11px] text-muted" dir="ltr" title={host}>
                {host}
              </span>
            {/if}
          </div>
        </button>
      {/each}
    </div>
  {/if}

  {#snippet footer()}
    <button type="button" class="btn btn-ghost btn-sm" onclick={() => { open = false; onclose(); }}>
      {t("common.close")}
    </button>
  {/snippet}
</Modal>
