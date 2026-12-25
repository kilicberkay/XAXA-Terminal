<script lang="ts">
  import { onMount } from "svelte";
  import { api, onForwardClosed, profileInput, type ActiveForward, type ForwardKind, type ForwardSpec } from "../lib/api";
  import { activeTab, app, loadProfiles } from "../lib/app.svelte";
  import { locale, t } from "../lib/i18n.svelte";
  import Rich from "./Rich.svelte";
  import { copyText, errorText, toast } from "../lib/toast.svelte";
  import { forgetStopped, forwardChanges, noteStopped, sameForward, startForward, stopForward, stoppedForwards } from "../lib/forwards.svelte";
  import { record } from "../lib/history.svelte";
  import { formatSize, isLoopback, parsePort } from "./fm/util";
  import Icon from "./Icon.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";

  let { connections }: { connections: { connId: string; label: string }[] } = $props();

  let connId = $state("");
  let kind = $state<ForwardKind>("local");
  let bindHost = $state("127.0.0.1");
  let bindPort = $state("");
  let destHost = $state("");
  let destPort = $state("");
  let busy = $state(false);
  let submitted = $state(false);
  let forwards = $state<ActiveForward[]>([]);
  let loadError = $state<string | null>(null);
  // Show loading instead of the empty state until the first response
  let loaded = $state(false);
  // One that runs again (restarted after a reconnect) is not stopped
  const stopped = $derived(stoppedForwards.filter((s) => !forwards.some((f) => f.connId === s.connId && sameForward(f.spec, s.spec))));
  let stopAllOpen = $state(false);

  /** The selected connection's server (saved session, else its label): a reconnect gives it a new connection id */
  const serverOf = (id: string): string | undefined => app.connections[id]?.profileId ?? connections.find((c) => c.connId === id)?.label;
  let server: string | null = null;
  const reconnected = (): string => connections.find((c) => serverOf(c.connId) === server)?.connId ?? "";
  // If the selected connection closed, follow its server to the new one; another server is never chosen for the user
  $effect(() => {
    if (connections.some((c) => c.connId === connId)) server = serverOf(connId) ?? null;
    else if (server === null) connId = connections[0]?.connId ?? "";
    else connId = reconnected();
  });

  const exposed = $derived(bindHost.trim() !== "" && !isLoopback(bindHost));
  const errors = $derived({
    bindHost: !bindHost.trim() ? t("forwards.addressRequired") : kind === "dynamic" && exposed ? t("forwards.dynamicLoopback") : null,
    bindPort: parsePort(bindPort) ? null : t("forwards.portInvalid"),
    destHost: kind === "dynamic" || destHost.trim() ? null : t("forwards.destRequired"),
    destPort: kind === "dynamic" || parsePort(destPort) ? null : t("forwards.portInvalid"),
  });
  const valid = $derived(Object.values(errors).every((e) => e === null));

  const addr = (host: string, port: number | null) => `${host.includes(":") ? `[${host}]` : host}:${port}`;
  const known = (id: string) => connections.find((c) => c.connId === id)?.label;
  const labelOf = (id: string) => known(id) ?? t("forwards.closedConnection", { id: id.slice(0, 8) });

  let request = 0;
  async function load() {
    const current = ++request;
    try {
      const result = await api.forwardList();
      if (current !== request) return;
      forwards = result;
      loadError = null;
    } catch (e) {
      if (current === request) loadError = errorText(e);
    } finally {
      if (current === request) loaded = true;
    }
  }

  const KIND_FLAG: Record<ForwardKind, string> = { local: "-L", remote: "-R", dynamic: "-D" };
  const KIND_LABEL: Record<ForwardKind, string> = { local: "forwards.local", remote: "forwards.remote", dynamic: "forwards.dynamic" };
  const HELP: Record<ForwardKind, string> = { local: "forwards.localHelp", remote: "forwards.remoteHelp", dynamic: "forwards.dynamicHelp" };

  const buildSpec = (): ForwardSpec => ({
    kind,
    bindHost: bindHost.trim(),
    bindPort: parsePort(bindPort)!,
    destHost: kind === "dynamic" ? null : destHost.trim(),
    destPort: kind === "dynamic" ? null : parsePort(destPort),
  });

  /** Saved profile of the selected connection (none for quick connect) */
  const profile = $derived.by(() => {
    const id = app.connections[connId]?.profileId;
    return id ? app.profiles.find((p) => p.id === id) : undefined;
  });

  async function saveToProfile() {
    submitted = true;
    if (!valid || !profile || busy) return;
    const spec = buildSpec();
    if (profile.tunnels?.some((x) => sameForward(x, spec))) {
      toast(t("forwards.savedToProfile", { name: profile.name }), "success");
      submitted = false;
      return;
    }
    const { hasSecret: _, ...rest } = profile;
    busy = true;
    try {
      await api.profileSave({ ...rest, tunnels: [...(profile.tunnels ?? []), spec] });
      record("profile.edit", profile.name, { restore: { kind: "profileEdit", before: profileInput(profile) } });
      await loadProfiles();
      toast(t("forwards.savedToProfile", { name: profile.name }), "success");
      submitted = false;
    } catch (err) {
      toast(errorText(err), "error");
    } finally {
      busy = false;
    }
  }

  async function start(e: SubmitEvent) {
    e.preventDefault();
    submitted = true;
    if (!valid || !connId || busy) return;
    const spec = buildSpec();
    busy = true;
    try {
      await startForward(connId, spec);
      toast(t("forwards.started", { addr: addr(spec.bindHost, spec.bindPort) }), "success");
      submitted = false;
      bindPort = "";
    } catch (err) {
      toast(errorText(err), "error");
    } finally {
      busy = false;
    }
  }

  const rowBusy = new Set<string>();

  async function restart(f: ActiveForward) {
    if (rowBusy.has(f.id)) return;
    rowBusy.add(f.id);
    try {
      await startForward(f.connId, f.spec);
      toast(t("forwards.started", { addr: addr(f.spec.bindHost, f.spec.bindPort) }), "success");
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      rowBusy.delete(f.id);
    }
  }

  async function stop(f: ActiveForward) {
    if (rowBusy.has(f.id)) return;
    rowBusy.add(f.id);
    try {
      await stopForward(f);
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      rowBusy.delete(f.id);
    }
  }

  async function stopAll() {
    stopAllOpen = false;
    const list = [...forwards];
    const results = await Promise.allSettled(list.map(stopForward));
    const firstErr = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (firstErr) toast(errorText(firstErr.reason), "error");
  }

  function loadIntoForm(f: ActiveForward) {
    if (!known(f.connId)) server = app.connections[f.connId]?.profileId ?? app.connections[f.connId]?.label ?? "";
    connId = known(f.connId) ? f.connId : reconnected();
    kind = f.spec.kind;
    bindHost = f.spec.bindHost;
    bindPort = String(f.spec.bindPort);
    destHost = f.spec.destHost ?? "";
    destPort = f.spec.destPort !== null ? String(f.spec.destPort) : "";
    submitted = false;
  }

  /** The tab stays mounted in the background and while the app is locked */
  const shown = $derived(app.vault === "unlocked" && activeTab()?.kind === "forwards");
  // Keep the list current: a connection came or went, a tunnel was started or stopped (a new connection opens its saved
  // ones after it is listed), or the tab is looked at again
  let prevKey: string | null = null;
  $effect(() => {
    const key = `${connections.map((c) => c.connId).join(",")} ${forwardChanges.n} ${shown}`;
    if (prevKey !== null && prevKey !== key) void load();
    prevKey = key;
  });

  onMount(() => {
    void load();
    let unlisten: (() => void) | undefined;
    let destroyed = false;
    let refreshing = false;
    const timer = setInterval(async () => {
      if (refreshing || !forwards.length || document.hidden || !shown) return;
      refreshing = true;
      try {
        await load();
      } finally {
        refreshing = false;
      }
    }, 2000);
    onForwardClosed((ev) => {
      const ended = forwards.find((f) => f.id === ev.forwardId);
      if (ended) noteStopped(ended);
      if (ev.error) toast(t("forwards.closed", { error: errorText(ev.error) }), "error");
      void load();
    }).then(
      (fn) => (destroyed ? fn() : (unlisten = fn)),
      (e) => console.error("forward-closed listener failed:", e),
    );
    return () => {
      clearInterval(timer);
      destroyed = true;
      request++;
      unlisten?.();
    };
  });
