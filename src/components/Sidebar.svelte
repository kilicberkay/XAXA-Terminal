<script lang="ts">
  import { api, type Profile } from "../lib/api";
  import { app, forgetRecent, loadProfiles, openLocal, openProfile, quickConnect, runSnippet } from "../lib/app.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import ContextMenu, { type MenuItem } from "./fm/ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import SnippetsPanel from "./SnippetsPanel.svelte";
  import SshConfigImport from "./SshConfigImport.svelte";

  let search = $state("");
  let quick = $state("");
  let quickError = $state(false);
  let collapsed = $state<Record<string, boolean>>({});
  let shellsOpen = $state(true);
  const SNIPPETS_KEY = "xaxa.snippetsOpen";
  let snippetsOpen = $state(localStorage.getItem(SNIPPETS_KEY) !== "0");
  let importOpen = $state(false);

  function toggleSnippets(): void {
    snippetsOpen = !snippetsOpen;
    localStorage.setItem(SNIPPETS_KEY, snippetsOpen ? "1" : "0");
  }
  let menu = $state<{ x: number; y: number; items: MenuItem[]; trigger: HTMLElement | null } | null>(null);
  let deleting = $state<Profile | null>(null);

  const UNGROUPED = "";
  const lower = (s: string) => s.toLocaleLowerCase("tr");

  const groups = $derived.by(() => {
    const q = lower(search.trim());
    const map = new Map<string, Profile[]>();
    for (const p of app.profiles) {
      const hay = lower(`${p.name} ${p.username}@${p.host} ${p.group ?? ""}`);
      if (q && !hay.includes(q)) continue;
      const g = p.group?.trim() || UNGROUPED;
      map.set(g, [...(map.get(g) ?? []), p]);
    }
    for (const list of map.values()) list.sort((a, b) => a.name.localeCompare(b.name, "tr"));
    // Grupsuz profiller en sonda
    return [...map].sort(([a], [b]) => (a === UNGROUPED ? 1 : b === UNGROUPED ? -1 : a.localeCompare(b, "tr")));
  });

  function submitQuick(e: SubmitEvent): void {
    e.preventDefault();
    if (!quick.trim()) return;
    quickError = !quickConnect(quick);
    if (!quickError) quick = "";
  }

  function openMenu(p: Profile, x: number, y: number, trigger: HTMLElement | null = null): void {
    menu = {
      x,
      y,
      trigger,
      items: [
        { icon: "terminal", label: "SSH terminali", run: () => openProfile(p, "ssh") },
        { icon: "folder", label: "SFTP", run: () => openProfile(p, "sftp") },
        { icon: "pencil", label: "Düzenle", run: () => (app.editor = { profile: p }) },
        { icon: "copy", label: "Kopyala", run: () => duplicate(p) },
        { icon: "trash", label: "Sil", danger: true, sep: true, run: () => (deleting = p) },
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
      await api.profileSave({ ...rest, id: "", name: `${p.name} (kopya)`.slice(0, 100) });
      toast("Oturum kopyalandı", "success");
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
      toast(`"${p.name}" silindi`, "success");
      await loadProfiles();
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

</script>

<aside class="flex w-64 shrink-0 flex-col border-r border-line bg-surface" aria-label="Oturumlar">
  <div class="flex h-10 shrink-0 items-center gap-0.5 border-b border-line pr-1.5 pl-3">
    <h2 class="eyebrow flex-1">Oturumlar</h2>
    <button
      type="button"
      class="btn-icon"
      aria-label="~/.ssh/config'den içe aktar"
      title="~/.ssh/config'den içe aktar"
      onclick={() => (importOpen = true)}
    >
      <Icon name="import" />
    </button>
    <button
      type="button"
      class="btn-icon"
      aria-label="Yeni oturum"
      title="Yeni oturum"
      onclick={() => (app.editor = { profile: null })}
    >
      <Icon name="plus" />
    </button>
  </div>

  <div class="space-y-2 border-b border-line p-2">
    <div class="relative">
      <Icon name="search" size={14} class="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
      <input class="field pl-8" type="search" placeholder="Ara" aria-label="Oturumlarda ara" bind:value={search} />
    </div>
    <form onsubmit={submitQuick}>
      <div class="relative">
        <Icon name="zap" size={14} class="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
        <input
          class="field pl-8 font-mono text-xs"
          placeholder="kullanici@sunucu:22"
          aria-label="Hızlı bağlan (kullanici@sunucu[:port])"
          aria-invalid={quickError}
          aria-describedby={quickError ? "quick-error" : undefined}
          title="Hızlı bağlan: Enter ile parola kullanarak bağlanır"
          spellcheck="false"
          autocomplete="off"
          bind:value={quick}
          oninput={() => (quickError = false)}
        />
      </div>
      {#if quickError}
        <p id="quick-error" class="field-error">Biçim: kullanici@sunucu[:port]</p>
      {/if}
    </form>
  </div>

  <nav class="min-h-0 flex-1 overflow-y-auto p-1.5 text-sm" aria-label="Oturum listesi">
    {#each groups as [group, list] (group)}
      {@const showHeader = groups.length > 1 || group !== UNGROUPED}
      {#if showHeader}
        <button
          type="button"
          class="flex h-7 w-full items-center gap-1 rounded-md px-1.5 text-xs font-medium text-subtle hover:bg-wash hover:text-fg focus-visible:-outline-offset-2"
          aria-expanded={!collapsed[group]}
          onclick={() => (collapsed[group] = !collapsed[group])}
        >
          <Icon name={collapsed[group] ? "chevron-right" : "chevron-down"} size={14} class="text-muted" />
          <span class="truncate">{group || "Grupsuz"}</span>
          <span class="ml-auto tabular-nums text-muted">{list.length}</span>
        </button>
      {/if}
      {#if !collapsed[group] || !showHeader}
        <ul class="mb-1">
          {#each list as p (p.id)}
            <li
              class="group relative flex items-center rounded-md hover:bg-wash"
              oncontextmenu={(e) => {
                e.preventDefault();
                openMenu(p, e.clientX, e.clientY);
              }}
            >
              <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 pr-1 focus-visible:-outline-offset-2 {showHeader ? 'pl-6' : 'pl-2'}"
                title="{p.name} — çift tıkla veya Enter: SSH terminali"
                ondblclick={() => openProfile(p, "ssh")}
                onkeydown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    openProfile(p, "ssh");
                  } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                    e.preventDefault();
                    const r = e.currentTarget.getBoundingClientRect();
                    openMenu(p, r.left + 24, r.bottom, e.currentTarget);
                  }
                }}
              >
                <Icon name="server" size={14} class="text-muted" />
                <span class="min-w-0 flex-1 text-left">
                  <span class="block truncate leading-5 text-fg">{p.name}</span>
                  <span class="block truncate font-mono text-[11px] leading-4 text-muted">{p.username}@{p.host}{p.port !== 22 ? `:${p.port}` : ""}</span>
                </span>
              </button>
              <div class="hidden shrink-0 items-center pr-1 group-focus-within:flex group-hover:flex">
                <button type="button" class="btn-icon size-6" aria-label="SSH terminali: {p.name}" title="SSH terminali" onclick={() => openProfile(p, "ssh")}>
                  <Icon name="terminal" size={14} />
                </button>
                <button type="button" class="btn-icon size-6" aria-label="SFTP: {p.name}" title="SFTP" onclick={() => openProfile(p, "sftp")}>
                  <Icon name="folder" size={14} />
                </button>
                <button
                  type="button"
                  class="btn-icon size-6"
                  aria-label="Diğer işlemler: {p.name}"
                  aria-haspopup="menu"
                  title="Diğer işlemler"
                  onclick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    openMenu(p, r.left, r.bottom + 4, e.currentTarget);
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
        {search ? "Eşleşen oturum yok." : "Henüz kayıtlı oturum yok. + ile yeni oturum ekleyin."}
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
      <Icon name={snippetsOpen ? "chevron-down" : "chevron-right"} size={14} class="text-muted" />
      <span class="eyebrow">Komutlar</span>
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
        onclick={() => (shellsOpen = !shellsOpen)}
      >
        <Icon name={shellsOpen ? "chevron-down" : "chevron-right"} size={14} class="text-muted" />
        <span class="eyebrow">Yerel terminal</span>
      </button>
      <button
        type="button"
        class="btn-icon size-6"
        aria-label="Varsayılan kabukla yerel terminal aç"
        title="Yerel terminal (Ctrl+Shift+T)"
        onclick={() => openLocal(null)}
      >
        <Icon name="plus" size={14} />
      </button>
    </div>
    {#if shellsOpen}
      <ul class="max-h-40 overflow-y-auto">
        {#each app.shells as s (s.path)}
          <li>
            <button
              type="button"
              class="flex h-7 w-full items-center gap-2 rounded-md pr-2 pl-6 text-fg-2 hover:bg-wash focus-visible:-outline-offset-2"
              title={s.path}
              onclick={() => openLocal(s)}
            >
              <Icon name="terminal" size={14} class="text-muted" />
              <span class="truncate">{s.name}</span>
            </button>
          </li>
        {:else}
          <li class="py-1 pl-6 text-xs text-muted">Kabuk bulunamadı</li>
        {/each}
      </ul>
    {/if}
  </div>
</aside>

{#if menu}
  <ContextMenu x={menu.x} y={menu.y} items={menu.items} onclose={closeMenu} />
{/if}

<SshConfigImport bind:open={importOpen} onImported={loadProfiles} />

<Modal open={!!deleting} title="Oturumu sil" onclose={() => (deleting = null)}>
  <p class="text-fg-2">
    <strong class="text-fg-strong">{deleting?.name}</strong> oturumu ve kasadaki kayıtlı parolası silinecek. Bu
    işlem geri alınamaz.
  </p>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (deleting = null)}>Vazgeç</button>
    <button type="button" class="btn btn-danger" onclick={remove}>
      <Icon name="trash" size={14} />
      Sil
    </button>
  {/snippet}
</Modal>
