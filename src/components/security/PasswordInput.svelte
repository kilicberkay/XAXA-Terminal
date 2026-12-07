<script lang="ts">
  import { t } from "../../lib/i18n.svelte";
  import Icon from "../Icon.svelte";

  let {
    id,
    label,
    value = $bindable(""),
    input = $bindable(),
    error = "",
    help = "",
    describedby = "",
    autocomplete = "off",
    autofocus = false,
    disabled = false,
  }: {
    id: string;
    label: string;
    value?: string;
    input?: HTMLInputElement;
    error?: string;
    help?: string;
    /** Extra ids of elements describing the field (e.g. strength meter) */
    describedby?: string;
    autocomplete?: "off" | "current-password" | "new-password" | "one-time-code";
    autofocus?: boolean;
    disabled?: boolean;
  } = $props();

  let shown = $state(false);
  let caps = $state(false);

  const checkCaps = (e: KeyboardEvent) => (caps = e.getModifierState("CapsLock"));
  const described = $derived(
    [error && `${id}-err`, caps && `${id}-caps`, help && `${id}-help`, describedby].filter(Boolean).join(" ") ||
      undefined,
  );
</script>

<div>
  <label class="label" for={id}>{label}</label>
  <div class="flex items-center gap-1.5">
    <!-- svelte-ignore a11y_autofocus -->
    <input
      bind:this={input}
      bind:value
      {id}
      class="field min-w-0 flex-1"
      type={shown ? "text" : "password"}
      {autocomplete}
      {autofocus}
      {disabled}
      spellcheck="false"
      autocapitalize="off"
      aria-invalid={!!error}
      aria-describedby={described}
      onkeydown={checkCaps}
      onkeyup={checkCaps}
      onblur={() => (caps = false)}
    />
    <button
      type="button"
      class="btn btn-ghost shrink-0 px-2.5 text-xs"
      aria-label={t(shown ? "password.hideLabel" : "password.showLabel", { label })}
      aria-pressed={shown}
      aria-controls={id}
      {disabled}
      onclick={() => (shown = !shown)}
    >
      {t(shown ? "password.hide" : "password.show")}
    </button>
  </div>
  {#if caps}
    <p id="{id}-caps" class="help flex items-center gap-1 text-warning"><Icon name="alert" size={12} />{t("password.capsLock")}</p>
  {/if}
  {#if error}<p id="{id}-err" class="field-error" role="alert">{error}</p>{/if}
  {#if help}<p id="{id}-help" class="help">{help}</p>{/if}
</div>
