<script lang="ts">
  import { onDestroy } from "svelte";
  import { api, type FileEntry } from "../../lib/api";
  import { locale, t } from "../../lib/i18n.svelte";
  import { errorText, toast } from "../../lib/toast.svelte";
  import Icon from "../Icon.svelte";
  import Modal from "../Modal.svelte";
  import { formatSize } from "./util";

  let {
    open = $bindable(false),
    connId,
    path,
    formId,
    ontransfer,
    ongo,
  }: {
    open?: boolean;
    connId: string;
    /** Folder the search starts from */
    path: string;
    formId: string;
    ontransfer?: (entries: FileEntry[]) => void;
    /** A result was picked: the modal is already closed */
    ongo: (path: string) => void;
  } = $props();

  let query = $state("");
  let busy = $state(false);
  let results = $state<FileEntry[] | null>(null);
  let truncated = $state(false);
  let seq = 0;
  let destroyed = false;
  onDestroy(() => (destroyed = true));

  // Each opening starts without the previous results (the query stays)
  $effect.pre(() => {
    if (open) results = null;
  });

  async function run(ev: SubmitEvent) {
    ev.preventDefault();
    const q = query.trim();
    if (!q || busy) return;
    const my = ++seq;
    busy = true;
    try {
      const found = await api.sshRemoteFind(connId, path, q);
      if (destroyed || my !== seq) return;
      const paths = found.paths;
      // Size and type for the results; without them the paths are still listed
      const stats = paths.length ? await api.sftpStat(connId, paths).catch(() => [] as FileEntry[]) : [];
      if (destroyed || my !== seq) return;
      const byPath = new Map(stats.map((en) => [en.path, en]));
      truncated = found.truncated;
      results = paths.map((p) => byPath.get(p) ?? { name: p.split("/").pop() || p, path: p, kind: "other", size: 0, mtime: null, perms: null });
    } catch (err) {
      if (!destroyed && my === seq) toast(errorText(err), "error");
    } finally {
      if (my === seq) busy = false;
    }
  }

  function go(p: string) {
    open = false;
    ongo(p);
  }
</script>

<Modal bind:open title={t("fm.remoteFind")} width="max-w-xl">
  <form id={formId} class="flex gap-2" onsubmit={run}>
    <!-- svelte-ignore a11y_autofocus -->
    <input
      class="field"
      bind:value={query}
      aria-label={t("fm.remoteFindQuery")}
      placeholder={t("fm.remoteFindPlaceholder")}
      spellcheck="false"
      autocomplete="off"
      autofocus
    />
    <button type="submit" class="btn btn-primary shrink-0" disabled={busy || !query.trim()}>
      <Icon name={busy ? "refresh" : "search"} size={14} class={busy ? "animate-spin" : ""} />{t("fm.remoteFindRun")}
    </button>
  </form>
  <p class="help">{t(query.trim() ? "fm.remoteFindHelp" : "fm.remoteFindEmpty", { path })}</p>
  {#if results}
    {#if results.length}
      <ul class="mt-3 max-h-80 overflow-y-auto rounded-lg border border-line text-xs">
        {#each results as r (r.path)}
          <li>
            <button type="button" class="flex w-full items-center gap-2 px-3 py-1.5 text-start hover:bg-wash" title={r.path} onclick={() => go(r.path)}>
              <Icon name={r.kind === "dir" ? "folder" : r.kind === "symlink" ? "link" : "file"} size={12} class="shrink-0 text-muted" />
              <span class="sr-only">{t(r.kind === "dir" ? "fm.kindFolder" : r.kind === "symlink" ? "fm.kindLink" : "fm.kindFile")}</span>
              <span class="min-w-0 flex-1 truncate font-mono" dir="ltr">{r.path}</span>
              {#if r.kind === "file"}<span class="shrink-0 text-muted tabular-nums" dir="ltr">{formatSize(r.size, locale())}</span>{/if}
            </button>
          </li>
        {/each}
      </ul>
      {#if truncated}
        <p class="help" role="status">{t("fm.remoteFindTruncated", { count: results.length })}</p>
      {/if}
      {#if ontransfer}
        <div class="mt-2 flex justify-end">
          <button
            type="button"
            class="btn btn-sm"
            onclick={() => {
              const all = results ?? [];
              open = false;
              ontransfer(all);
            }}
          >
            <Icon name="download" size={14} />{t("fm.remoteFindDownloadAll", { count: results.length })}
          </button>
        </div>
      {/if}
    {:else}
      <p class="empty">{t("fm.remoteFindNone")}</p>
    {/if}
  {/if}
</Modal>
