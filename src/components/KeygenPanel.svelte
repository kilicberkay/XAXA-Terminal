<script lang="ts">
  import { api, type GeneratedKey, type SshKeyType } from "../lib/api";
  import { t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
  import PasswordInput from "./security/PasswordInput.svelte";

  let { open = $bindable(false), onkey }: { open?: boolean; onkey: (path: string) => void } = $props();

  const KEY_TYPES: { value: SshKeyType; label: string; file: string }[] = [
    { value: "ed25519", label: "Ed25519", file: "id_xaxa_ed25519" },
    { value: "rsa-3072", label: "RSA 3072", file: "id_rsa" },
    { value: "rsa-4096", label: "RSA 4096", file: "id_rsa" },
    { value: "ecdsa-p256", label: "ECDSA P-256", file: "id_ecdsa" },
    { value: "ecdsa-p384", label: "ECDSA P-384", file: "id_ecdsa" },
    { value: "ecdsa-p521", label: "ECDSA P-521", file: "id_ecdsa" },
  ];
  const keyFileOf = (type: SshKeyType): string => KEY_TYPES.find((k) => k.value === type)!.file;
  let keyType = $state<SshKeyType>("ed25519");
  let keyName = $state(keyFileOf("ed25519"));

  function onKeyTypeChange(next: SshKeyType): void {
    // Only a still-default file name follows the type; a name the user typed is kept
    if (keyName.trim() === keyFileOf(keyType)) keyName = keyFileOf(next);
    keyType = next;
  }
  let keyPass = $state("");
  let keygenBusy = $state(false);
  let generated = $state<GeneratedKey | null>(null);

  async function generateKey(): Promise<void> {
    if (keygenBusy) return;
    keygenBusy = true;
    try {
      generated = await api.sshKeygen(keyName.trim(), keyPass || null, keyType);
      onkey(generated.privatePath);
      keyPass = "";
      open = false;
      toast(t("profile.keyCreated"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      keygenBusy = false;
    }
  }

  async function copyPublicKey(): Promise<void> {
    if (!generated) return;
    try {
      await navigator.clipboard.writeText(generated.publicKey);
      toast(t("profile.publicKeyCopied"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }
</script>

{#if open}
  <div class="mt-2 space-y-2 rounded-lg border border-line bg-wash p-3">
    <p class="help mt-0">{t("profile.generateHelp")}</p>
    <div>
      <label class="label" for="pf-keytype">{t("profile.keyType")}</label>
      <select
        id="pf-keytype"
        class="field"
        value={keyType}
        disabled={keygenBusy}
        onchange={(e) => onKeyTypeChange(e.currentTarget.value as SshKeyType)}
      >
        {#each KEY_TYPES as k (k.value)}
          <option value={k.value}>{k.label}</option>
        {/each}
      </select>
    </div>
    <div>
      <label class="label" for="pf-keyname">{t("profile.keyName")}</label>
      <input id="pf-keyname" class="field font-mono text-xs" dir="ltr" bind:value={keyName} maxlength="64" spellcheck="false" />
    </div>
    <PasswordInput id="pf-keypass" label={t("profile.keyPassphraseOptional")} bind:value={keyPass} autocomplete="new-password" />
    <div class="flex justify-end">
      <button
        type="button"
        class="btn btn-primary btn-sm"
        disabled={keygenBusy || !keyName.trim()}
        aria-busy={keygenBusy}
        onclick={generateKey}
      >
        {#if keygenBusy}
          <Icon name="refresh" size={14} class="animate-spin" />{t("profile.creatingKey")}
        {:else}
          {t("profile.createKey")}
        {/if}
      </button>
    </div>
  </div>
{/if}
{#if generated}
  <div class="mt-2 space-y-1.5 rounded-lg border border-line p-3 text-xs" role="status">
    <div class="flex items-center justify-between gap-2">
      <span class="font-medium text-fg-strong">{t("profile.publicKey")}</span>
      <button type="button" class="btn btn-sm" onclick={copyPublicKey}><Icon name="copy" size={12} />{t("profile.copyPublicKey")}</button>
    </div>
    <p class="font-mono break-all text-fg-2 select-text" dir="ltr">{generated.publicKey}</p>
    <p class="font-mono text-muted" dir="ltr">{generated.fingerprint}</p>
    <p class="help">{t("profile.publicKeyHelp")}</p>
  </div>
{/if}
