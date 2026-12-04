<script lang="ts">
  import { externalEdits, stopExternal, type ExternalEdit } from "../../lib/externalEdits.svelte";
  import Icon from "../Icon.svelte";

  let { connId }: { connId: string } = $props();

  const list = $derived(externalEdits.filter((x) => x.connId === connId));
  const timeFmt = new Intl.DateTimeFormat("tr-TR", { timeStyle: "medium" });

  function statusText(x: ExternalEdit): string {
    if (x.status === "uploading") return "Yükleniyor…";
    if (x.status === "error") return `Hata: ${x.message ?? "bilinmiyor"}`;
    if (x.status === "uploaded" && x.savedAt) return `Kaydedildi ${timeFmt.format(x.savedAt)}`;
    return "Açıldı";
  }
</script>

{#if list.length}
  <section class="shrink-0 border-t border-line bg-surface text-xs" aria-label="Harici editörde açık dosyalar">
    <div class="px-2 pt-2 pb-1">
      <h3 class="eyebrow">Harici editör</h3>
      <p class="mt-0.5 text-[11px] leading-4 text-muted">Editörde kaydettiğiniz değişiklikler sunucuya otomatik yüklenir.</p>
    </div>
    <ul class="max-h-28 overflow-auto" aria-live="polite">
      {#each list as x (x.editId)}
        <li class="flex h-8 items-center gap-2 px-2">
          <Icon name="edit" size={14} class="text-muted" />
          <span class="min-w-0 flex-1 truncate text-fg-2" title={x.remotePath}>{x.name}</span>
          <span
            class="max-w-[50%] shrink-0 truncate {x.status === 'error'
              ? 'text-danger'
              : x.status === 'uploaded'
                ? 'text-success'
                : 'text-muted'}"
            title={statusText(x)}
          >
            {statusText(x)}
          </span>
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            aria-label="{x.name} izlemesini durdur"
            title="İzlemeyi durdur ve geçici dosyayı sil"
            onclick={() => stopExternal(x.editId)}
          >
            Durdur
          </button>
        </li>
      {/each}
    </ul>
  </section>
{/if}
