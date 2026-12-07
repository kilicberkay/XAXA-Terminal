<script lang="ts">
  import { resetVault } from "../../lib/app.svelte";
  import { locale, rich, t } from "../../lib/i18n.svelte";
  import { errorText } from "../../lib/toast.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";

  let { open = $bindable(false) }: { open?: boolean } = $props();

  const uid = $props.id();
  // Confirmation word depends on the language (tr: SIFIRLA)
  const word = $derived(t("security.resetWord"));
  let typed = $state("");
  let busy = $state(false);
  let error = $state("");
  // Lowercase input is accepted too ("sıfırla" upper-cases to the same word in Turkish)
  const ok = $derived(typed.trim().toLocaleUpperCase(locale()) === word.toLocaleUpperCase(locale()));

  async function submit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (!ok || busy) return;
    busy = true;
    error = "";
    try {
      await resetVault();
      open = false;
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Modal
  bind:open
  title={t("security.resetTitle")}
  onclose={() => {
    typed = "";
    error = "";
  }}
>
  <form id="{uid}-form" class="space-y-3" onsubmit={submit}>
    <div class="flex gap-3 rounded-lg bg-danger-soft p-3 text-danger">
      <Icon name="shield-alert" size={20} class="mt-0.5" />
      <p>
        {#each rich("security.resetWarning") as s, i (i)}{#if s.tag}<strong>{s.text}</strong>{:else}{s.text}{/if}{/each}
      </p>
    </div>
    <div>
      <label class="label" for="{uid}-word"
        >{#each rich("security.resetTypeWord", { word }) as s, i (i)}{#if s.tag}<span class="font-mono text-fg-strong"
              >{s.text}</span
            >{:else}{s.text}{/if}{/each}</label
      >
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="{uid}-word"
        class="field font-mono"
        bind:value={typed}
        autocomplete="off"
        spellcheck="false"
        autofocus
        aria-invalid={!!error}
        aria-describedby={error ? `${uid}-err` : undefined}
      />
      {#if error}<p id="{uid}-err" class="field-error" role="alert">{error}</p>{/if}
    </div>
  </form>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (open = false)}>{t("security.cancel")}</button>
    <button type="submit" form="{uid}-form" class="btn btn-danger" disabled={!ok || busy}>
      <Icon name={busy ? "refresh" : "trash"} size={14} class={busy ? "animate-spin" : ""} />{t("security.resetTitle")}
    </button>
  {/snippet}
</Modal>
