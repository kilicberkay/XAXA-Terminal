<script lang="ts">
  import { profileInput } from "../lib/api";
  import { app } from "../lib/app.svelte";
  import { QUIET_SETTINGS, type HistoryEvent } from "../lib/history.svelte";
  import { has, t } from "../lib/i18n.svelte";
  import { parseSettings, settings } from "../lib/settings.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import FileRestoreDialog from "./FileRestoreDialog.svelte";
  import DiffView from "./fm/DiffView.svelte";

  let {
    open = $bindable(false),
    event,
    onconfirm,
    onclose,
  }: {
    open?: boolean;
    event: HistoryEvent | null;
    /** Not called for a file version: FileRestoreDialog restores it (it writes against the server text shown) */
    onconfirm: () => void;
    onclose?: () => void;
  } = $props();

  /** A changed field; without from/to its values are not shown */
  interface Row {
    key: string;
    label: string;
    from?: string;
    to?: string;
  }

  // Never shown, even if an old entry holds them: vault secrets and free text that often carries one
  const HIDDEN = /secret|passw|passphrase|totp|token|embeddedKey|expectRules|startupCommand|proxyCommand/i;

  /** Fields whose label key is not `prefix.key` (the label of the form control that sets them) */
  const LABELS: Record<string, string> = {
    expectRules: "profile.expectTitle",
    execute: "snippets.executeOnEnter",
    jumpProfileId: "profile.jump",
    keyPath: "profile.keyFile",
    rdpWidth: "profile.rdpResolution",
    rdpHeight: "profile.rdpResolution",
    rdpScaleFactor: "profile.rdpDpi",
    serial: "termMenu.serial",
    telnet: "profile.protocolTelnet",
    autoLockMinutes: "security.autoLock",
    autoLogDir: "settings.logFolder",
    autoLogPlain: "terminal.logPlain",
    autoLogTimestamps: "settings.logTimestamps",
    confirmTransfer: "settingsTransfer.confirmTransfer",
    contentProtection: "security.contentProtection",
    desktopCaptureDir: "settings.desktopCaptures",
    desktopIdleTimeoutMin: "settings.desktopIdleTimeout",
    highlightRules: "highlight.title",
    keywordHighlight: "highlight.enable",
    limitDownKBps: "settingsTransfer.limitDown",
    limitUpKBps: "settingsTransfer.limitUp",
    overwriteDownload: "settingsTransfer.overwriteDownload",
    overwriteUpload: "settingsTransfer.overwriteUpload",
    preserveLinks: "settingsTransfer.preserveLinks",
    rightClickPaste: "settingsTransfer.rightClickPaste",
    transferParallel: "settingsTransfer.parallel",
  };
  /** Fields whose values have labels: the key of a value's label */
  const VALUES: Record<string, (v: string) => string> = {
    remoteOpenWith: (v) => `settings.openWith.${v}`,
    theme: (v) => `settings.theme.${v}`,
    cursorStyle: (v) => `settings.cursor.${v}`,
    terminalScheme: (v) => `settings.scheme.${v}`,
    bellStyle: (v) => `settings.bell.${v}`,
    overwriteDownload: (v) => `settingsTransfer.policy.${v}`,
    overwriteUpload: (v) => `settingsTransfer.policy.${v}`,
    auth: (v) => `profile.auth${v.charAt(0).toUpperCase()}${v.slice(1)}`,
  };

  /** Values that mean "not set" compare equal */
  const norm = (v: unknown): unknown => (v === undefined || v === "" || v === false || (Array.isArray(v) && !v.length) ? null : v);
  const scalar = (v: unknown): boolean => v === null || typeof v !== "object";
  const fmt = (v: unknown): string =>
    typeof v === "boolean" ? t(v ? "history.on" : "history.off") : v === null || v === undefined || v === "" ? t("history.emptyValue") : String(v);

  /** Fields that differ between the current state and the restored one; labels from the matching form (`prefix.key`) */
  function rows(now: object, then: object, prefix: string, hide: boolean): Row[] {
    const a = now as Record<string, unknown>;
    const b = then as Record<string, unknown>;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .filter((k) => k !== "id" && JSON.stringify(norm(a[k])) !== JSON.stringify(norm(b[k])))
      .map((k) => {
        const key = LABELS[k] ?? `${prefix}.${k}`;
        const label = has(key) ? t(key) : k;
        if ((hide && HIDDEN.test(k)) || !scalar(norm(a[k])) || !scalar(norm(b[k]))) return { key: k, label };
        const value = (v: unknown): string => {
          // An unset flag next to a set one is off, not empty
          if (v === undefined && typeof (a[k] ?? b[k]) === "boolean") return t("history.off");
          if (k === "jumpProfileId" && typeof v === "string") return app.profiles.find((p) => p.id === v)?.name ?? v;
          const key = typeof v === "string" && VALUES[k]?.(v);
          return key && has(key) ? t(key) : fmt(v);
        };
        return { key: k, label, from: value(a[k]), to: value(b[k]) };
      });
  }

  const body = $derived.by(() => {
    const r = event?.restore;
    if (!r || r.kind === "fileVersion") return null;
    if (r.kind === "settings") {
      const now = $state.snapshot(settings);
      const keep = Object.fromEntries(QUIET_SETTINGS.map((k) => [k, now[k]]));
      // What restore() will apply: the old values over the current ones, validated
      return { text: t("history.sum.settings"), rows: rows(now, parseSettings({ ...now, ...r.before, ...keep }), "settings", false) };
    }
    if (r.kind === "profileEdit") {
      const p = app.profiles.find((x) => x.id === r.before.id);
      return { text: t("history.sum.profileEdit", { name: r.before.name }), rows: p ? rows(profileInput(p), r.before, "profile", true) : [] };
    }
    if (r.kind === "snippet" || r.kind === "snippetEdit") {
      const s = r.kind === "snippet" ? r.snippet : r.before;
      const cur = app.snippets.find((x) => x.id === s.id);
      return {
        text: t(r.kind === "snippet" ? "history.sum.snippet" : "history.sum.snippetEdit", { name: s.name }),
        rows: cur ? rows({ name: cur.name, execute: cur.execute }, { name: s.name, execute: s.execute }, "snippets", false) : [],
        current: cur?.command,
        restored: s.command,
      };
    }
    if (r.kind === "groups") {
      const to = new Map<string | null, number>();
      for (const m of r.moves) if (app.profiles.some((p) => p.id === m.id)) to.set(m.group, (to.get(m.group) ?? 0) + 1);
      return {
        lines: [...to].map(([group, count]) => t("history.sum.groups", { count, name: group ?? t("history.noGroup") })),
      };
    }
    if (r.kind === "tab") return { text: t("history.sum.tab", { name: r.snapshot.title }), target: event?.target };
    return { text: t("history.sum.profile", { name: event?.label ?? "" }), target: event?.target };
  });
