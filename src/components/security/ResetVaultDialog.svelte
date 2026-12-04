<script lang="ts">
  import { resetVault } from "../../lib/app.svelte";
  import { errorText } from "../../lib/toast.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";

  let { open = $bindable(false) }: { open?: boolean } = $props();

  const uid = $props.id();
  const WORD = "SIFIRLA";
  let typed = $state("");
  let busy = $state(false);
  let error = $state("");
  // "sıfırla" da kabul: Türkçe büyük harfe çevrilince aynı
  const ok = $derived(typed.trim().toLocaleUpperCase("tr") === WORD);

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
  title="Kasayı sıfırla"
  onclose={() => {
    typed = "";
    error = "";
  }}
>
  <form id="{uid}-form" class="space-y-3" onsubmit={submit}>
    <div class="flex gap-3 rounded-lg bg-danger-soft p-3 text-danger">
      <Icon name="shield-alert" size={20} class="mt-0.5" />
      <p>
        Kasadaki tüm oturumlar, kayıtlı parolalar, known_hosts kayıtları ve komutlar <strong>kalıcı olarak silinir</strong>.
        Bu işlem geri alınamaz; ardından yeni bir ana parola belirlersiniz. Açık bağlantılar kapanmaz.
      </p>
    </div>
    <div>
      <label class="label" for="{uid}-word">Onaylamak için <span class="font-mono text-fg-strong">{WORD}</span> yazın</label>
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
    <button type="button" class="btn" onclick={() => (open = false)}>Vazgeç</button>
    <button type="submit" form="{uid}-form" class="btn btn-danger" disabled={!ok || busy}>
      <Icon name={busy ? "refresh" : "trash"} size={14} class={busy ? "animate-spin" : ""} />Kasayı sıfırla
    </button>
  {/snippet}
</Modal>
