<script lang="ts">
  import { dismiss, toasts } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
</script>

<div class="pointer-events-none fixed right-4 bottom-10 z-50 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2" role="status" aria-live="polite">
  {#each toasts as t (t.id)}
    <div class="toast pointer-events-auto">
      <Icon
        name={t.kind === "error" ? "alert" : t.kind === "success" ? "check" : "info"}
        class="mt-0.5 {t.kind === 'error' ? 'text-danger' : t.kind === 'success' ? 'text-success' : 'text-link'}"
      />
      <span class="sr-only">{t.kind === "error" ? "Hata:" : t.kind === "success" ? "Başarılı:" : "Bilgi:"}</span>
      <p class="min-w-0 flex-1 leading-5 break-words text-fg-2">{t.message}</p>
      <button type="button" class="btn-icon -my-0.5 -mr-1.5 size-6" aria-label="Bildirimi kapat" onclick={() => dismiss(t.id)}>
        <Icon name="x" size={14} />
      </button>
    </div>
  {/each}
</div>
