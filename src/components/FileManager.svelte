<script lang="ts">
  import { isTauri } from "@tauri-apps/api/core";
  import { getCurrentWebview } from "@tauri-apps/api/webview";
  import { open as openDialog } from "@tauri-apps/plugin-dialog";
  import { onMount, untrack } from "svelte";
  import { api } from "../lib/api";
  import { rich, t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import { enqueue, type TransferDirection } from "../lib/transfers.svelte";
  import ExternalEditList from "./fm/ExternalEditList.svelte";
  import FilePane from "./fm/FilePane.svelte";
  import TransferList from "./fm/TransferList.svelte";
  import { baseName, isSafeName, joinPath } from "./fm/util";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let {
    connId,
    layout,
    followPath = null,
    onCd = null,
  }: {
    connId: string;
    layout: "dual" | "single";
    /** Terminalin geçerli dizini: değiştikçe uzak panel oraya gider (elle gezinme bir sonraki değişikliği engellemez) */
    followPath?: string | null;
    /** Verilirse uzak bağlam menüsünde "Terminalde buraya git" çıkar */
    onCd?: ((path: string) => void) | null;
  } = $props();

  type Source = { path: string; name: string };

  let localPane: ReturnType<typeof FilePane> | undefined = $state();
  let remotePane: ReturnType<typeof FilePane> | undefined = $state();
  let localPath = $state("");
  let remotePath = $state("");
  let remoteBox: HTMLElement | undefined = $state();

  $effect(() => {
    const p = followPath;
    if (!remotePane || !p?.startsWith("/")) return;
    if (p !== untrack(() => remotePath)) remotePane.navigateTo(p);
  });

  // --- Üzerine yazma sorusu ---
  let ow = $state<{ name: string; all: boolean; resolve: (r: { ok: boolean; all: boolean }) => void } | null>(null);
  let owOpen = $state(false);

  function askOverwrite(name: string): Promise<{ ok: boolean; all: boolean }> {
    return new Promise((resolve) => {
      ow = { name, all: false, resolve };
      owOpen = true;
    });
  }

  function answer(ok: boolean) {
    const cur = ow;
    ow = null;
    owOpen = false;
    cur?.resolve({ ok, all: cur.all });
  }

  async function transfer(direction: TransferDirection, sources: Source[], targetDir: string) {
    if (!sources.length) return;
    if (!targetDir) return toast(t("fm.noTargetDir"), "error");
    let existing: Set<string>;
    try {
      const list = direction === "upload" ? await api.sftpList(connId, targetDir) : await api.fsList(targetDir);
      existing = new Set(list.map((e) => e.name));
    } catch (e) {
      return toast(`${targetDir}: ${errorText(e)}`, "error");
    }
    let decideAll: boolean | null = null;
    for (const s of sources) {
      // Sunucudan gelen ad yerel yola eklenir: "../" gibi adlar reddedilir
      if (!isSafeName(s.name)) {
        toast(t("fm.invalidNameSkipped", { name: s.name }), "error");
        continue;
      }
      if (existing.has(s.name)) {
        let ok = decideAll;
        if (ok === null) {
          const r = await askOverwrite(s.name);
          ok = r.ok;
          if (r.all) decideAll = r.ok;
        }
        if (!ok) continue;
      }
      enqueue(
        { connId, direction, from: s.path, to: joinPath(targetDir, s.name), name: s.name },
        () => (direction === "upload" ? remotePane : localPane)?.refresh(),
      );
    }
  }

  const upload = (sources: Source[]) => transfer("upload", sources, remotePath);

  async function download(sources: Source[]) {
    if (layout === "dual") return transfer("download", sources, localPath);
    try {
      const dest = await openDialog({ directory: true, title: t("fm.pickDownloadDir") });
      if (dest) await transfer("download", sources, dest);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function pickUpload(directory: boolean) {
    try {
      const picked = directory
        ? await openDialog({ directory: true, title: t("fm.pickUploadDir") })
        : await openDialog({ multiple: true, title: t("fm.pickUploadFiles") });
      const paths = picked === null ? [] : Array.isArray(picked) ? picked : [picked];
      await upload(paths.map((p) => ({ path: p, name: baseName(p) })));
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function onDropFrom(from: "local" | "remote") {
    if (from === "local") void upload(localPane?.getSelected() ?? []);
    else void download(remotePane?.getSelected() ?? []);
  }

  // İşletim sisteminden uzak panele dosya bırakma (yalnızca Tauri içinde)
  onMount(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let destroyed = false;
    getCurrentWebview()
      .onDragDropEvent(({ payload: p }) => {
        if (p.type !== "drop" || !p.paths.length || !remoteBox) return;
        const r = remoteBox.getBoundingClientRect();
        const { x, y } = p.position.toLogical(window.devicePixelRatio);
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)
          void upload(p.paths.map((path) => ({ path, name: baseName(path) })));
      })
      .then(
        (fn) => (destroyed ? fn() : (unlisten = fn)),
        (e) => console.error("Sürükle-bırak dinlenemedi:", e),
      );
    return () => {
      destroyed = true;
      unlisten?.();
    };
  });
</script>

<div class="flex h-full min-h-0 flex-col bg-page">
  {#if layout === "dual"}
    <div class="flex min-h-0 flex-1 gap-px bg-line">
      <div class="min-w-0 flex-1">
        <FilePane bind:this={localPane} bind:path={localPath} side="local" {connId} ontransfer={upload} ondropfrom={onDropFrom} />
      </div>
      <div class="flex w-16 shrink-0 flex-col items-center justify-center gap-2 bg-surface px-1.5">
        <button
          type="button"
          class="btn h-auto w-full flex-col gap-1 px-1 py-2 text-[11px]"
          title={t("fm.uploadSelectionTitle")}
          onclick={() => upload(localPane?.getSelected() ?? [])}
        >
          <Icon name="arrow-right" size={14} class="rtl:-scale-x-100" /> {t("fm.upload")}
        </button>
        <button
          type="button"
          class="btn h-auto w-full flex-col gap-1 px-1 py-2 text-[11px]"
          title={t("fm.downloadSelectionTitle")}
          onclick={() => download(remotePane?.getSelected() ?? [])}
        >
          <Icon name="arrow-left" size={14} class="rtl:-scale-x-100" /> {t("fm.download")}
        </button>
      </div>
      <div class="min-w-0 flex-1" bind:this={remoteBox}>
        <FilePane
          bind:this={remotePane}
          bind:path={remotePath}
          side="remote"
          {connId}
          ontransfer={download}
          onupload={pickUpload}
          ondropfrom={onDropFrom}
          oncd={onCd}
        />
      </div>
    </div>
  {:else}
    <div class="min-h-0 flex-1" bind:this={remoteBox}>
      <FilePane
        bind:this={remotePane}
        bind:path={remotePath}
        side="remote"
        {connId}
        compact
        ontransfer={download}
        onupload={pickUpload}
        oncd={onCd}
      />
    </div>
  {/if}
  <ExternalEditList {connId} />
  <TransferList {connId} />
</div>

<Modal bind:open={owOpen} title={t("fm.overwriteTitle")} onclose={() => ow && answer(false)}>
  {#if ow}
    <p class="mb-3 text-fg-2">
      {#each rich("fm.overwriteText", { name: ow.name }) as s}{#if s.tag === "b"}<strong
            class="font-mono font-medium break-all text-fg-strong"
            dir="auto">{s.text}</strong
          >{:else}{s.text}{/if}{/each}
    </p>
    <label class="check">
      <input type="checkbox" bind:checked={ow.all} />
      {t("fm.overwriteApplyAll")}
    </label>
  {/if}
  {#snippet footer()}
    <button type="button" class="btn" onclick={() => answer(false)}>{t("fm.skip")}</button>
    <button type="button" class="btn btn-danger" onclick={() => answer(true)}>{t("fm.overwrite")}</button>
  {/snippet}
</Modal>
