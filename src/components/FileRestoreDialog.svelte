<script lang="ts">
  import { save as saveDialog } from "@tauri-apps/plugin-dialog";
  import { untrack } from "svelte";
  import { api, type FileVersion } from "../lib/api";
  import { app, connTarget, profileConnection } from "../lib/app.svelte";
  import { readFileState, restoreFile, writesInPlace, type FileSeen } from "../lib/fileEdits";
  import type { HistoryEvent } from "../lib/history.svelte";
  import { t } from "../lib/i18n.svelte";
  import { copyText, errorText, toast } from "../lib/toast.svelte";
  import { isFileProtocol, type FileProtocol } from "./fm/capabilities";
  import DiffView from "./fm/DiffView.svelte";
  import Modal from "./Modal.svelte";

  let {
    open = $bindable(false),
    event,
    onclose,
  }: {
    open?: boolean;
    /** A history entry with a fileVersion restore */
    event: HistoryEvent | null;
    onclose?: () => void;
  } = $props();

  const uid = $props.id();
  let version = $state<FileVersion | null>(null);
  let connId = $state<string | null>(null);
  /** The server file as the user reviews it */
  let seen = $state<FileSeen | null>(null);
  /** Why it cannot be restored on the server; the version can still be saved locally or copied */
  let blocked = $state("");
  let loading = $state(false);
  /** The file changed after the dialog read it: the comparison was refreshed */
  let refreshed = $state(false);
  let busy = $state(false);
  let password = $state("");
  let sudoError = $state("");
  let gen = 0;

  const onServer = (v: FileVersion): (FileVersion & { protocol: FileProtocol }) | null =>
    isFileProtocol(v.protocol) ? { ...v, protocol: v.protocol } : null;
  const warn = "rounded-lg border border-warn-line bg-warn-soft p-2 text-xs text-warn-fg";

  $effect(() => {
    if (open && event) untrack(() => void load(event));
  });

  /** Reads the version, connects (the profile's open connection, else a new one) and reads the server file */
  async function load(e: HistoryEvent): Promise<void> {
    const g = ++gen;
    version = connId = seen = null;
    blocked = password = sudoError = "";
    refreshed = busy = false;
    if (e.restore?.kind !== "fileVersion") return;
    loading = true;
    try {
      const v = await api.versionsGet(e.restore.versionId);
      if (g !== gen) return;
      version = v;
      const server = onServer(v);
      const profileId = v.profileId;
      if (!server || !profileId || !app.profiles.some((p) => p.id === profileId)) {
        blocked = t("history.file.noProfile");
        return;
      }
      const c = await profileConnection(profileId);
      if (g !== gen) return;
      if (!c) {
        blocked = t("history.file.noConnection");
        return;
      }
      // The profile was edited after the save: writing through it would put the version on another server
      const target = connTarget(c);
      if (target !== v.host) {
        blocked = t("history.file.otherServer", { target });
        return;
      }
      connId = c;
      seen = await readFileState(server, c);
    } catch (err) {
      if (g === gen) blocked = version ? t("history.file.readFailed", { error: errorText(err) }) : errorText(err);
    } finally {
      if (g === gen) loading = false;
    }
  }

  async function confirm(): Promise<void> {
    const v = version && onServer(version);
    if (busy || !v || !connId || !seen || !event) return;
    // Closed meanwhile: the dialog may already show another restore
    const g = gen;
    busy = true;
    sudoError = "";
    try {
      if (await restoreFile(event, v, connId, seen, password)) {
        if (g === gen) open = false;
        return;
      }
      if (g !== gen) return;
      // Written by someone else while the user was reviewing: show the new state and ask again
      const now = await readFileState(v, connId);
      if (g !== gen) return;
      seen = now;
      refreshed = true;
    } catch (err) {
      const key = String(err).split("|", 1)[0];
      if (key === "err.sftp.sudoAuth" && g === gen) sudoError = errorText(err);
      else toast(errorText(err), "error");
    } finally {
      if (g === gen) busy = false;
    }
  }

  async function saveLocal(v: FileVersion): Promise<void> {
    try {
      const path = await saveDialog({ title: t("history.file.saveLocal"), defaultPath: v.path.slice(v.path.lastIndexOf("/") + 1) || undefined });
      if (!path) return;
      await api.fsWriteText(path, v.before);
      toast(t("history.file.savedLocal"), "success");
    } catch (err) {
      toast(errorText(err), "error");
    }
  }
