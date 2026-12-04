<script lang="ts">
  import { externalEdits, stopExternal, type ExternalEdit } from "../../lib/externalEdits.svelte";
  import { locale, t } from "../../lib/i18n.svelte";
  import Icon from "../Icon.svelte";

  let { connId }: { connId: string } = $props();

  const list = $derived(externalEdits.filter((x) => x.connId === connId));
  const timeFmt = $derived(new Intl.DateTimeFormat(locale(), { timeStyle: "medium" }));

  function statusText(x: ExternalEdit): string {
    if (x.status === "uploading") return t("fmEditor.extUploading");
    if (x.status === "error") return t("fmEditor.extError", { error: x.message ?? t("fmEditor.extUnknown") });
    if (x.status === "uploaded" && x.savedAt) return t("fmEditor.extSavedAt", { time: timeFmt.format(x.savedAt) });
    return t("fmEditor.extOpened");
  }
</script>

{#if list.length}
  <section class="shrink-0 border-t border-line bg-surface text-xs" aria-label={t("fmEditor.extListLabel")}>
    <div class="px-2 pt-2 pb-1">
      <h3 class="eyebrow">{t("fmEditor.extTitle")}</h3>
      <p class="mt-0.5 text-[11px] leading-4 text-muted">{t("fmEditor.extHelp")}</p>
    </div>
    <ul class="max-h-28 overflow-auto" aria-live="polite">
      {#each list as x (x.editId)}
        <li class="flex h-8 items-center gap-2 px-2">
          <Icon name="edit" size={14} class="text-muted" />
          <span class="min-w-0 flex-1 truncate text-fg-2" dir="auto" title={x.remotePath}>{x.name}</span>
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
            aria-label={t("fmEditor.extStopLabel", { name: x.name })}
            title={t("fmEditor.extStopTitle")}
            onclick={() => stopExternal(x.editId)}
          >
            {t("fmEditor.extStop")}
          </button>
        </li>
      {/each}
    </ul>
  </section>
{/if}