</script>

{#snippet err(id: string, msg: string | null)}
  {#if submitted && msg}<p id="{id}-err" class="field-error" role="alert">{msg}</p>{/if}
{/snippet}

<div class="@container h-full overflow-auto bg-page p-4">
  <div class="mx-auto max-w-4xl space-y-4">
    <section class="card p-4" aria-labelledby="fw-new">
      <h2 id="fw-new" class="mb-4 flex items-center gap-2 text-sm font-semibold text-fg-strong">
        <Icon name="network" size={16} class="text-muted" /> {t("forwards.newTunnel")}
      </h2>

      {#if !connections.length}
        <p class="flex items-center gap-2 rounded-lg border border-line bg-wash p-3 text-sm text-subtle">
          <Icon name="info" size={16} class="text-muted" />
          {t("forwards.needConnection")}
        </p>
      {:else}
        <form onsubmit={start} class="space-y-4" novalidate>
          <div class="grid gap-4 @2xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div class="min-w-0">
              <label class="label" for="fw-conn">{t("forwards.connection")}</label>
              <select id="fw-conn" class="field" bind:value={connId}>
                {#if !connId}<option value="" disabled>{t("forwards.chooseConnection")}</option>{/if}
                {#each connections as c (c.connId)}<option value={c.connId}>{c.label}</option>{/each}
              </select>
            </div>
            <fieldset class="min-w-0">
              <legend class="label">{t("forwards.kind")}</legend>
              <div class="segmented w-full">
                {#each [["local", "forwards.kindLocal"], ["remote", "forwards.kindRemote"], ["dynamic", "forwards.kindDynamic"]] as [v, l] (v)}
                  <label class="segment min-w-0 truncate" title={t(l)}>
                    <input type="radio" class="sr-only" name="fw-kind" value={v} bind:group={kind} />
                    <span class="truncate">{t(l)}</span>
                  </label>
                {/each}
              </div>
            </fieldset>
          </div>

          <p class="-mt-1 text-xs leading-4 text-muted">
            {t(HELP[kind])}
          </p>

          <div class="grid gap-x-3 gap-y-4 {kind !== 'dynamic' ? '@xl:grid-cols-[minmax(0,1fr)_7rem_auto_minmax(0,1fr)_7rem]' : '@md:grid-cols-[minmax(0,1fr)_7rem]'}">
            <div class="min-w-0">
              <label class="label" for="fw-bhost">{t(kind === "remote" ? "forwards.remoteBindHost" : "forwards.bindHost")}</label>
              <input
                id="fw-bhost"
                class="field min-w-0 font-mono"
                aria-invalid={submitted && !!errors.bindHost}
                aria-describedby={submitted && errors.bindHost ? "fw-bhost-err" : undefined}
                spellcheck="false"
                dir="ltr"
                bind:value={bindHost}
              />
              {@render err("fw-bhost", errors.bindHost)}
            </div>
            <div class="min-w-0">
              <label class="label" for="fw-bport">{t(kind === "remote" ? "forwards.remoteBindPort" : "forwards.bindPort")}</label>
              <input
                id="fw-bport"
                class="field min-w-0 font-mono"
                aria-invalid={submitted && !!errors.bindPort}
                aria-describedby={submitted && errors.bindPort ? "fw-bport-err" : undefined}
                inputmode="numeric"
                placeholder="8080"
                dir="ltr"
                bind:value={bindPort}
              />
              {@render err("fw-bport", errors.bindPort)}
            </div>
            {#if kind !== "dynamic"}
              <div class="hidden items-end pb-2.5 text-muted select-none @xl:flex"><Icon name="arrow-right" size={14} class="rtl:-scale-x-100" /></div>
              <div class="min-w-0">
                <label class="label" for="fw-dhost">{t(kind === "remote" ? "forwards.remoteDestHost" : "forwards.destHost")}</label>
                <input
                  id="fw-dhost"
                  class="field min-w-0 font-mono"
                  aria-invalid={submitted && !!errors.destHost}
                  aria-describedby={submitted && errors.destHost ? "fw-dhost-err" : undefined}
                  spellcheck="false"
                  placeholder="localhost"
                  dir="ltr"
                  bind:value={destHost}
                />
                {@render err("fw-dhost", errors.destHost)}
              </div>
              <div class="min-w-0">
                <label class="label" for="fw-dport">{t("forwards.destPort")}</label>
                <input
                  id="fw-dport"
                  class="field min-w-0 font-mono"
                  aria-invalid={submitted && !!errors.destPort}
                  aria-describedby={submitted && errors.destPort ? "fw-dport-err" : undefined}
                  inputmode="numeric"
                  placeholder="5432"
                  dir="ltr"
                  bind:value={destPort}
                />
                {@render err("fw-dport", errors.destPort)}
              </div>
            {/if}
          </div>

          {#if exposed && kind !== "dynamic"}
            <p class="flex items-start gap-2 rounded-lg border border-warn-line bg-warn-soft p-3 text-xs leading-4 text-warn-fg" role="alert">
              <Icon name="shield-alert" size={16} />
              <span>
                <Rich key="forwards.exposedWarning" params={{ host: bindHost.trim() }} dir="ltr" />
              </span>
            </p>
          {/if}

          <div class="flex flex-wrap justify-end gap-2">
            {#if profile}
              <button type="button" class="btn max-w-full min-w-0" disabled={busy} title={t("forwards.saveToProfileTitle")} onclick={saveToProfile}>
                <Icon name="save" size={14} class="shrink-0" />
                <span class="max-w-56 truncate">{t("forwards.saveToProfile", { name: profile.name })}</span>
              </button>
            {/if}
            <button type="submit" class="btn btn-primary" disabled={busy || !connId}>
              <Icon name="play" size={14} class="rtl:-scale-x-100" /> {t("forwards.start")}
            </button>
          </div>
        </form>
      {/if}
    </section>

    <section class="card" aria-labelledby="fw-active">
      <div class="flex h-11 items-center justify-between border-b border-line ps-4 pe-2">
        <h2 id="fw-active" class="flex items-center gap-2 text-sm font-semibold text-fg-strong">
          {t("forwards.active")}
          {#if forwards.length}<span class="badge">{forwards.length}</span>{/if}
        </h2>
        <div class="flex items-center gap-1">
          {#if forwards.length > 1}
            <button type="button" class="btn btn-sm btn-danger-ghost" onclick={() => (stopAllOpen = true)}>
              <Icon name="stop" size={12} /> {t("forwards.stopAll")}
            </button>
          {/if}
          <button type="button" class="btn-icon" aria-label={t("forwards.refresh")} title={t("forwards.refresh")} onclick={load}>
            <Icon name="refresh" />
          </button>
        </div>
      </div>
      {#if loadError}
        <div class="empty" role="alert">
          <Icon name="alert" class="text-danger" />
          <p class="text-danger">{t("forwards.loadFailed", { error: loadError })}</p>
        </div>
      {:else if !loaded}
        <p class="empty" role="status"><Icon name="refresh" size={14} class="animate-spin" />{t("common.loading")}</p>
      {:else if !forwards.length}
        <p class="empty">{t("forwards.none")}</p>
      {:else}
        <div class="overflow-x-auto">
          <table class="table">
          <thead>
            <tr>
              <th class="ps-4">{t("forwards.kind")}</th>
              <th>{t("forwards.localAddress")}</th>
              <th>{t("forwards.destination")}</th>
              <th>{t("forwards.connection")}</th>
              <th class="pe-4"><span class="sr-only">{t("forwards.actions")}</span></th>
            </tr>
          </thead>
          <tbody>
            {#each forwards as f (f.id)}
              {@const localAddr = addr(f.spec.bindHost, f.spec.bindPort)}
              <!-- An active tunnel's connection is open; one this window does not know belongs to another window -->
              {@const label = known(f.connId) ?? t("forwards.otherWindow")}
              <tr>
                <td class="ps-4">
                  <span
                    class="badge {f.spec.kind === 'dynamic'
                      ? 'border-warn-line bg-warn-soft text-warn-fg'
                      : 'border-primary-500/30 bg-accent-soft text-link'}"
                  >
                    {KIND_FLAG[f.spec.kind]}
                  </span>
                  {t(KIND_LABEL[f.spec.kind])}
                </td>
                <td class="font-mono text-xs" dir="ltr">
                  <div class="inline-flex items-center gap-1">
                    <span class="select-text">{localAddr}</span>
                    <button
                      type="button"
                      class="btn-icon size-5"
                      aria-label={t("forwards.copyAddress", { addr: localAddr })}
                      title={t("forwards.copy")}
                      onclick={() => copyText(localAddr, t("forwards.copied", { addr: localAddr }), "app")}
                    >
                      <Icon name="copy" size={12} />
                    </button>
                    {#if !isLoopback(f.spec.bindHost)}
                      <span class="text-warning" title={t("forwards.exposed")}><Icon name="shield-alert" size={12} class="inline" /><span class="sr-only">{t("forwards.exposedSr")}</span></span>
                    {/if}
                  </div>
                </td>
                <td class="font-mono text-xs">
                  <div class="flex max-w-52 items-center">
                    <Icon name="arrow-right" size={12} class="me-1.5 shrink-0 text-muted rtl:-scale-x-100" /><span class="truncate select-text" dir="ltr" title={f.spec.kind === "dynamic" ? "SOCKS5 / HTTP CONNECT" : addr(f.spec.destHost ?? "", f.spec.destPort)}>
                      {f.spec.kind === "dynamic" ? "SOCKS5" : addr(f.spec.destHost ?? "", f.spec.destPort)}
                    </span>
                  </div>
                </td>
                <td class="text-subtle">
                  <div class="max-w-48 truncate" title={label}>{label}</div>
                  {#if f.error}
                    <div class="flex max-w-64 items-start gap-1 text-xs text-danger" role="status">
                      <Icon name="alert" size={12} class="mt-0.5 shrink-0" /><span class="line-clamp-2" title={errorText(f.error)}>{errorText(f.error)}</span>
                    </div>
                  {/if}
                  {#if f.traffic}
                    <div class="text-xs tabular-nums" dir="ltr">
                      ↑ {formatSize(f.traffic[0], locale())} · ↓ {formatSize(f.traffic[1], locale())}
                    </div>
                  {/if}
                </td>
                <td class="pe-4 text-end">
                  <button
                    type="button"
                    class="btn btn-sm"
                    aria-label={t("forwards.stopLabel", { addr: localAddr })}
                    onclick={() => stop(f)}
                  >
                    <Icon name="stop" size={12} /> {t("forwards.stop")}
                  </button>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
        </div>
      {/if}
    </section>

    {#if stopped.length}
      <section class="card" aria-labelledby="fw-stopped">
        <h2 id="fw-stopped" class="flex h-11 items-center gap-2 border-b border-line ps-4 text-sm font-semibold text-fg-strong">
          {t("forwards.stopped")} <span class="badge">{stopped.length}</span>
        </h2>
        <ul class="divide-y divide-line">
          {#each stopped as f (f.id)}
            {@const localAddr = addr(f.spec.bindHost, f.spec.bindPort)}
            <li class="flex items-center gap-3 ps-4 pe-2 py-2 text-xs">
              <span class="badge">{KIND_FLAG[f.spec.kind]}</span>
              <span class="min-w-0 flex-1">
                <span class="block truncate font-mono" dir="ltr">
                  {localAddr} → {f.spec.kind === "dynamic" ? "SOCKS5" : addr(f.spec.destHost ?? "", f.spec.destPort)}
                </span>
                <span class="block truncate text-[11px] text-subtle @lg:hidden" title={labelOf(f.connId)}>{labelOf(f.connId)}</span>
              </span>
              <span class="hidden max-w-48 truncate text-subtle @lg:block" title={labelOf(f.connId)}>{labelOf(f.connId)}</span>
              <button
                type="button"
                class="btn-icon size-7"
                aria-label={t("forwards.edit")}
                title={t("forwards.edit")}
                onclick={() => loadIntoForm(f)}
              >
                <Icon name="pencil" size={13} />
              </button>
              <!-- Restarting needs the original SSH connection -->
              <button
                type="button"
                class="btn btn-sm"
                disabled={!connections.some((c) => c.connId === f.connId)}
                aria-label={t("forwards.restartLabel", { addr: localAddr })}
                onclick={() => restart(f)}
              >
                <Icon name="play" size={12} class="rtl:-scale-x-100" /> {t("forwards.restart")}
              </button>
              <button
                type="button"
                class="btn-icon"
                aria-label={t("forwards.dismissLabel", { addr: localAddr })}
                title={t("forwards.dismissLabel", { addr: localAddr })}
                onclick={() => forgetStopped((s) => s.id === f.id)}
              >
                <Icon name="x" size={14} />
              </button>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
  </div>
</div>

<ConfirmDialog bind:open={stopAllOpen} title={t("forwards.stopAllTitle")} action={t("forwards.stopAll")} icon="stop" onconfirm={stopAll}>
  <p class="text-fg-2">{t("forwards.stopAllWarning", { count: forwards.length })}</p>
</ConfirmDialog>
