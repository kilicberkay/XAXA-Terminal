<!-- Offer to save a quick connection as a session (shown while tab.offerSave is set) -->
<script lang="ts">
  import { dismissSaveOffer, saveTabAsProfile, type Tab } from "../lib/app.svelte";
  import { t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";

  let { tab }: { tab: Tab } = $props();
</script>

<div class="flex shrink-0 items-center gap-1 rounded-lg border border-line bg-wash py-0.5 ps-2 pe-0.5" role="status">
  <button type="button" class="btn btn-primary btn-xs" onclick={() => saveTabAsProfile(tab)}>
    <Icon name="save" size={12} />
    {t("terminal.saveSession")}
  </button>
  <button
    type="button"
    class="btn-icon size-6"
    aria-label={t("terminal.dismissSaveOffer")}
    title={t("terminal.close")}
    onclick={() => dismissSaveOffer(tab)}
  >
    <Icon name="x" size={12} />
  </button>
</div>
