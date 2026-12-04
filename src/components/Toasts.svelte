<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { dismiss, toasts } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
</script>

<div class="pointer-events-none fixed end-4 bottom-10 z-50 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2" role="status" aria-live="polite">
  {#each toasts as item (item.id)}
    <div class="toast pointer-events-auto">
      <Icon
        name={item.kind === "error" ? "alert" : item.kind === "success" ? "check" : "info"}
        class="mt-0.5 {item.kind === 'error' ? 'text-danger' : item.kind === 'success' ? 'text-success' : 'text-link'}"
      />
      <span class="sr-only">{t(item.kind === "error" ? "common.toastError" : item.kind === "success" ? "common.toastSuccess" : "common.toastInfo")}</span>
      <p class="min-w-0 flex-1 leading-5 break-words text-fg-2">{item.message}</p>
      <button type="button" class="btn-icon -my-0.5 -me-1.5 size-6" aria-label={t("common.dismissToast")} onclick={() => dismiss(item.id)}>
        <Icon name="x" size={14} />
      </button>
    </div>
  {/each}
</div>
