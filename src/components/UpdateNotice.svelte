<script lang="ts">
  import { untrack } from "svelte";
  import { app, liveSessions } from "../lib/app.svelte";
  import { fmtDate as fmt, fmtNumber, t } from "../lib/i18n.svelte";
  import { api } from "../lib/api";
  import { settings } from "../lib/settings.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import { autoCheck, downloadAndInstall, downloadInBackground, plainNotes, releaseUrl, restart, startAutoChecks, updates } from "../lib/updates.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  const unlocked = $derived(app.vault === "unlocked");
  const u = $derived(updates.available);
  const live = $derived(liveSessions().length);

  $effect(() => {
    if (unlocked) startAutoChecks();
  });

  // Turned on, in any window: an update that is already known is not found again by the next check
  $effect(() => {
    if (settings.autoDownloadUpdates) untrack(() => void downloadInBackground());
  });

  function fmtDate(d?: string): string {
    const date = d ? new Date(d) : null;
    return date && !Number.isNaN(date.getTime()) ? fmt(date, { dateStyle: "long" }) : "";
  }

  function consent(yes: boolean): void {
    settings.checkUpdates = yes;
    if (yes) void autoCheck();
  }
</script>

{#if u && unlocked}
  <button
    type="button"
    class="badge border-transparent bg-accent-soft text-link hover:underline"
    title={t("update.badgeTitle")}
    onclick={() => (updates.dialogOpen = true)}
  >
    <Icon name="download" size={12} />{t("update.title", { version: u.version })}
  </button>
{/if}

{#if unlocked && settings.checkUpdates === null && (!updates.managed || updates.packaged)}
  <!-- Existing users are asked once; no request is sent until they answer -->
  <div
    class="toast fixed end-4 bottom-10 z-50 w-80 max-w-[calc(100vw-2rem)] text-xs whitespace-normal"
    role="region"
    aria-labelledby="upd-consent-title"
  >
    <Icon name="info" class="mt-0.5 text-link" />
    <div class="min-w-0 flex-1 space-y-2 leading-5">
      <p id="upd-consent-title" class="font-medium text-fg-strong">{t("update.consentTitle")}</p>
      <p class="text-fg-2">{t("update.consentText")}</p>
      <div class="flex justify-end gap-2">
        <button type="button" class="btn btn-sm" onclick={() => consent(false)}>{t("update.no")}</button>
        <button type="button" class="btn btn-primary btn-sm" onclick={() => consent(true)}>{t("update.yes")}</button>
      </div>
    </div>
  </div>
{/if}

{#if u}
  <Modal bind:open={updates.dialogOpen} title={t("update.title", { version: u.version })}>
    <div class="space-y-3">
      <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
        <dt class="text-muted">{t("update.newVersion")}</dt>
        <dd class="font-mono text-fg-strong" dir="ltr">v{u.version}</dd>
        <dt class="text-muted">{t("update.currentVersion")}</dt>
        <dd class="font-mono" dir="ltr">v{u.currentVersion}</dd>
        {#if fmtDate(u.date)}
          <dt class="text-muted">{t("update.releaseDate")}</dt>
          <dd>{fmtDate(u.date)}</dd>
        {/if}
      </dl>
      {#if u.body?.trim()}
        <div>
          <span class="label">{t("update.releaseNotes")}</span>
          <!-- Plain text: Svelte escapes it, HTML is not interpreted -->
          <pre
            dir="auto"
            class="max-h-60 overflow-auto rounded-lg border border-line bg-wash p-3 font-sans text-xs leading-5 break-words whitespace-pre-wrap text-fg-2">{plainNotes(u.body.trim())}</pre>
        </div>
      {/if}
      <p class="flex items-start gap-2 rounded-lg bg-accent-soft px-3 py-2 text-xs text-fg-2">
        <Icon name="alert" size={14} class="mt-0.5 shrink-0 text-link" />
        <span
          >{updates.managed
            ? t("update.packageNote")
            : t(live ? "update.restartWarningLive" : "update.restartWarning", { count: live })}</span
        >
      </p>
      {#if updates.phase === "downloading"}
        <div class="space-y-1">
          <div
            class="h-1 overflow-hidden rounded-full bg-line"
            role="progressbar"
            aria-label={t("update.progress")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={updates.progress === null ? undefined : Math.round(updates.progress * 100)}
          >
            <div
              class="h-full bg-primary-500 {updates.progress === null ? 'w-1/3 animate-pulse' : 'transition-[width]'}"
              style:inline-size={updates.progress === null ? undefined : `${updates.progress * 100}%`}
            ></div>
          </div>
          <p class="text-xs text-muted" role="status">
            {updates.progress === null
              ? t("update.downloading")
              : t("update.downloadingPercent", { percent: fmtNumber(updates.progress, { style: "percent" }) })}
          </p>
        </div>
      {:else if updates.phase === "ready"}
        <p class="text-xs text-success" role="status">{t("update.ready")}</p>
      {:else if updates.phase === "installed"}
        <p class="text-xs text-success" role="status">
          {t("update.installed")}{#if updates.newer}{" "}{t("update.newerAfterRestart", { version: updates.newer })}{/if}
        </p>
      {/if}
    </div>
    {#snippet footer()}
      <button type="button" class="btn" onclick={() => (updates.dialogOpen = false)}>{t("update.close")}</button>
      {#if updates.managed}
        <button
          type="button"
          class="btn btn-primary"
          onclick={() => api.openExternalUrl(releaseUrl(u.version)).catch((e) => toast(errorText(e), "error"))}
        >
          <Icon name="github" size={14} />{t("update.openRelease")}
        </button>
      {:else if updates.phase === "installed"}
        <button type="button" class="btn btn-primary" onclick={restart}><Icon name="refresh" size={14} />{t("update.restart")}</button>
      {:else}
        <button
          type="button"
          class="btn btn-primary"
          disabled={updates.phase === "downloading"}
          onclick={downloadAndInstall}
        >
          <Icon name="download" size={14} />{t(updates.phase === "ready" ? "update.apply" : "update.install")}
        </button>
      {/if}
    {/snippet}
  </Modal>
{/if}
