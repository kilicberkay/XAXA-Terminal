<script lang="ts">
  import { onDestroy } from "svelte";
  import { api, type FileEntry } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import { errorText, toast, toastFailures } from "../../lib/toast.svelte";
  import Modal from "../Modal.svelte";
  import { parseOctal, toOctal } from "./util";

  let {
    open = $bindable(false),
    connId,
    ftp = false,
    entries,
    onstart,
    run,
    ondone,
  }: {
    open?: boolean;
    connId: string;
    ftp?: boolean;
    entries: FileEntry[];
    /** The pane shows the progress: number of items, then `run` around each one with the id for its commands */
    onstart?: (count: number) => void;
    run?: (work: (opId?: string) => Promise<void>) => Promise<void>;
    ondone: () => void;
  } = $props();

  const WHO = ["fmChmod.owner", "fmChmod.group", "fmChmod.other"];
  const WHAT = ["fmChmod.read", "fmChmod.write", "fmChmod.execute"];

  let mode = $state(0o644);
  let octal = $state("644");
  let modeChanged = false;
  /** The first item's special bits when the dialog opened; untouched special bits stay per item */
  let startSpecial = 0;
  let specialChanged = false;
  let recursive = $state(false);
  // Owner/group as numeric ids (SFTP has no names); empty = unchanged. FTP cannot change ownership.
  let uid = $state("");
  let gid = $state("");
  let startUid = "";
  let startGid = "";
  const idOk = (v: string) => v.trim() === "" || (/^\d{1,10}$/.test(v.trim()) && Number(v.trim()) <= 0xfffffffe);
  const ownerValid = $derived(idOk(uid) && idOk(gid));
  // FTP (SITE CHMOD) has no recursive apply
  const hasDir = $derived(!ftp && entries.some((e) => e.kind === "dir"));
  const valid = $derived(parseOctal(octal) !== null);
  let destroyed = false;
  onDestroy(() => {
    destroyed = true;
  });

  $effect(() => {
    if (!open) return;
    // The first item's full mode (including setuid/setgid/sticky); masking it for multiple items
    // made Apply silently clear those bits even when the user changed nothing.
    const m = (entries[0]?.perms ?? 0o644) & 0o7777;
    mode = m;
    octal = toOctal(m);
    modeChanged = false;
    startSpecial = m & 0o7000;
    specialChanged = false;
    recursive = false;
    // Prefilled only when every item has the same id
    const same = (k: "uid" | "gid") => {
      const v = entries[0]?.[k];
      return v != null && entries.every((e) => e[k] === v) ? String(v) : "";
    };
    uid = startUid = same("uid");
    gid = startGid = same("gid");
  });

  const bit = (who: number, what: number) => 1 << (8 - (who * 3 + what));

  function toggle(b: number, on: boolean) {
    mode = on ? mode | b : mode & ~b;
    octal = toOctal(mode);
    modeChanged = true;
  }

  function onOctal() {
    const m = parseOctal(octal);
    if (m !== null) {
      mode = m;
      specialChanged = (m & 0o7000) !== startSpecial;
      modeChanged = true;
    }
  }

  async function apply(e: SubmitEvent) {
    e.preventDefault();
    if (!valid || !ownerValid) return;
    const targetConn = connId;
    const targetFtp = ftp;
    const targetMode = mode;
    const targetSpecialChanged = specialChanged;
    const targetRecursive = recursive && hasDir;
    // Untouched setuid/setgid/sticky bits stay with each item; only the rwx bits follow the dialog
    const modeFor = (en: FileEntry) =>
      targetSpecialChanged ? targetMode : (targetMode & 0o777) | ((en.perms ?? 0) & 0o7000);
    const targets = [...entries];
    const newUid = !targetFtp && uid.trim() !== startUid ? (uid.trim() === "" ? null : Number(uid.trim())) : null;
    const newGid = !targetFtp && gid.trim() !== startGid ? (gid.trim() === "" ? null : Number(gid.trim())) : null;
    const ownerChanged = newUid !== null || newGid !== null;
    const applyMode = !ownerChanged || modeChanged;
    open = false;
    const failed: string[] = [];
    let stopped = false;
    const applyOne = async (en: FileEntry, opId?: string) => {
      if (applyMode) {
        const applyTo = modeFor(en);
        if (targetFtp) await api.ftpChmod(targetConn, en.path, applyTo);
        else await api.sftpChmod(targetConn, en.path, applyTo, targetRecursive && en.kind === "dir" ? true : undefined, opId);
      }
      if (ownerChanged)
        await api.sftpChown(targetConn, en.path, newUid, newGid, targetRecursive && en.kind === "dir", opId);
    };
    const runOne = run ?? ((work: (opId?: string) => Promise<void>) => work());
    onstart?.(targets.length);
    for (const en of targets) {
      try {
        await runOne((opId) => applyOne(en, opId));
      } catch (err) {
        if (err === "err.sftp.cancelled") stopped = true;
        else failed.push(`${en.name}: ${errorText(err)}`);
      }
    }
    toastFailures(failed, targets.length);
    // A single item needs no toast: the refreshed list shows its new permissions
    if (!failed.length && !stopped && targets.length > 1) toast(t("fmChmod.changedCount", { count: targets.length }), "success");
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
    <div class="grid grid-cols-2 gap-x-3">
      <div>
        <label class="label" for="chmod-uid">{t("fmChmod.ownerId")}</label>
        <input id="chmod-uid" class="field font-mono" inputmode="numeric" dir="ltr" bind:value={uid} aria-invalid={!idOk(uid)} disabled={ftp} />
      </div>
      <div>
        <label class="label" for="chmod-gid">{t("fmChmod.groupId")}</label>
        <input id="chmod-gid" class="field font-mono" inputmode="numeric" dir="ltr" bind:value={gid} aria-invalid={!idOk(gid)} disabled={ftp} />
      </div>
      {#if ftp}
        <p class="help col-span-2">{t("fmChmod.ownerFtp")}</p>
      {:else if !ownerValid}
        <p class="field-error col-span-2" role="alert">{t("fmChmod.ownerInvalid")}</p>
      {:else}
        <p class="help col-span-2">{t("fmChmod.ownerHelp")}</p>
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
    <button type="button" class="btn" onclick={() => (open = false)}>{t("common.cancel")}</button>
    <button type="submit" form="chmod-form" class="btn btn-primary" disabled={!valid || !ownerValid}>{t("fmChmod.apply")}</button>
  {/snippet}
</Modal>
