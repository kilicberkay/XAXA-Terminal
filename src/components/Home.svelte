<script lang="ts">
  import { app, openForwards, openLocal, openProfile } from "../lib/app.svelte";
  import Icon, { type IconName } from "./Icon.svelte";

  const recent = $derived(
    app.recent.map((id) => app.profiles.find((p) => p.id === id)).filter((p) => p !== undefined),
  );

  const ACTIONS: { icon: IconName; title: string; desc: string; run: () => void }[] = [
    { icon: "terminal", title: "Yerel terminal", desc: "Varsayılan kabukla yeni terminal", run: () => openLocal(null) },
    { icon: "server", title: "Yeni SSH oturumu", desc: "Sunucu profili oluştur ve kaydet", run: () => (app.editor = { profile: null }) },
    { icon: "network", title: "Port yönlendirme", desc: "Yerel ve dinamik (SOCKS) tüneller", run: openForwards },
  ];
  const KEYS: [string, string][] = [
    ["Ctrl+Shift+T", "Yeni yerel terminal"],
    ["Ctrl+Shift+W", "Sekmeyi kapat"],
    ["Ctrl+Tab", "Sonraki sekme"],
    ["Ctrl+Shift+D", "Terminali böl"],
    ["Ctrl+B", "Kenar çubuğu"],
  ];
</script>

<div class="h-full overflow-y-auto bg-page">
  <div class="mx-auto max-w-3xl px-8 py-12">
    <h1 class="text-xl font-semibold tracking-tight text-fg-strong">
      XAXA <span class="text-primary-700 dark:text-primary-400">Terminal</span>
    </h1>
    <p class="mt-1 text-sm text-subtle">SSH, SFTP ve yerel terminal — tek pencerede.</p>

    <div class="mt-8 grid gap-3 sm:grid-cols-3">
      {#each ACTIONS as a (a.title)}
        <button
          type="button"
          class="card group p-4 text-left transition-colors hover:border-primary-500/40 hover:bg-raised"
          onclick={a.run}
        >
          <span class="grid size-8 place-items-center rounded-lg bg-accent-soft text-link">
            <Icon name={a.icon} />
          </span>
          <span class="mt-3 block text-sm font-medium text-fg-strong">{a.title}</span>
          <span class="mt-0.5 block text-xs leading-4 text-muted">{a.desc}</span>
        </button>
      {/each}
    </div>

    <div class="mt-10 grid gap-8 sm:grid-cols-[1fr_auto]">
      <section aria-labelledby="home-recent">
        <h2 id="home-recent" class="eyebrow">Son kullanılanlar</h2>
        {#if recent.length}
          <ul class="card mt-2 divide-y divide-hairline overflow-hidden">
            {#each recent as p (p.id)}
              <li>
                <button
                  type="button"
                  class="flex h-10 w-full items-center gap-3 px-3 text-left text-sm hover:bg-wash focus-visible:-outline-offset-2"
                  onclick={() => openProfile(p, "ssh")}
                >
                  <Icon name="server" size={14} class="text-muted" />
                  <span class="min-w-0 flex-1 truncate text-fg">{p.name}</span>
                  <span class="truncate font-mono text-xs text-muted">{p.username}@{p.host}</span>
                </button>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="card empty mt-2">Henüz bağlanılan oturum yok.</p>
        {/if}
      </section>

      <section aria-labelledby="home-keys">
        <h2 id="home-keys" class="eyebrow">Kısayollar</h2>
        <dl class="mt-2 space-y-2 text-sm">
          {#each KEYS as [k, d] (k)}
            <div class="flex items-center justify-between gap-6">
              <dt class="text-subtle">{d}</dt>
              <dd><kbd class="kbd">{k}</kbd></dd>
            </div>
          {/each}
        </dl>
      </section>
    </div>
  </div>
</div>
