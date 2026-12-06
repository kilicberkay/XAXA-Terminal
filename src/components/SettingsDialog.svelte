<script lang="ts">
  import { disable as disableAutostart, enable as enableAutostart, isEnabled as isAutostartEnabled } from "@tauri-apps/plugin-autostart";
  import { open as openFile } from "@tauri-apps/plugin-dialog";
  import { version } from "../../package.json";
  import { app } from "../lib/app.svelte";
  import { AVAILABLE, has, rich, t } from "../lib/i18n.svelte";
  import { detectLocale, LOCALES } from "../lib/locales";
  import {
    BELL_STYLES,
    clamp,
    cleanEditor,
    MAX_EDITOR_LEN,
    MAX_LIMIT_KBPS,
    OVERWRITE_POLICIES,
    setTheme,
    settings,
    TERMINAL_SCHEMES,
    type CursorStyle,
    type TerminalScheme,
    type Theme,
  } from "../lib/settings.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import { checkNow, updates } from "../lib/updates.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import SecuritySettings from "./security/SecuritySettings.svelte";

  type CategoryId = "general" | "terminal" | "files" | "security" | "shortcuts" | "about";

  const tr = (key: string, fallback: string) => (has(key) ? t(key) : fallback);

  // Etiketler çeviri anahtarı olarak saklanır; t() şablonda çağrılır (dil değişince güncellenir)
  const THEMES: Theme[] = ["light", "dark", "system"];
  const CURSORS: CursorStyle[] = ["block", "bar", "underline"];
  const SWITCHES = ["cursorBlink", "copyOnSelect"] as const;
  const SESSION_SWITCHES = ["restoreTabs", "autoReconnect", "confirmCloseTab"] as const;
  const NOTIFY_SWITCHES = ["notifyDisconnect", "notifyTransfer", "notifyBell"] as const;
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  let autostart = $state(false);
  let autostartBusy = $state(false);

  $effect(() => {
    if (!app.settingsOpen) return;
    void isAutostartEnabled()
      .then((v) => (autostart = v))
      .catch(() => {});
  });

  async function toggleAutostart(next: boolean): Promise<void> {
    autostartBusy = true;
    try {
      if (next) await enableAutostart();
      else await disableAutostart();
      autostart = next;
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      autostartBusy = false;
    }
  }

  const SCHEME_LABELS: Record<TerminalScheme, string> = {
    default: "Default",
    dracula: "Dracula",
    nord: "Nord",
    catppuccin: "Catppuccin",
    onedark: "One Dark",
    gruvbox: "Gruvbox",
  };

  interface CategoryDef {
    id: CategoryId;
    icon: IconName;
    label: () => string;
    keywords: () => string;
  }

  const CATEGORIES: CategoryDef[] = [
    {
      id: "general",
      icon: "settings",
      label: () => tr("settings.catGeneral", "General"),
      keywords: () =>
        `${tr("settings.catGeneral", "General")} ${t("settings.appearance")} ${t("settings.theme")} ${t("settings.language")} ${t("settings.closeToTray")} ${t("settings.sessions")} ${t("settings.restoreTabs")} ${t("settings.autoReconnect")} ${tr("settings.autostart", "Launch on system startup")} ${tr("settings.startMinimized", "Start minimized to tray")} ${tr("settings.notifications", "Desktop notifications")} theme language tray sessions tabs reconnect autostart startup minimized notifications`,
    },
    {
      id: "terminal",
      icon: "terminal",
      label: () => t("settings.terminal"),
      keywords: () =>
        `${t("settings.terminal")} ${t("settings.fontSize")} ${tr("settings.fontFamily", "Font family")} ${tr("settings.terminalScheme", "Color scheme")} ${t("settings.scrollback")} ${t("settings.cursorStyle")} ${t("settings.cursorBlink")} ${t("settings.copyOnSelect")} ${t("settingsTransfer.rightClickPaste")} ${tr("settings.confirmMultilinePaste", "Confirm multi-line paste")} ${t("settings.defaultShell")} ${tr("settings.osc52Clipboard", "OSC 52 clipboard (tmux / vim)")} ${tr("settings.lineHeight", "Line height")} ${tr("settings.bellStyle", "Terminal bell")} ${tr("settings.screenReaderMode", "Screen reader mode")} ${tr("settings.macOptionIsMeta", "Use Option as Meta key")} font color scheme scrollback cursor paste shell wsl powershell bash osc52 clipboard line height bell screen reader accessibility option meta macos`,
    },
    {
      id: "files",
      icon: "folder",
      label: () => tr("settings.catFiles", "Files & Transfers"),
      keywords: () =>
        `${tr("settings.catFiles", "Files & Transfers")} ${t("settings.files")} ${t("settings.externalEditor")} ${t("settingsTransfer.title")} ${t("settingsTransfer.parallel")} ${t("settingsTransfer.limitDown")} ${t("settingsTransfer.limitUp")} ${t("settingsTransfer.overwrite")} ${t("settingsTransfer.confirmTransfer")} editor transfer speed download upload overwrite`,
    },
    {
      id: "security",
      icon: "shield",
      label: () => tr("settings.catSecurity", "Security & Vault"),
      keywords: () =>
        `${tr("settings.catSecurity", "Security & Vault")} ${t("settings.security")} ${t("security.autoLock")} ${t("security.contentProtection")} ${t("security.khTitle")} ${t("security.changeTitle")} ${t("security.exportTitle")} ${t("security.importTitle")} ${t("security.resetTitle")} vault password lock known hosts`,
    },
    {
      id: "shortcuts",
      icon: "zap",
      label: () => t("settings.shortcuts"),
      keywords: () =>
        `${t("settings.shortcuts")} ${t("settings.shortcutCopyPaste")} ${t("settings.shortcutSearch")} ${t("settings.shortcutLock")} keyboard keybindings hotkeys ctrl`,
    },
    {
      id: "about",
      icon: "info",
      label: () => tr("settings.catAbout", "About & Updates"),
      keywords: () =>
        `${tr("settings.catAbout", "About & Updates")} ${t("settings.updates")} ${t("settings.checkUpdates")} ${t("settings.checkNow")} version update about`,
    },
  ];

  let active = $state<CategoryId>("general");
  let filter = $state("");

  const visibleCategories = $derived.by(() => {
    const q = filter.trim().toLowerCase();
    return q ? CATEGORIES.filter((c) => c.keywords().toLowerCase().includes(q)) : CATEGORIES;
  });

  $effect(() => {
    if (visibleCategories.length && !visibleCategories.some((c) => c.id === active)) {
      active = visibleCategories[0].id;
    }
  });

  /** Ayar "Sistem" iken kullanılan dilin kendi adı */
  const systemName = $derived(
    LOCALES.find(
      (l) =>
        l.code ===
        detectLocale(
          navigator.languages,
          AVAILABLE.map((a) => a.code),
        ),
    )?.name ?? "",
  );

  type NumKey = "fontSize" | "scrollback" | "transferParallel" | "limitDownKBps" | "limitUpKBps";

  // Yazarken hemen kaydedilir (Esc kaybı olmaz); onchange ayrıca alanı sınıra çekip geri yazar
  function commitNum(input: HTMLInputElement, key: NumKey, min: number, max: number, writeBack: boolean): void {
    settings[key] = clamp(input.valueAsNumber, min, max, settings[key]);
    if (writeBack) input.value = String(settings[key]);
  }

  function commitEditor(input: HTMLInputElement, writeBack: boolean): void {
    settings.externalEditor = cleanEditor(input.value);
    if (writeBack) input.value = settings.externalEditor;
  }

  function commitFontFamily(input: HTMLInputElement, writeBack: boolean): void {
    settings.fontFamily = input.value.trim().slice(0, 120);
    if (writeBack) input.value = settings.fontFamily;
  }

  let updateResult = $state("");

  async function checkUpdatesNow(): Promise<void> {
    updateResult = "";
    try {
      const u = await checkNow();
      updateResult = u ? t("settings.updateAvailable", { version: u.version }) : t("settings.upToDate");
      if (u) updates.dialogOpen = true;
    } catch (e) {
      toast(t("settings.updateCheckFailed", { error: errorText(e) }), "error");
    }
  }

  async function browseEditor(): Promise<void> {
    try {
      const path = await openFile({ title: t("settings.pickEditor"), multiple: false, directory: false });
      if (typeof path === "string") settings.externalEditor = cleanEditor(path);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }
</script>

<Modal
  bind:open={app.settingsOpen}
  title={t("settings.title")}
  width="max-w-3xl"
  flush={true}
  onclose={() => (filter = "")}
>
  <div class="flex min-h-[min(460px,calc(85vh-3rem))] max-h-[75vh]">
    <aside class="flex w-[210px] shrink-0 flex-col gap-2 border-e border-line bg-wash/40 p-2.5">
      <div class="relative">
        <Icon name="search" size={14} class="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted" />
        <input
          type="search"
          class="field field-sm ps-8 text-xs"
          placeholder={tr("settings.searchPlaceholder", "Filter settings…")}
          aria-label={tr("settings.search", "Search settings")}
          bind:value={filter}
        />
      </div>
      <nav class="flex flex-1 flex-col gap-0.5 overflow-y-auto" aria-label={t("settings.title")}>
        {#each visibleCategories as cat (cat.id)}
          <button
            type="button"
            class="flex items-center gap-2 rounded-lg px-2.5 py-2 text-start text-xs font-medium transition-colors {active === cat.id
              ? 'bg-accent-soft text-link'
              : 'text-fg-2 hover:bg-wash hover:text-fg-strong'}"
            title={cat.label()}
            aria-current={active === cat.id ? "page" : undefined}
            onclick={() => (active = cat.id)}
          >
            <Icon name={cat.icon} size={15} />
            <span class="truncate">{cat.label()}</span>
          </button>
        {/each}
      </nav>
    </aside>

    <div class="min-w-0 flex-1 overflow-y-auto p-5">
      {#if !visibleCategories.length}
        <p class="empty">{tr("settings.noMatch", "No settings match your filter.")}</p>
      {:else if active === "general"}
        <div class="divide-y divide-line">
          <section class="space-y-3 pb-5" aria-labelledby="st-h-look">
            <h3 id="st-h-look" class="text-sm font-semibold text-fg-strong">{t("settings.appearance")}</h3>
            <div>
              <span class="label" id="st-theme">{t("settings.theme")}</span>
              <div class="segmented" role="group" aria-labelledby="st-theme">
                {#each THEMES as theme (theme)}
                  <button
                    type="button"
                    class="segment"
                    aria-pressed={settings.theme === theme}
                    onclick={(e) => setTheme(theme, e.currentTarget)}
                  >
                    {t(`settings.theme.${theme}`)}
                  </button>
                {/each}
              </div>
            </div>
            <div>
              <label class="label" for="st-language">{t("settings.language")}</label>
              <select id="st-language" class="field w-64 max-w-full" bind:value={settings.language}>
                <option value="system">{t("settings.languageSystem", { name: systemName })}</option>
                {#each AVAILABLE as l (l.code)}
                  <option value={l.code} lang={l.code}>{l.name}</option>
                {/each}
              </select>
            </div>
            <div class="flex items-start justify-between gap-4">
              <div>
                <label class="text-sm text-fg" for="st-close-to-tray">{t("settings.closeToTray")}</label>
                <p id="st-close-to-tray-help" class="help">{t("settings.closeToTrayHelp")}</p>
              </div>
              <input
                id="st-close-to-tray"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-close-to-tray-help"
                bind:checked={settings.closeToTray}
              />
            </div>
            <div class="flex items-start justify-between gap-4">
              <div>
                <label class="text-sm text-fg" for="st-autostart">{tr("settings.autostart", "Launch on system startup")}</label>
                <p id="st-autostart-help" class="help">{tr("settings.autostartHelp", "Start XAXA Terminal automatically when you log in.")}</p>
              </div>
              <input
                id="st-autostart"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-autostart-help"
                disabled={autostartBusy}
                checked={autostart}
                onchange={(e) => {
                  const next = e.currentTarget.checked;
                  // Anahtar gerçek durumu gösterir: yalnız eklenti başarılı olunca `autostart` ile değişir
                  e.currentTarget.checked = autostart;
                  void toggleAutostart(next);
                }}
              />
            </div>
            <div class="flex items-start justify-between gap-4">
              <div>
                <label class="text-sm text-fg" for="st-start-minimized">{tr("settings.startMinimized", "Start minimized to tray")}</label>
                <p id="st-start-minimized-help" class="help">{tr("settings.startMinimizedHelp", "Keep the window hidden in the system tray on automatic startup.")}</p>
              </div>
              <input
                id="st-start-minimized"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-start-minimized-help"
                bind:checked={settings.startMinimized}
              />
            </div>
          </section>

          <section class="space-y-3 pt-5" aria-labelledby="st-h-sessions">
            <h3 id="st-h-sessions" class="text-sm font-semibold text-fg-strong">{t("settings.sessions")}</h3>
            {#each SESSION_SWITCHES as key (key)}
              <div class="flex items-start justify-between gap-4">
                <div>
                  <label class="text-sm text-fg" for="st-{key}">{t(`settings.${key}`)}</label>
                  <p id="st-{key}-help" class="help">{t(`settings.${key}Help`)}</p>
                </div>
                <input
                  id="st-{key}"
                  type="checkbox"
                  class="switch mt-0.5"
                  role="switch"
                  aria-describedby="st-{key}-help"
                  bind:checked={settings[key]}
                />
              </div>
            {/each}
          </section>

          <section class="space-y-3 pt-5" aria-labelledby="st-h-notify">
            <h3 id="st-h-notify" class="text-sm font-semibold text-fg-strong">{tr("settings.notifications", "Desktop notifications")}</h3>
            {#each NOTIFY_SWITCHES as key (key)}
              <div class="flex items-start justify-between gap-4">
                <div>
                  <label class="text-sm text-fg" for="st-{key}">{t(`settings.${key}`)}</label>
                  <p id="st-{key}-help" class="help">{t(`settings.${key}Help`)}</p>
                </div>
                <input
                  id="st-{key}"
                  type="checkbox"
                  class="switch mt-0.5"
                  role="switch"
                  aria-describedby="st-{key}-help"
                  bind:checked={settings[key]}
                />
              </div>
            {/each}
          </section>
        </div>
      {:else if active === "terminal"}
        <section class="space-y-4" aria-labelledby="st-h-term">
          <h3 id="st-h-term" class="text-sm font-semibold text-fg-strong">{t("settings.terminal")}</h3>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="label" for="st-font">{t("settings.fontSize")}</label>
              <input
                id="st-font"
                class="field"
                type="number"
                min="10"
                max="24"
                aria-describedby="st-font-help"
                value={settings.fontSize}
                oninput={(e) => commitNum(e.currentTarget, "fontSize", 10, 24, false)}
                onchange={(e) => commitNum(e.currentTarget, "fontSize", 10, 24, true)}
              />
              <p id="st-font-help" class="help">{t("settings.fontSizeHelp", { min: 10, max: 24 })}</p>
            </div>
            <div>
              <label class="label" for="st-scroll">{t("settings.scrollback")}</label>
              <input
                id="st-scroll"
                class="field"
                type="number"
                min="1000"
                max="100000"
                step="1000"
                aria-describedby="st-scroll-help"
                value={settings.scrollback}
                oninput={(e) => commitNum(e.currentTarget, "scrollback", 1000, 100000, false)}
                onchange={(e) => commitNum(e.currentTarget, "scrollback", 1000, 100000, true)}
              />
              <p id="st-scroll-help" class="help">{t("settings.scrollbackHelp", { min: 1000, max: 100000 })}</p>
            </div>
          </div>

          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="label" for="st-font-family">{tr("settings.fontFamily", "Font family")}</label>
              <input
                id="st-font-family"
                class="field font-mono text-xs"
                maxlength="120"
                spellcheck="false"
                autocomplete="off"
                dir="ltr"
                placeholder={tr("settings.fontFamilyPlaceholder", "Geist Mono (default)")}
                value={settings.fontFamily}
                oninput={(e) => commitFontFamily(e.currentTarget, false)}
                onchange={(e) => commitFontFamily(e.currentTarget, true)}
              />
            </div>
            <div>
              <label class="label" for="st-scheme">{tr("settings.terminalScheme", "Color scheme")}</label>
              <select id="st-scheme" class="field" bind:value={settings.terminalScheme}>
                {#each TERMINAL_SCHEMES as scheme (scheme)}
                  <option value={scheme}>{tr(`settings.scheme.${scheme}`, SCHEME_LABELS[scheme])}</option>
                {/each}
              </select>
            </div>
          </div>

          <div>
            <label class="label" for="st-default-shell">{t("settings.defaultShell")}</label>
            <select id="st-default-shell" class="field w-72 max-w-full" aria-describedby="st-default-shell-help" bind:value={settings.defaultShell}>
              <option value="">{t("settings.defaultShellSystem")}</option>
              {#each app.shells as s (s.id)}
                <option value={s.id}>{s.name}</option>
              {/each}
              <!-- Kayıtlı kabuk artık bulunamıyorsa seçim sessizce değişmesin -->
              {#if settings.defaultShell && !app.shells.some((s) => s.id === settings.defaultShell)}
                <option value={settings.defaultShell}>{t("settings.defaultShellMissing", { id: settings.defaultShell })}</option>
              {/if}
            </select>
            <p id="st-default-shell-help" class="help">{t("settings.defaultShellHelp")}</p>
          </div>

          <div>
            <span class="label" id="st-cursor">{t("settings.cursorStyle")}</span>
            <div class="segmented" role="group" aria-labelledby="st-cursor">
              {#each CURSORS as c (c)}
                <button
                  type="button"
                  class="segment"
                  aria-pressed={settings.cursorStyle === c}
                  onclick={() => (settings.cursorStyle = c)}
                >
                  {t(`settings.cursor.${c}`)}
                </button>
              {/each}
            </div>
          </div>

          {#each SWITCHES as key (key)}
            <div class="flex items-start justify-between gap-4">
              <div>
                <label class="text-sm text-fg" for="st-{key}">{t(`settings.${key}`)}</label>
                <p id="st-{key}-help" class="help">{t(`settings.${key}Help`)}</p>
              </div>
              <input
                id="st-{key}"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-{key}-help"
                bind:checked={settings[key]}
              />
            </div>
          {/each}

          <div class="flex items-start justify-between gap-4">
            <div>
              <label class="text-sm text-fg" for="st-rightClickPaste">{t("settingsTransfer.rightClickPaste")}</label>
              <p id="st-rightClickPaste-help" class="help">{t("settingsTransfer.rightClickPasteHelp")}</p>
            </div>
            <input
              id="st-rightClickPaste"
              type="checkbox"
              class="switch mt-0.5"
              role="switch"
              aria-describedby="st-rightClickPaste-help"
              bind:checked={settings.rightClickPaste}
            />
          </div>

          <div class="flex items-start justify-between gap-4">
            <div>
              <label class="text-sm text-fg" for="st-confirmMultilinePaste">
                {tr("settings.confirmMultilinePaste", "Confirm multi-line paste")}
              </label>
              <p id="st-confirmMultilinePaste-help" class="help">
                {tr(
                  "settings.confirmMultilinePasteHelp",
                  "Ask for confirmation before pasting text with multiple lines into the terminal.",
                )}
              </p>
            </div>
            <input
              id="st-confirmMultilinePaste"
              type="checkbox"
              class="switch mt-0.5"
              role="switch"
              aria-describedby="st-confirmMultilinePaste-help"
              bind:checked={settings.confirmMultilinePaste}
            />
          </div>

          <div>
            <label class="label" for="st-osc52">
              {tr("settings.osc52Clipboard", "OSC 52 clipboard (tmux / vim)")}
            </label>
            <select id="st-osc52" class="field w-64 max-w-full" bind:value={settings.osc52Clipboard}>
              <option value="off">{tr("settings.osc52.off", "Off (Recommended)")}</option>
              <option value="write">{tr("settings.osc52.write", "Write only (copy from remote)")}</option>
              <option value="readwrite">{tr("settings.osc52.readwrite", "Read & write")}</option>
            </select>
            <p class="help">
              {tr(
                "settings.osc52ClipboardHelp",
                "Allow remote terminal apps like tmux or neovim to copy to your local clipboard.",
              )}
            </p>
          </div>

          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="label" for="st-line-height">{tr("settings.lineHeight", "Line height")}</label>
              <input
                id="st-line-height"
                class="field"
                type="number"
                min="1"
                max="2"
                step="0.1"
                value={settings.lineHeight}
                onchange={(e) => {
                  const n = Number(e.currentTarget.value);
                  settings.lineHeight = Number.isFinite(n) ? Math.min(2, Math.max(1, Math.round(n * 10) / 10)) : 1.2;
                  e.currentTarget.value = String(settings.lineHeight);
                }}
              />
            </div>
            <div>
              <label class="label" for="st-bell">{tr("settings.bellStyle", "Terminal bell")}</label>
              <select id="st-bell" class="field" bind:value={settings.bellStyle}>
                {#each BELL_STYLES as b (b)}
                  <option value={b}>{t(`settings.bell.${b}`)}</option>
                {/each}
              </select>
            </div>
          </div>

          <div class="flex items-start justify-between gap-4">
            <div>
              <label class="text-sm text-fg" for="st-screenReader">{tr("settings.screenReaderMode", "Screen reader mode")}</label>
              <p id="st-screenReader-help" class="help">{tr("settings.screenReaderModeHelp", "Enable xterm.js accessibility tree for screen readers.")}</p>
            </div>
            <input
              id="st-screenReader"
              type="checkbox"
              class="switch mt-0.5"
              role="switch"
              aria-describedby="st-screenReader-help"
              bind:checked={settings.screenReaderMode}
            />
          </div>

          {#if isMac}
            <div class="flex items-start justify-between gap-4">
              <div>
                <label class="text-sm text-fg" for="st-macOptionIsMeta">{tr("settings.macOptionIsMeta", "Use Option as Meta key")}</label>
                <p id="st-macOptionIsMeta-help" class="help">{tr("settings.macOptionIsMetaHelp", "Send Alt/Meta sequences with Option on macOS.")}</p>
              </div>
              <input
                id="st-macOptionIsMeta"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-macOptionIsMeta-help"
                bind:checked={settings.macOptionIsMeta}
              />
            </div>
          {/if}
        </section>
      {:else if active === "files"}
        <div class="divide-y divide-line">
          <section class="space-y-3 pb-5" aria-labelledby="st-h-files">
            <h3 id="st-h-files" class="text-sm font-semibold text-fg-strong">{t("settings.files")}</h3>
            <div>
              <label class="label" for="st-editor">{t("settings.externalEditor")}</label>
              <div class="flex gap-2">
                <input
                  id="st-editor"
                  class="field font-mono text-xs"
                  maxlength={MAX_EDITOR_LEN}
                  spellcheck="false"
                  autocomplete="off"
                  dir="ltr"
                  placeholder={t("settings.systemDefault")}
                  aria-describedby="st-editor-help"
                  value={settings.externalEditor}
                  oninput={(e) => commitEditor(e.currentTarget, false)}
                  onchange={(e) => commitEditor(e.currentTarget, true)}
                />
                {#if settings.externalEditor}
                  <button
                    type="button"
                    class="btn-icon shrink-0"
                    aria-label={tr("settings.clearEditor", "Clear external editor")}
                    title={tr("settings.clearEditor", "Clear external editor")}
                    onclick={() => (settings.externalEditor = "")}
                  >
                    <Icon name="x" size={14} />
                  </button>
                {/if}
                <button type="button" class="btn shrink-0" onclick={browseEditor}>{t("settings.browse")}</button>
              </div>
              <p id="st-editor-help" class="help">{t("settings.externalEditorHelp")}</p>
            </div>
          </section>

          <section class="space-y-4 pt-5" aria-labelledby="st-h-xfer">
            <h3 id="st-h-xfer" class="text-sm font-semibold text-fg-strong">{t("settingsTransfer.title")}</h3>
            <div class="grid grid-cols-3 gap-3">
              <div>
                <label class="label" for="st-parallel">{t("settingsTransfer.parallel")}</label>
                <input
                  id="st-parallel"
                  class="field"
                  type="number"
                  min="1"
                  max="10"
                  aria-describedby="st-parallel-help"
                  value={settings.transferParallel}
                  oninput={(e) => commitNum(e.currentTarget, "transferParallel", 1, 10, false)}
                  onchange={(e) => commitNum(e.currentTarget, "transferParallel", 1, 10, true)}
                />
                <p id="st-parallel-help" class="help">{t("settingsTransfer.parallelHelp", { min: 1, max: 10 })}</p>
              </div>
              <div>
                <label class="label" for="st-limit-down">{t("settingsTransfer.limitDown")}</label>
                <input
                  id="st-limit-down"
                  class="field"
                  type="number"
                  min="0"
                  max={MAX_LIMIT_KBPS}
                  step="64"
                  aria-describedby="st-limit-help"
                  value={settings.limitDownKBps}
                  oninput={(e) => commitNum(e.currentTarget, "limitDownKBps", 0, MAX_LIMIT_KBPS, false)}
                  onchange={(e) => commitNum(e.currentTarget, "limitDownKBps", 0, MAX_LIMIT_KBPS, true)}
                />
              </div>
              <div>
                <label class="label" for="st-limit-up">{t("settingsTransfer.limitUp")}</label>
                <input
                  id="st-limit-up"
                  class="field"
                  type="number"
                  min="0"
                  max={MAX_LIMIT_KBPS}
                  step="64"
                  aria-describedby="st-limit-help"
                  value={settings.limitUpKBps}
                  oninput={(e) => commitNum(e.currentTarget, "limitUpKBps", 0, MAX_LIMIT_KBPS, false)}
                  onchange={(e) => commitNum(e.currentTarget, "limitUpKBps", 0, MAX_LIMIT_KBPS, true)}
                />
              </div>
            </div>
            <p id="st-limit-help" class="help -mt-2">{t("settingsTransfer.limitHelp")}</p>
            <div>
              <label class="label" for="st-overwrite">{t("settingsTransfer.overwrite")}</label>
              <select id="st-overwrite" class="field w-72 max-w-full" bind:value={settings.overwritePolicy}>
                {#each OVERWRITE_POLICIES as p (p)}
                  <option value={p}>{t(`settingsTransfer.policy.${p}`)}</option>
                {/each}
              </select>
            </div>
            <div class="flex items-start justify-between gap-4">
              <div>
                <label class="text-sm text-fg" for="st-confirmTransfer">{t("settingsTransfer.confirmTransfer")}</label>
                <p id="st-confirmTransfer-help" class="help">{t("settingsTransfer.confirmTransferHelp")}</p>
              </div>
              <input
                id="st-confirmTransfer"
                type="checkbox"
                class="switch mt-0.5"
                role="switch"
                aria-describedby="st-confirmTransfer-help"
                bind:checked={settings.confirmTransfer}
              />
            </div>
          </section>
        </div>
      {:else if active === "security"}
        <section class="space-y-3" aria-labelledby="st-h-sec">
          <h3 id="st-h-sec" class="text-sm font-semibold text-fg-strong">{t("settings.security")}</h3>
          <SecuritySettings />
        </section>
      {:else if active === "shortcuts"}
        <section class="space-y-4" aria-labelledby="st-h-keys">
          <h3 id="st-h-keys" class="text-sm font-semibold text-fg-strong">{t("settings.shortcuts")}</h3>

          <div class="space-y-2">
            <h4 class="text-xs font-semibold uppercase tracking-wide text-muted">{t("settings.terminal")}</h4>
            <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs text-fg-2">
              <dt dir="ltr"><span class="kbd">Ctrl+Shift+C</span> / <span class="kbd">Ctrl+Shift+V</span></dt>
              <dd>{t("settings.shortcutCopyPaste")}</dd>
              <dt dir="ltr"><span class="kbd">Ctrl+Shift+F</span></dt>
              <dd>{t("settings.shortcutSearch")}</dd>
              <dt dir="ltr"><span class="kbd">Ctrl+=</span> / <span class="kbd">Ctrl+-</span> / <span class="kbd">Ctrl+0</span></dt>
              <dd>{tr("settings.shortcutZoom", "Zoom in / out / reset font size")}</dd>
            </dl>
          </div>

          <div class="space-y-2">
            <h4 class="text-xs font-semibold uppercase tracking-wide text-muted">
              {tr("settings.shortcutsTabs", "Tabs & Panes")}
            </h4>
            <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs text-fg-2">
              <dt dir="ltr"><span class="kbd">Ctrl+Shift+T</span></dt>
              <dd>{tr("settings.shortcutNewTab", "New local terminal tab")}</dd>
              <dt dir="ltr"><span class="kbd">Ctrl+Shift+W</span></dt>
              <dd>{tr("settings.shortcutCloseTab", "Close active tab or pane")}</dd>
              <dt dir="ltr"><span class="kbd">Ctrl+Shift+D</span></dt>
              <dd>{tr("settings.shortcutSplitPane", "Split active pane")}</dd>
              <dt dir="ltr"><span class="kbd">Ctrl+Shift+Z</span></dt>
              <dd>{t("settings.shortcutZoomPane")}</dd>
              <dt dir="ltr"><span class="kbd">Ctrl+Click</span></dt>
              <dd>{t("settings.shortcutOpenLink")}</dd>
              <dt dir="ltr"><span class="kbd">Ctrl+Tab</span> / <span class="kbd">Ctrl+Shift+Tab</span></dt>
              <dd>{tr("settings.shortcutCycleTabs", "Next / previous tab")}</dd>
              <dt dir="ltr"><span class="kbd">Ctrl+1..9</span></dt>
              <dd>{tr("settings.shortcutSwitchTab", "Switch to tab 1–9")}</dd>
              <dt dir="ltr"><span class="kbd">Ctrl+Alt+Arrow</span></dt>
              <dd>{tr("settings.shortcutFocusPane", "Move focus between panes")}</dd>
              <dt dir="ltr"><span class="kbd">Ctrl+B</span> / <span class="kbd">Ctrl+Shift+B</span></dt>
              <dd>{tr("settings.shortcutTogglePanels", "Toggle sidebar / file panel")}</dd>
            </dl>
          </div>

          <div class="space-y-2">
            <h4 class="text-xs font-semibold uppercase tracking-wide text-muted">
              {tr("settings.shortcutsApp", "App & Vault")}
            </h4>
            <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs text-fg-2">
              <dt dir="ltr"><span class="kbd">Ctrl+K</span></dt>
              <dd>{tr("settings.shortcutCommandPalette", "Quick connect / command palette")}</dd>
              <dt dir="ltr"><span class="kbd">Ctrl+,</span></dt>
              <dd>{tr("settings.shortcutSettings", "Open settings")}</dd>
              <dt dir="ltr"><span class="kbd">Ctrl+Shift+L</span></dt>
              <dd>{t("settings.shortcutLock")}</dd>
            </dl>
          </div>

          <div class="space-y-2">
            <h4 class="text-xs font-semibold uppercase tracking-wide text-muted">
              {tr("settings.shortcutsEditor", "Editor")}
            </h4>
            <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs text-fg-2">
              <dt dir="ltr"><span class="kbd">Ctrl+S</span></dt>
              <dd>{tr("settings.shortcutEditorSave", "Save file")}</dd>
              <dt dir="ltr"><span class="kbd">Ctrl+F</span></dt>
              <dd>{tr("settings.shortcutEditorFind", "Find in file")}</dd>
            </dl>
          </div>
        </section>
      {:else if active === "about"}
        <section class="space-y-4" aria-labelledby="st-h-upd">
          <h3 id="st-h-upd" class="text-sm font-semibold text-fg-strong">{t("settings.updates")}</h3>
          <div class="flex items-start justify-between gap-4">
            <div>
              <label class="text-sm text-fg" for="st-checkUpdates">{t("settings.checkUpdates")}</label>
              <p id="st-checkUpdates-help" class="help">{t("settings.checkUpdatesHelp")}</p>
            </div>
            <input
              id="st-checkUpdates"
              type="checkbox"
              class="switch mt-0.5"
              role="switch"
              aria-describedby="st-checkUpdates-help"
              checked={settings.checkUpdates === true}
              onchange={(e) => (settings.checkUpdates = e.currentTarget.checked)}
            />
          </div>
          <div class="flex items-start justify-between gap-4">
            <div>
              <label class="text-sm text-fg" for="st-autoDownloadUpdates">{tr("settings.autoDownloadUpdates", "Download updates in background")}</label>
              <p id="st-autoDownloadUpdates-help" class="help">{tr("settings.autoDownloadUpdatesHelp", "Silently download and verify signed updates so installation is instant.")}</p>
            </div>
            <input
              id="st-autoDownloadUpdates"
              type="checkbox"
              class="switch mt-0.5"
              role="switch"
              aria-describedby="st-autoDownloadUpdates-help"
              disabled={settings.checkUpdates !== true}
              bind:checked={settings.autoDownloadUpdates}
            />
          </div>
          <div class="flex items-center gap-3">
            <button type="button" class="btn btn-sm shrink-0" disabled={updates.checking} onclick={checkUpdatesNow}>
              <Icon name="refresh" size={14} class={updates.checking ? "animate-spin" : ""} />{t("settings.checkNow")}
            </button>
            <p class="min-w-0 text-xs text-muted" role="status">
              {#each rich("settings.currentVersion", { version: `v${version}` }) as s, i (i)}{#if s.tag}<span
                    class="font-mono"
                    dir="ltr">{s.text}</span
                  >{:else}{s.text}{/if}{/each}{#if updateResult}<br />{updateResult}{/if}
            </p>
          </div>
        </section>
      {/if}
    </div>
  </div>
</Modal>
