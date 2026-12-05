<script lang="ts">
  import { app, loadProfiles, openForwards, openLocal, openProfile } from "../lib/app.svelte";
  import { has, t } from "../lib/i18n.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import SshConfigImport from "./SshConfigImport.svelte";

  let importOpen = $state(false);

  const recent = $derived(
    app.recent.map((id) => app.profiles.find((p) => p.id === id)).filter((p) => p !== undefined),
  );

  const ACTIONS: { icon: IconName; key: string; run: () => void }[] = [
    { icon: "terminal", key: "home.local", run: () => openLocal(null) },
    { icon: "server", key: "home.newSsh", run: () => { app.editor = { profile: null }; } },
    { icon: "network", key: "home.forwards", run: openForwards },
  ];
  const KEYS: [string, string, string?][] = [
    ["Ctrl+K", "home.keyCommandPalette", "Command palette"],
    ["Ctrl+Shift+T", "home.keyNewLocal"],
    ["Ctrl+Shift+W", "home.keyCloseTab"],
    ["Ctrl+Tab", "home.keyNextTab"],
    ["Ctrl+Shift+Tab", "home.keyPrevTab", "Previous tab"],
    ["Ctrl+Shift+D", "home.keySplit"],
    ["Ctrl+Shift+B", "home.keySidebar"],
    ["Ctrl+Shift+L", "home.keyLockVault", "Lock vault"],
  ];
</script>

<div class="h-full overflow-y-auto bg-page">
  <div class="mx-auto max-w-3xl px-8 py-12">
    <h1 class="text-xl font-semibold tracking-tight text-fg-strong">
      XAXA <span class="text-primary-700 dark:text-primary-400">Terminal</span>
    </h1>
    <p class="mt-1 text-sm text-subtle">{t("home.tagline")}</p>

    <div class="mt-8 grid gap-3 sm:grid-cols-3">
      {#each ACTIONS as a (a.key)}
        <button
          type="button"
          class="card group p-4 text-start transition-colors hover:border-primary-500/40 hover:bg-raised"
          onclick={a.run}
        >
          <span class="grid size-8 place-items-center rounded-lg bg-accent-soft text-link">
            <Icon name={a.icon} />
          </span>
          <span class="mt-3 block text-sm font-medium text-fg-strong">{t(a.key)}</span>
          <span class="mt-0.5 block text-xs leading-4 text-muted">{t(`${a.key}Desc`)}</span>
        </button>
      {/each}
    </div>

    <div class="mt-10 grid gap-8 sm:grid-cols-[1fr_auto]">
      <section aria-labelledby="home-recent">
        <h2 id="home-recent" class="eyebrow">{t("home.recent")}</h2>
        {#if recent.length}
          <ul class="card mt-2 divide-y divide-hairline overflow-hidden">
            {#each recent as p (p.id)}
              <li>
                <button
                  type="button"
                  class="flex h-10 w-full items-center gap-3 px-3 text-start text-sm hover:bg-wash focus-visible:-outline-offset-2"
                  onclick={() => openProfile(p, "ssh")}
                >
                  <Icon name="server" size={14} class="text-muted" />
                  <span class="min-w-0 flex-1 truncate text-fg">{p.name}</span>
                  <span class="truncate font-mono text-xs text-muted" dir="ltr">{p.username}@{p.host}{p.port !== 22 ? `:${p.port}` : ""}</span>
                </button>
              </li>
            {/each}
          </ul>
        {:else if app.profiles.length === 0}
          <div class="card empty mt-2">
            <p>{t("home.noRecent")}</p>
            <div class="mt-1 flex flex-wrap items-center justify-center gap-2">
              <button type="button" class="btn btn-sm btn-primary" onclick={() => { app.editor = { profile: null }; }}>
                <Icon name="plus" size={14} /> {t("home.newSsh")}
              </button>
              <button type="button" class="btn btn-sm" onclick={() => (importOpen = true)}>
                <Icon name="import" size={14} /> {t("sidebar.importSshConfig")}
              </button>
            </div>
          </div>
        {:else}
          <p class="card empty mt-2">{t("home.noRecent")}</p>
        {/if}
      </section>

      <section aria-labelledby="home-keys">
        <h2 id="home-keys" class="eyebrow">{t("home.shortcuts")}</h2>
        <dl class="mt-2 space-y-2 text-sm">
          {#each KEYS as [k, d, fallback] (k)}
            <div class="flex items-center justify-between gap-6">
              <dt class="text-subtle">{has(d) ? t(d) : (fallback ?? d)}</dt>
              <dd><kbd class="kbd" dir="ltr">{k}</kbd></dd>
            </div>
          {/each}
        </dl>
      </section>
    </div>
  </div>
</div>

<SshConfigImport bind:open={importOpen} onImported={loadProfiles} />
