<script lang="ts">
  import type { ComponentProps } from "svelte";
  import { t } from "../lib/i18n.svelte";
  import { errorText } from "../lib/toast.svelte";
  import type FileManager from "./FileManager.svelte";

  let props: ComponentProps<typeof FileManager> = $props();
</script>

{#await import("./FileManager.svelte")}
  <p class="empty">{t("common.loading")}</p>
{:then { default: Manager }}
  <Manager {...props} />
{:catch error}
  <p role="alert" class="empty text-danger">{errorText(error)}</p>
{/await}
