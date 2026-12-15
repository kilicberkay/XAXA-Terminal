<script module lang="ts">
  import type { GeneratedKey, SshKeyType } from "../lib/api";

  const KEY_TYPES: { value: SshKeyType; label: string; file: string }[] = [
    { value: "ed25519", label: "Ed25519", file: "id_xaxa_ed25519" },
    { value: "ed25519-sk", label: "FIDO2 Ed25519", file: "id_ed25519_sk" },
    { value: "ecdsa-sk", label: "FIDO2 ECDSA", file: "id_ecdsa_sk" },
    { value: "rsa-3072", label: "RSA 3072", file: "id_rsa" },
    { value: "rsa-4096", label: "RSA 4096", file: "id_rsa" },
    { value: "ecdsa-p256", label: "ECDSA P-256", file: "id_ecdsa" },
    { value: "ecdsa-p384", label: "ECDSA P-384", file: "id_ecdsa" },
    { value: "ecdsa-p521", label: "ECDSA P-521", file: "id_ecdsa" },
  ];
  const keyFileOf = (type: SshKeyType): string => KEY_TYPES.find((k) => k.value === type)!.file;

  /** Owned by the dialog so the inputs survive the panel unmounting when the auth method changes */
  export interface KeygenForm {
    open: boolean;
    keyType: SshKeyType;
    keyName: string;
    keyPass: string;
    busy: boolean;
    generated: GeneratedKey | null;
  }

  export const newKeygenForm = (): KeygenForm => ({
    open: false,
    keyType: "ed25519",
    keyName: keyFileOf("ed25519"),
    keyPass: "",
    busy: false,
    generated: null,
  });
</script>

<script lang="ts">
  import { api } from "../lib/api";
  import { t } from "../lib/i18n.svelte";
  import { copyText, errorText, toast } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
  import PasswordInput from "./security/PasswordInput.svelte";

  let { form = $bindable(), onkey }: { form: KeygenForm; onkey: (path: string) => void } = $props();

  function onKeyTypeChange(next: SshKeyType): void {
    // Only a still-default file name follows the type; a name the user typed is kept
    if (form.keyName.trim() === keyFileOf(form.keyType)) form.keyName = keyFileOf(next);
    form.keyType = next;
  }

  async function generateKey(): Promise<void> {
    if (form.busy) return;
    form.busy = true;
    try {
      form.generated = await api.sshKeygen(form.keyName.trim(), form.keyPass || null, form.keyType);
      if (!form.keyType.endsWith("-sk")) onkey(form.generated.privatePath);
      form.keyPass = "";
      form.open = false;
      toast(t("profile.keyCreated"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      form.busy = false;
    }
  }

  function copyPublicKey(): void {
    if (form.generated) void copyText(form.generated.publicKey, t("profile.publicKeyCopied"), "app");
  }
</script>

{#if form.open}
  <div class="mt-2 space-y-2 rounded-lg border border-line bg-wash p-3">
    <p class="help mt-0">{t(form.keyType.endsWith("-sk") ? "profile.fidoHelp" : "profile.generateHelp")}</p>
    <div>
      <label class="label" for="pf-keytype">{t("profile.keyType")}</label>
      <select
        id="pf-keytype"
        class="field"
        value={form.keyType}
        disabled={form.busy}
        onchange={(e) => onKeyTypeChange(e.currentTarget.value as SshKeyType)}
      >
        {#each KEY_TYPES as k (k.value)}
          <option value={k.value}>{k.label}</option>
        {/each}
      </select>
    </div>
    <div>
      <label class="label" for="pf-keyname">{t("profile.keyName")}</label>
      <input id="pf-keyname" class="field font-mono text-xs" dir="ltr" bind:value={form.keyName} maxlength="64" spellcheck="false" />
    </div>
    <PasswordInput id="pf-keypass" label={t("profile.keyPassphraseOptional")} bind:value={form.keyPass} autocomplete="new-password" />
    <div class="flex justify-end">
      <button
        type="button"
        class="btn btn-primary btn-sm"
        disabled={form.busy || !form.keyName.trim()}
        aria-busy={form.busy}
        onclick={generateKey}
      >
        {#if form.busy}
          <Icon name="refresh" size={14} class="animate-spin" />{t("profile.creatingKey")}
        {:else}
          {t("profile.createKey")}
        {/if}
      </button>
    </div>
  </div>
{/if}
{#if form.generated}
  <div class="mt-2 space-y-1.5 rounded-lg border border-line p-3 text-xs" role="status">
    <div class="flex items-center justify-between gap-2">
      <span class="font-medium text-fg-strong">{t("profile.publicKey")}</span>
      <button type="button" class="btn btn-sm" onclick={copyPublicKey}><Icon name="copy" size={12} />{t("profile.copyPublicKey")}</button>
    </div>
    <p class="font-mono break-all text-fg-2 select-text" dir="ltr">{form.generated.publicKey}</p>
    <p class="font-mono text-muted" dir="ltr">{form.generated.fingerprint}</p>
    {#if form.generated.publicKey.startsWith("sk-")}
      <p class="help">{t("profile.fidoHelp")}</p>
      <p class="font-mono break-all select-text" dir="ltr">{form.generated.privatePath}</p>
    {/if}
    <p class="help">{t("profile.publicKeyHelp")}</p>
  </div>
{/if}
