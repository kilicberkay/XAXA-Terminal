<script module lang="ts">
  import { app } from "../lib/app.svelte";
  import { AVAILABLE, t } from "../lib/i18n.svelte";
  import { detectLocale, LOCALES } from "../lib/locales";
  import { keyLabel, SHORTCUT_LABELS, type ShortcutId } from "../lib/settings.svelte";

  const prefixes: Record<string, string> = {
    remoteOpenWith: "settings.openWith",
    theme: "settings.theme",
    cursorStyle: "settings.cursor",
    terminalScheme: "settings.scheme",
    bellStyle: "settings.bell",
    osc52Clipboard: "settings.osc52",
    macOptionSide: "settings.macOptionSide",
    overwriteDownload: "settingsTransfer.policy",
    overwriteUpload: "settingsTransfer.policy",
  };

  export function formatSettingValue(key: string, value: unknown): string {
    if (key === "autoLogPlain") return t(value ? "terminal.logPlain" : "terminal.logRaw");
    // null: not asked yet (checkUpdates), which the switch shows as off
    if (typeof value === "boolean" || value === null) return t(value ? "history.on" : "history.off");
    if (key === "shortcuts") {
      return Object.entries(value as Record<ShortcutId, string>)
        .map(([id, combo]) => t(SHORTCUT_LABELS[id as ShortcutId]) + " · " + (combo ? keyLabel(combo) : t("settings.shortcutOff")))
        .join(", ") || t("settings.systemDefault");
    }
    if (Array.isArray(value)) return String(value.length);
    if (prefixes[key]) return t(`${prefixes[key]}.${value}`);
    if (key === "autoLockMinutes") {
      const count = Number(value);
      return count === 0 ? t("security.never") : t("security.minutes", { count });
    }
    if (key === "desktopIdleTimeoutMin") {
      const min = Number(value);
      return min === 0 ? t("settings.desktopIdleOff") : t("settings.desktopIdleMinutes", { min });
    }
    if (key === "defaultShell") {
      if (!value) return t("settings.defaultShellSystem");
      return app.shells.find((s) => s.id === value)?.name ?? t("settings.defaultShellMissing", { id: String(value) });
    }
    if (key === "desktopIdleAction") return t(value === "lock" ? "settings.desktopIdleLock" : "settings.desktopIdleDisconnect");
    if (key === "desktopScrollSpeed") return `${value}×`;
    if (key === "language") {
      if (value === "system") {
        const name = LOCALES.find((l) => l.code === detectLocale(navigator.languages, AVAILABLE.map((a) => a.code)))?.name ?? "";
        return name ? t("settings.languageSystem", { name }) : t("settings.systemDefault");
      }
      return LOCALES.find((l) => l.code === value)?.name ?? String(value);
    }
    return value === "" ? t("history.emptyValue") : String(value);
  }
</script>

<script lang="ts">
  import { type SettingsImportPreview } from "../lib/settings.svelte";
  import { toast } from "../lib/toast.svelte";
  import Modal from "./Modal.svelte";

  let { preview = $bindable(null) }: { preview: SettingsImportPreview | null } = $props();
  let confirmed = $state(false);
  const labels: Record<string, string> = {
    autoLockMinutes: "security.autoLock",
    contentProtection: "security.contentProtection",
    desktopIdleTimeoutMin: "settings.desktopIdleTimeout",
    keywordHighlight: "highlight.enable",
    highlightRules: "highlight.title",
    confirmTransfer: "settingsTransfer.confirmTransfer",
    limitDownKBps: "settingsTransfer.limitDown",
    limitUpKBps: "settingsTransfer.limitUp",
    overwriteDownload: "settingsTransfer.overwriteDownload",
    overwriteUpload: "settingsTransfer.overwriteUpload",
    preserveLinks: "settingsTransfer.preserveLinks",
    transferParallel: "settingsTransfer.parallel",
  };

  function display(key: string, value: unknown): string {
    return formatSettingValue(key, value);
  }

  function close(): void {
    confirmed = false;
    preview = null;
  }

  let busy = $state(false);
  async function save(): Promise<void> {
    if (busy || !preview || (preview.sensitive && !confirmed)) return;
    busy = true;
    if (await preview.apply(confirmed)) toast(t("settings.imported"), "success");
    else toast(t("security.settingsImportFailed"), "error");
    busy = false;
    close();
  }
</script>

{#if preview}
  <Modal open title={t("settings.importSettings")} onclose={close} width="max-w-xl">
    <p class="help">{t("settings.importKeepsHelp")}</p>
    <ul class="my-3 space-y-2 text-sm">
      {#each preview.changes as change (change.key)}
        <li class="break-words">
          <div class:font-semibold={change.sensitive} class:text-warn-fg={change.sensitive}>
            {t(labels[change.key] ?? `settings.${change.key}`)}{change.sensitive ? " *" : ""}
          </div>
          <bdi>{display(change.key, change.before)}</bdi>
          <span class="inline-block rtl:-scale-x-100">→</span>
          <bdi>{display(change.key, change.after)}</bdi>
          {#if change.key === "highlightRules"}<p class="help">{t("security.settingsImportRulesChanged")}</p>{/if}
        </li>
      {:else}
        <li>{t("history.sum.noChanges")}</li>
      {/each}
    </ul>
    {#if preview.sensitive}
      <label class="flex items-start gap-2 text-sm">
        <input type="checkbox" class="mt-1" bind:checked={confirmed} />
        {t("security.settingsImportConfirm")}
      </label>
    {/if}
    {#snippet footer()}
      <!-- svelte-ignore a11y_autofocus -->
      <button type="button" class="btn" autofocus onclick={close}>{t("common.cancel")}</button>
      <button type="button" class="btn btn-primary" disabled={busy || !preview?.changes.length || (preview.sensitive && !confirmed)} onclick={save}>
        {t("common.save")}
      </button>
    {/snippet}
  </Modal>
{/if}
