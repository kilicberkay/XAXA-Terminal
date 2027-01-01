<script lang="ts">
  import { onMount, tick } from "svelte";
  import { api } from "../lib/api";
  import { app, initVault, remember, unlockRemembered, vaultOpened } from "../lib/app.svelte";
  import { fmtDate, t } from "../lib/i18n.svelte";
  import Rich from "./Rich.svelte";
  import { newPasswordErrors } from "../lib/password";
  import { settings } from "../lib/settings.svelte";
  import { errorText } from "../lib/toast.svelte";
  import { updates } from "../lib/updates.svelte";
  import Icon from "./Icon.svelte";
  import OpenBackupDialog from "./security/OpenBackupDialog.svelte";
  import NewPassword from "./security/NewPassword.svelte";
  import PasswordInput from "./security/PasswordInput.svelte";
  import ResetVaultDialog from "./security/ResetVaultDialog.svelte";

  let dialog: HTMLDialogElement;
  let password = $state("");
  let confirm = $state("");
  let tried = $state(false);
  let busy = $state(false);
  let error = $state("");
  let resetOpen = $state(false);
  /** After a wrong password: when the backup that can be opened instead was written (ms) */
  let backupAt = $state<number | null>(null);
  let backupOpen = $state(false);
  let checkUpdates = $state(true);

  const setup = $derived(app.vault === "setup");
  /** Portable mode, a package manager or the Store updates the app: it never asks GitHub, so there is no consent to give */
  const askChecks = $derived(!updates.managed || updates.packaged);

  // On mode change (loading → setup/lock, reset → setup) focus the first field; a password typed for the old mode is dropped
  $effect(() => {
    void app.vault;
    password = confirm = "";
    error = "";
    tried = false;
    backupAt = null;
    backupOpen = false;
    // setTimeout: run after the closing reset dialog restores focus
    setTimeout(focusFirst);
  });

  // Modal <dialog>: sits in the top layer above open dialogs, makes the rest inert and traps focus
  onMount(() => dialog.showModal());

  function focusFirst(): void {
    dialog?.querySelector<HTMLInputElement>("form input")?.focus();
  }

  async function openRemembered(): Promise<void> {
    if (busy) return;
    busy = true;
    error = "";
    if (!(await unlockRemembered())) {
      busy = false;
      await tick();
      focusFirst();
    }
  }

  async function useDefaultFolder(): Promise<void> {
    try {
      await api.vaultUseDefaultFolder();
      await initVault();
    } catch (err) {
      app.vaultError = errorText(err);
    }
  }

  async function submit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (busy) return;
    error = "";
    if (setup) {
      tried = true;
      const errs = newPasswordErrors(password, confirm);
      if (errs.password || errs.confirm) return;
    } else if (!password) return;
    const pw = password;
    password = confirm = ""; // the password is cleared from state as soon as the request is sent
    busy = true;
    try {
      await (setup ? api.vaultCreate(pw) : api.vaultUnlock(pw));
      if (setup && askChecks) settings.checkUpdates = checkUpdates;
      await vaultOpened();
    } catch (err) {
      error = errorText(err);
      tried = false;
      busy = false;
      await tick();
      focusFirst();
      if (!setup && err === "err.vault.wrongPassword") backupAt = (await api.vaultStatus().catch(() => null))?.backupAt ?? null;
    }
  }
</script>

<!-- The lock screen is always dark, regardless of the app theme -->
<dialog
  bind:this={dialog}
  class="dark m-0 size-full max-h-none max-w-none border-0 bg-page p-0 text-fg backdrop:bg-page"
  aria-labelledby="lock-title"
  oncancel={(e) => e.preventDefault()}
  onclose={() => dialog.isConnected && dialog.showModal()}
