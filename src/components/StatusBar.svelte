<script lang="ts">
  import { version } from "../../package.json";
  import { app, joinedCount, liveConnections, lockVault, setMultiExec } from "../lib/app.svelte";
  import { toggleTheme, ui } from "../lib/settings.svelte";
  import Icon from "./Icon.svelte";
  import UpdateNotice from "./UpdateNotice.svelte";

  const live = $derived(liveConnections().length);
</script>

<footer class="flex h-7 shrink-0 items-center gap-3 border-t border-line bg-surface px-2 text-xs text-subtle">
  <span class="flex items-center gap-1.5" title="Açık SSH bağlantıları">
    <Icon name="plug" size={13} class={live ? "text-success" : ""} />
    {live} bağlantı
  </span>

  {#if app.multiExec}
    <div class="flex items-center gap-2 rounded bg-primary-700 py-0.5 pr-0.5 pl-2 font-medium text-white" role="status">
      <Icon name="broadcast" size={13} />
      Çoklu komut açık: {joinedCount()} terminal
      <button
        type="button"
        class="rounded px-1.5 py-px hover:bg-white/20 focus-visible:outline-white"
        onclick={() => setMultiExec(false)}
      >
        Kapat
      </button>
    </div>
  {/if}

  <div class="ml-auto flex items-center gap-1">
    <UpdateNotice />
    <button
      type="button"
      class="btn-icon size-6"
      aria-label="Kasayı kilitle"
      aria-keyshortcuts="Control+Shift+L"
      title="Kasayı kilitle (Ctrl+Shift+L)"
      onclick={lockVault}
    >
      <Icon name="lock" size={14} />
    </button>
    <button
      type="button"
      class="btn-icon size-6"
      aria-label={ui.dark ? "Açık temaya geç" : "Koyu temaya geç"}
      title={ui.dark ? "Açık tema" : "Koyu tema"}
      onclick={(e) => toggleTheme(e.currentTarget)}
    >
      <Icon name={ui.dark ? "sun" : "moon"} size={14} />
    </button>
    <button
      type="button"
      class="btn-icon size-6"
      aria-label="Ayarlar"
      title="Ayarlar"
      onclick={() => (app.settingsOpen = true)}
    >
      <Icon name="settings" size={14} />
    </button>
    <span class="pl-1 font-mono text-muted">v{version}</span>
  </div>
</footer>
