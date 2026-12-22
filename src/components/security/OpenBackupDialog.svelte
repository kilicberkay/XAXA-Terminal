<script lang="ts">
  import { tick } from "svelte";
  import { api } from "../../lib/api";
  import { vaultOpened } from "../../lib/app.svelte";
  import { fmtDate, t } from "../../lib/i18n.svelte";
  import { errorText, toast } from "../../lib/toast.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";
  import PasswordInput from "./PasswordInput.svelte";

  /** at: when the backup was written (ms) */
  let { open = $bindable(false), at }: { open?: boolean; at: number } = $props();

  const uid = $props.id();
  const date = $derived(fmtDate(at, { dateStyle: "medium", timeStyle: "short" }));
  let password = $state("");
  let input = $state<HTMLInputElement>();
  let busy = $state(false);
  let error = $state("");

  async function submit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (!password || busy) return;
    const pw = password;
    password = ""; // cleared from state as soon as the request is sent
    busy = true;
    error = "";
    try {
      // False: the password opened the vault itself, the backup was not needed
      if (await api.vaultUnlockBackup(pw)) toast(t("lock.backupOpened", { date }), "info");
      open = false;
      await vaultOpened();
    } catch (err) {
      error = errorText(err);
      busy = false;
      await tick();
      input?.focus();
    }
  }
</script>

<Modal
  bind:open
  title={t("lock.openBackup")}
  onclose={() => {
    password = "";
    error = "";
  }}
>
  <form id="{uid}-form" class="space-y-3" onsubmit={submit} novalidate>
    <p id="{uid}-info" class="text-sm text-fg-2">{t("lock.backupInfo", { date })}</p>
    <PasswordInput
      id="{uid}-pw"
      label={t("password.master")}
      bind:value={password}
      bind:input
      autocomplete="current-password"
      describedby="{uid}-info"
      {error}
      disabled={busy}
      autofocus
    />
  </form>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (open = false)}>{t("common.cancel")}</button>
    <button type="submit" form="{uid}-form" class="btn btn-primary" disabled={!password || busy}>
      <Icon name={busy ? "refresh" : "key"} size={14} class={busy ? "animate-spin" : ""} />{t("lock.openBackup")}
    </button>
  {/snippet}
</Modal>
