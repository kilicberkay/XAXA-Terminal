<script lang="ts">
  import { onDestroy } from "svelte";
  import { api, type FileEntry } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import { errorText, toast } from "../../lib/toast.svelte";
  import Modal from "../Modal.svelte";
  import { parseOctal, toOctal } from "./util";

  let {
    open = $bindable(false),
    connId,
    ftp = false,
    entries,
    ondone,
  }: { open?: boolean; connId: string; ftp?: boolean; entries: FileEntry[]; ondone: () => void } = $props();

  const WHO = ["fmChmod.owner", "fmChmod.group", "fmChmod.other"];
  const WHAT = ["fmChmod.read", "fmChmod.write", "fmChmod.execute"];

  let mode = $state(0o644);
  let octal = $state("644");
  let recursive = $state(false);
  // FTP'de (SITE CHMOD) özyinelemeli uygulama yok
  const hasDir = $derived(!ftp && entries.some((e) => e.kind === "dir"));
  const valid = $derived(parseOctal(octal) !== null);
  let destroyed = false;
  onDestroy(() => {
    destroyed = true;
  });

  $effect(() => {
    if (!open) return;
    const m = (entries[0]?.perms ?? 0o644) & 0o7777;
    mode = m;
    octal = toOctal(m);
    recursive = false;
  });

  const bit = (who: number, what: number) => 1 << (8 - (who * 3 + what));

  function toggle(b: number, on: boolean) {
    mode = on ? mode | b : mode & ~b;
    octal = toOctal(mode);
  }

  function onOctal() {
    const m = parseOctal(octal);
    if (m !== null) mode = m;
  }

  async function apply(e: SubmitEvent) {
    e.preventDefault();
    if (!valid) return;
    const targetConn = connId;
    const targetFtp = ftp;
    const targetMode = mode;
    const targetRecursive = recursive && hasDir;
    const targets = [...entries];
    open = false;
    for (const en of targets) {
      try {
        if (targetFtp) await api.ftpChmod(targetConn, en.path, targetMode);
        else await api.sftpChmod(targetConn, en.path, targetMode, targetRecursive && en.kind === "dir" ? true : undefined);
      } catch (err) {
        toast(`${en.name}: ${errorText(err)}`, "error");
      }
    }
    if (!destroyed) ondone();
  }
</script>

<Modal bind:open title={t("fmChmod.title")}>
  <form id="chmod-form" onsubmit={apply} class="space-y-3">
    <p class="truncate font-mono text-xs text-muted" dir="ltr" title={entries.map((e) => e.path).join("\n")}>
      {entries.length === 1 ? entries[0].path : t("fm.itemCount", { count: entries.length })}
    </p>
    <div class="overflow-hidden rounded-lg border border-line">
      <table class="table table-dense">
        <thead class="bg-wash">
          <tr>
            <th><span class="sr-only">{t("fmChmod.who")}</span></th>
            {#each WHAT as w (w)}<th scope="col" class="text-center">{t(w)}</th>{/each}
          </tr>
        </thead>
        <tbody>
          {#each WHO as who, wi (who)}
            <tr>
              <th scope="row" class="h-9 text-start text-sm font-medium text-fg-2">{t(who)}</th>
              {#each WHAT as what, ti (what)}
                {@const b = bit(wi, ti)}
                <td class="text-center">
                  <input
                    type="checkbox"
                    class="align-middle"
                    aria-label={t("fmChmod.cell", { who: t(who), what: t(what) })}
                    checked={(mode & b) !== 0}
                    onchange={(e) => toggle(b, e.currentTarget.checked)}
                  />
                </td>
              {/each}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    <div>
      <label class="label" for="chmod-octal">{t("fmChmod.octal")}</label>
      <input
        id="chmod-octal"
        class="field w-28 font-mono"
        bind:value={octal}
        oninput={onOctal}
        maxlength="4"
        dir="ltr"
        aria-invalid={!valid}
        {@attach (el: HTMLInputElement) => void requestAnimationFrame(() => (el.focus(), el.select()))}
      />
      {#if valid}
        <p class="help">{t("fmChmod.help")}</p>
      {:else}
        <p class="field-error" role="alert">{t("fmChmod.invalid")}</p>
      {/if}
    </div>
    {#if hasDir}
      <label class="check">
        <input type="checkbox" bind:checked={recursive} />
        {t("fmChmod.recursive")}
      </label>
    {/if}
  </form>
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => (open = false)}>{t("fm.cancel")}</button>
    <button type="submit" form="chmod-form" class="btn btn-primary" disabled={!valid}>{t("fmChmod.apply")}</button>
  {/snippet}
</Modal>
