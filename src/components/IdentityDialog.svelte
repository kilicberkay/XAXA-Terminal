<script lang="ts">
  import { untrack } from "svelte";
  import { api, type AuthMethod, type Identity } from "../lib/api";
  import { app, loadProfiles } from "../lib/app.svelte";
  import { identityOf } from "../lib/credentials.svelte";
  import { t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import PasswordInput from "./security/PasswordInput.svelte";

  let {
    identity,
    onsaved,
    ondeleted,
    onclose,
  }: {
    /** Empty id: a new identity (the other fields prefill it) */
    identity: Identity;
    onsaved?: (i: Identity) => void;
    ondeleted?: (id: string) => void;
    onclose: () => void;
  } = $props();

  const init = untrack(() => identity);
  let open = $state(true);
  let busy = $state(false);
  let tried = $state(false);
  let f = $state({
    name: init.name,
    username: init.username,
    auth: init.auth,
    keyPath: init.keyPath ?? "",
    certPath: init.certPath ?? "",
  });
  let secret = $state("");
  let hasSecret = $state(!!init.hasSecret);
  let clearSecret = $state(false);
  let confirmDelete = $state(false);

  const AUTHS: { value: AuthMethod; key: string }[] = [
    { value: "password", key: "profile.authPassword" },
    { value: "key", key: "profile.authKey" },
    { value: "agent", key: "profile.authAgent" },
  ];
  // Sessions that log in with it (linked, or through their group); they keep a copy when it is deleted
  const users = $derived(init.id ? app.profiles.filter((p) => identityOf(p)?.id === init.id).length : 0);
  const errors = $derived({
    name: !f.name.trim() ? t("profile.nameRequired") : f.name.trim().length > 100 ? t("profile.nameTooLong", { max: 100 }) : "",
    username: !f.username.trim() ? t("profile.usernameRequired") : "",
    keyPath: f.auth === "key" && !f.keyPath.trim() ? t("profile.keyFileRequired") : "",
  });
  const err = (k: keyof typeof errors) => (tried ? errors[k] : "");

  async function save(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    tried = true;
    if (Object.values(errors).some(Boolean) || busy) return;
    busy = true;
    try {
      const key = f.auth === "key";
      const saved = await api.identitySave(
        {
          id: init.id,
          name: f.name.trim(),
          username: f.username.trim(),
          auth: f.auth,
          keyPath: key ? f.keyPath.trim() : null,
          certPath: key ? f.certPath.trim() || null : null,
        },
        secret ? secret : clearSecret ? "" : undefined,
      );
      secret = "";
      await loadProfiles();
      toast(t("profile.identitySaved"), "success");
      onsaved?.(saved);
      open = false;
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      busy = false;
    }
  }

  async function remove(): Promise<void> {
    try {
      await api.identityDelete(init.id);
      await loadProfiles();
      toast(t("profile.identityDeleted"), "success");
      ondeleted?.(init.id);
      open = false;
    } catch (e) {
      toast(errorText(e), "error");
    }
  }
</script>

<Modal
  bind:open
  title={t(init.id ? "profile.identityEditTitle" : "profile.identityNewTitle")}
  onclose={() => {
    secret = "";
    onclose();
  }}
>
  <form id="identity-form" class="space-y-4" onsubmit={save} novalidate>
    <div>
      <label class="label" for="id-name">{t("profile.name")}</label>
      <input
        id="id-name"
        class="field"
        bind:value={f.name}
        autocomplete="off"
        aria-invalid={!!err("name")}
        aria-describedby={err("name") ? "id-name-err" : undefined}
      />
      {#if err("name")}<p id="id-name-err" class="field-error" role="alert">{err("name")}</p>{/if}
    </div>
    <div>
      <label class="label" for="id-user">{t("profile.username")}</label>
      <input
        id="id-user"
        class="field font-mono"
        dir="ltr"
        bind:value={f.username}
        spellcheck="false"
        autocomplete="off"
        aria-invalid={!!err("username")}
        aria-describedby={err("username") ? "id-user-err" : undefined}
      />
      {#if err("username")}<p id="id-user-err" class="field-error" role="alert">{err("username")}</p>{/if}
    </div>
    <div>
      <span class="label" id="id-auth">{t("profile.auth")}</span>
      <div class="segmented" role="group" aria-labelledby="id-auth">
        {#each AUTHS as a (a.value)}
          <button type="button" class="segment" aria-pressed={f.auth === a.value} onclick={() => (f.auth = a.value)}>{t(a.key)}</button>
        {/each}
      </div>
      <p class="help">{t("profile.identityAuthHelp")}</p>
    </div>
    {#if f.auth === "key"}
      <div>
        <label class="label" for="id-key">{t("profile.keyFile")}</label>
        <input
          id="id-key"
          class="field font-mono text-xs"
          dir="ltr"
          bind:value={f.keyPath}
          placeholder="~/.ssh/id_ed25519"
          spellcheck="false"
          aria-invalid={!!err("keyPath")}
          aria-describedby={err("keyPath") ? "id-key-err" : undefined}
        />
        {#if err("keyPath")}<p id="id-key-err" class="field-error" role="alert">{err("keyPath")}</p>{/if}
      </div>
      <div>
        <label class="label" for="id-cert">{t("profile.certPath")}</label>
        <input id="id-cert" class="field font-mono text-xs" dir="ltr" bind:value={f.certPath} placeholder={t("profile.certPathPlaceholder")} spellcheck="false" />
      </div>
    {/if}
    {#if f.auth !== "agent"}
      <div class="space-y-2 rounded-lg border border-line p-3">
        <PasswordInput
          id="id-secret"
          label={t(f.auth === "key" ? "profile.passphrase" : "profile.password")}
          bind:value={secret}
          help={t(hasSecret && !clearSecret ? "profile.identitySecretKeepHelp" : "profile.identitySecretHelp")}
          autocomplete="off"
        />
        {#if hasSecret && !clearSecret}
          <div class="flex items-center justify-between gap-2">
            <span class="badge"><Icon name="lock" size={11} />{t("profile.hasSecret")}</span>
            <button type="button" class="btn btn-danger-ghost btn-sm" onclick={() => ((clearSecret = true), (hasSecret = false))}>
              {t("profile.clearSecret")}
            </button>
          </div>
        {/if}
      </div>
    {/if}
  </form>

  {#snippet footer()}
    {#if init.id}
      <button type="button" class="btn btn-danger-ghost me-auto" onclick={() => (confirmDelete = true)}>{t("common.delete")}</button>
    {/if}
    <button type="button" class="btn" onclick={() => (open = false)}>{t("common.cancel")}</button>
    <button type="submit" form="identity-form" class="btn btn-primary" disabled={busy}>{t("common.save")}</button>
  {/snippet}
</Modal>

<ConfirmDialog
  open={confirmDelete}
  title={t("profile.identityDeleteTitle")}
  action={t("common.delete")}
  onconfirm={remove}
  onclose={() => (confirmDelete = false)}
>
  <p>{t("profile.identityDeleteConfirm", { name: init.name, count: users })}</p>
</ConfirmDialog>