</script>

{#if event?.restore?.kind === "fileVersion"}
  <FileRestoreDialog bind:open {event} {onclose} />
{:else}
  <ConfirmDialog
    bind:open
    title={t("history.confirmTitle")}
    action={t("history.restore")}
    variant="primary"
    width={body?.current !== undefined && body.restored !== undefined && body.current !== body.restored ? "max-w-3xl" : undefined}
    {onconfirm}
    {onclose}
  >
    {#if body}
      <div class="space-y-2 text-fg-2">
        {#if body.text}<p dir="auto">{body.text}</p>{/if}
        {#if body.target}<p class="break-all font-mono text-xs" dir="ltr">{body.target}</p>{/if}
        {#each body.lines ?? [] as line (line)}<p dir="auto">{line}</p>{/each}
        {#if body.rows}
          {#if body.rows.length}
            <ul class="space-y-1 text-xs">
              {#each body.rows as row (row.key)}
                <li>
                  <span class="font-medium text-fg">{row.label}</span>:
                  {#if row.from === undefined}
                    <span class="text-muted">{t("history.changed")}</span>
                  {:else}
                    <span dir="auto">{row.from}</span>
                    <!-- Points from the old value to the new one in either reading direction -->
                    <span class="inline-block rtl:-scale-x-100">→</span>
                    <span dir="auto">{row.to}</span>
                  {/if}
                </li>
              {/each}
            </ul>
          {:else if body.restored === undefined || body.current === body.restored}
            <p class="text-xs text-muted">{t("history.sum.noChanges")}</p>
          {/if}
        {/if}
        {#if body.restored !== undefined && body.current !== body.restored}
          {#if body.current !== undefined}
            <DiffView before={body.current} after={body.restored} beforeLabel={t("history.current")} afterLabel={t("history.afterRestore")} />
          {:else}
            <p class="text-xs font-medium text-fg">{t("history.afterRestore")}</p>
            <pre class="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md border border-line bg-page p-2 font-mono text-xs" dir="ltr">{body.restored}</pre>
          {/if}
        {/if}
      </div>
    {/if}
  </ConfirmDialog>
{/if}
