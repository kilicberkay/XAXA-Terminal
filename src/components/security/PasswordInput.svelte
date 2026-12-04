<script lang="ts">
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
    /** Alanı açıklayan ek öğe id'leri (ör. güç göstergesi) */
    describedby?: string;
    autocomplete?: "off" | "current-password" | "new-password";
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
  <div class="relative">
    <!-- svelte-ignore a11y_autofocus -->
    <input
      bind:this={input}
      bind:value
      {id}
      class="field pr-16"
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
      class="btn btn-ghost absolute top-1/2 right-1 h-6 -translate-y-1/2 px-2 text-xs"
      aria-label={shown ? `${label}: gizle` : `${label}: göster`}
      aria-pressed={shown}
      aria-controls={id}
      {disabled}
      onclick={() => (shown = !shown)}
    >
      {shown ? "Gizle" : "Göster"}
    </button>
  </div>
  {#if caps}
    <p id="{id}-caps" class="help flex items-center gap-1 text-warning"><Icon name="alert" size={12} />Caps Lock açık</p>
  {/if}
  {#if error}<p id="{id}-err" class="field-error" role="alert">{error}</p>{/if}
  {#if help}<p id="{id}-help" class="help">{help}</p>{/if}
</div>