>
  <div
    class="grid min-h-full place-items-center overflow-auto bg-[radial-gradient(ellipse_at_top,rgb(var(--primary-rgb)/0.06),transparent_55%)] p-6"
  >
    <div class="card w-full max-w-sm overflow-hidden shadow-xl">
      <div class="p-6">
        <div class="mb-5 flex flex-col items-center gap-2.5 text-center">
          <!-- Brand opening motion: chevrons slide in, the cursor blinks twice in the channel, then the static mark -->
          <svg class="brand-mark size-12" viewBox="0 0 1024 1024" role="img" aria-label="XAXA Terminal">
            <rect width="1024" height="1024" rx="229.07" fill="#0E0E12" />
            <rect x="7.17" y="7.17" width="1009.66" height="1009.66" rx="221.9" fill="none" stroke="#2A2A31" stroke-width="14.34" />
            <path class="l" fill="#FFFFFF" d="M204.8 204.8 L345.57 204.8 L484.35 456.32 L484.35 567.68 L345.57 819.2 L204.8 819.2 L374.3 512 Z" />
            <path class="r" fill="#F74A87" d="M819.2 204.8 L678.43 204.8 L539.65 456.32 L539.65 567.68 L678.43 819.2 L819.2 819.2 L649.7 512 Z" />
            <rect class="c" x="503.4" y="454.86" width="17.2" height="114.28" fill="#FF6FA1" />
          </svg>
          <div>
            <h1 id="lock-title" class="mt-0.5 text-lg font-semibold tracking-tight text-fg-strong">
              {t(setup ? "lock.titleSetup" : app.vault === "locked" ? "lock.titleLocked" : "lock.titleOpening")}
            </h1>
          </div>
        </div>

        {#if app.vault === "loading"}
          {#if app.vaultError}
            <p class="field-error mb-3 text-center" role="alert">
              {app.vaultFolderMissing ? app.vaultError : t("lock.stateFailed", { error: app.vaultError })}
            </p>
            <button type="button" class="btn w-full" onclick={initVault}
              ><Icon name="refresh" size={14} />{t("lock.retry")}</button
            >
            {#if app.vaultFolderMissing}
              <button type="button" class="btn btn-ghost mt-2 w-full" aria-describedby="lock-default-help" onclick={useDefaultFolder}>
                {t("lock.useDefaultFolder")}
              </button>
              <p id="lock-default-help" class="help">{t("lock.useDefaultFolderHelp")}</p>
            {/if}
          {:else}
            <p class="flex items-center justify-center gap-2 text-sm text-muted" role="status">
              <Icon name="refresh" size={14} class="animate-spin" />{t("common.loading")}
            </p>
          {/if}
        {:else}
          <form class="space-y-4" onsubmit={submit} novalidate>
            {#if setup}
              <p class="text-sm text-fg-2">
                <Rich key="lock.setupInfo" tagClass="text-fg-strong" />
              </p>
              {#if app.legacyProfiles}
                <p class="flex items-center gap-2 rounded-lg bg-accent-soft px-3 py-2 text-xs text-fg-2">
                  <Icon name="info" size={14} class="text-link" />{t("lock.legacyMigrate")}
                </p>
              {/if}
              <NewPassword id="lock-new" bind:value={password} bind:confirm {tried} disabled={busy} />
              {#if askChecks}
                <label class="check items-start text-xs">
                  <input type="checkbox" class="mt-0.5" bind:checked={checkUpdates} disabled={busy} />
                  {t("lock.checkUpdates")}
                </label>
              {/if}
            {:else}
              <p class="text-center text-sm text-fg-2">
                {t("lock.enterPassword")}
                {#if app.tabs.length}<br /><span class="text-xs text-muted">{t("lock.sessionsRunning")}</span>{/if}
              </p>
              <PasswordInput
                id="lock-pw"
                label={t("password.master")}
                bind:value={password}
                autocomplete="current-password"
                {error}
                disabled={busy}
              />
            {/if}
            {#if setup && error}<p class="field-error" role="alert">{error}</p>{/if}

            <button type="submit" class="btn btn-primary h-9 w-full" disabled={busy || !password}>
              {#if busy}
                <Icon name="refresh" size={14} class="animate-spin" />{t(setup ? "lock.creating" : "lock.unlocking")}
              {:else}
                <Icon name={setup ? "shield" : "key"} size={14} />{t(setup ? "lock.create" : "lock.unlock")}
              {/if}
            </button>
          </form>
          {#if !setup && remember.on && !remember.lockedInSession}
            <button type="button" class="btn mt-2 h-9 w-full" disabled={busy} onclick={openRemembered}>
              <Icon name="shield" size={14} />{t("lock.unlockRemembered")}
            </button>
          {/if}
          {#if !setup}
            <!-- Always there, so a screen reader announces the offer when it appears -->
            <div role="status">
              {#if backupAt !== null}
                <p id="lock-backup-help" class="help mt-3">
                  {t("lock.openBackupHelp", { date: fmtDate(backupAt, { dateStyle: "medium", timeStyle: "short" }) })}
                </p>
              {/if}
            </div>
            {#if backupAt !== null}
              <button type="button" class="btn btn-ghost mt-2 w-full" disabled={busy} aria-describedby="lock-backup-help" onclick={() => (backupOpen = true)}>
                {t("lock.openBackup")}
              </button>
            {/if}
            <div class="mt-3 text-center">
              <button type="button" class="btn btn-ghost btn-sm text-muted" onclick={() => (resetOpen = true)}>
                {t("lock.forgot")}
              </button>
            </div>
          {/if}
        {/if}
      </div>
    </div>
  </div>
  <ResetVaultDialog bind:open={resetOpen} />
  {#if backupAt !== null}<OpenBackupDialog bind:open={backupOpen} at={backupAt} />{/if}
</dialog>

<style>
  /* Logo motion from the brand book: 320 ms standard easing, 530 ms blink, never loops */
  .brand-mark {
    overflow: hidden;
  }
  .brand-mark .l {
    animation: brand-in-l 320ms var(--ease-smooth) both;
  }
  .brand-mark .r {
    animation: brand-in-r 320ms var(--ease-smooth) both;
  }
  .brand-mark .c {
    opacity: 0;
    animation: brand-blink 1060ms steps(1, end) 420ms 2 both;
  }
  @keyframes brand-in-l {
    from {
      transform: translateX(-560px);
      opacity: 0;
    }
  }
  @keyframes brand-in-r {
    from {
      transform: translateX(560px);
      opacity: 0;
    }
  }
  @keyframes brand-blink {
    0% {
      opacity: 1;
    }
    50%,
    100% {
      opacity: 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .brand-mark .l,
    .brand-mark .r,
    .brand-mark .c {
      animation: none;
    }
  }
</style>
