<script lang="ts">
  import { untrack } from "svelte";
  import { api, type SshConfigHost } from "../lib/api";
  import { t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let { open = $bindable(false), onImported }: { open: boolean; onImported: () => void } = $props();

  interface Row {
    h: SshConfigHost;
    checked: boolean;
    exists: boolean;
    username: string;
    error: string | null;
  }

  const uid = $props.id();
  let rows = $state<Row[]>([]);
  let group = $state("ssh config");
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let busy = $state(false);
  const selectedCount = $derived(rows.filter((r) => r.checked).length);

  $effect(() => {
    if (open) untrack(load);
  });

  async function load() {
    loading = true;
    loadError = null;
    rows = [];
    try {
      const [hosts, profiles] = await Promise.all([api.sshConfigHosts(), api.profilesList()]);
      rows = hosts.map((h) => {
        const exists = profiles.some(
          (p) => p.host.toLowerCase() === h.host.toLowerCase() && p.port === h.port && p.username === h.username,
        );
        return { h, checked: !exists, exists, username: h.username ?? "", error: null };
      });
    } catch (e) {
      loadError = errorText(e);
    } finally {
      loading = false;
    }
  }

  async function importSelected() {
    const sel = rows.filter((r) => r.checked);
    for (const r of sel) r.error = r.username.trim() ? null : t("sshImport.usernameRequired");
    if (sel.some((r) => r.error)) return;
    busy = true;
    let ok = 0;
    for (const r of sel) {
      try {
        await api.profileSave({
          id: "",
          name: r.h.alias,
          group: group.trim() || null,
          host: r.h.host,
          port: r.h.port,
          username: r.username.trim(),
          auth: r.h.keyPath ? "key" : "agent",
          keyPath: r.h.keyPath,
          jumpProfileId: null,
        });
        ok++;
        // Tekrar denemede kopya oluşmasın
        r.checked = false;
        r.exists = true;
      } catch (e) {
        r.error = errorText(e);
      }
    }
    busy = false;
    const failed = sel.length - ok;
    if (failed) toast(t("sshImport.importedFailed", { count: ok, failed }), "error");
    else toast(t("sshImport.imported", { count: ok }), "success");
    if (ok) onImported();
    if (!failed) open = false;
  }
</script>

<Modal bind:open title={t("sshImport.title")} width="max-w-3xl">
  {#if loading}
    <p class="empty"><Icon name="refresh" size={14} class="animate-spin" />{t("common.loading")}</p>
  {:else if loadError}
    <div class="empty" role="alert">
      <Icon name="alert" class="text-danger" />
      <p class="text-danger">{loadError}</p>
      <button type="button" class="btn btn-sm mt-1" onclick={load}>{t("common.retry")}</button>
    </div>
  {:else if !rows.length}
    <p class="empty">{t("sshImport.empty")}</p>
  {:else}
    <div class="mb-4 max-w-xs">
      <label class="label" for="{uid}-group">{t("sshImport.group")}</label>
      <input id="{uid}-group" class="field" bind:value={group} placeholder={t("sshImport.optional")} />
    </div>
    <div class="overflow-hidden rounded-lg border border-line">
      <div class="overflow-x-auto">
        <table class="table table-dense text-xs">
        <thead class="bg-wash">
          <tr>
            <th class="w-9 ps-3"><span class="sr-only">{t("sshImport.select")}</span></th>
            <th>{t("sshImport.name")}</th>
            <th>{t("sshImport.connection")}</th>
            <th>{t("sshImport.key")}</th>
          </tr>
        </thead>
        <tbody>
          {#each rows as r, i}
            <tr class={r.checked ? "bg-accent-soft/60" : ""}>
              <td class="ps-3">
                <input type="checkbox" class="align-middle" bind:checked={r.checked} aria-label={t("sshImport.importRow", { name: r.h.alias })} disabled={busy} />
              </td>
              <td>
                <span class="inline-flex items-center gap-1.5">
                  <span class="font-medium text-fg-2">{r.h.alias}</span>
                  {#if r.exists}<span class="badge">{t("sshImport.exists")}</span>{/if}
                </span>
              </td>
              <td class="font-mono">
                <span class="inline-flex items-center gap-0.5" dir="ltr">
                  {#if r.h.username}
                    {r.h.username}
                  {:else}
                    <input
                      class="field field-sm h-6 w-28 px-1.5"
                      placeholder={t("sshImport.userPlaceholder")}
                      spellcheck="false"
                      autocomplete="off"
                      aria-label={t("sshImport.usernameFor", { name: r.h.alias })}
                      aria-invalid={!!r.error && !r.username.trim()}
                      aria-describedby={r.error ? `${uid}-err${i}` : undefined}
                      bind:value={r.username}
                    />
                  {/if}@{r.h.host}:{r.h.port}
                </span>
                {#if r.error}<p id="{uid}-err{i}" class="field-error mt-1 font-sans">{r.error}</p>{/if}
              </td>
              <td class="max-w-48 truncate font-mono text-muted" dir="ltr" title={r.h.keyPath ?? ""}>
                {r.h.keyPath ?? "agent"}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
      </div>
    </div>
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (open = false)}>{t("common.dismiss")}</button>
    <button type="button" class="btn btn-primary" disabled={busy || !selectedCount} onclick={importSelected}>
      {selectedCount ? t("sshImport.importCount", { count: selectedCount }) : t("sshImport.import")}
    </button>
  {/snippet}
</Modal>
