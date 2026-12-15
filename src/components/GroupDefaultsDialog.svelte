<script lang="ts">
  import { untrack } from "svelte";
  import { api } from "../lib/api";
  import { app, loadProfiles, profileTarget } from "../lib/app.svelte";
  import { creds } from "../lib/credentials.svelte";
  import { t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import Modal from "./Modal.svelte";

  let { group, onclose }: { group: string; onclose: () => void } = $props();

  const saved = untrack(() => creds.groupDefaults[group] ?? {});
  let open = $state(true);
  let busy = $state(false);
  let f = $state({
    username: saved.username ?? "",
    identityId: saved.identityId ?? "",
    jumpProfileId: saved.jumpProfileId ?? "",
    keepaliveSecs: (saved.keepaliveSecs ?? null) as number | null,
  });
  const jumpOptions = $derived(app.profiles.filter((p) => (p.protocol ?? "ssh") === "ssh"));
  const keepaliveError = $derived(
    f.keepaliveSecs == null || f.keepaliveSecs === 0 || (Number.isInteger(f.keepaliveSecs) && f.keepaliveSecs >= 5 && f.keepaliveSecs <= 3600)
      ? ""
      : t("profile.keepaliveRange"),
  );

  async function save(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (keepaliveError || busy) return;
    busy = true;
    try {
      await api.groupDefaultsSet(group, {
        username: f.username.trim() || null,
        identityId: f.identityId || null,
        jumpProfileId: f.jumpProfileId || null,
        keepaliveSecs: f.keepaliveSecs,
      });
      await loadProfiles();
      toast(t("sidebar.groupDefaultsSaved", { name: group }), "success");
      open = false;
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      busy = false;
    }
  }
</script>

<Modal bind:open title={t("sidebar.groupDefaultsTitle", { name: group })} {onclose} describedby="gd-help">
  <form id="group-defaults-form" class="space-y-4" onsubmit={save} novalidate>
    <p id="gd-help" class="help mt-0">{t("sidebar.groupDefaultsHelp")}</p>
    <div>
      <label class="label" for="gd-identity">{t("profile.identity")}</label>
      <select id="gd-identity" class="field" bind:value={f.identityId}>
        <option value="">{t("profile.identityNone")}</option>
        {#each creds.identities as i (i.id)}
          <option value={i.id}>{i.name} ({i.username})</option>
        {/each}
      </select>
    </div>
    <div>
      <label class="label" for="gd-user">{t("profile.username")}</label>
      <input id="gd-user" class="field font-mono" dir="ltr" bind:value={f.username} disabled={!!f.identityId} spellcheck="false" autocomplete="off" />
    </div>
    <div>
      <label class="label" for="gd-jump">{t("profile.jump")}</label>
      <select id="gd-jump" class="field" bind:value={f.jumpProfileId}>
        <option value="">{t("profile.jumpNone")}</option>
        {#each jumpOptions as p (p.id)}
          <option value={p.id}>{p.name} ({profileTarget(p)})</option>
        {/each}
      </select>
    </div>
    <div>
      <label class="label" for="gd-keepalive">{t("profile.keepaliveSecs")}</label>
      <input
        id="gd-keepalive"
        class="field w-36 font-mono text-xs"
        dir="ltr"
        type="number"
        min="0"
        max="3600"
        placeholder="30"
        bind:value={f.keepaliveSecs}
        aria-invalid={!!keepaliveError}
        aria-describedby={keepaliveError ? "gd-keepalive-err" : undefined}
      />
      {#if keepaliveError}<p id="gd-keepalive-err" class="field-error" role="alert">{keepaliveError}</p>{/if}
    </div>
  </form>

  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (open = false)}>{t("common.cancel")}</button>
    <button type="submit" form="group-defaults-form" class="btn btn-primary" disabled={busy}>{t("common.save")}</button>
  {/snippet}
</Modal>
