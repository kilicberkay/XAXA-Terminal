<script lang="ts">
  import { editClipboard } from "../lib/clipboard.svelte";
  import { t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";

  let { open = $bindable(false) }: { open?: boolean } = $props();
  const uid = $props.id();
  /** Pinned entries stay unless this is ticked; unticked each time the dialog opens */
  let withPinned = $state(false);
  $effect(() => {
    if (open) withPinned = false;
  });

  async function clear(): Promise<void> {
    const clearPinned = withPinned;
    open = false;
    try {
      await editClipboard({ clear: true, clearPinned });
      toast(t("clipboard.cleared"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }
</script>

<ConfirmDialog bind:open title={t("clipboard.clearTitle")} action={t("clipboard.clearConfirm")} icon="trash" onconfirm={clear}>
  <p class="text-fg-2">{t("clipboard.clearBody")}</p>
  <label class="mt-3 flex items-center gap-2 text-fg" for="{uid}-pinned">
    <input id="{uid}-pinned" type="checkbox" bind:checked={withPinned} />
    {t("clipboard.clearPinned")}
  </label>
</ConfirmDialog>
