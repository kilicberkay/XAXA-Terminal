<script lang="ts">
  import { api } from "../lib/api";
  import { t } from "../lib/i18n.svelte";
  import { forceRefreshRepo } from "../lib/projects.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import Modal from "./Modal.svelte";

  /** Creates a branch at the current commit and switches to it; uncommitted changes come along, as with git checkout -b */
  let {
    root,
    distro,
    name,
    base,
    onclose,
  }: { root: string; distro: string | null; name: string; base: string; onclose: () => void } = $props();

  const uid = $props.id();
  let open = $state(true);
  let branch = $state("");
  let busy = $state(false);
  let error = $state("");

  async function create(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    const target = branch.trim();
    if (busy || !target) return;
    busy = true;
    error = "";
    try {
      await api.gitCheckout(root, distro, target, true);
      busy = false;
      open = false;
      toast(t("git.branchCreated", { name, branch: target }), "success");
      forceRefreshRepo(root, distro);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Modal bind:open title={t("git.branchName")} onBeforeClose={() => !busy} {onclose}>
  <form id="{uid}-form" onsubmit={create} novalidate>
    <label class="label" for="{uid}-branch">{t("git.branchField")}</label>
    <input
      id="{uid}-branch"
      class="field font-mono"
      dir="ltr"
      bind:value={branch}
      spellcheck="false"
      autocomplete="off"
      autocapitalize="off"
      aria-invalid={!!error}
      aria-describedby={error ? `${uid}-err` : `${uid}-base`}
    />
    {#if error}<p id="{uid}-err" class="field-error" role="alert">{error}</p>{/if}
    <p id="{uid}-base" class="help">{name} · {t("git.base")}: <span class="font-mono" dir="ltr">{base}</span></p>
  </form>
  {#snippet footer()}
    <button type="button" class="btn" disabled={busy} onclick={() => (open = false)}>{t("common.cancel")}</button>
    <button type="submit" form="{uid}-form" class="btn btn-primary" disabled={busy || !branch.trim()}>{t("git.create")}</button>
  {/snippet}
</Modal>
