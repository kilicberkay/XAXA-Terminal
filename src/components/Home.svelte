<script lang="ts">
  import { app, clearRecent, loadProfiles, openForwards, openLocal, openProfile, profileTarget } from "../lib/app.svelte";
  import { t } from "../lib/i18n.svelte";
  import { toast, UNDO_MS } from "../lib/toast.svelte";
  import { keyLabel, settings, shortcut } from "../lib/settings.svelte";
  import BrandLockup from "./BrandLockup.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import SshConfigImport from "./SshConfigImport.svelte";

  let importOpen = $state(false);

  const recent = $derived(
    app.recent.map((id) => app.profiles.find((p) => p.id === id)).filter((p) => p !== undefined),
  );

  const steps = $derived([
    { key: "home.checklistHost", done: app.profiles.length > 0 },
    { key: "home.checklistPalette", done: settings.checklist.palette },
    { key: "home.checklistTheme", done: settings.checklist.theme },
  ]);
  const showChecklist = $derived(!settings.checklist.hidden && steps.some((s) => !s.done));

  function tryPalette(): void {
    settings.checklist.palette = true;
    // The palette's open state lives in App.svelte: the fixed Ctrl+K shortcut toggles it from anywhere outside the terminal
    dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, bubbles: true }));
  }

  function pickTheme(): void {
    settings.checklist.theme = true;
    app.settingsOpen = true;
  }

  function onClearRecent(): void {
    toast(t("home.recentCleared"), "info", UNDO_MS, { label: t("common.undo"), run: clearRecent() });
  }

  function profileIcon(protocol?: string): IconName {
    if (protocol === "ftp" || protocol === "ftps" || protocol === "ftpes") return "sftp";
    if (protocol === "telnet") return "terminal";
    return "server";
  }

  const ACTIONS: { icon: IconName; key: string; run: () => void }[] = [
    { icon: "terminal", key: "home.local", run: () => openLocal(null) },
    { icon: "server", key: "home.newSsh", run: () => { app.editor = { profile: null }; } },
    { icon: "network", key: "home.forwards", run: openForwards },
  ];
  // The user's own assignments (Settings > Shortcuts); Ctrl+K is fixed
  const KEYS: [string, string][] = $derived([
    [[keyLabel("Ctrl+K"), keyLabel(shortcut("palette"))].filter(Boolean).join(" / "), "home.keyCommandPalette"],
    [keyLabel(shortcut("newTab")), "home.keyNewLocal"],
    [keyLabel(shortcut("closeTab")), "home.keyCloseTab"],
    [keyLabel(shortcut("nextTab")), "home.keyNextTab"],
    [keyLabel(shortcut("prevTab")), "home.keyPrevTab"],
    [keyLabel(shortcut("splitPane")), "home.keySplit"],
    [keyLabel(shortcut("toggleSidebar")), "home.keySidebar"],
    [keyLabel(shortcut("lock")), "home.keyLockVault"],
  ]);
</script>

<div class="@container h-full overflow-y-auto bg-page">
  <div class="mx-auto max-w-3xl px-6 py-10 @md:px-8 @md:py-12">
    <h1 class="text-fg-strong">
      <BrandLockup class="h-9 w-auto" />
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

    {#if showChecklist}
      <section class="card mt-8 p-4" aria-labelledby="home-checklist">
        <div class="flex items-center justify-between gap-3">
          <h2 id="home-checklist" class="text-sm font-semibold text-fg-strong">{t("home.checklist")}</h2>
          <button
            type="button"
            class="btn-icon size-7"
            aria-label={t("home.checklistHide")}
            title={t("home.checklistHide")}
            onclick={() => (settings.checklist.hidden = true)}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
        <ul class="mt-2 space-y-2 text-sm">
          {#each steps as step, i (step.key)}
            <li class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <span
                class="grid size-5 shrink-0 place-items-center rounded-full border {step.done
                  ? 'border-transparent bg-accent-soft text-link'
                  : 'border-line text-muted'}"
                aria-hidden="true"
              >
                {#if step.done}<Icon name="check" size={12} />{:else}<span class="text-[10px]">{i + 1}</span>{/if}
              </span>
              <span class="min-w-0 flex-1 {step.done ? 'text-muted line-through' : 'text-fg'}">
                {t(step.key)}{#if step.done}<span class="sr-only"> ({t("home.checklistDone")})</span>{/if}
              </span>
              {#if !step.done}
                {#if i === 0}
                  <button type="button" class="btn btn-sm" onclick={() => { app.editor = { profile: null }; }}>{t("home.newSsh")}</button>
                {:else if i === 1}
                  <button type="button" class="btn btn-sm" onclick={tryPalette}>
                    {t("home.checklistPaletteOpen")} <kbd class="kbd" dir="ltr">{keyLabel("Ctrl+K")}</kbd>
                  </button>
                {:else}
                  <button type="button" class="btn btn-sm" onclick={pickTheme}>{t("home.checklistThemeOpen")}</button>
                {/if}
              {/if}
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    <div class="mt-10 grid gap-8 @lg:grid-cols-[minmax(0,1fr)_auto]">
      <section class="min-w-0" aria-labelledby="home-recent">
        <div class="flex items-center justify-between gap-3">
          <h2 id="home-recent" class="eyebrow">{t("home.recent")}</h2>
          {#if recent.length}
            <button
              type="button"
              class="text-xs text-link hover:underline"
              aria-label={t("home.clearRecentLabel")}
              onclick={onClearRecent}>{t("home.clearRecent")}</button
            >
          {/if}
        </div>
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
                  <span class="shrink-0 rounded border border-line px-1 font-mono text-[10px] leading-4 text-muted uppercase" dir="ltr"
                    >{p.protocol ?? "ssh"}</span
                  >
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
          {#each KEYS as [k, d] (d)}
            <div class="flex items-center justify-between gap-6">
              <dt class="text-subtle">{t(d)}</dt>
              {#if k}
                <dd class="shrink-0"><kbd class="kbd whitespace-nowrap" dir="ltr">{k}</kbd></dd>
              {:else}
                <dd class="shrink-0 text-xs text-muted">{t("settings.shortcutOff")}</dd>
              {/if}
            </div>
          {/each}
        </dl>
      </section>
    </div>
  </div>
</div>

<SshConfigImport bind:open={importOpen} onImported={loadProfiles} />
