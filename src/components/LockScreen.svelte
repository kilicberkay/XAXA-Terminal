<script lang="ts">
  import { onMount, tick } from "svelte";
  import { api } from "../lib/api";
  import { app, initVault, remember, unlockRemembered, vaultOpened } from "../lib/app.svelte";
  import { rich, t } from "../lib/i18n.svelte";
  import { newPasswordErrors } from "../lib/password";
  import { settings } from "../lib/settings.svelte";
  import { errorText } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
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
  let checkUpdates = $state(true);

  const setup = $derived(app.vault === "setup");

  // Kipte (yükleniyor → kurulum/kilit, sıfırlama → kurulum) ilk alana odaklan
  $effect(() => {
    void app.vault;
    error = "";
    tried = false;
    // setTimeout: kapanan sıfırlama diyaloğunun odak iadesinden sonra çalışsın
    setTimeout(focusFirst);
  });

  // Modal <dialog>: üst katmanda açık diyalogların da üstünde durur, gerisini etkisizleştirir ve odağı hapseder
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
    password = confirm = ""; // parola istek gönderilir gönderilmez durumdan silinir
    busy = true;
    try {
      await (setup ? api.vaultCreate(pw) : api.vaultUnlock(pw));
      if (setup) settings.checkUpdates = checkUpdates;
      await vaultOpened();
    } catch (err) {
      error = errorText(err);
      tried = false;
      busy = false;
      await tick();
      focusFirst();
    }
  }
</script>

<dialog
  bind:this={dialog}
  class="m-0 size-full max-h-none max-w-none border-0 bg-page p-0 text-fg backdrop:bg-page"
  aria-labelledby="lock-title"
  oncancel={(e) => e.preventDefault()}
  onclose={() => dialog.isConnected && dialog.showModal()}
>
  <div
    class="grid min-h-full place-items-center overflow-auto bg-[radial-gradient(ellipse_at_top,rgb(var(--primary-rgb)/0.14),transparent_60%)] p-6"
  >
    <div class="card w-full max-w-sm overflow-hidden shadow-2xl">
      <div class="h-1 bg-linear-to-r from-primary-400 via-primary-600 to-primary-800" aria-hidden="true"></div>
      <div class="p-6">
        <div class="mb-5 flex flex-col items-center gap-3 text-center">
          <span
            class="grid size-12 place-items-center rounded-2xl bg-linear-to-br from-primary-500 to-primary-800 text-white shadow-lg shadow-primary-700/30"
          >
            <Icon name={setup ? "shield" : "lock"} size={22} />
          </span>
          <div>
            <p lang="en" class="text-[11px] font-semibold tracking-[0.2em] text-primary-700 uppercase dark:text-primary-400">
              XAXA Terminal
            </p>
            <h1 id="lock-title" class="mt-1 text-lg font-semibold text-fg-strong">
              {t(setup ? "lock.titleSetup" : app.vault === "locked" ? "lock.titleLocked" : "lock.titleOpening")}
            </h1>
          </div>
        </div>

        {#if app.vault === "loading"}
          {#if app.vaultError}
            <p class="field-error mb-3 text-center" role="alert">{t("lock.stateFailed", { error: app.vaultError })}</p>
            <button type="button" class="btn w-full" onclick={initVault}
              ><Icon name="refresh" size={14} />{t("lock.retry")}</button
            >
          {:else}
            <p class="flex items-center justify-center gap-2 text-sm text-muted" role="status">
              <Icon name="refresh" size={14} class="animate-spin" />{t("lock.loading")}
            </p>
          {/if}
        {:else}
          <form class="space-y-4" onsubmit={submit} novalidate>
            {#if setup}
              <p class="text-sm text-fg-2">
                {#each rich("lock.setupInfo") as s, i (i)}{#if s.tag}<strong class="text-fg-strong">{s.text}</strong
                    >{:else}{s.text}{/if}{/each}
              </p>
              {#if app.legacyProfiles}
                <p class="flex items-center gap-2 rounded-lg bg-accent-soft px-3 py-2 text-xs text-fg-2">
                  <Icon name="info" size={14} class="text-link" />{t("lock.legacyMigrate")}
                </p>
              {/if}
              <NewPassword id="lock-new" bind:value={password} bind:confirm {tried} disabled={busy} />
              <label class="check items-start text-xs">
                <input type="checkbox" class="mt-0.5" bind:checked={checkUpdates} disabled={busy} />
                {t("lock.checkUpdates")}
              </label>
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
          {#if !setup && remember.on}
            <button type="button" class="btn mt-2 h-9 w-full" disabled={busy} onclick={openRemembered}>
              <Icon name="shield" size={14} />{t("lock.unlockRemembered")}
            </button>
          {/if}
          {#if !setup}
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
</dialog>
