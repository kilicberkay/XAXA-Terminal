<script lang="ts">
  import { GOOD, MIN_PASSWORD, newPasswordErrors, passwordScore, STRENGTH_LABELS } from "../../lib/password";
  import { rich, t } from "../../lib/i18n.svelte";
  import PasswordInput from "./PasswordInput.svelte";

  let {
    id,
    label,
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
    /** Show errors once submission was attempted */
    tried?: boolean;
    autofocus?: boolean;
    disabled?: boolean;
  } = $props();

  const score = $derived(passwordScore(value));
  const errors = $derived(newPasswordErrors(value, confirm));
  const bar = $derived(score >= GOOD ? "bg-success-border" : score === 2 ? "bg-warning-border" : "bg-danger-border");
</script>

<div class="space-y-3">
  <div>
    <PasswordInput
      id="{id}-pw"
      label={label ?? t("password.master")}
      bind:value
      autocomplete="new-password"
      describedby="{id}-strength"
      error={tried && errors.password ? t(errors.password, { min: MIN_PASSWORD }) : ""}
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
        {t("password.hint", { min: MIN_PASSWORD })}
      {:else}
        {#each rich("password.strength", { label: t(STRENGTH_LABELS[score]) }) as s, i (i)}{#if s.tag}<span
              class="font-medium text-fg-2">{s.text}</span
            >{:else}{s.text}{/if}{/each}{#if score > 0 && score < GOOD}{" "}{t("password.weakHint")}{/if}
      {/if}
    </p>
  </div>
  <PasswordInput
    id="{id}-confirm"
    label={t("password.confirm")}
    bind:value={confirm}
    autocomplete="new-password"
    error={tried && errors.confirm ? t(errors.confirm) : ""}
    {disabled}
  />
</div>
