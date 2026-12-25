<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";

  /** Shown in a dialog whose content is not saved, after the first try to close it (a second one closes it) */
  let { onkeep, ondiscard }: { onkeep: () => void; ondiscard: () => void } = $props();
</script>

<div
  class="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warn-line bg-warn-soft p-3 text-xs text-warn-fg"
  role="alert"
>
  <span class="flex items-center gap-2">
    <Icon name="alert" size={14} class="text-warn-strong" />
    {t("profile.unsavedChanges")}
  </span>
  <div class="flex shrink-0 gap-1.5">
    <!-- svelte-ignore a11y_autofocus -->
    <button type="button" class="btn btn-sm" autofocus onclick={onkeep}>{t("profile.keepEditing")}</button>
    <button type="button" class="btn btn-danger btn-sm" onclick={ondiscard}>{t("profile.discard")}</button>
  </div>
</div>
