<script lang="ts">
  import { open as openDialog } from "@tauri-apps/plugin-dialog";
  import { onDestroy, tick, untrack } from "svelte";
  import {
    api,
    type ForwardSpec,
    type ImportResult,
    type ImportedHost,
    type Profile,
    type ProfileImportItem,
    type SshConfigHost,
    type SshConfigSkip,
  } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { resolveProfile } from "../lib/credentials.svelte";
  import { fold } from "../lib/fold";
  import { onWindows } from "../lib/settings.svelte";
  import { isRtl, t } from "../lib/i18n.svelte";
  import Rich from "./Rich.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import { record } from "../lib/history.svelte";
  import { isLoopback } from "./fm/util";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let { open = $bindable(false), onImported }: { open: boolean; onImported: () => void } = $props();

  type SourceKind = "ssh" | "filezilla" | "mobaxterm" | "putty" | "winscp";
  const SOURCE_NAMES: Record<SourceKind, string> = {
    ssh: "~/.ssh/config",
    filezilla: "FileZilla",
    mobaxterm: "MobaXterm",
    putty: "PuTTY",
    winscp: "WinSCP",
  };

  const isNonSsh = (h: ImportedHost): boolean => !!h.protocol && h.protocol !== "ssh";
  const isFtpProtocol = (p?: ImportedHost["protocol"]): boolean => p === "ftp" || p === "ftps" || p === "ftpes";
  const isWindows = onWindows;
  /** Most Windows X servers only work in trusted mode, so trusted is preselected there */
  const x11Trusted = (h: ImportedHost): boolean => !!h.forwardX11 && (!!h.forwardX11Trusted || isWindows());

  interface Row {
    h: ImportedHost;
    checked: boolean;
    exists: boolean;
    username: string;
    error: string | null;
    /** ID of the profile saved in this import (for linking ProxyJump) */
    id: string | null;
    /** ssh config forwards, saved as the profile's tunnels */
    tunnels: ForwardSpec[];
    /** ssh config settings that were not imported */
    dropped: SshConfigSkip[];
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
  // A file or the registry was actually read: an empty result gets a message distinct from the initial state
  let scanned = $state(false);
  // Startup commands come from an external file: saved only after an explicit opt-in
  let importCommands = $state(false);
  /** One reason per session the importer skipped ("RDP", "invalidHost"…) */
  let skipped = $state<string[]>([]);

  const selectedCount = $derived(rows.filter((r) => r.checked).length);
  const groups = $derived([...new Set(app.profiles.map((p) => p.group?.trim()).filter((g) => !!g))].sort());
  const skipLabel = (reason: string): string =>
    reason === "invalidHost"
      ? t("sshImport.skipInvalidHost")
      : reason === "unsupported"
        ? t("sshImport.skipUnsupported")
        : reason;
  // "RDP ×2, VNC ×1" in order of first appearance
  const skippedReasons = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const r of skipped) counts.set(r, (counts.get(r) ?? 0) + 1);
    return [...counts].map(([r, n]) => `${skipLabel(r)} ×${n}`).join(", ");
  });
  const lockedCount = $derived(rows.filter((r) => r.h.passwordLocked).length);
  const hasCommands = $derived(rows.some((r) => !!r.h.startupCommand));
  const groupError = $derived(rows.find((r) => r.checked && r.error === errorText("err.profile.group"))?.error ?? "");
  const hasMissingUser = $derived(rows.some((r) => !isNonSsh(r.h) && !r.h.username));
  const filteredRows = $derived.by(() => {
    const q = fold(query.trim());
    return q
      ? rows.filter((r) =>
          fold(`${r.h.name} ${r.h.protocol ?? ""} ${r.h.group ?? ""} ${r.h.host} ${r.username} ${r.h.keyPath ?? ""}`).includes(q),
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
        loadSeq++;
        loading = false;
        rows = [];
        known = [];
        mobaMasterPassword = "";
      });
    }
  });

  // A vault lock closes the dialog: decrypted passwords, the master password and the profile list are dropped
  $effect(() => {
    if (app.vault === "locked") untrack(() => (open = false));
  });

  function switchSource(next: SourceKind): void {
    if (busy || source === next) return;
    source = next;
    chosenFile = null;
    mobaMasterPassword = "";
    group = next === "ssh" ? "ssh config" : "";
    rows = [];
    skipped = [];
    loadError = null;
    query = "";
    defaultUser = "";
    scanned = false;
    if (next === "ssh" || next === "filezilla" || next === "mobaxterm") void load();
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

  // ---- ProxyJump: links to an alias in the same import or a saved profile (name/host) ----
  let known = $state.raw<Profile[]>([]);
  /** First hop, `[user@]host[:port]`, without IPv6 brackets; with multiple hops only the first is used */
  function firstHop(pj: string): { user?: string; host: string; port?: number } {
    const [, user, host, port] = /^(?:ssh:\/\/)?(?:([^@]*)@)?(.*?)(?::(\d+))?$/i.exec(pj.split(",")[0].trim())!;
    return { user, host: host.replace(/^\[(.*)\]$/, "$1"), port: port ? Number(port) : undefined };
  }

  /** Profile group: the chosen group and the session's folder; empty parts (e.g. a trailing "/") are dropped */
  const profileGroup = (r: Row): string =>
    [group, r.h.group ?? ""]
      .flatMap((g) => g.split("/"))
      .map((g) => g.trim())
      .filter(Boolean)
      .join("/");

  function jumpTarget(r: Row): { row?: Row; profile?: Profile } | null {
    if (isNonSsh(r.h) || !r.h.proxyJump) return null;
    const { user, host: hop, port } = firstHop(r.h.proxyJump);
    // A hop that names its user or port is linked only to exactly that account
    const same = (username: string, p: number) => (!user || user === username) && (!port || port === p);
    const ssh = (o: Row) => o !== r && !isNonSsh(o.h) && same(o.username.trim(), o.h.port);
    const row = rows.find((o) => ssh(o) && o.h.name === hop) ?? rows.find((o) => ssh(o) && o.h.host === hop);
    if (row && (row.checked || row.id)) return { row };
    const h = hop.toLowerCase();
    const saved = known.filter((p) => (p.protocol ?? "ssh") === "ssh" && same(resolveProfile(p).username, p.port));
    const profile = saved.find((p) => p.name === hop) ?? saved.find((p) => p.host.toLowerCase() === h);
    return profile ? { profile } : {};
  }

  function jumpNote(r: Row): string | null {
    const target = jumpTarget(r);
    if (!target) return null;
    const jump = r.h.proxyJump ?? "";
    if (!target.row && !target.profile) return t("sshImport.jumpNotImported", { jump });
    return jump.includes(",") ? t("sshImport.jumpFirstHop", { jump: firstHop(jump).host }) : null;
  }

  const hostPort = (h: string, p: number | null): string => `${h.includes(":") ? `[${h}]` : h}:${p}`;
  const FLAG = { local: "-L", remote: "-R", dynamic: "-D" } as const;
  const tunnelText = (x: ForwardSpec): string =>
    `${FLAG[x.kind]} ${hostPort(x.bindHost, x.bindPort)}${x.destHost ? ` → ${hostPort(x.destHost, x.destPort)}` : ""}`;
  const DROPPED: Record<SshConfigSkip, string> = {
    proxyCommand: "sshImport.proxyCommandSkipped",
    forwardUnsupported: "sshImport.forwardsUnsupported",
    forwardInvalid: "sshImport.forwardsInvalid",
  };
  /** One note per reason, in order of first appearance */
  const droppedNotes = (r: Row): string[] =>
    [...new Set(r.dropped)].map((d) => t(DROPPED[d], { count: r.dropped.filter((x) => x === d).length }));

  async function mapHosts(hosts: ImportedHost[]): Promise<{ mapped: Row[]; profiles: Profile[] }> {
    const profiles = await api.profilesList();
    const mapped = hosts.map((h) => {
      const exists = profiles.some(
        (p) =>
          (p.protocol ?? "ssh") === (h.protocol ?? "ssh") &&
          p.host.toLowerCase() === h.host.toLowerCase() &&
          p.port === h.port &&
          (p.username || p.telnet?.user || "") === (h.username ?? ""),
      );
      return { h, checked: !exists, exists, username: h.username ?? "", error: null, id: null, tunnels: [], dropped: [] };
    });
    return { mapped, profiles };
  }

  let loadSeq = 0;
  let destroyed = false;
  onDestroy(() => {
    destroyed = true;
    loadSeq++;
  });

  async function load(filePath?: string | null, opts?: { preserve?: boolean }) {
    const seq = ++loadSeq;
    const expectedSource = source;
    loading = true;
    loadError = null;
    const before = opts?.preserve ? rows : [];
    rows = [];
    query = "";
    if (!opts?.preserve) {
      defaultUser = "";
      importCommands = false;
    }
    scanned = false;
    skipped = [];
    try {
      let res: ImportResult;
      let list: SshConfigHost[] = [];
      if (expectedSource === "ssh") {
        list = await api.sshConfigHosts();
        const hosts: ImportedHost[] = list.map((h) => ({
          name: h.alias,
          group: null,
          host: h.host,
          port: h.port,
          username: h.username,
          auth: h.keyPath ? "key" : "agent",
          keyPath: h.keyPath,
          proxyJump: h.proxyJump,
          ...(h.proxyCommand ? { proxyCommand: h.proxyCommand } : {}),
          ...(h.forwardX11 ? { forwardX11: true } : {}),
          ...(h.forwardX11Trusted ? { forwardX11Trusted: true } : {}),
        }));
        res = { hosts, skipped: [] };
      } else if (expectedSource === "filezilla") {
        res = await api.importFilezilla(filePath ?? chosenFile);
      } else if (expectedSource === "mobaxterm") {
        const target = filePath ?? chosenFile;
        // Without a chosen file, MobaXterm.ini / the registry is read automatically only on Windows
        if (!target && !isWindows()) return;
        const master = mobaMasterPassword;
        res = await api.importMobaxterm(target, master || null);
        const { hosts } = res;
        if (master && hosts.length && !hosts.some((h) => h.password) && !destroyed && seq === loadSeq) {
          toast(t("sshImport.mobaNoPasswords"), "info");
        }
      } else {
        const target = filePath ?? chosenFile;
        if (!target) return;
        res = expectedSource === "putty" ? await api.importPutty(target) : await api.importWinscp(target);
      }
      if (destroyed || !open || seq !== loadSeq || source !== expectedSource) return;
      const { mapped, profiles } = await mapHosts(res.hosts);
      if (destroyed || !open || seq !== loadSeq || source !== expectedSource) return;
      known = profiles;
      list.forEach((h, i) => Object.assign(mapped[i], { tunnels: h.tunnels, dropped: h.skipped }));
      // The same file read again (with its passwords): the ticks and typed user names stay
      const same = (a: ImportedHost, b: ImportedHost) => a.name === b.name && a.host === b.host && a.port === b.port && a.protocol === b.protocol;
      mapped.forEach((r, i) => {
        const b = before[i];
        if (b && same(b.h, r.h)) Object.assign(r, { checked: b.checked, username: b.username });
      });
      rows = mapped;
      applyDefaultUser(defaultUser);
      skipped = res.skipped;
      scanned = true;
    } catch (e) {
      if (destroyed || !open || seq !== loadSeq || source !== expectedSource) return;
      loadError = errorText(e);
    } finally {
      if (!destroyed && seq === loadSeq) loading = false;
    }
  }

  async function pickFile(): Promise<void> {
    if (busy) return;
    const expectedSource = source;
    const seq = loadSeq;
    const filters =
      expectedSource === "filezilla"
        ? [{ name: "FileZilla XML", extensions: ["xml"] }]
        : expectedSource === "putty"
          ? [{ name: "PuTTY (.reg)", extensions: ["reg"] }]
          : expectedSource === "winscp"
            ? [{ name: "WinSCP (.ini)", extensions: ["ini"] }]
            : [{ name: "MobaXterm", extensions: ["mxtsessions", "ini", "reg"] }];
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

  /** The errors show inline: a toast would cover the dialog's buttons */
  const focusInvalid = () =>
    void tick().then(() => document.getElementById(`${uid}-form`)?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());

  async function importSelected() {
    if (busy || !selectedCount) return;
    const sel = rows.filter((r) => r.checked);
    for (const r of sel) {
      const proto = r.h.protocol ?? "ssh";
      r.error = proto === "ssh" && !r.username.trim() ? t("sshImport.usernameRequired") : null;
    }
    if (sel.some((r) => r.error)) {
      // If a failing row is hidden by the filter, clear the filter so the import does not stop silently with an unseen error
      if (sel.some((r) => r.error && !filteredRows.includes(r))) query = "";
      focusInvalid();
      return;
    }
    // Same limit as the backend (characters, not UTF-16 units): checked up front so the import does not fail row by row
    const longGroup = sel.filter((r) => [...profileGroup(r)].length > 100);
    if (longGroup.length) {
      for (const r of longGroup) r.error = errorText("err.profile.group");
      if (longGroup.some((r) => !filteredRows.includes(r))) query = "";
      focusInvalid();
      return;
    }
    busy = true;
    // A jump host is saved before the rows that use it (jumpProfileId needs a saved profile)
    const order: Row[] = [];
    let pending = sel;
    while (pending.length) {
      const ready = pending.filter((r) => {
        const row = jumpTarget(r)?.row;
        return !row || !pending.includes(row);
      });
      const next = ready.length ? ready : pending;
      order.push(...next);
      pending = pending.filter((r) => !next.includes(r));
    }
    const items = order.map((r): ProfileImportItem => {
      const proto = r.h.protocol ?? "ssh";
      const target = jumpTarget(r);
      const jumpItem = target?.row ? order.indexOf(target.row) : -1;
      return {
        profile: {
          id: "",
          name: r.h.name,
          group: profileGroup(r) || null,
          protocol: proto,
          host: r.h.host,
          port: r.h.port,
          username: r.username.trim(),
          ...(proto === "telnet" && r.username.trim() ? { telnet: { ttype: "", user: r.username.trim() } } : {}),
          auth: proto === "ssh" ? r.h.auth : "password",
          keyPath: proto === "ssh" ? r.h.keyPath : null,
          startupCommand: importCommands && proto === "ssh" ? (r.h.startupCommand ?? null) : null,
          jumpProfileId: target?.row?.id ?? target?.profile?.id ?? null,
          ...(proto === "ssh" && r.h.proxyCommand ? { proxyCommand: r.h.proxyCommand } : {}),
          ...(r.h.ftpActive ? { ftpActive: true } : {}),
          ...(proto === "ssh" && r.h.forwardX11 ? { forwardX11: true } : {}),
          ...(proto === "ssh" && x11Trusted(r.h) ? { forwardX11Trusted: true } : {}),
          ...(r.tunnels.length ? { tunnels: r.tunnels } : {}),
        },
        ...(r.h.password && ((proto === "ssh" && r.h.auth === "password") || isFtpProtocol(proto)) ? { secret: r.h.password } : {}),
        ...(jumpItem >= 0 ? { jumpItem } : {}),
      };
    });
    let ok = 0;
    try {
      const results = await api.profilesImport(items);
      order.forEach((r, i) => {
        const res = results[i];
        if ("Err" in res) {
          r.error = errorText(res.Err);
          return;
        }
        ok++;
        // A retry of the failed ones must not create a duplicate
        r.checked = false;
        r.exists = true;
        r.id = res.Ok;
        r.h.password = null;
      });
    } catch (e) {
      // The vault was not written: nothing was saved
      for (const r of order) r.error = errorText(e);
    }
    busy = false;
    const failed = sel.length - ok;
    if (sel.some((r) => r.error && !filteredRows.includes(r))) query = "";
    if (failed) toast(t("sshImport.importedFailed", { count: ok, failed }), "error");
    else toast(t("sshImport.imported", { count: ok }), "success");
    if (ok) {
      record("hosts.import", SOURCE_NAMES[source], { count: ok });
      onImported();
    }
    if (!failed) open = false;
  }

  function onsubmit(e: SubmitEvent): void {
    e.preventDefault();
    void importSelected();
  }
</script>

<!-- While importing, closing (and switching sources) is blocked so the run is not cut off halfway -->
<Modal bind:open title={t("sshImport.title")} width="max-w-3xl" onBeforeClose={() => !busy}>
  <div class="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
    <!-- Arrow keys, Home and End move between tabs (roving tabindex); Enter or Down goes on to the content -->
    <div
      class="inline-flex overflow-hidden rounded-lg border border-line bg-wash p-0.5"
      role="tablist"
      tabindex="-1"
      onkeydown={(e) => {
        const strip = e.currentTarget;
        if (e.key === "Enter" || e.key === "ArrowDown") {
          const fields = [...(strip.closest("dialog")?.querySelectorAll<HTMLElement>("button, input, select") ?? [])];
          e.preventDefault();
          fields.find((el) => !el.matches(":disabled") && strip.compareDocumentPosition(el) === Node.DOCUMENT_POSITION_FOLLOWING)?.focus();
          return;
        }
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
        const tabs = [...strip.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
        const i = tabs.indexOf(document.activeElement as HTMLButtonElement);
        const next =
          e.key === "Home" ? tabs[0]
          : e.key === "End" ? tabs[tabs.length - 1]
          : tabs[(i + ((e.key === "ArrowRight") !== isRtl() ? 1 : -1) + tabs.length) % tabs.length];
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
        dir="ltr"
        disabled={busy}
        class="rounded-md px-2.5 py-1 text-xs font-medium transition-colors {source === 'ssh' ? 'bg-surface text-fg shadow-xs' : 'text-muted hover:text-fg'}"
        onclick={() => switchSource("ssh")}
      >
        {t("sshImport.sourceSsh")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={source === "filezilla"}
        tabindex={source === "filezilla" ? 0 : -1}
        disabled={busy}
        class="rounded-md px-2.5 py-1 text-xs font-medium transition-colors {source === 'filezilla' ? 'bg-surface text-fg shadow-xs' : 'text-muted hover:text-fg'}"
        onclick={() => switchSource("filezilla")}
      >
        {t("sshImport.sourceFilezilla")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={source === "mobaxterm"}
        tabindex={source === "mobaxterm" ? 0 : -1}
        disabled={busy}
        class="rounded-md px-2.5 py-1 text-xs font-medium transition-colors {source === 'mobaxterm' ? 'bg-surface text-fg shadow-xs' : 'text-muted hover:text-fg'}"
        onclick={() => switchSource("mobaxterm")}
      >
        {t("sshImport.sourceMobaxterm")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={source === "putty"}
        tabindex={source === "putty" ? 0 : -1}
        disabled={busy}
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
        disabled={busy}
        class="rounded-md px-2.5 py-1 text-xs font-medium transition-colors {source === 'winscp' ? 'bg-surface text-fg shadow-xs' : 'text-muted hover:text-fg'}"
        onclick={() => switchSource("winscp")}
      >
        {t("sshImport.sourceWinscp")}
      </button>
    </div>
    {#if source === "filezilla"}
      <button type="button" class="btn btn-sm" onclick={pickFile}>
        <Icon name="folder" size={13} />
        {t("sshImport.pickFilezilla")}
      </button>
    {:else if source === "mobaxterm"}
      <button type="button" class="btn btn-sm" onclick={pickFile}>
        <Icon name="folder" size={13} />
        {t("sshImport.pickMobaxterm")}
      </button>
    {:else if source === "putty"}
      <button type="button" class="btn btn-sm" onclick={pickFile}>
        <Icon name="folder" size={13} />
        {t("sshImport.pickPutty")}
      </button>
    {:else if source === "winscp"}
      <button type="button" class="btn btn-sm" onclick={pickFile}>
        <Icon name="folder" size={13} />
        {t("sshImport.pickWinscp")}
      </button>
    {/if}
    {#if chosenFile && source !== "ssh"}
      <span class="badge max-w-48 truncate font-mono" dir="ltr" title={chosenFile}>
        {chosenFile.split(/[/\\]/).pop()}
      </span>
    {/if}
  </div>

  {#if !loading && !loadError && (skipped.length || lockedCount)}
    <div class="mb-3 space-y-1 text-xs text-muted">
      {#if skipped.length}
        <p>{t("sshImport.skippedSummary", { count: skipped.length, reasons: skippedReasons })}</p>
      {/if}
      {#if lockedCount}
        <p>{t("sshImport.passwordsLocked", { count: lockedCount })}</p>
      {/if}
    </div>
  {/if}
  {#if loading}
    <p class="empty" role="status"><Icon name="refresh" size={14} class="animate-spin" />{t("common.loading")}</p>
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
          {t("sshImport.emptyFilezilla")}
        {:else if source === "mobaxterm"}
          {t(scanned ? "sshImport.emptyMobaxtermScanned" : "sshImport.emptyMobaxterm")}
        {:else if source === "putty"}
          {t("sshImport.emptyPutty")}
        {:else if source === "winscp"}
          {t("sshImport.emptyWinscp")}
        {:else}
          {t("sshImport.empty")}
        {/if}
      </p>
      {#if source !== "ssh"}
        <button type="button" class="btn btn-sm mt-2" onclick={pickFile}>
          <Icon name="folder" size={13} />
          {source === "filezilla"
            ? t("sshImport.pickFilezilla")
            : source === "putty"
              ? t("sshImport.pickPutty")
              : source === "winscp"
                ? t("sshImport.pickWinscp")
                : t("sshImport.pickMobaxterm")}
        </button>
      {/if}
    </div>
  {:else}
    {#if source === "mobaxterm"}
      <div class="mb-4 flex flex-wrap items-end gap-2 rounded-lg border border-line bg-wash/60 p-2.5">
        <div class="min-w-48 flex-1">
          <label class="label" for="{uid}-moba-master">
            {t("sshImport.mobaMasterPassword")}
          </label>
          <input
            id="{uid}-moba-master"
            class="field field-sm"
            type="password"
            autocomplete="off"
            placeholder={t("sshImport.mobaMasterPlaceholder")}
            aria-describedby="{uid}-moba-hint"
            bind:value={mobaMasterPassword}
            onkeydown={(e) => {
              if (e.isComposing) return;
              if (e.key === "Enter") {
                e.preventDefault();
                if (!loading && !busy) void load(undefined, { preserve: true });
              }
            }}
          />
        </div>
        <button type="button" class="btn btn-sm" disabled={loading || busy} onclick={() => void load(undefined, { preserve: true })}>
          <Icon name="lock" size={13} />
          {t("sshImport.decrypt")}
        </button>
        <p id="{uid}-moba-hint" class="w-full text-xs text-muted">{t("sshImport.mobaLegacyHint")}</p>
      </div>
    {/if}
    <form id="{uid}-form" {onsubmit} novalidate>
      <div class="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div>
          <label class="label" for="{uid}-group">{t("sshImport.group")}</label>
          <input
            id="{uid}-group"
            class="field"
            list="{uid}-groups"
            bind:value={group}
            placeholder={t("sshImport.optional")}
            aria-invalid={!!groupError}
            aria-describedby={groupError ? `${uid}-group-err` : undefined}
          />
          {#if groupError}<p id="{uid}-group-err" class="field-error mt-1">{groupError}</p>{/if}
          <datalist id="{uid}-groups">
            {#each groups as g (g)}<option value={g}></option>{/each}
          </datalist>
        </div>
        {#if hasMissingUser}
          <div>
            <label class="label" for="{uid}-defuser">{t("sshImport.defaultUser")}</label>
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
          <label class="label" for="{uid}-search">{t("sshImport.searchLabel")}</label>
          <div class="relative">
            <Icon name="search" size={14} class="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
            <input
              id="{uid}-search"
              class="field ps-8"
              type="search"
              placeholder={t("sshImport.searchPlaceholder")}
              bind:value={query}
            />
          </div>
        </div>
      </div>
      {#if hasCommands}
        <label class="check mb-3">
          <input type="checkbox" bind:checked={importCommands} disabled={busy} />
          {t("sshImport.importStartupCommands")}
        </label>
      {/if}
      {#if !filteredRows.length}
        <p class="empty">{t("sshImport.noMatch")}</p>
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
                      aria-label={t(allSelected ? "sshImport.deselectAll" : "sshImport.selectAll")}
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
                  {@const note = jumpNote(r)}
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
                      {#if note}
                        <p class="mt-1 flex items-center gap-1 text-[11px] text-warn-fg">
                          <Icon name="alert" size={11} class="shrink-0" />{note}
                        </p>
                      {/if}
                      {#if r.tunnels.length}
                        {@const exposed = [...new Set(r.tunnels.map((x) => x.bindHost).filter((b) => !isLoopback(b)))]}
                        <p class="mt-1 text-[11px] text-muted">
                          {t("sshImport.tunnelsRow")}
                          <code class="font-mono" dir="ltr">{r.tunnels.map(tunnelText).join(", ")}</code>
                        </p>
                        {#if exposed.length}
                          <p class="mt-1 flex items-start gap-1 text-[11px] text-warn-fg">
                            <Icon name="shield-alert" size={11} class="mt-0.5 shrink-0" />
                            <span>
                              <Rich key="forwards.exposedWarning" params={{ host: exposed.join(", ") }} dir="ltr" />
                            </span>
                          </p>
                        {/if}
                      {/if}
                      {#if r.h.forwardX11 && !isNonSsh(r.h)}
                        {#if x11Trusted(r.h)}
                          <p class="mt-1 flex items-center gap-1 text-[11px] text-warn-fg">
                            <Icon name="shield" size={11} class="shrink-0" />{t("sshImport.x11TrustedRow")}
                          </p>
                        {:else}
                          <p class="mt-1 text-[11px] text-muted">{t("sshImport.x11Row")}</p>
                        {/if}
                      {/if}
                      {#each droppedNotes(r) as dn (dn)}
                        <p class="mt-1 flex items-center gap-1 text-[11px] text-warn-fg">
                          <Icon name="alert" size={11} class="shrink-0" />{dn}
                        </p>
                      {/each}
                      {#if r.h.startupCommand}
                        <p class="mt-1 text-[11px] text-muted">
                          {t("sshImport.startupCommandRow")}
                          <code class="font-mono" dir="ltr">{r.h.startupCommand}</code>
                        </p>
                      {/if}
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
                                ? t("profile.anonymousPlaceholder")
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
    <button type="button" class="btn" disabled={busy} onclick={() => (open = false)}>{t("common.dismiss")}</button>
    <button type="submit" form="{uid}-form" class="btn btn-primary" disabled={busy || !selectedCount}>
      {selectedCount ? t("sshImport.importCount", { count: selectedCount }) : t("sshImport.import")}
    </button>
  {/snippet}
</Modal>
