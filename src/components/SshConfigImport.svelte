<script lang="ts">
  import { open as openDialog } from "@tauri-apps/plugin-dialog";
  import { onDestroy, untrack } from "svelte";
  import { api, type ImportedHost } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { has, isRtl, t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  const tr = (key: string, fallback: string) => (has(key) ? t(key) : fallback);

  let { open = $bindable(false), onImported }: { open: boolean; onImported: () => void } = $props();

  type SourceKind = "ssh" | "filezilla" | "mobaxterm" | "putty" | "winscp";

  const isNonSsh = (h: ImportedHost): boolean => !!h.protocol && h.protocol !== "ssh";
  const isFtpProtocol = (p?: ImportedHost["protocol"]): boolean => p === "ftp" || p === "ftps" || p === "ftpes";

  interface Row {
    h: ImportedHost;
    checked: boolean;
    exists: boolean;
    username: string;
    error: string | null;
  }

  const uid = $props.id();
  let source = $state<SourceKind>("ssh");
  let rows = $state<Row[]>([]);
  let group = $state("ssh config");
  let query = $state("");
  let defaultUser = $state("");
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let busy = $state(false);
  let chosenFile = $state<string | null>(null);
  let mobaMasterPassword = $state("");

  const selectedCount = $derived(rows.filter((r) => r.checked).length);
  const groups = $derived([...new Set(app.profiles.map((p) => p.group?.trim()).filter((g) => !!g))].sort());
  const hasMissingUser = $derived(rows.some((r) => !isNonSsh(r.h) && !r.h.username));
  const filteredRows = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return q
      ? rows.filter((r) =>
          `${r.h.name} ${r.h.protocol ?? ""} ${r.h.group ?? ""} ${r.h.host} ${r.username} ${r.h.keyPath ?? ""}`
            .toLowerCase()
            .includes(q),
        )
      : rows;
  });
  const allSelected = $derived(filteredRows.length > 0 && filteredRows.every((r) => r.checked));
  const someSelected = $derived(filteredRows.some((r) => r.checked) && !allSelected);

  $effect(() => {
    if (open) {
      untrack(() => {
        source = "ssh";
        group = "ssh config";
        chosenFile = null;
        mobaMasterPassword = "";
        void load();
      });
    } else {
      untrack(() => {
        rows = [];
        mobaMasterPassword = "";
      });
    }
  });

  function switchSource(next: SourceKind): void {
    if (source === next) return;
    source = next;
    chosenFile = null;
    mobaMasterPassword = "";
    group = next === "ssh" ? "ssh config" : "";
    rows = [];
    loadError = null;
    query = "";
    defaultUser = "";
    if (next === "ssh" || next === "filezilla") void load();
  }

  function applyDefaultUser(next: string): void {
    const prev = defaultUser;
    defaultUser = next;
    for (const r of rows) {
      if (!isNonSsh(r.h) && !r.h.username && (!r.username || r.username === prev)) {
        r.username = next;
      }
    }
  }

  async function mapHosts(hosts: ImportedHost[]): Promise<Row[]> {
    const profiles = await api.profilesList();
    return hosts.map((h) => {
      const exists = profiles.some(
        (p) =>
          (p.protocol ?? "ssh") === (h.protocol ?? "ssh") &&
          p.host.toLowerCase() === h.host.toLowerCase() &&
          p.port === h.port &&
          p.username === (h.username ?? ""),
      );
      return { h, checked: !exists, exists, username: h.username ?? "", error: null };
    });
  }

  let loadSeq = 0;
  let destroyed = false;
  onDestroy(() => {
    destroyed = true;
    loadSeq++;
  });

  async function load(filePath?: string | null) {
    const seq = ++loadSeq;
    const expectedSource = source;
    loading = true;
    loadError = null;
    rows = [];
    query = "";
    defaultUser = "";
    try {
      let hosts: ImportedHost[];
      if (expectedSource === "ssh") {
        const list = await api.sshConfigHosts();
        hosts = list.map((h) => ({
          name: h.alias,
          group: null,
          host: h.host,
          port: h.port,
          username: h.username,
          auth: h.keyPath ? "key" : "agent",
          keyPath: h.keyPath,
        }));
      } else if (expectedSource === "filezilla") {
        hosts = await api.importFilezilla(filePath ?? chosenFile);
      } else {
        const target = filePath ?? chosenFile;
        if (!target) {
          if (!destroyed && seq === loadSeq) loading = false;
          return;
        }
        hosts =
          expectedSource === "putty"
            ? await api.importPutty(target)
            : expectedSource === "winscp"
              ? await api.importWinscp(target)
              : await api.importMobaxterm(target, mobaMasterPassword || null);
      }
      if (destroyed || seq !== loadSeq || source !== expectedSource) return;
      const mapped = await mapHosts(hosts);
      if (destroyed || seq !== loadSeq || source !== expectedSource) return;
      rows = mapped;
    } catch (e) {
      if (destroyed || seq !== loadSeq || source !== expectedSource) return;
      loadError = errorText(e);
    } finally {
      if (!destroyed && seq === loadSeq) loading = false;
    }
  }

  async function pickFile(): Promise<void> {
    const expectedSource = source;
    const seq = loadSeq;
    const filters =
      expectedSource === "filezilla"
        ? [{ name: "FileZilla XML", extensions: ["xml"] }]
        : expectedSource === "putty"
          ? [{ name: "PuTTY (.reg)", extensions: ["reg"] }]
          : expectedSource === "winscp"
            ? [{ name: "WinSCP (.ini)", extensions: ["ini"] }]
            : [{ name: "MobaXterm", extensions: ["mxtsessions", "ini"] }];
    try {
      const picked = await openDialog({ multiple: false, directory: false, filters });
      if (destroyed || !open || source !== expectedSource || loadSeq !== seq) return;
      if (typeof picked !== "string" || !picked) return;
      chosenFile = picked;
      await load(picked);
    } catch (e) {
      if (!destroyed) toast(errorText(e), "error");
    }
  }

  async function importSelected() {
    if (busy || !selectedCount) return;
    const sel = rows.filter((r) => r.checked);
    for (const r of sel) {
      const proto = r.h.protocol ?? "ssh";
      r.error = proto === "ssh" && !r.username.trim() ? t("sshImport.usernameRequired") : null;
    }
    if (sel.some((r) => r.error)) {
      // Süzgeçle gizlenmiş hatalı satır varsa süzgeç temizlenir: hata görünmeden içe aktarma sessizce durmasın
      if (sel.some((r) => r.error && !filteredRows.includes(r))) query = "";
      return;
    }
    busy = true;
    let ok = 0;
    for (const r of sel) {
      try {
        const proto = r.h.protocol ?? "ssh";
        const saved = await api.profileSave({
          id: "",
          name: r.h.name,
          group: group.trim() || r.h.group || null,
          protocol: proto,
          host: r.h.host,
          port: r.h.port,
          username: r.username.trim(),
          auth: proto === "ssh" ? r.h.auth : "password",
          keyPath: proto === "ssh" ? r.h.keyPath : null,
          jumpProfileId: null,
        });
        if (r.h.password && ((proto === "ssh" && r.h.auth === "password") || isFtpProtocol(proto)) && saved?.id) {
          await api.secretSet(saved.id, r.h.password);
          r.h.password = null;
        }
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

  function onsubmit(e: SubmitEvent): void {
    e.preventDefault();
    void importSelected();
  }
</script>

<Modal bind:open title={t("sshImport.title")} width="max-w-3xl">
  <div class="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
    <!-- Sekmeler arasında ok tuşlarıyla gezilir (dolaşan tabindex) -->
    <div
      class="inline-flex overflow-hidden rounded-lg border border-line bg-wash p-0.5"
      role="tablist"
      tabindex="-1"
      onkeydown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        const tabs = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
        const i = tabs.indexOf(document.activeElement as HTMLButtonElement);
        const next = tabs[(i + ((e.key === "ArrowRight") !== isRtl() ? 1 : -1) + tabs.length) % tabs.length];
        e.preventDefault();
        next.focus();
        next.click();
      }}
    >
      <button
        type="button"
        role="tab"
        aria-selected={source === "ssh"}
        tabindex={source === "ssh" ? 0 : -1}
        class="rounded-md px-2.5 py-1 text-xs font-medium transition-colors {source === 'ssh' ? 'bg-surface text-fg shadow-xs' : 'text-muted hover:text-fg'}"
        onclick={() => switchSource("ssh")}
      >
        {tr("sshImport.sourceSsh", "~/.ssh/config")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={source === "filezilla"}
        tabindex={source === "filezilla" ? 0 : -1}
        class="rounded-md px-2.5 py-1 text-xs font-medium transition-colors {source === 'filezilla' ? 'bg-surface text-fg shadow-xs' : 'text-muted hover:text-fg'}"
        onclick={() => switchSource("filezilla")}
      >
        {tr("sshImport.sourceFilezilla", "FileZilla")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={source === "mobaxterm"}
        tabindex={source === "mobaxterm" ? 0 : -1}
        class="rounded-md px-2.5 py-1 text-xs font-medium transition-colors {source === 'mobaxterm' ? 'bg-surface text-fg shadow-xs' : 'text-muted hover:text-fg'}"
        onclick={() => switchSource("mobaxterm")}
      >
        {tr("sshImport.sourceMobaxterm", "MobaXterm")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={source === "putty"}
        tabindex={source === "putty" ? 0 : -1}
        class="rounded-md px-2.5 py-1 text-xs font-medium transition-colors {source === 'putty' ? 'bg-surface text-fg shadow-xs' : 'text-muted hover:text-fg'}"
        onclick={() => switchSource("putty")}
      >
        PuTTY
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={source === "winscp"}
        tabindex={source === "winscp" ? 0 : -1}
        class="rounded-md px-2.5 py-1 text-xs font-medium transition-colors {source === 'winscp' ? 'bg-surface text-fg shadow-xs' : 'text-muted hover:text-fg'}"
        onclick={() => switchSource("winscp")}
      >
        {tr("sshImport.sourceWinscp", "WinSCP")}
      </button>
    </div>
    {#if source === "filezilla"}
      <button type="button" class="btn btn-sm" onclick={pickFile}>
        <Icon name="folder" size={13} />
        {tr("sshImport.pickFilezilla", "Choose XML file…")}
      </button>
    {:else if source === "mobaxterm"}
      <button type="button" class="btn btn-sm" onclick={pickFile}>
        <Icon name="folder" size={13} />
        {tr("sshImport.pickMobaxterm", "Choose .mxtsessions / .ini…")}
      </button>
    {:else if source === "putty"}
      <button type="button" class="btn btn-sm" onclick={pickFile}>
        <Icon name="folder" size={13} />
        {t("sshImport.pickPutty")}
      </button>
    {:else if source === "winscp"}
      <button type="button" class="btn btn-sm" onclick={pickFile}>
        <Icon name="folder" size={13} />
        {tr("sshImport.pickWinscp", "Choose WinSCP.ini…")}
      </button>
    {/if}
  </div>

  {#if loading}
    <p class="empty"><Icon name="refresh" size={14} class="animate-spin" />{t("common.loading")}</p>
  {:else if loadError}
    <div class="empty" role="alert">
      <Icon name="alert" class="text-danger" />
      <p class="text-danger">{loadError}</p>
      <button type="button" class="btn btn-sm mt-1" onclick={() => load()}>{t("common.retry")}</button>
    </div>
  {:else if !rows.length}
    <div class="empty">
      <p>
        {#if source === "filezilla"}
          {tr("sshImport.emptyFilezilla", "No SFTP/FTP servers found in FileZilla. Choose an exported Site Manager XML file.")}
        {:else if source === "mobaxterm"}
          {tr("sshImport.emptyMobaxterm", "Choose a MobaXterm .mxtsessions or MobaXterm.ini file to import SSH/SFTP sessions.")}
        {:else if source === "putty"}
          {t("sshImport.emptyPutty")}
        {:else if source === "winscp"}
          {tr("sshImport.emptyWinscp", "Choose a WinSCP.ini file to import saved sessions.")}
        {:else}
          {t("sshImport.empty")}
        {/if}
      </p>
      {#if source !== "ssh"}
        <button type="button" class="btn btn-sm mt-2" onclick={pickFile}>
          <Icon name="folder" size={13} />
          {source === "filezilla"
            ? tr("sshImport.pickFilezilla", "Choose XML file…")
            : source === "putty"
              ? t("sshImport.pickPutty")
              : source === "winscp"
                ? tr("sshImport.pickWinscp", "Choose WinSCP.ini…")
                : tr("sshImport.pickMobaxterm", "Choose .mxtsessions / .ini…")}
        </button>
      {/if}
    </div>
  {:else}
    {#if source === "mobaxterm" && chosenFile}
      <div class="mb-4 flex flex-wrap items-end gap-2 rounded-lg border border-line bg-wash/60 p-2.5">
        <div class="min-w-48 flex-1">
          <label class="label" for="{uid}-moba-master">
            {tr("sshImport.mobaMasterPassword", "MobaXterm master password (optional)")}
          </label>
          <input
            id="{uid}-moba-master"
            class="field field-sm"
            type="password"
            autocomplete="off"
            placeholder={tr("sshImport.mobaMasterPlaceholder", "Enter to decrypt MobaXterm.ini passwords")}
            bind:value={mobaMasterPassword}
            onkeydown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void load();
              }
            }}
          />
        </div>
        <button type="button" class="btn btn-sm" disabled={loading || busy} onclick={() => void load()}>
          <Icon name="lock" size={13} />
          {tr("sshImport.decrypt", "Decrypt")}
        </button>
      </div>
    {/if}
    <form id="{uid}-form" {onsubmit} novalidate>
      <div class="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div>
          <label class="label" for="{uid}-group">{t("sshImport.group")}</label>
          <input id="{uid}-group" class="field" list="{uid}-groups" bind:value={group} placeholder={t("sshImport.optional")} />
          <datalist id="{uid}-groups">
            {#each groups as g (g)}<option value={g}></option>{/each}
          </datalist>
        </div>
        {#if hasMissingUser}
          <div>
            <label class="label" for="{uid}-defuser">{tr("sshImport.defaultUser", "Default username")}</label>
            <input
              id="{uid}-defuser"
              class="field font-mono"
              dir="ltr"
              spellcheck="false"
              autocomplete="off"
              value={defaultUser}
              placeholder={t("sshImport.userPlaceholder")}
              oninput={(e) => applyDefaultUser(e.currentTarget.value)}
            />
          </div>
        {/if}
        <div>
          <label class="label" for="{uid}-search">{tr("sshImport.searchLabel", "Filter hosts")}</label>
          <div class="relative">
            <Icon name="search" size={14} class="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
            <input
              id="{uid}-search"
              class="field ps-8"
              type="search"
              placeholder={tr("sshImport.searchPlaceholder", "Filter hosts…")}
              bind:value={query}
            />
          </div>
        </div>
      </div>
      {#if !filteredRows.length}
        <p class="empty">{tr("sshImport.noMatch", "No hosts match your filter.")}</p>
      {:else}
        <div class="overflow-hidden rounded-lg border border-line">
          <div class="overflow-x-auto">
            <table class="table table-dense text-xs">
              <thead class="bg-wash">
                <tr>
                  <th class="w-9 ps-3">
                    <input
                      type="checkbox"
                      class="align-middle"
                      checked={allSelected}
                      indeterminate={someSelected}
                      disabled={busy || !filteredRows.length}
                      aria-label={tr(allSelected ? "sshImport.deselectAll" : "sshImport.selectAll", allSelected ? "Deselect all" : "Select all")}
                      onchange={(e) => {
                        const next = e.currentTarget.checked;
                        for (const r of filteredRows) r.checked = next;
                      }}
                    />
                  </th>
                  <th>{t("sshImport.name")}</th>
                  <th>{t("sshImport.connection")}</th>
                  <th>{t("sshImport.key")}</th>
                </tr>
              </thead>
              <tbody>
                {#each filteredRows as r, i (`${r.h.name}-${r.h.host}-${r.h.port}-${i}`)}
                  <tr class={r.checked ? "bg-accent-soft/60" : ""}>
                    <td class="ps-3">
                      <input type="checkbox" class="align-middle" bind:checked={r.checked} aria-label={t("sshImport.importRow", { name: r.h.name })} disabled={busy} />
                    </td>
                    <td>
                      <span class="inline-flex flex-wrap items-center gap-1.5">
                        <span class="font-medium text-fg-2">{r.h.name}</span>
                        {#if isNonSsh(r.h)}<span class="badge uppercase">{r.h.protocol}</span>{/if}
                        {#if r.h.group}<span class="badge">{r.h.group}</span>{/if}
                        {#if r.exists}<span class="badge">{t("sshImport.exists")}</span>{/if}
                      </span>
                    </td>
                    <td class="font-mono">
                      <span class="inline-flex items-center gap-0.5" dir="ltr">
                        {#if r.h.protocol === "telnet" && !r.h.username}
                          {r.h.host}:{r.h.port}
                        {:else}
                          {#if r.h.username}
                            {r.h.username}
                          {:else}
                            <input
                              class="field field-sm h-6 w-28 px-1.5"
                              placeholder={isFtpProtocol(r.h.protocol)
                                ? tr("profile.anonymousPlaceholder", "anonymous")
                                : isNonSsh(r.h)
                                  ? t("profile.optional")
                                  : t("sshImport.userPlaceholder")}
                              spellcheck="false"
                              autocomplete="off"
                              aria-label={t("sshImport.usernameFor", { name: r.h.name })}
                              aria-invalid={!!r.error && !r.username.trim()}
                              aria-describedby={r.error ? `${uid}-err${i}` : undefined}
                              bind:value={r.username}
                            />
                          {/if}@{r.h.host}:{r.h.port}
                        {/if}
                      </span>
                      {#if r.error}<p id="{uid}-err{i}" class="field-error mt-1 font-sans">{r.error}</p>{/if}
                    </td>
                    <td class="font-mono text-muted">
                      <div class="max-w-48 truncate" dir={r.h.keyPath ? "ltr" : undefined} title={r.h.keyPath ?? ""}>
                        {#if r.h.protocol === "telnet"}
                          —
                        {:else if isFtpProtocol(r.h.protocol)}
                          <span class="inline-flex items-center gap-1 font-sans">
                            {#if r.h.password}<Icon name="lock" size={11} />{/if}
                            {t("profile.authPassword")}
                          </span>
                        {:else if r.h.keyPath}
                          {r.h.keyPath}
                        {:else if r.h.auth === "password"}
                          <span class="inline-flex items-center gap-1 font-sans">
                            {#if r.h.password}<Icon name="lock" size={11} />{/if}
                            {t("profile.authPassword")}
                          </span>
                        {:else}
                          {t("profile.authAgent")}
                        {/if}
                      </div>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </div>
      {/if}
    </form>
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (open = false)}>{t("common.dismiss")}</button>
    <button type="submit" form="{uid}-form" class="btn btn-primary" disabled={busy || !selectedCount}>
      {selectedCount ? t("sshImport.importCount", { count: selectedCount }) : t("sshImport.import")}
    </button>
  {/snippet}
</Modal>
