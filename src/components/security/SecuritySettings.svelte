<script lang="ts">
  import { tick } from "svelte";
  import { open as openFile, save as saveFile } from "@tauri-apps/plugin-dialog";
  import { api, type VaultLocation } from "../../lib/api";
  import { app, loadProfiles, loadSnippets, lockVault, remember, setRemember, setRememberFlag, settleBeforeLock } from "../../lib/app.svelte";
  import { t } from "../../lib/i18n.svelte";
  import Rich from "../Rich.svelte";
  import { newPasswordErrors } from "../../lib/password";
  import { record } from "../../lib/history.svelte";
  import { portableSettings, previewVaultSettings, type SettingsImportPreview, AUTO_LOCK_OPTIONS, isMac, keyLabel, onWindows, settings, shortcut } from "../../lib/settings.svelte";
  import { errorText, toast } from "../../lib/toast.svelte";
  import SettingsImportDialog from "../SettingsImportDialog.svelte";
  import ConfirmDialog from "../ConfirmDialog.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";
  import NewPassword from "./NewPassword.svelte";
  import PasswordInput from "./PasswordInput.svelte";
  import ResetVaultDialog from "./ResetVaultDialog.svelte";

  let importPreview = $state.raw<SettingsImportPreview | null>(null);
  type Action = "change" | "export" | "import";
  const TITLES: Record<Action, string> = {
    change: "security.changeTitle",
    export: "security.exportTitle",
    import: "security.importTitle",
  };
  const filters = () => [{ name: t("security.exportFilter"), extensions: ["xaxa-export"] }];

  const uid = $props.id();
  let action = $state<Action>("change");
  let dlgOpen = $state(false);
  /** Counts the opened forms: a request that ends later must not close or fill the next one */
  let opened = 0;
  let resetOpen = $state(false);
  let path = $state("");
  // change: current = current master password; import: current = file password
  let current = $state("");
  let next = $state("");
  let confirm = $state("");
  let tried = $state(false);
  let busy = $state(false);
  let error = $state("");
  /** Import: settings in the file are applied only when ticked */
  let withSettings = $state(false);

  let rememberBusy = $state(false);
  let vaultLoc = $state<VaultLocation | null>(null);
  let locBusy = $state(false);
  /** The picked folder has another vault: asked before switching to it (dir null: the default folder) */
  let switchOpen = $state(false);
  let switchDir = $state<string | null>(null);

  const captureProtection = onWindows() || isMac();

  $effect(() => {
    void api
      .vaultLocationGet()
      .then((loc) => (vaultLoc = loc))
      .catch(() => {});
  });

  async function pickVaultDir(): Promise<void> {
    if (locBusy) return;
    locBusy = true;
    try {
      const picked = await openFile({ directory: true, multiple: false, title: t("security.vaultLocationChoose") });
      if (typeof picked !== "string") return;
      await setVaultDir(picked);
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      locBusy = false;
    }
  }

  async function setVaultDir(dir: string | null, switchVault = false): Promise<void> {
    locBusy = true;
    switchOpen = false;
    try {
      // Switching to a folder that holds another vault locks this one
      await settleBeforeLock();
      vaultLoc = await api.vaultLocationSet(dir, switchVault);
      toast(t("security.vaultLocationUpdated"), "success");
    } catch (e) {
      if (e === "err.vault.folderHasVault") {
        switchDir = dir;
        switchOpen = true;
      } else toast(errorText(e), "error");
    } finally {
      locBusy = false;
    }
  }

  async function toggleRemember(e: Event): Promise<void> {
    const el = e.currentTarget as HTMLInputElement;
    const on = el.checked;
    rememberBusy = true;
    try {
      await setRemember(on);
      toast(t(on ? "security.rememberOn" : "security.rememberOff"), "success");
    } catch (err) {
      el.checked = !on;
      toast(errorText(err), "error");
    } finally {
      rememberBusy = false;
    }
  }

  const currentError = $derived(tried && !current ? t("security.passwordRequired") : "");

  function clear(): void {
    current = next = confirm = "";
    tried = false;
    error = "";
  }

  function show(a: Action, p = ""): void {
    clear();
    action = a;
    path = p;
    withSettings = false;
    opened++;
    dlgOpen = true;
  }

  async function pickExport(): Promise<void> {
    try {
      const p = await saveFile({
        title: t("security.exportTitle"),
        defaultPath: t("security.exportFileName"),
        filters: filters(),
      });
      if (p) show("export", p);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function pickImport(): Promise<void> {
    try {
      const p = await openFile({ title: t("security.importTitle"), multiple: false, directory: false, filters: filters() });
      if (typeof p === "string") show("import", p);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  const fileName = (p: string): string => p.split(/[\\/]/).pop() ?? p;

  async function submit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (busy) return;
    tried = true;
    error = "";
    const errs = newPasswordErrors(next, confirm);
    if (action !== "export" && !current) return;
    if (action !== "import" && (errs.password || errs.confirm)) return;
    const [a, cur, nw, file, applySettings, form] = [action, current, next, path, withSettings, opened];
    clear(); // passwords are cleared from state as soon as the request is sent
    busy = true;
    try {
      if (a === "change") {
        const keychainError = await api.vaultChangePassword(cur, nw);
        toast(t("security.changed"), "success");
        // The keychain also fails where it was never used: only a device that remembered the vault loses something
        if (keychainError && remember.on) {
          setRememberFlag(false);
          toast(t("security.changedNotRemembered", { setting: t("security.remember"), error: errorText(keychainError) }), "error");
        }
      } else if (a === "export") {
        await api.vaultExport(file, nw, portableSettings());
        toast(t("security.exported"), "success");
        record("vault.export", fileName(file));
      } else {
        const res = await api.vaultImport(file, cur);
        toast(t("security.imported", { count: res.added }), "success");
        record("vault.import", fileName(file), { count: res.added });
        await Promise.all([loadProfiles(), loadSnippets()]);
        if (applySettings && res.settings != null) {
          importPreview = previewVaultSettings(res.settings);
          if (!importPreview) toast(t("settings.importInvalid"), "error");
        }
      }
      if (form === opened) dlgOpen = false;
    } catch (err) {
      // Closed while it ran: the dialog can't show it any more
      if (!dlgOpen || form !== opened) {
        toast(errorText(err), "error");
        return;
      }
      error = errorText(err);
      await tick();
      document.getElementById(`${uid}-form`)?.querySelector("input")?.focus();
    } finally {
      busy = false;
    }
  }
</script>

<div class="space-y-4">
  <div>
    <label class="label" for="{uid}-autolock">{t("security.autoLock")}</label>
    <select id="{uid}-autolock" class="field w-48" bind:value={settings.autoLockMinutes} aria-describedby="{uid}-autolock-help">
      {#each AUTO_LOCK_OPTIONS as m (m)}
        <option value={m}>{m === 0 ? t("security.never") : t("security.minutes", { count: m })}</option>
      {/each}
    </select>
    <p id="{uid}-autolock-help" class="help">
      {t("security.autoLockHelp")}
      {#if shortcut("lock")}
        <Rich key="security.autoLockManual" params={{ keys: keyLabel(shortcut("lock")) }} tag="span" tagClass="kbd" dir="ltr" />
      {/if}
    </p>
  </div>

  <div class="flex items-start justify-between gap-4">
    <div>
      <label class="text-sm text-fg" for="{uid}-remember">{t("security.remember")}</label>
      <p id="{uid}-remember-help" class="help">{t("security.rememberHelp")}</p>
    </div>
    <input
      id="{uid}-remember"
      type="checkbox"
      class="switch mt-0.5"
      role="switch"
      checked={remember.on}
      disabled={rememberBusy}
      onchange={toggleRemember}
      aria-describedby="{uid}-remember-help"
    />
  </div>

  <!-- Only the label dims: the help text of a disabled setting stays readable -->
  <div class="flex items-start justify-between gap-4">
    <div>
      <label class="text-sm text-fg {captureProtection ? '' : 'opacity-60'}" for="{uid}-cp">{t("security.contentProtection")}</label>
      <p id="{uid}-cp-help" class="help">{t("security.contentProtectionHelp")}</p>
    </div>
    <input
      id="{uid}-cp"
      type="checkbox"
      class="switch mt-0.5"
      role="switch"
      disabled={!captureProtection}
      bind:checked={() => captureProtection && settings.contentProtection, (on) => (settings.contentProtection = on)}
      aria-describedby="{uid}-cp-help"
    />
  </div>

  <div class="flex items-start justify-between gap-4" data-search={t("security.khTitle")}>
    <div>
      <p class="text-sm text-fg" id="{uid}-kh">{t("security.khTitle")}</p>
      <p id="{uid}-kh-help" class="help">{t("security.khHelp")}</p>
    </div>
    <button
      type="button"
      class="btn shrink-0"
      aria-labelledby="{uid}-kh-btn {uid}-kh"
      aria-describedby="{uid}-kh-help"
      onclick={() => (app.knownHostsOpen = true)}
    >
      <Icon name="shield" size={14} /><span id="{uid}-kh-btn">{t("security.manage")}</span>
    </button>
  </div>

  <div class="flex flex-wrap gap-2">
    <button type="button" class="btn" onclick={lockVault}>
      <Icon name="lock" size={14} />{t("security.lockNow")}
    </button>
    <button type="button" class="btn" onclick={() => show("change")}><Icon name="key" size={14} />{t("security.changeTitle")}</button>
    <button type="button" class="btn" onclick={pickExport}><Icon name="download" size={14} />{t("security.exportButton")}</button>
    <button type="button" class="btn" onclick={pickImport}><Icon name="upload" size={14} />{t("security.importTitle")}</button>
  </div>

  {#if vaultLoc}
    <div class="space-y-2 rounded-lg border border-line p-3" role="group" aria-labelledby="{uid}-loc">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <p class="text-sm font-medium text-fg" id="{uid}-loc">{t("security.vaultLocation")}</p>
          <p class="help mt-0.5">{t("security.vaultLocationHelp")}</p>
          <p class="mt-1 truncate font-mono text-xs text-fg-2" dir="ltr" title={vaultLoc.dir}>{vaultLoc.dir}</p>
        </div>
        <div class="flex shrink-0 gap-1.5">
          <button type="button" class="btn btn-sm" disabled={locBusy} onclick={pickVaultDir}>
            <Icon name="folder" size={13} />{t("security.vaultLocationChoose")}
          </button>
          {#if vaultLoc.isCustom}
            <button type="button" class="btn btn-ghost btn-sm" disabled={locBusy} onclick={() => setVaultDir(null)}>
              {t("security.vaultLocationReset")}
            </button>
          {/if}
        </div>
      </div>
    </div>
  {/if}

  <div class="rounded-lg border border-danger/30 p-3" role="group" aria-labelledby="{uid}-danger">
    <h4 id="{uid}-danger" class="text-sm font-semibold text-danger">{t("security.dangerZone")}</h4>
    <div class="mt-1 flex items-center justify-between gap-4">
      <p class="help mt-0">{t("security.resetHelp")}</p>
      <button type="button" class="btn btn-danger shrink-0" onclick={() => (resetOpen = true)}>
        <Icon name="trash" size={14} />{t("security.resetTitle")}
      </button>
    </div>
  </div>
</div>

<Modal bind:open={dlgOpen} title={t(TITLES[action])} onclose={clear}>
  <form id="{uid}-form" class="space-y-3" onsubmit={submit} novalidate>
    {#if action !== "change"}
      <p class="text-xs text-muted">
        <Rich key="security.file" params={{ path }} tag="span" tagClass="font-mono break-all text-fg-2" dir="ltr" />
      </p>
    {/if}
    {#if action === "export"}
      <div class="flex gap-2 rounded-lg border border-warn-line bg-warn-soft p-3 text-xs text-warn-fg">
        <Icon name="alert" size={14} class="mt-0.5 text-warn-strong" />
        <p>{t("security.exportWarning")}</p>
      </div>
    {/if}
    {#if action !== "change"}
      <p class="help">{t("security.importStripped")}</p>
    {:else if vaultLoc?.isCustom}
      <p class="help">{t("security.changeOtherDevices")}</p>
    {/if}
    {#if action !== "export"}
      <PasswordInput
        id="{uid}-cur"
        label={t(action === "change" ? "security.currentPassword" : "security.filePassword")}
        bind:value={current}
        autocomplete={action === "change" ? "current-password" : "off"}
        error={currentError}
        autofocus
        disabled={busy}
      />
    {/if}
    {#if action === "import"}
      <div class="flex items-start gap-2">
        <input
          id="{uid}-imp-settings"
          type="checkbox"
          class="mt-0.5"
          bind:checked={withSettings}
          disabled={busy}
          aria-describedby="{uid}-imp-settings-help"
        />
        <div>
          <label class="text-sm text-fg" for="{uid}-imp-settings">{t("security.importSettings")}</label>
          <p id="{uid}-imp-settings-help" class="help">{t("security.importSettingsHelp")}</p>
        </div>
      </div>
    {/if}
    {#if action !== "import"}
      <NewPassword
        id="{uid}-new"
        label={t(action === "change" ? "security.newPassword" : "security.filePassword")}
        bind:value={next}
        bind:confirm
        {tried}
        autofocus={action === "export"}
        disabled={busy}
      />
    {/if}
    {#if error}<p class="field-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (dlgOpen = false)}>{t("common.cancel")}</button>
    <button type="submit" form="{uid}-form" class="btn btn-primary" disabled={busy}>
      {#if busy}<Icon name="refresh" size={14} class="animate-spin" />{/if}
      {t(action === "change" ? "security.change" : action === "export" ? "security.export" : "security.importTitle")}
    </button>
  {/snippet}
</Modal>

<SettingsImportDialog bind:preview={importPreview} />
<ResetVaultDialog bind:open={resetOpen} />

<ConfirmDialog
  bind:open={switchOpen}
  title={t("security.switchVaultTitle")}
  action={t("security.switchVault")}
  variant="primary"
  onconfirm={() => setVaultDir(switchDir, true)}
>
  <p><Rich key="security.switchVaultBody" params={{ dir: vaultLoc?.dir ?? "" }} tag="span" tagClass="font-mono break-all text-fg-2" dir="ltr" /></p>
</ConfirmDialog>