</script>

<Modal
  bind:open
  title={t("history.confirmTitle")}
  width="max-w-4xl"
  describedby="{uid}-body"
  onclose={() => {
    gen++;
    onclose?.();
  }}
>
  <!-- The height the comparison needs, from the start: the dialog does not grow when it is there -->
  <div id="{uid}-body" class="min-h-[min(60vh+7rem,90vh-9rem)] space-y-2 text-fg-2">
    <p dir="auto">{t("history.sum.file", { name: event?.label ?? "" })}</p>
    {#if event?.target}<p class="break-all font-mono text-xs" dir="ltr">{event.target}</p>{/if}
    {#if loading}
      <p role="status" class="text-xs text-muted">{t("history.file.loading")}</p>
    {:else if blocked}
      <p role="alert" class={warn}>{blocked}</p>
      {#if version}
        <!-- What "Copy content" / "Save as local file…" keep, since there is no diff to show it -->
        <p id="{uid}-content" class="pt-1 text-xs text-muted">{t("history.file.content")}</p>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <pre
          tabindex="0"
          role="region"
          aria-labelledby="{uid}-content"
          class="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-md border border-line bg-page p-2 font-mono text-xs text-fg"
          dir="auto">{version.before}</pre>
      {/if}
    {:else if seen && version}
      {#if refreshed}<p role="alert" class={warn}>{t("history.file.refreshed")}</p>{/if}
      {#if seen.state === "changed"}
        <p class={warn}>{t("history.file.changed")}</p>
      {:else if seen.state === "missing"}
        <p class={warn}>{t("history.file.missing")}</p>
      {:else if seen.state === "unreadable"}
        <p class={warn}>{t("history.file.unreadable")}</p>
      {/if}
      {#if writesInPlace(version)}<p class="text-xs text-muted">{t("history.file.inPlace")}</p>{/if}
      {#if seen.state !== "unreadable"}
        <DiffView before={seen.current ?? ""} after={version.before} beforeLabel={t("history.current")} afterLabel={t("history.afterRestore")} />
      {/if}
      {#if version.sudo}
        <label class="block pt-1 text-xs">
          <span class="mb-1 block text-fg">{t("history.file.sudoPassword")}</span>
          <input type="password" class="field field-sm w-56" bind:value={password} autocomplete="off" disabled={busy} />
        </label>
        {#if sudoError}<p role="alert" class="text-xs text-danger">{sudoError}</p>{/if}
      {/if}
    {/if}
  </div>
  {#snippet footer()}
    <!-- Keeping the version without restoring it: set apart from the Cancel / Restore decision -->
    {#if version}
      {@const v = version}
      <div class="me-auto flex flex-wrap gap-2">
        <button type="button" class="btn" onclick={() => void copyText(v.before, t("history.file.copied"), "app")}>{t("history.file.copy")}</button>
        <button type="button" class="btn" onclick={() => void saveLocal(v)}>{t("history.file.saveLocal")}</button>
      </div>
    {/if}
    <!-- svelte-ignore a11y_autofocus -->
    <button type="button" class="btn" autofocus onclick={() => (open = false)}>{t("common.cancel")}</button>
    <button type="button" class="btn btn-primary" disabled={!seen || loading || busy} onclick={() => void confirm()}>{t("history.restore")}</button>
  {/snippet}
</Modal>
