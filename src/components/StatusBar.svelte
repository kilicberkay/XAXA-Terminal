<script lang="ts">
  import { version } from "../../package.json";
  import { app, joinedCount, liveConnections, lockVault, setMultiExec } from "../lib/app.svelte";
  import { shortcut, toggleTheme, ui } from "../lib/settings.svelte";
  import { t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";
  import UpdateNotice from "./UpdateNotice.svelte";

  const live = $derived(liveConnections().length);
</script>

<footer class="flex h-7 shrink-0 items-center gap-3 border-t border-line bg-surface px-2 text-xs text-subtle">
  <span class="flex items-center gap-1.5" title={t("status.openConnections")}>
    <Icon name="plug" size={13} class={live ? "text-success" : ""} />
    {t("status.connections", { count: live })}
  </span>

  {#if app.multiExec}
    <div class="flex items-center gap-2 rounded bg-primary-500 py-0.5 pe-0.5 ps-2 font-medium text-on-accent" role="status">
      <Icon name="broadcast" size={13} />
      {t("status.multiExecOn", { count: joinedCount() })}
      <button
        type="button"
        class="rounded px-1.5 py-px hover:bg-white/20 focus-visible:outline-white"
        onclick={() => setMultiExec(false)}
      >
        {t("common.close")}
      </button>
    </div>
  {/if}

  <div class="ms-auto flex items-center gap-1">
    <UpdateNotice />
    <button
      type="button"
      class="btn-icon size-6"
      aria-label={t("status.lockVault")}
      aria-keyshortcuts={["Control", "Meta"].map((m) => shortcut("lock").replace(/^Ctrl\+/, `${m}+`)).join(" ")}
      title={t("status.lockVaultShortcut", { keys: shortcut("lock") })}
      onclick={lockVault}
    >
      <Icon name="lock" size={14} />
    </button>
    <button
      type="button"
      class="btn-icon size-6"
      aria-label={t(ui.dark ? "status.switchLight" : "status.switchDark")}
      title={t(ui.dark ? "status.lightTheme" : "status.darkTheme")}
      onclick={(e) => toggleTheme(e.currentTarget)}
    >
      <Icon name={ui.dark ? "sun" : "moon"} size={14} />
    </button>
    <button
      type="button"
      class="btn-icon size-6"
      aria-label={t("status.settings")}
      title={t("status.settings")}
      onclick={() => (app.settingsOpen = true)}
    >
      <Icon name="settings" size={14} />
    </button>
    <span class="ps-1 font-mono text-muted">v{version}</span>
  </div>
</footer>
