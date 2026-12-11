<script lang="ts">
  import { onMount } from "svelte";
  import type { UnlistenFn } from "@tauri-apps/api/event";
  import { api, onVncClipboard } from "../lib/api";
  import { app, attachDesktopFrameSink, connectRdpTab, connectVncTab, tabStatus, type Tab } from "../lib/app.svelte";
  import { isRtl, t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import { codeToRdpScancode, RDP_CTRL_ALT_DEL, RDP_SUPER, type RdpScancode } from "../lib/rdpScancodes";
  import {
    decodeVncFrame,
    domButtonsToVncMask,
    keyEventToKeysym,
    mapCanvasPoint,
    XK_ALT_L,
    XK_CTRL_L,
    XK_DELETE,
    XK_SUPER_L,
  } from "../lib/vncKeys";
  import ContextMenu, { type MenuItem } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";

  let { tab }: { tab: Tab } = $props();

  let rootEl: HTMLDivElement | undefined = $state();
  let canvasEl: HTMLCanvasElement | undefined = $state();
  let scaleMode = $state<"fit" | "1:1">("fit");
  let viewOnly = $state(false);
  let fullscreen = $state(false);
  let captured = $state(false);
  let keysMenu = $state<{ x: number; y: number; items: MenuItem[]; opener: HTMLElement } | null>(null);

  let fbWidth = $state(0);
  let fbHeight = $state(0);
  const heldKeys = new Set<number>();
  const heldRdpKeys = new Map<string, RdpScancode>();

  const isRdp = $derived(tab.kind === "rdp");
  const status = $derived(tabStatus(tab));
  const connected = $derived(status === "connected" && !!tab.connId);
  const target = $derived.by(() => {
    if (tab.rdpReq) {
      const hostPort = tab.rdpReq.port === 3389 ? tab.rdpReq.host : `${tab.rdpReq.host}:${tab.rdpReq.port}`;
      return tab.rdpReq.username ? `${tab.rdpReq.username}@${hostPort}` : hostPort;
    }
    if (tab.vncReq) {
      return tab.vncReq.port === 5900 ? tab.vncReq.host : `${tab.vncReq.host}:${tab.vncReq.port}`;
    }
    return tab.title;
  });
  const jumpProfileId = $derived(tab.rdpReq?.jumpProfileId ?? tab.vncReq?.jumpProfileId ?? null);
  const jumpProfile = $derived(jumpProfileId ? app.profiles.find((p) => p.id === jumpProfileId) : undefined);
  const profileId = $derived(tab.rdpReq?.profileId ?? tab.vncReq?.profileId ?? null);
  const profile = $derived(profileId ? app.profiles.find((p) => p.id === profileId) : undefined);

  function reconnect(): void {
    void (isRdp ? connectRdpTab(tab) : connectVncTab(tab));
  }

  // Sync initial dimensions & viewOnly from vncMeta when connection establishes
  $effect(() => {
    const meta = tab.vncMeta;
    if (!meta) return;
    if (meta.width > 0 && meta.height > 0 && (fbWidth !== meta.width || fbHeight !== meta.height)) {
      fbWidth = meta.width;
      fbHeight = meta.height;
      if (canvasEl) {
        canvasEl.width = meta.width;
        canvasEl.height = meta.height;
      }
    }
    if (meta.viewOnly !== undefined) {
      viewOnly = meta.viewOnly;
    }
  });

  // The backend drops input too while view-only is on; re-sent for every (re)connected session. A failure is not
  // reported: the UI blocks input either way, and a closing session has nothing left to protect.
  $effect(() => {
    const connId = connected ? tab.connId : null;
    if (!connId) return;
    (isRdp ? api.rdpSetViewOnly : api.vncSetViewOnly)(connId, viewOnly).catch(() => {});
  });

  function applyFrame(data: Uint8Array): void {
    const frame = decodeVncFrame(data);
    if (!frame || !canvasEl) return;
    const ctx = canvasEl.getContext("2d");
    if (!ctx) return;

    if (frame.op === 3) {
      fbWidth = frame.w;
      fbHeight = frame.h;
      canvasEl.width = frame.w;
      canvasEl.height = frame.h;
      if (tab.vncMeta) {
        tab.vncMeta = { ...tab.vncMeta, width: frame.w, height: frame.h };
      }
      return;
    }

    if (frame.op === 1) {
      if (frame.w === 0 || frame.h === 0) return;
      if (canvasEl.width === 0 || canvasEl.height === 0) {
        fbWidth = Math.max(fbWidth, frame.x + frame.w);
        fbHeight = Math.max(fbHeight, frame.y + frame.h);
        canvasEl.width = fbWidth;
        canvasEl.height = fbHeight;
      }
      const img = ctx.createImageData(frame.w, frame.h);
      img.data.set(frame.rgba);
      ctx.putImageData(img, frame.x, frame.y);
      return;
    }

    if (frame.op === 2) {
      if (frame.w === 0 || frame.h === 0) return;
      ctx.drawImage(canvasEl, frame.srcX, frame.srcY, frame.w, frame.h, frame.dstX, frame.dstY, frame.w, frame.h);
    }
  }

  // Subscribe to binary frames from app.svelte.ts
  $effect(() => {
    const id = tab.id;
    const conn = tab.connId;
    if (!conn || !canvasEl) return;
    return attachDesktopFrameSink(id, applyFrame);
  });

  // Listen for remote VNC clipboard updates and fullscreen changes
  onMount(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    if (!isRdp) {
      onVncClipboard((e) => {
        if (!tab.connId || e.connId !== tab.connId) return;
        if (e.text && navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(e.text).catch(() => {});
        }
      }).then(
        (fn) => {
          if (disposed) fn();
          else unlisten = fn;
        },
        () => {},
      );
    }

    const onFsChange = () => {
      fullscreen = !!rootEl && document.fullscreenElement === rootEl;
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => {
      disposed = true;
      try {
        unlisten?.();
      } catch {
        // ignore unlisten errors during teardown
      }
      document.removeEventListener("fullscreenchange", onFsChange);
      releaseHeldKeys();
    };
  });

  function sendPointer(clientX: number, clientY: number, buttons: number, wheelDelta = 0): void {
    if (!connected || !tab.connId || viewOnly || !canvasEl) return;
    const { x, y } = mapCanvasPoint(clientX, clientY, canvasEl.getBoundingClientRect(), fbWidth || canvasEl.width, fbHeight || canvasEl.height);
    if (isRdp) {
      api.rdpPointer(tab.connId, x, y, buttons, wheelDelta).catch(() => {});
    } else {
      api.vncPointer(tab.connId, x, y, buttons).catch(() => {});
    }
  }

  function onMouseMove(e: MouseEvent): void {
    sendPointer(e.clientX, e.clientY, domButtonsToVncMask(e.buttons));
  }

  function onMouseDown(e: MouseEvent): void {
    canvasEl?.focus();
    if (viewOnly) return;
    e.preventDefault();
    sendPointer(e.clientX, e.clientY, domButtonsToVncMask(e.buttons));
  }

  function onMouseUp(e: MouseEvent): void {
    if (viewOnly) return;
    e.preventDefault();
    sendPointer(e.clientX, e.clientY, domButtonsToVncMask(e.buttons));
  }

  function onWheel(e: WheelEvent): void {
    if (!connected || !tab.connId || viewOnly || !canvasEl) return;
    e.preventDefault();
    const base = domButtonsToVncMask(e.buttons);
    const { x, y } = mapCanvasPoint(e.clientX, e.clientY, canvasEl.getBoundingClientRect(), fbWidth || canvasEl.width, fbHeight || canvasEl.height);
    if (isRdp) {
      const wheelDelta = e.deltaY < 0 ? 120 : e.deltaY > 0 ? -120 : 0;
      if (!wheelDelta) return;
      api.rdpPointer(tab.connId, x, y, base, wheelDelta).catch(() => {});
      return;
    }
    let wheelBit = 0;
    if (e.deltaY < 0) wheelBit = 8;
    else if (e.deltaY > 0) wheelBit = 16;
    else if (e.deltaX < 0) wheelBit = 32;
    else if (e.deltaX > 0) wheelBit = 64;
    if (!wheelBit) return;
    api.vncPointer(tab.connId, x, y, base | wheelBit).catch(() => {});
    api.vncPointer(tab.connId, x, y, base).catch(() => {});
  }

  function releaseHeldKeys(): void {
    if (!tab.connId) {
      heldKeys.clear();
      heldRdpKeys.clear();
      return;
    }
    const connId = tab.connId;
    for (const sym of heldKeys) {
      api.vncKey(connId, sym, false).catch(() => {});
    }
    heldKeys.clear();
    for (const sc of heldRdpKeys.values()) {
      api.rdpKey(connId, sc.scancode, sc.extended, false).catch(() => {});
    }
    heldRdpKeys.clear();
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey && e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      releaseHeldKeys();
      canvasEl?.blur();
      return;
    }
    if (!connected || !tab.connId || viewOnly) return;
    if (isRdp) {
      const sc = codeToRdpScancode(e.code);
      if (!sc) return;
      e.preventDefault();
      e.stopPropagation();
      heldRdpKeys.set(e.code, sc);
      api.rdpKey(tab.connId, sc.scancode, sc.extended, true).catch(() => {});
      return;
    }
    const sym = keyEventToKeysym(e);
    if (sym === null) return;
    e.preventDefault();
    e.stopPropagation();
    heldKeys.add(sym);
    api.vncKey(tab.connId, sym, true).catch(() => {});
  }

  function onKeyUp(e: KeyboardEvent): void {
    if (!connected || !tab.connId || viewOnly) return;
    if (isRdp) {
      const sc = codeToRdpScancode(e.code);
      if (!sc) return;
      e.preventDefault();
      e.stopPropagation();
      heldRdpKeys.delete(e.code);
      api.rdpKey(tab.connId, sc.scancode, sc.extended, false).catch(() => {});
      return;
    }
    const sym = keyEventToKeysym(e);
    if (sym === null) return;
    e.preventDefault();
    e.stopPropagation();
    heldKeys.delete(sym);
    api.vncKey(tab.connId, sym, false).catch(() => {});
  }

  async function sendKeyChord(keysyms: number[]): Promise<void> {
    if (!connected || !tab.connId || viewOnly) return;
    const connId = tab.connId;
    try {
      for (const sym of keysyms) await api.vncKey(connId, sym, true);
      for (const sym of [...keysyms].reverse()) await api.vncKey(connId, sym, false);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function sendRdpChord(seq: readonly RdpScancode[]): Promise<void> {
    if (!connected || !tab.connId || viewOnly) return;
    const connId = tab.connId;
    try {
      for (const sc of seq) await api.rdpKey(connId, sc.scancode, sc.extended, true);
      for (const sc of [...seq].reverse()) await api.rdpKey(connId, sc.scancode, sc.extended, false);
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function openKeysMenu(el: HTMLElement): void {
    const r = el.getBoundingClientRect();
    keysMenu = {
      x: isRtl() ? r.right : r.left,
      y: r.bottom + 4,
      opener: el,
      items: [
        {
          label: "Ctrl+Alt+Del",
          icon: "zap",
          run: () => void (isRdp ? sendRdpChord(RDP_CTRL_ALT_DEL) : sendKeyChord([XK_CTRL_L, XK_ALT_L, XK_DELETE])),
        },
        {
          label: t("desktop.keySuper"),
          icon: "monitor",
          run: () => void (isRdp ? sendRdpChord(RDP_SUPER) : sendKeyChord([XK_SUPER_L])),
        },
      ],
    };
  }

  async function syncClipboard(): Promise<void> {
    if (!connected || !tab.connId) return;
    try {
      const text = await navigator.clipboard.readText();
      await api.vncClipboard(tab.connId, text);
      toast(t("desktop.clipboardSent"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function takeScreenshot(): void {
    if (!canvasEl || !connected) return;
    try {
      const url = canvasEl.toDataURL("image/png");
      const a = document.createElement("a");
      const safeName = (tab.title || (isRdp ? "rdp" : "vnc")).replace(/[^a-zA-Z0-9._-]+/g, "_");
      a.href = url;
      a.download = `${safeName}-${Date.now()}.png`;
      a.click();
      toast(t("desktop.screenshotSaved"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  function requestRefresh(): void {
    if (!connected || !tab.connId) return;
    api.vncRequestRefresh(tab.connId, true).catch((e) => toast(errorText(e), "error"));
  }

  async function toggleFullscreen(): Promise<void> {
    if (!rootEl) return;
    try {
      if (document.fullscreenElement === rootEl) {
        await document.exitFullscreen();
      } else {
        await rootEl.requestFullscreen();
      }
    } catch (e) {
      toast(errorText(e), "error");
    }
  }
</script>

<div bind:this={rootEl} class="flex h-full flex-col bg-page">
  <div class="toolbar">
    <Icon name="monitor" size={14} class="shrink-0 text-muted" />
    <span class="min-w-0 truncate font-mono text-xs text-fg-2" title={target} dir="ltr">{target}</span>
    {#if fbWidth > 0 && fbHeight > 0}
      <span class="badge shrink-0 font-mono text-[11px]" dir="ltr">{fbWidth}×{fbHeight}</span>
    {/if}
    {#if jumpProfileId}
      <span class="badge shrink-0 text-[11px]" title={t("desktop.sshTunnel")}>
        <Icon name="shield" size={11} />
        <span>{jumpProfile ? jumpProfile.name : t("desktop.sshTunnel")}</span>
      </span>
    {/if}
    {#if captured && !viewOnly}
      <span class="hidden shrink-0 text-[11px] text-muted sm:inline">{t("desktop.releaseHint")}</span>
    {/if}
    <span class="min-w-0 flex-1"></span>

    <button
      type="button"
      class="btn btn-ghost btn-xs shrink-0"
      aria-label={t("desktop.scale")}
      aria-pressed={scaleMode === "fit"}
      title={t("desktop.scaleTitle")}
      onclick={() => (scaleMode = scaleMode === "fit" ? "1:1" : "fit")}
    >
      {scaleMode === "fit" ? t("desktop.scaleFit") : "1:1"}
    </button>

    <button
      type="button"
      class="btn-icon"
      aria-label={t("desktop.viewOnly")}
      aria-pressed={viewOnly}
      title={t("desktop.viewOnly")}
      onclick={() => {
        viewOnly = !viewOnly;
        if (viewOnly) releaseHeldKeys();
      }}
    >
      <Icon name={viewOnly ? "eye" : "eye-off"} />
    </button>

    <button
      type="button"
      class="btn btn-ghost btn-xs shrink-0"
      aria-label={t("desktop.specialKeys")}
      aria-haspopup="menu"
      aria-expanded={!!keysMenu}
      title={t("desktop.specialKeys")}
      disabled={!connected || viewOnly}
      onclick={(e) => openKeysMenu(e.currentTarget)}
    >
      <Icon name="zap" size={13} />
      <span>{t("desktop.keys")}</span>
    </button>

    {#if !isRdp}
      <button
        type="button"
        class="btn-icon"
        aria-label={t("desktop.syncClipboard")}
        title={t("desktop.syncClipboard")}
        disabled={!connected}
        onclick={() => void syncClipboard()}
      >
        <Icon name="copy" />
      </button>
    {/if}

    <button
      type="button"
      class="btn-icon"
      aria-label={t("desktop.screenshot")}
      title={t("desktop.screenshot")}
      disabled={!connected}
      onclick={takeScreenshot}
    >
      <Icon name="image" />
    </button>

    {#if !isRdp}
      <button
        type="button"
        class="btn-icon"
        aria-label={t("desktop.refresh")}
        title={t("desktop.refresh")}
        disabled={!connected}
        onclick={requestRefresh}
      >
        <Icon name="refresh" />
      </button>
    {/if}

    <button
      type="button"
      class="btn-icon"
      aria-label={t("desktop.fullscreen")}
      aria-pressed={fullscreen}
      title={t("desktop.fullscreen")}
      onclick={() => void toggleFullscreen()}
    >
      <Icon name="maximize" />
    </button>

    <span class="toolbar-sep" aria-hidden="true"></span>

    <button
      type="button"
      class="btn-icon"
      aria-label={t("app.reconnect")}
      title={t("app.reconnect")}
      disabled={tab.connecting}
      onclick={reconnect}
    >
      <Icon name="plug" />
    </button>
  </div>

  <div
    class="relative flex min-h-0 flex-1 bg-term-bg {scaleMode === 'fit'
      ? 'items-center justify-center overflow-hidden'
      : 'items-start justify-start overflow-auto'}"
  >
    {#if connected}
      <canvas
        bind:this={canvasEl}
        width={fbWidth || 800}
        height={fbHeight || 600}
        tabindex="0"
        data-desktop-capture
        aria-label={t("desktop.canvasLabel", { target })}
        class="block outline-none focus-visible:ring-1 focus-visible:ring-primary-500 {scaleMode === 'fit'
          ? 'max-h-full max-w-full'
          : 'shrink-0'} {viewOnly ? 'cursor-default' : 'cursor-crosshair'}"
        style={scaleMode === "fit" && fbWidth > 0 && fbHeight > 0 ? `aspect-ratio: ${fbWidth} / ${fbHeight};` : undefined}
        onmousemove={onMouseMove}
        onmousedown={onMouseDown}
        onmouseup={onMouseUp}
        onwheel={onWheel}
        oncontextmenu={(e) => e.preventDefault()}
        onkeydown={onKeyDown}
        onkeyup={onKeyUp}
        onfocus={() => (captured = true)}
        onblur={() => {
          captured = false;
          releaseHeldKeys();
        }}
      ></canvas>
    {:else}
      <div class="grid h-full w-full place-items-center text-sm text-muted">
        {#if tab.connecting}
          <span class="flex items-center gap-2" role="status">
            <Icon name="refresh" class="animate-spin" />{t("app.connecting")}
          </span>
        {:else}
          <div class="flex max-w-md flex-col items-center gap-3 px-6 text-center">
            <span class="flex items-center gap-2" role="status">
              <Icon name="unplug" class="text-danger" />{t("app.disconnected")}
            </span>
            {#if tab.lastError}<p class="text-xs break-words text-fg-2 select-text">{tab.lastError}</p>{/if}
            <div class="flex flex-wrap justify-center gap-2">
              <button type="button" class="btn btn-primary" onclick={reconnect}>
                <Icon name="refresh" size={14} />{t("app.reconnect")}
              </button>
              {#if profile}
                <button type="button" class="btn" onclick={() => (app.editor = { profile })}>
                  <Icon name="pencil" size={14} />{t("app.editProfile")}
                </button>
              {/if}
            </div>
          </div>
        {/if}
      </div>
    {/if}
  </div>

  {#if keysMenu}
    {#key keysMenu}
      <ContextMenu
        x={keysMenu.x}
        y={keysMenu.y}
        items={keysMenu.items}
        onclose={() => {
          const opener = keysMenu?.opener;
          keysMenu = null;
          if (opener?.isConnected) opener.focus();
        }}
      />
    {/key}
  {/if}
</div>
