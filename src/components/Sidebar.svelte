<script lang="ts">
  import { onDestroy } from "svelte";
  import { api, type Profile } from "../lib/api";
  import {
    app,
    COLOR_CLASS,
    forgetRecent,
    loadProfiles,
    openLocal,
    openProfile,
    openSerial,
    quickConnect,
    runSnippet,
    toggleFavorite,
  } from "../lib/app.svelte";
  import { has, isRtl, locale, rich, t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import ContextMenu, { type MenuItem } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import SnippetsPanel from "./SnippetsPanel.svelte";
  import SshConfigImport from "./SshConfigImport.svelte";

  const COLLAPSED_KEY = "xaxa.sidebarCollapsed";
  const SHELLS_KEY = "xaxa.shellsOpen";
  const SNIPPETS_KEY = "xaxa.snippetsOpen";
  const WIDTH_KEY = "xaxa.sidebarWidth";
  const MIN_WIDTH = 200;
  const MAX_WIDTH = 420;
  const DEFAULT_WIDTH = 256;

  function loadCollapsed(): Record<string, boolean> {
    try {
      const v = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "{}");
      if (!v || typeof v !== "object" || Array.isArray(v)) return {};
      const out: Record<string, boolean> = {};
      for (const [k, val] of Object.entries(v)) if (typeof val === "boolean") out[k] = val;
      return out;
    } catch {
      return {};
    }
  }

  function loadWidth(): number {
    const raw = localStorage.getItem(WIDTH_KEY);
    const n = raw !== null ? Number(raw) : NaN;
    return Number.isFinite(n) ? Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(n))) : DEFAULT_WIDTH;
  }

  let search = $state("");
  let quick = $state("");
  let quickError = $state(false);
  let collapsed = $state<Record<string, boolean>>(loadCollapsed());
  let shellsOpen = $state(localStorage.getItem(SHELLS_KEY) !== "0");
  let snippetsOpen = $state(localStorage.getItem(SNIPPETS_KEY) !== "0");
  let selectedId = $state<string | null>(null);
  let width = $state(loadWidth());
  let resizing = $state(false);
  let importOpen = $state(false);

  const searching = $derived(search.trim().length > 0);

  function toggleGroup(group: string): void {
    collapsed[group] = !collapsed[group];
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify(collapsed));
    } catch {}
  }

  function toggleShells(): void {
    shellsOpen = !shellsOpen;
    localStorage.setItem(SHELLS_KEY, shellsOpen ? "1" : "0");
  }

  function toggleSnippets(): void {
    snippetsOpen = !snippetsOpen;
    localStorage.setItem(SNIPPETS_KEY, snippetsOpen ? "1" : "0");
  }

  function profileStatus(id: string): "connected" | "connecting" | null {
    const conns = Object.values(app.connections);
    if (conns.some((c) => c.profileId === id && c.status === "connected")) return "connected";
    if (
      conns.some((c) => c.profileId === id && c.status === "connecting") ||
      app.tabs.some((tab) => (tab.req?.profileId === id || tab.ftpReq?.profileId === id) && tab.connecting)
    ) {
      return "connecting";
    }
    return null;
  }

  const DEFAULT_PORT: Record<string, number> = { ssh: 22, ftp: 21, ftpes: 21, ftps: 990, telnet: 23 };
  const isSshProfile = (p: Profile): boolean => !p.protocol || p.protocol === "ssh";
  const isFtpProfile = (p: Profile): boolean =>
    p.protocol === "ftp" || p.protocol === "ftps" || p.protocol === "ftpes";

  function profileSubtitle(p: Profile): string {
    const proto = p.protocol ?? "ssh";
    const defPort = DEFAULT_PORT[proto] ?? 22;
    const hostPort = p.port !== defPort ? `${p.host}:${p.port}` : p.host;
    return p.username ? `${p.username}@${hostPort}` : hostPort;
  }

  function jumpTitle(jumpId: string): string {
    const target = app.profiles.find((x) => x.id === jumpId)?.name;
    if (target) {
      return has("sidebar.jumpVia") ? t("sidebar.jumpVia", { name: target }) : `ProxyJump via ${target}`;
    }
    return has("sidebar.jumpBadge") ? t("sidebar.jumpBadge") : "ProxyJump";
  }

  let cancelResize: (() => void) | null = null;
  onDestroy(() => cancelResize?.());

  function startResize(e: PointerEvent): void {
    e.preventDefault();
    cancelResize?.();
    resizing = true;
    const startX = e.clientX;
    const startW = width;
    const dir = isRtl() ? -1 : 1;
    const onMove = (ev: PointerEvent) => {
      width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(startW + (ev.clientX - startX) * dir)));
    };
    const cleanup = () => {
      resizing = false;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      cancelResize = null;
    };
    const onUp = () => {
      cleanup();
      localStorage.setItem(WIDTH_KEY, String(width));
    };
    cancelResize = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function resizeKey(e: KeyboardEvent): void {
    const step = 16;
    const dir = isRtl() ? -1 : 1;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width + step * dir));
      localStorage.setItem(WIDTH_KEY, String(width));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width - step * dir));
      localStorage.setItem(WIDTH_KEY, String(width));
    }
  }
  let menu = $state<{ x: number; y: number; items: MenuItem[]; trigger: HTMLElement | null } | null>(null);
  let deleting = $state<Profile | null>(null);

  const UNGROUPED = "";
  /** Favoriler en üstte ayrı grup olarak da listelenir (profil kendi grubunda da kalır) */
  const FAVORITES = "\u0000favorites";
  const lower = (s: string) => s.toLocaleLowerCase(locale());

  const groups = $derived.by(() => {
    const q = lower(search.trim());
    const map = new Map<string, Profile[]>();
    const favs: Profile[] = [];
    for (const p of app.profiles) {
      const hay = lower(`${p.name} ${p.protocol ?? "ssh"} ${p.username}@${p.host} ${p.group ?? ""}`);
      if (q && !hay.includes(q)) continue;
      const g = p.group?.trim() || UNGROUPED;
      map.set(g, [...(map.get(g) ?? []), p]);
      if (p.favorite) favs.push(p);
    }
    for (const list of [...map.values(), favs]) list.sort((a, b) => a.name.localeCompare(b.name, locale()));
    // Grupsuz profiller en sonda
    const sorted = [...map].sort(([a], [b]) => (a === UNGROUPED ? 1 : b === UNGROUPED ? -1 : a.localeCompare(b, locale())));
    return favs.length && !q ? [[FAVORITES, favs] as [string, Profile[]], ...sorted] : sorted;
  });

  // ---- Seri port ----
  const BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
  let serialOpen = $state(false);
  let serialPorts = $state<string[]>([]);
  let serialPort = $state("");
  let serialBaud = $state(115200);
  let serialLoading = $state(false);

  async function loadSerialPorts(): Promise<void> {
    serialLoading = true;
    try {
      serialPorts = await api.serialPorts();
      if (!serialPorts.includes(serialPort)) serialPort = serialPorts[0] ?? "";
    } catch (e) {
      serialPorts = [];
      toast(errorText(e), "error");
    } finally {
      serialLoading = false;
    }
  }

  function showSerial(): void {
    serialOpen = true;
    void loadSerialPorts();
  }

  function connectSerial(e: SubmitEvent): void {
    e.preventDefault();
    if (!serialPort.trim()) return;
    openSerial(serialPort.trim(), serialBaud);
    serialOpen = false;
  }

  function submitQuick(e: SubmitEvent): void {
    e.preventDefault();
    if (!quick.trim()) return;
    quickError = !quickConnect(quick);
    if (!quickError) quick = "";
  }

  function openMenu(p: Profile, x: number, y: number, trigger: HTMLElement | null = null): void {
    const connectItems: MenuItem[] = isSshProfile(p)
      ? [
          { icon: "terminal", label: t("sidebar.sshTerminal"), run: () => openProfile(p, "ssh") },
          { icon: "folder", label: "SFTP", run: () => openProfile(p, "sftp") },
        ]
      : isFtpProfile(p)
        ? [{ icon: "folder", label: (p.protocol ?? "ftp").toUpperCase(), run: () => openProfile(p, "ssh") }]
        : [{ icon: "terminal", label: "Telnet", run: () => openProfile(p, "ssh") }];
    menu = {
      x,
      y,
      trigger,
      items: [
        ...connectItems,
        { icon: "pencil", label: t("sidebar.edit"), run: () => { app.editor = { profile: p }; } },
        { icon: "copy", label: t("sidebar.duplicate"), run: () => duplicate(p) },
        {
          icon: "star",
          label: t(p.favorite ? "sidebar.unfavorite" : "sidebar.favorite"),
          run: () => void toggleFavorite(p),
        },
        { icon: "trash", label: t("common.delete"), danger: true, sep: true, run: () => (deleting = p) },
      ],
    };
  }

  function closeMenu(): void {
    menu?.trigger?.focus();
    menu = null;
  }

  async function duplicate(p: Profile): Promise<void> {
    try {
      const { hasSecret: _, ...rest } = p;
      await api.profileSave({ ...rest, id: "", name: t("sidebar.copyName", { name: p.name }).slice(0, 100) });
      toast(t("sidebar.duplicated"), "success");
      await loadProfiles();
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function remove(): Promise<void> {
    if (!deleting) return;
    const p = deleting;
    deleting = null;
    try {
      if (p.hasSecret) await api.secretClear(p.id);
      await api.profileDelete(p.id);
      forgetRecent(p.id);
      toast(t("sidebar.deleted", { name: p.name }), "success");
      await loadProfiles();
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

</script>

<aside
  class="relative flex shrink-0 flex-col border-e border-line bg-surface"
  style="width: {width}px"
  aria-label={t("sidebar.sessions")}
>
  <div class="flex h-10 shrink-0 items-center gap-0.5 border-b border-line pe-1.5 ps-3">
    <h2 class="eyebrow flex-1">{t("sidebar.sessions")}</h2>
    <button
      type="button"
      class="btn-icon"
      aria-label={t("sidebar.importSshConfig")}
      title={t("sidebar.importSshConfig")}
      onclick={() => (importOpen = true)}
    >
      <Icon name="import" />
    </button>
    <button
      type="button"
      class="btn-icon"
      aria-label={t("sidebar.newSession")}
      title={t("sidebar.newSession")}
      onclick={() => (app.editor = { profile: null })}
    >
      <Icon name="plus" />
    </button>
  </div>

  <div class="space-y-2 border-b border-line p-2">
    <div class="relative">
      <Icon name="search" size={14} class="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
      <input class="field ps-8" type="search" placeholder={t("sidebar.search")} aria-label={t("sidebar.searchSessions")} bind:value={search} />
    </div>
    <form onsubmit={submitQuick}>
      <div class="relative">
        <Icon name="zap" size={14} class="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
        <input
          class="field ps-8 font-mono text-xs"
          dir="ltr"
          placeholder={t("sidebar.quickPlaceholder")}
          aria-label={t("sidebar.quickLabel")}
          aria-invalid={quickError}
          aria-describedby={quickError ? "quick-error" : undefined}
          title={t("sidebar.quickHelp")}
          spellcheck="false"
          autocomplete="off"
          bind:value={quick}
          oninput={() => (quickError = false)}
        />
      </div>
      {#if quickError}
        <p id="quick-error" class="field-error">{t("sidebar.quickFormat")}</p>
      {/if}
    </form>
  </div>

  <nav class="min-h-0 flex-1 overflow-y-auto p-1.5 text-sm" aria-label={t("sidebar.sessionList")}>
    {#each groups as [group, list] (group)}
      {@const showHeader = groups.length > 1 || group !== UNGROUPED}
      {@const isExpanded = searching || !collapsed[group]}
      {#if showHeader}
        <button
          type="button"
          class="flex h-7 w-full items-center gap-1 rounded-md px-1.5 text-xs font-medium text-subtle hover:bg-wash hover:text-fg focus-visible:-outline-offset-2"
          aria-expanded={isExpanded}
          onclick={() => toggleGroup(group)}
        >
          <Icon name={isExpanded ? "chevron-down" : "chevron-right"} size={14} class="text-muted rtl:-scale-x-100" />
          {#if group === FAVORITES}<Icon name="star" size={12} class="text-warning" />{/if}
          <span class="truncate">{group === FAVORITES ? t("sidebar.favorites") : group || t("sidebar.ungrouped")}</span>
          <span class="ms-auto tabular-nums text-muted">{list.length}</span>
        </button>
      {/if}
      {#if isExpanded || !showHeader}
        <ul class="mb-1">
          {#each list as p (p.id)}
            {@const status = profileStatus(p.id)}
            {@const selected = selectedId === p.id}
            {@const isSsh = isSshProfile(p)}
            {@const isFtp = isFtpProfile(p)}
            <li
              class="group relative flex items-center rounded-md {selected ? 'bg-accent-soft' : 'hover:bg-wash'}"
              data-selected={selected || undefined}
              data-color={p.color || undefined}
              oncontextmenu={(e) => {
                e.preventDefault();
                selectedId = p.id;
                openMenu(p, e.clientX, e.clientY);
              }}
            >
              <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 pe-2 focus-visible:-outline-offset-2 {showHeader ? 'ps-6' : 'ps-2'}"
                title={t("sidebar.rowHelp", { name: p.name })}
                data-row
                onclick={() => (selectedId = p.id)}
                ondblclick={() => openProfile(p, "ssh")}
                onkeydown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    openProfile(p, "ssh");
                  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    // Satırlar arasında ok tuşlarıyla gezinme (her satırın düğmeleri Tab ile kalır)
                    e.preventDefault();
                    const rows = [...(e.currentTarget.closest("nav")?.querySelectorAll<HTMLButtonElement>("[data-row]") ?? [])];
                    rows[rows.indexOf(e.currentTarget) + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
                  } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                    e.preventDefault();
                    const r = e.currentTarget.getBoundingClientRect();
                    openMenu(p, isRtl() ? r.right - 24 : r.left + 24, r.bottom, e.currentTarget);
                  }
                }}
              >
                {#if p.color}
                  <span class="absolute inset-y-1.5 start-1 w-1 rounded-full {COLOR_CLASS[p.color]}" aria-hidden="true"></span>
                  <span class="sr-only">{t(`profile.color_${p.color}`)}</span>
                {/if}
                <span class="relative shrink-0">
                  <Icon name="server" size={14} class="text-muted" />
                  {#if status}
                    <span
                      class="absolute -end-0.5 -bottom-0.5 size-2 rounded-full ring-1 ring-surface {status === 'connected'
                        ? 'bg-success'
                        : 'bg-warning animate-pulse'}"
                      data-status={status}
                      title={status === "connected"
                        ? (has("sidebar.statusConnected") ? t("sidebar.statusConnected") : "Connected")
                        : (has("sidebar.statusConnecting") ? t("sidebar.statusConnecting") : "Connecting")}
                    ></span>
                  {/if}
                </span>
                <span class="min-w-0 flex-1 text-start">
                  <span class="flex items-center gap-1.5">
                    <span class="block truncate leading-5 text-fg">{p.name}</span>
                    {#if p.protocol && p.protocol !== "ssh"}
                      <span
                        class="inline-flex shrink-0 items-center rounded bg-wash px-1 text-[10px] leading-4 font-medium uppercase text-muted"
                      >
                        {p.protocol}
                      </span>
                    {/if}
                    {#if p.jumpProfileId}
                      <span
                        class="inline-flex shrink-0 items-center rounded bg-wash px-1 text-[10px] leading-4 font-medium text-muted"
                        title={jumpTitle(p.jumpProfileId)}
                      >
                        {has("sidebar.jumpBadge") ? t("sidebar.jumpBadge") : "Jump"}
                      </span>
                    {/if}
                  </span>
                  <span class="block truncate font-mono text-[11px] leading-4 text-muted" dir="ltr">{profileSubtitle(p)}</span>
                </span>
              </button>
              <!-- Arka plan satırın rengiyle aynı (yüzey + seçim/üzerine gelme tonu); sol kenar maskeyle solar -->
              <div
                class="pointer-events-none absolute inset-y-0 inset-e-1 flex items-center ps-6 opacity-0 transition-opacity [mask-image:linear-gradient(to_left,#000_calc(100%-1.5rem),transparent)] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 rtl:[mask-image:linear-gradient(to_right,#000_calc(100%-1.5rem),transparent)] {selected
                  ? 'bg-[linear-gradient(var(--accent-soft),var(--accent-soft)),linear-gradient(var(--surface),var(--surface))]'
                  : 'bg-[linear-gradient(var(--wash),var(--wash)),linear-gradient(var(--surface),var(--surface))]'}"
              >
                <button
                  type="button"
                  class="btn-icon size-6"
                  aria-label={isFtp ? `${(p.protocol ?? "ftp").toUpperCase()}: ${p.name}` : isSsh ? t("sidebar.sshTerminalFor", { name: p.name }) : `Telnet: ${p.name}`}
                  title={isFtp ? (p.protocol ?? "ftp").toUpperCase() : isSsh ? t("sidebar.sshTerminal") : "Telnet"}
                  onclick={() => openProfile(p, "ssh")}
                >
                  <Icon name={isFtp ? "folder" : "terminal"} size={14} />
                </button>
                {#if isSsh}
                  <button type="button" class="btn-icon size-6" aria-label="SFTP: {p.name}" title="SFTP" onclick={() => openProfile(p, "sftp")}>
                    <Icon name="folder" size={14} />
                  </button>
                {/if}
                <button
                  type="button"
                  class="btn-icon size-6"
                  aria-label={t("sidebar.moreFor", { name: p.name })}
                  aria-haspopup="menu"
                  title={t("sidebar.more")}
                  onclick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    openMenu(p, isRtl() ? r.right : r.left, r.bottom + 4, e.currentTarget);
                  }}
                >
                  <Icon name="more" size={14} />
                </button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    {:else}
      <p class="empty">
        {t(search ? "sidebar.noMatch" : "sidebar.empty")}
      </p>
    {/each}
  </nav>

  <div class="border-t border-line p-1.5 text-sm">
    <button
      type="button"
      class="flex h-7 w-full items-center gap-1 rounded-md px-1.5 hover:bg-wash focus-visible:-outline-offset-2"
      aria-expanded={snippetsOpen}
      onclick={toggleSnippets}
    >
      <Icon name={snippetsOpen ? "chevron-down" : "chevron-right"} size={14} class="text-muted rtl:-scale-x-100" />
      <span class="eyebrow">{t("sidebar.snippets")}</span>
    </button>
    {#if snippetsOpen}
      <div class="max-h-64 overflow-y-auto">
        <SnippetsPanel onRun={runSnippet} />
      </div>
    {/if}
  </div>

  <div class="border-t border-line p-1.5 text-sm">
    <div class="flex items-center">
      <button
        type="button"
        class="flex h-7 flex-1 items-center gap-1 rounded-md px-1.5 hover:bg-wash focus-visible:-outline-offset-2"
        aria-expanded={shellsOpen}
        onclick={toggleShells}
      >
        <Icon name={shellsOpen ? "chevron-down" : "chevron-right"} size={14} class="text-muted rtl:-scale-x-100" />
        <span class="eyebrow">{t("sidebar.localTerminal")}</span>
      </button>
      <button
        type="button"
        class="btn-icon size-6"
        aria-label={t("sidebar.serialPort")}
        title={t("sidebar.serialPort")}
        onclick={showSerial}
      >
        <Icon name="usb" size={14} />
      </button>
      <button
        type="button"
        class="btn-icon size-6"
        aria-label={t("sidebar.openDefaultShell")}
        title={t("sidebar.localTerminalShortcut", { keys: "Ctrl+Shift+T" })}
        onclick={() => openLocal(null)}
      >
        <Icon name="plus" size={14} />
      </button>
    </div>
    {#if shellsOpen}
      <ul class="max-h-40 overflow-y-auto">
        {#each app.shells as s (s.id)}
          <li>
            <button
              type="button"
              class="flex h-7 w-full items-center gap-2 rounded-md pe-2 ps-6 text-fg-2 hover:bg-wash focus-visible:-outline-offset-2"
              title={[s.path, ...s.args].join(" ")}
              onclick={() => openLocal(s)}
            >
              <Icon name="terminal" size={14} class="text-muted" />
              <span class="truncate">{s.name}</span>
            </button>
          </li>
        {:else}
          <li class="py-1 ps-6 text-xs text-muted">{t("sidebar.noShells")}</li>
        {/each}
      </ul>
    {/if}
  </div>

  <!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_no_noninteractive_tabindex -->
  <div
    role="separator"
    aria-orientation="vertical"
    aria-label={has("sidebar.resize") ? t("sidebar.resize") : "Resize sidebar"}
    aria-valuenow={width}
    aria-valuemin={MIN_WIDTH}
    aria-valuemax={MAX_WIDTH}
    tabindex="0"
    class="absolute inset-y-0 -end-1 z-10 w-2 cursor-col-resize transition-colors hover:bg-primary-500/30 focus-visible:bg-primary-500/40 {resizing ? 'bg-primary-500/40' : ''}"
    onpointerdown={startResize}
    ondblclick={() => {
      width = DEFAULT_WIDTH;
      localStorage.setItem(WIDTH_KEY, String(width));
    }}
    onkeydown={resizeKey}
  ></div>
</aside>

{#if menu}
  <ContextMenu x={menu.x} y={menu.y} items={menu.items} onclose={closeMenu} />
{/if}

<SshConfigImport bind:open={importOpen} onImported={loadProfiles} />

<Modal bind:open={serialOpen} title={t("sidebar.serialTitle")}>
  <form id="serial-form" class="space-y-3" onsubmit={connectSerial}>
    <div>
      <label class="label" for="serial-port">{t("sidebar.serialDevice")}</label>
      <div class="flex gap-2">
        <input
          id="serial-port"
          class="field font-mono text-xs"
          dir="ltr"
          list="serial-ports"
          bind:value={serialPort}
          placeholder="/dev/ttyUSB0 · COM3"
          spellcheck="false"
          autocomplete="off"
        />
        <datalist id="serial-ports">
          {#each serialPorts as sp (sp)}<option value={sp}></option>{/each}
        </datalist>
        <button
          type="button"
          class="btn-icon shrink-0"
          aria-label={t("sidebar.serialRefresh")}
          title={t("sidebar.serialRefresh")}
          disabled={serialLoading}
          onclick={loadSerialPorts}
        >
          <Icon name="refresh" size={14} class={serialLoading ? "animate-spin" : ""} />
        </button>
      </div>
      <p class="help">{serialPorts.length ? t("sidebar.serialFound", { count: serialPorts.length }) : t("sidebar.serialNone")}</p>
    </div>
    <div>
      <label class="label" for="serial-baud">{t("sidebar.serialBaud")}</label>
      <select id="serial-baud" class="field" bind:value={serialBaud}>
        {#each BAUDS as b (b)}<option value={b}>{b}</option>{/each}
      </select>
    </div>
  </form>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (serialOpen = false)}>{t("common.cancel")}</button>
    <button type="submit" form="serial-form" class="btn btn-primary" disabled={!serialPort.trim()}>
      <Icon name="plug" size={14} />{t("sidebar.serialConnect")}
    </button>
  {/snippet}
</Modal>

<Modal open={!!deleting} title={t("sidebar.deleteTitle")} onclose={() => (deleting = null)}>
  <p class="text-fg-2">
    {#each rich("sidebar.deleteConfirm", { name: deleting?.name ?? "" }) as s, i (i)}{#if s.tag}<strong class="text-fg-strong">{s.text}</strong>{:else}{s.text}{/if}{/each}
  </p>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (deleting = null)}>{t("common.dismiss")}</button>
    <button type="button" class="btn btn-danger" onclick={remove}>
      <Icon name="trash" size={14} />
      {t("common.delete")}
    </button>
  {/snippet}
</Modal>
