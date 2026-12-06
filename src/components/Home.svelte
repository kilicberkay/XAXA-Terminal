<script lang="ts">
  import { app, loadProfiles, openForwards, openLocal, openProfile } from "../lib/app.svelte";
  import { t } from "../lib/i18n.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import SshConfigImport from "./SshConfigImport.svelte";

  let importOpen = $state(false);

  const recent = $derived(
    app.recent.map((id) => app.profiles.find((p) => p.id === id)).filter((p) => p !== undefined),
  );

  const DEFAULT_PORT: Record<string, number> = { ssh: 22, ftp: 21, ftpes: 21, ftps: 990, telnet: 23 };

  function profileIcon(protocol?: string): IconName {
    if (protocol === "ftp" || protocol === "ftps" || protocol === "ftpes") return "folder";
    if (protocol === "telnet") return "terminal";
    return "server";
  }

  function profileTarget(p: { protocol?: string; username: string; host: string; port: number }): string {
    const defPort = DEFAULT_PORT[p.protocol ?? "ssh"] ?? 22;
    const hostPort = p.port !== defPort ? `${p.host}:${p.port}` : p.host;
    return p.username ? `${p.username}@${hostPort}` : hostPort;
  }

  const ACTIONS: { icon: IconName; key: string; run: () => void }[] = [
    { icon: "terminal", key: "home.local", run: () => openLocal(null) },
    { icon: "server", key: "home.newSsh", run: () => { app.editor = { profile: null }; } },
    { icon: "network", key: "home.forwards", run: openForwards },
  ];
  const KEYS: [string, string][] = [
    ["Ctrl+K / Ctrl+Shift+P", "home.keyCommandPalette"],
    ["Ctrl+Shift+T", "home.keyNewLocal"],
    ["Ctrl+Shift+W", "home.keyCloseTab"],
    ["Ctrl+Tab", "home.keyNextTab"],
    ["Ctrl+Shift+Tab", "home.keyPrevTab"],
    ["Ctrl+Shift+D", "home.keySplit"],
    ["Ctrl+Shift+B", "home.keySidebar"],
    ["Ctrl+Shift+L", "home.keyLockVault"],
  ];
</script>

<div class="@container h-full overflow-y-auto bg-page">
  <div class="mx-auto max-w-3xl px-6 py-10 @md:px-8 @md:py-12">
    <h1 class="text-xl font-semibold tracking-tight text-fg-strong">
      XAXA <span class="text-primary-700 dark:text-primary-400">Terminal</span>
    </h1>
    <p class="mt-1 text-sm text-subtle">{t("home.tagline")}</p>

    <div class="mt-8 grid gap-3 @md:grid-cols-3">
      {#each ACTIONS as a (a.key)}
        <button
          type="button"
          class="card group min-w-0 p-4 text-start transition-colors hover:border-primary-500/40 hover:bg-raised"
          onclick={a.run}
        >
          <span class="grid size-8 place-items-center rounded-lg bg-accent-soft text-link">
            <Icon name={a.icon} />
          </span>
          <span class="mt-3 block text-sm font-medium break-words text-fg-strong">{t(a.key)}</span>
          <span class="mt-0.5 block text-xs leading-4 break-words text-muted">{t(`${a.key}Desc`)}</span>
        </button>
      {/each}
    </div>

    <div class="mt-10 grid gap-8 @lg:grid-cols-[minmax(0,1fr)_auto]">
      <section class="min-w-0" aria-labelledby="home-recent">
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
                  <Icon name={profileIcon(p.protocol)} size={14} class="shrink-0 text-muted" />
                  <span class="min-w-0 flex-1 truncate text-fg">{p.name}</span>
                  <span class="max-w-[50%] shrink-[2] truncate font-mono text-xs text-muted" dir="ltr">{profileTarget(p)}</span>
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
          {#each KEYS as [k, d] (k)}
            <div class="flex items-center justify-between gap-6">
              <dt class="text-subtle">{t(d)}</dt>
              <dd class="shrink-0"><kbd class="kbd whitespace-nowrap" dir="ltr">{k}</kbd></dd>
            </div>
          {/each}
        </dl>
      </section>
    </div>
  </div>
</div>

<SshConfigImport bind:open={importOpen} onImported={loadProfiles} />
