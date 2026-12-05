<script lang="ts">
  import { open as openFile } from "@tauri-apps/plugin-dialog";
  import { version } from "../../package.json";
  import { app } from "../lib/app.svelte";
  import { AVAILABLE, rich, t } from "../lib/i18n.svelte";
  import { detectLocale, LOCALES } from "../lib/locales";
  import {
    clamp,
    cleanEditor,
    MAX_EDITOR_LEN,
    MAX_LIMIT_KBPS,
    OVERWRITE_POLICIES,
    setTheme,
    settings,
    type CursorStyle,
    type Theme,
  } from "../lib/settings.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import { checkNow, updates } from "../lib/updates.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import SecuritySettings from "./security/SecuritySettings.svelte";

  // Etiketler çeviri anahtarı olarak saklanır; t() şablonda çağrılır (dil değişince güncellenir)
  const THEMES: Theme[] = ["light", "dark", "system"];
  const CURSORS: CursorStyle[] = ["block", "bar", "underline"];
  const SWITCHES = ["cursorBlink", "copyOnSelect"] as const;
  const SESSION_SWITCHES = ["restoreTabs", "autoReconnect"] as const;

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

  // Aralık dışı değer sınıra çekilir ve alana geri yazılır
  function setNum(
    input: HTMLInputElement,
    key: "fontSize" | "scrollback" | "transferParallel" | "limitDownKBps" | "limitUpKBps",
    min: number,
    max: number,
  ): void {
    settings[key] = clamp(input.valueAsNumber, min, max, settings[key]);
    input.value = String(settings[key]);
  }

  function setEditor(input: HTMLInputElement): void {
    settings.externalEditor = cleanEditor(input.value);
    input.value = settings.externalEditor;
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

<Modal bind:open={app.settingsOpen} title={t("settings.title")} width="max-w-xl">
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
        <select id="st-language" class="field w-64" bind:value={settings.language}>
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
        <input id="st-close-to-tray" type="checkbox" class="switch mt-0.5" role="switch"
          aria-describedby="st-close-to-tray-help" bind:checked={settings.closeToTray} />
      </div>
    </section>

    <section class="space-y-4 py-5" aria-labelledby="st-h-term">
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
            onchange={(e) => setNum(e.currentTarget, "fontSize", 10, 24)}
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
            onchange={(e) => setNum(e.currentTarget, "scrollback", 1000, 100000)}
          />
          <p id="st-scroll-help" class="help">{t("settings.scrollbackHelp", { min: 1000, max: 100000 })}</p>
        </div>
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
    </section>

    <section class="space-y-3 py-5" aria-labelledby="st-h-sessions">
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

    <section class="space-y-3 py-5" aria-labelledby="st-h-files">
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
            onchange={(e) => setEditor(e.currentTarget)}
          />
          <button type="button" class="btn shrink-0" onclick={browseEditor}>{t("settings.browse")}</button>
        </div>
        <p id="st-editor-help" class="help">{t("settings.externalEditorHelp")}</p>
      </div>
    </section>

    <section class="space-y-4 py-5" aria-labelledby="st-h-xfer">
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
            onchange={(e) => setNum(e.currentTarget, "transferParallel", 1, 10)}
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
            onchange={(e) => setNum(e.currentTarget, "limitDownKBps", 0, MAX_LIMIT_KBPS)}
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
            onchange={(e) => setNum(e.currentTarget, "limitUpKBps", 0, MAX_LIMIT_KBPS)}
          />
        </div>
      </div>
      <p id="st-limit-help" class="help -mt-2">{t("settingsTransfer.limitHelp")}</p>
      <div>
        <label class="label" for="st-overwrite">{t("settingsTransfer.overwrite")}</label>
        <select id="st-overwrite" class="field w-72" bind:value={settings.overwritePolicy}>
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

    <section class="space-y-3 py-5" aria-labelledby="st-h-sec">
      <h3 id="st-h-sec" class="text-sm font-semibold text-fg-strong">{t("settings.security")}</h3>
      <SecuritySettings />
    </section>

    <section class="space-y-3 py-5" aria-labelledby="st-h-upd">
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

    <section class="space-y-2 pt-5" aria-labelledby="st-h-keys">
      <h3 id="st-h-keys" class="text-sm font-semibold text-fg-strong">{t("settings.shortcuts")}</h3>
      <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs text-fg-2">
        <dt dir="ltr"><span class="kbd">Ctrl+Shift+C</span> / <span class="kbd">Ctrl+Shift+V</span></dt>
        <dd>{t("settings.shortcutCopyPaste")}</dd>
        <dt dir="ltr"><span class="kbd">Ctrl+Shift+F</span></dt>
        <dd>{t("settings.shortcutSearch")}</dd>
        <dt dir="ltr"><span class="kbd">Ctrl+Shift+L</span></dt>
        <dd>{t("settings.shortcutLock")}</dd>
      </dl>
    </section>
  </div>
</Modal>
