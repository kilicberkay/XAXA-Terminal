<script lang="ts">
  import { GOOD, MIN_PASSWORD, newPasswordErrors, passwordScore, STRENGTH_LABELS } from "../../lib/password";
  import PasswordInput from "./PasswordInput.svelte";

  let {
    id,
    label = "Ana parola",
    value = $bindable(""),
    confirm = $bindable(""),
    tried = false,
    autofocus = false,
    disabled = false,
  }: {
    id: string;
    label?: string;
    value?: string;
    confirm?: string;
    /** Gönderim denendiyse hatalar gösterilir */
    tried?: boolean;
    autofocus?: boolean;
    disabled?: boolean;
  } = $props();

  const score = $derived(passwordScore(value));
  const errors = $derived(newPasswordErrors(value, confirm));
  const bar = $derived(score >= GOOD ? "bg-success" : score === 2 ? "bg-warning" : "bg-danger");
</script>

<div class="space-y-3">
  <div>
    <PasswordInput
      id="{id}-pw"
      {label}
      bind:value
      autocomplete="new-password"
      describedby="{id}-strength"
      error={tried ? errors.password : ""}
      {autofocus}
      {disabled}
    />
    <div class="mt-2 flex gap-1" aria-hidden="true">
      {#each [1, 2, 3, 4] as i (i)}
        <span class="h-1 flex-1 rounded-full transition-colors {value && score >= i ? bar : 'bg-line'}"></span>
      {/each}
    </div>
    <p id="{id}-strength" class="help">
      {#if !value}
        En az {MIN_PASSWORD} karakter. Uzun bir cümle veya karışık karakterler kullanın.
      {:else}
        Güç: <span class="font-medium text-fg-2">{STRENGTH_LABELS[score]}</span>{#if score > 0 && score < GOOD}{" "}—
          daha uzun bir parola veya büyük harf, rakam ve sembol ekleyin.{/if}
      {/if}
    </p>
  </div>
  <PasswordInput
    id="{id}-confirm"
    label="Parolayı tekrarla"
    bind:value={confirm}
    autocomplete="new-password"
    error={tried ? errors.confirm : ""}
    {disabled}
  />
</div>
