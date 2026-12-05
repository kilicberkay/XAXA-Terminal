<script lang="ts">
  import { untrack } from "svelte";
  import { open as openFile } from "@tauri-apps/plugin-dialog";
  import { api, type AuthMethod, type Profile } from "../lib/api";
  import { app, loadProfiles, openProfile } from "../lib/app.svelte";
  import { has, t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import PasswordInput from "./security/PasswordInput.svelte";

  const tr = (key: string, fallback: string) => (has(key) ? t(key) : fallback);

  let {
    profile,
    draft,
    onsaved,
    onclose,
  }: {
    profile: Profile | null;
    /** Yeni oturum için ön doldurma (ör. hızlı bağlantı) */
    draft?: Partial<Profile>;
    onsaved?: (p: Profile) => void;
    onclose: () => void;
  } = $props();

  const init = untrack(() => profile);
  const src = untrack(() => profile ?? draft);
  let open = $state(true);
  let busy = $state(false);
  let tried = $state(false);
  let f = $state({
    id: init?.id ?? "",
    name: src?.name ?? "",
    group: src?.group ?? "",
    host: src?.host ?? "",
    port: (src?.port ?? 22) as number | null,
    username: src?.username ?? "",
    auth: src?.auth ?? ("password" as AuthMethod),
    keyPath: src?.keyPath ?? "",
    /** "" = atlama yok */
    jump: src?.jumpProfileId ?? "",
  });
  let hasSecret = $state(init?.hasSecret ?? false);
  let saveSecret = $state(false);
  let secret = $state("");
  let confirmDiscard = $state(false);
  let confirmClearSecret = $state(false);

  const initialSnapshot = untrack(() => ({
    name: src?.name ?? "",
    group: src?.group ?? "",
    host: src?.host ?? "",
    port: (src?.port ?? 22) as number | null,
    username: src?.username ?? "",
    auth: src?.auth ?? ("password" as AuthMethod),
    keyPath: src?.keyPath ?? "",
    jump: src?.jumpProfileId ?? "",
  }));

  const dirty = $derived(
    f.name !== initialSnapshot.name ||
      f.group !== initialSnapshot.group ||
      f.host !== initialSnapshot.host ||
      f.port !== initialSnapshot.port ||
      f.username !== initialSnapshot.username ||
      f.auth !== initialSnapshot.auth ||
      f.keyPath !== initialSnapshot.keyPath ||
      f.jump !== initialSnapshot.jump ||
      (saveSecret && secret.length > 0),
  );

  $effect(() => {
    if (!dirty) confirmDiscard = false;
  });

  const isPublicKey = $derived(f.auth === "key" && /\.pub$/i.test(f.keyPath.trim()));

  const AUTHS: { value: AuthMethod; key: string }[] = [
    { value: "password", key: "profile.authPassword" },
    { value: "key", key: "profile.authKey" },
    { value: "agent", key: "profile.authAgent" },
  ];

  // Atlama profilinin kendisi atlama kullanamaz (backend kuralı): ne seçenek olur ne de başkasının atlamasıyken atlama alır
  const jumpOptions = $derived(app.profiles.filter((p) => p.id !== f.id && (!p.jumpProfileId || p.id === f.jump)));
  const isJumpHost = $derived(!!f.id && app.profiles.some((p) => p.jumpProfileId === f.id));
  const secretLabel = $derived(t(f.auth === "key" ? "profile.passphrase" : "profile.password"));

  const groups = $derived([...new Set(app.profiles.map((p) => p.group?.trim()).filter((g) => !!g))].sort());

  // Backend kurallarının aynısı; son kontrol yine sunucu tarafında
  const errors = $derived({
    name: !f.name.trim() ? t("profile.nameRequired") : f.name.trim().length > 100 ? t("profile.nameTooLong", { max: 100 }) : "",
    host: !f.host.trim() ? t("profile.hostRequired") : /\s/.test(f.host.trim()) ? t("profile.hostSpaces") : "",
    port: Number.isInteger(f.port) && f.port! >= 1 && f.port! <= 65535 ? "" : t("profile.portRange"),
    username: f.username.trim() ? "" : t("profile.usernameRequired"),
    keyPath: f.auth === "key" && !f.keyPath.trim() ? t("profile.keyFileRequired") : "",
    secret:
      f.auth !== "agent" && saveSecret && !secret
        ? tr("profile.secretRequired", "Password is required when saving to vault")
        : "",
  });
  const err = (k: keyof typeof errors) => (tried ? errors[k] : "");

  function handleBeforeClose(): boolean {
    if (!dirty || confirmDiscard) return true;
    confirmDiscard = true;
    return false;
  }

  function requestClose(): void {
    if (handleBeforeClose()) open = false;
  }

  function onKeydown(e: KeyboardEvent): void {
    if (!open || busy) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyS") {
      e.preventDefault();
      void doSave(false);
    }
  }

  async function browse(): Promise<void> {
    try {
      const path = await openFile({ title: t("profile.chooseKey"), multiple: false, directory: false });
      if (typeof path === "string") f.keyPath = path;
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function doSave(andConnect = false): Promise<void> {
    if (busy) return;
    tried = true;
    if (Object.values(errors).some(Boolean)) return;
    busy = true;
    try {
      const saved = await api.profileSave({
        id: f.id,
        name: f.name.trim(),
        group: f.group.trim() || null,
        host: f.host.trim(),
        port: f.port!,
        username: f.username.trim(),
        auth: f.auth,
        keyPath: f.auth === "key" ? f.keyPath.trim() : null,
        jumpProfileId: isJumpHost ? null : f.jump || null,
      });
      f.id = saved.id; // gizli bilgi kaydı başarısız olursa tekrar denemede kopya oluşmasın
      if (saveSecret && secret && f.auth !== "agent") await api.secretSet(saved.id, secret);
      secret = "";
      confirmDiscard = false;
      toast(t("profile.saved"), "success");
      await loadProfiles();
      onsaved?.(saved);
      open = false;
      if (andConnect) void openProfile(saved, "ssh");
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      busy = false;
    }
  }

  function save(e: SubmitEvent): void {
    e.preventDefault();
    void doSave(false);
  }

  async function clearSecret(): Promise<void> {
    try {
      await api.secretClear(f.id);
      hasSecret = false;
      confirmClearSecret = false;
      toast(t("profile.secretCleared"), "success");
      await loadProfiles();
    } catch (e) {
      toast(errorText(e), "error");
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />

<Modal
  bind:open
  title={t(init ? "profile.editTitle" : "profile.newTitle")}
  width="max-w-lg"
  onBeforeClose={handleBeforeClose}
  onclose={() => {
    secret = "";
    onclose();
  }}
>
  {#if confirmDiscard}
    <div class="mb-4 flex items-center justify-between gap-3 rounded-lg border border-warn-line bg-warn-soft p-3 text-xs text-warn-fg" role="alert">
      <span class="flex items-center gap-2">
        <Icon name="alert" size={14} class="text-warn-strong" />
        {tr("profile.unsavedChanges", "You have unsaved changes. Discard them?")}
      </span>
      <div class="flex shrink-0 gap-1.5">
        <button type="button" class="btn btn-sm" onclick={() => (confirmDiscard = false)}>
          {tr("profile.keepEditing", "Keep editing")}
        </button>
        <button type="button" class="btn btn-danger btn-sm" onclick={() => (open = false)}>
          {tr("profile.discard", "Discard")}
        </button>
      </div>
    </div>
  {/if}
  <form id="profile-form" class="grid grid-cols-6 gap-x-3 gap-y-4" onsubmit={save} novalidate>
    <div class="col-span-3">
      <label class="label" for="pf-name">{t("profile.name")}</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="pf-name"
        class="field"
        bind:value={f.name}
        maxlength="100"
        autofocus
        aria-invalid={!!err("name")}
        aria-describedby={err("name") ? "pf-name-err" : undefined}
      />
      {#if err("name")}<p id="pf-name-err" class="field-error">{err("name")}</p>{/if}
    </div>
    <div class="col-span-3">
      <label class="label" for="pf-group">{t("profile.group")}</label>
      <input id="pf-group" class="field" bind:value={f.group} list="pf-groups" placeholder={t("profile.optional")} />
      <datalist id="pf-groups">
        {#each groups as g (g)}<option value={g}></option>{/each}
      </datalist>
    </div>
    <div class="col-span-4">
      <label class="label" for="pf-host">{t("profile.host")}</label>
      <input
        id="pf-host"
        class="field font-mono"
        dir="ltr"
        bind:value={f.host}
        placeholder={t("profile.hostPlaceholder")}
        spellcheck="false"
        aria-invalid={!!err("host")}
        aria-describedby={err("host") ? "pf-host-err" : undefined}
      />
      {#if err("host")}<p id="pf-host-err" class="field-error">{err("host")}</p>{/if}
    </div>
    <div class="col-span-2">
      <label class="label" for="pf-port">{t("profile.port")}</label>
      <input
        id="pf-port"
        class="field font-mono"
        dir="ltr"
        type="number"
        min="1"
        max="65535"
        bind:value={f.port}
        aria-invalid={!!err("port")}
        aria-describedby={err("port") ? "pf-port-err" : undefined}
      />
      {#if err("port")}<p id="pf-port-err" class="field-error">{err("port")}</p>{/if}
    </div>
    <div class="col-span-6">
      <label class="label" for="pf-user">{t("profile.username")}</label>
      <input
        id="pf-user"
        class="field font-mono"
        dir="ltr"
        bind:value={f.username}
        spellcheck="false"
        autocomplete="off"
        aria-invalid={!!err("username")}
        aria-describedby={err("username") ? "pf-user-err" : undefined}
      />
      {#if err("username")}<p id="pf-user-err" class="field-error">{err("username")}</p>{/if}
    </div>

    <div class="col-span-6">
      <label class="label" for="pf-jump">{t("profile.jump")}</label>
      <select id="pf-jump" class="field" bind:value={f.jump} disabled={isJumpHost} aria-describedby="pf-jump-help">
        <option value="">{t("profile.jumpNone")}</option>
        {#each jumpOptions as p (p.id)}
          <option value={p.id}>{p.name} ({p.username}@{p.host})</option>
        {/each}
      </select>
      <p id="pf-jump-help" class="help">
        {t(isJumpHost ? "profile.jumpIsHost" : "profile.jumpHelp")}
      </p>
    </div>

    <div class="col-span-6">
      <span class="label" id="pf-auth">{t("profile.auth")}</span>
      <div class="segmented" role="group" aria-labelledby="pf-auth">
        {#each AUTHS as a (a.value)}
          <button type="button" class="segment" aria-pressed={f.auth === a.value} onclick={() => (f.auth = a.value)}>
            {t(a.key)}
          </button>
        {/each}
      </div>
      {#if f.auth === "agent"}<p class="help">{t("profile.agentHelp")}</p>{/if}
    </div>

    {#if f.auth === "key"}
      <div class="col-span-6">
        <label class="label" for="pf-key">{t("profile.keyFile")}</label>
        <div class="flex gap-2">
          <input
            id="pf-key"
            class="field font-mono text-xs"
            dir="ltr"
            bind:value={f.keyPath}
            placeholder="~/.ssh/id_ed25519"
            spellcheck="false"
            aria-invalid={!!err("keyPath")}
            aria-describedby={err("keyPath") ? "pf-key-err" : undefined}
          />
          <button type="button" class="btn shrink-0" onclick={browse}>{t("profile.browse")}</button>
        </div>
        {#if err("keyPath")}<p id="pf-key-err" class="field-error">{err("keyPath")}</p>{/if}
        {#if isPublicKey}
          <p class="help flex items-center gap-1.5 text-warn-fg" role="status">
            <Icon name="alert" size={12} class="text-warn-strong" />
            {tr("profile.publicKeyWarning", "This looks like a public key (.pub). Select the private key file instead.")}
          </p>
        {/if}
      </div>
    {/if}

    {#if f.auth !== "agent"}
      <div class="col-span-6 space-y-3 rounded-lg border border-line p-3">
        <label class="check">
          <input type="checkbox" bind:checked={saveSecret} />
          {t(f.auth === "key" ? "profile.savePassphrase" : "profile.savePassword")}
        </label>
        {#if saveSecret}
          <PasswordInput
            id="pf-secret"
            label={secretLabel}
            bind:value={secret}
            error={err("secret")}
            help={t("profile.secretHelp")}
            autocomplete="off"
          />
        {/if}
        {#if hasSecret && f.id}
          {#if confirmClearSecret}
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs text-danger">{tr("profile.clearSecretConfirm", "Delete saved password?")}</span>
              <div class="flex shrink-0 gap-1.5">
                <button type="button" class="btn btn-sm" onclick={() => (confirmClearSecret = false)}>{t("common.cancel")}</button>
                <button type="button" class="btn btn-danger btn-sm" onclick={clearSecret}>{t("common.delete")}</button>
              </div>
            </div>
          {:else}
            <div class="flex items-center justify-between gap-2">
              <span class="badge"><Icon name="lock" size={11} />{t("profile.hasSecret")}</span>
              <button type="button" class="btn btn-ghost btn-sm text-danger" onclick={() => (confirmClearSecret = true)}>
                {t("profile.clearSecret")}
              </button>
            </div>
          {/if}
        {/if}
      </div>
    {/if}
  </form>

  {#snippet footer()}
    <button type="button" class="btn" onclick={requestClose}>{t("common.dismiss")}</button>
    <button type="button" class="btn" disabled={busy} onclick={() => void doSave(true)}>
      <Icon name="plug" size={14} />{tr("profile.saveAndConnect", "Save & Connect")}
    </button>
    <button type="submit" form="profile-form" class="btn btn-primary" disabled={busy}>{t("common.save")}</button>
  {/snippet}
</Modal>
