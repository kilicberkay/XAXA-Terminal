<script lang="ts">
  import type { Snippet } from "svelte";
  import { t } from "../lib/i18n.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let {
    open = $bindable(false),
    title,
    action,
    icon,
    variant = "danger",
    width,
    onconfirm,
    onclose,
    children,
  }: {
    open?: boolean;
    title: string;
    /** Label of the confirm button */
    action: string;
    icon?: IconName;
    /** "primary": a non-destructive confirmation (e.g. a restore) */
    variant?: "danger" | "primary";
    /** Modal width class (e.g. for a diff); Modal's default otherwise */
    width?: string;
    onconfirm: () => void;
    onclose?: () => void;
    children: Snippet;
  } = $props();

  const uid = $props.id();
</script>

<!-- Confirmation: the body describes the dialog and focus starts on Cancel, the safe choice -->
<Modal bind:open {title} {width} describedby="{uid}-body" {onclose}>
  <div id="{uid}-body">{@render children()}</div>
  {#snippet footer()}
    <!-- svelte-ignore a11y_autofocus -->
    <button type="button" class="btn" autofocus onclick={() => (open = false)}>{t("common.cancel")}</button>
    <button type="button" class="btn {variant === 'primary' ? 'btn-primary' : 'btn-danger'}" onclick={onconfirm}>
      {#if icon}<Icon name={icon} size={14} />{/if}{action}
    </button>
  {/snippet}
</Modal>
