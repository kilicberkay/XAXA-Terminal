<script lang="ts">
  import { tick, onMount } from "svelte";
  import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
  import type { MonitorInputMode } from "../lib/windowRole";
  import { errorText, toast } from "../lib/toast.svelte";
  import { api, grabDesktopKeyboard, onRdpClosed, onRdpCursor, onVaultLocked } from "../lib/api";
  import { cursorEventToCss } from "../lib/desktopCursor";
  import { CONTEXT_RESTORE_MS, DesktopCanvasRenderer } from "../lib/desktopRenderer";
  import { t } from "../lib/i18n.svelte";
  import { codeToRdpScancode, isLocalShortcut, isLockKey, type RdpScancode } from "../lib/rdpScancodes";
  import { desktopWheelSpeed, isMac } from "../lib/settings.svelte";
  import { decodeVncFrame, KeyGate, mapSlicePoint, rdpWheelEvents, WheelAccumulator, yuvPlanesToRgba } from "../lib/vncKeys";
  import Icon from "./Icon.svelte";

  let {
    connId,
    input = { keyboardGrab: true, unicodeInput: false, viewOnly: false },
    idx,
    ox,
    oy,
    vw,
    vh,
  }: {
    connId: string;
    input?: MonitorInputMode;
    idx: number;
    ox: number;
    oy: number;
    vw: number;
    vh: number;
  } = $props();

  let viewportEl: HTMLDivElement | undefined = $state();
  let force2d = $state(false);
  let canvasEl: HTMLCanvasElement | undefined = $state();
  let viewW = $state(0);
  let viewH = $state(0);
  let cursorCss = $state("default");
  let closed = $state(false);
  let pillVisible = $state(true);
  let pillHideTimer: ReturnType<typeof setTimeout> | null = null;

  let disposed = false;
  const mirrorSuffix = Math.random().toString(36).slice(2, 8);
  const mirrorId = $derived(`mon-${idx}-${mirrorSuffix}`);
  let activeMirrorId = "";
  const heldKeys = new Map<string, RdpScancode | string>();
  let needsLockSync = false;
  let closeButton: HTMLButtonElement | undefined = $state();
  let focused = $state(false);
  let mode = $state<MonitorInputMode>();
  const controls = $derived(mode ?? input);

  $effect(() => {
    if (!focused || closed || controls.viewOnly || !controls.keyboardGrab) return;
    return grabDesktopKeyboard((e) => toast(errorText(e), "error"));
  });

  const canvasStyle = $derived.by(() => {
    const parts = [`cursor: ${cursorCss}`];
    if (viewW > 0 && viewH > 0 && vw > 0 && vh > 0) {
      const scale = Math.min(viewW / vw, viewH / vh);
      parts.push(`width: ${Math.max(1, Math.round(vw * scale))}px`, `height: ${Math.max(1, Math.round(vh * scale))}px`);
    } else if (vw > 0 && vh > 0) {
      parts.push(`aspect-ratio: ${vw} / ${vh}`);
    }
    return parts.join("; ");
  });

  function showPill(): void {
    if (pillHideTimer) {
      clearTimeout(pillHideTimer);
      pillHideTimer = null;
    }
    pillVisible = true;
  }

  function scheduleHidePill(delay = 250): void {
    if (pillHideTimer) clearTimeout(pillHideTimer);
    pillHideTimer = setTimeout(() => {
      pillHideTimer = null;
      pillVisible = false;
    }, delay);
  }

  let yuvRgba: Uint8Array | undefined;
  let fbCanvas: HTMLCanvasElement | null = null;
  let fbCtx: CanvasRenderingContext2D | null = null;
  let canvasCtx: CanvasRenderingContext2D | null = null;
  let canvasCtxOwner: HTMLCanvasElement | null = null;
  let renderer: DesktopCanvasRenderer | null = null;
  let rendererOwner: HTMLCanvasElement | null = null;
  let gpuFbW = 0;
  let gpuFbH = 0;
  /** Whole remote desktop size, from the backend's resize frames; bounds a drag into another monitor. */
  let desktopW = 0;
  let desktopH = 0;
  let pendingMove: { clientX: number; clientY: number; buttons: number } | null = null;
  let moveRafId: number | null = null;

  /** This canvas cannot use WebGL (any more): a new one is drawn without it */
  function fallBackTo2d(): void {
    force2d = true;
    void tick().then(() => {
      if (!canvasEl || closed || disposed) return;
      canvasEl.width = vw;
      canvasEl.height = vh;
      canvasEl.focus();
      void api.rdpAddMirror(connId, activeMirrorId || mirrorId, applyFrame, mirrorRegion()).catch(() => {});
    });
  }

  function getGpuRenderer(): DesktopCanvasRenderer | null {
    if (!canvasEl) return null;
    if (rendererOwner !== canvasEl) {
      renderer?.dispose();
      const created = new DesktopCanvasRenderer(canvasEl, force2d);
      if (created.needsFreshCanvas) fallBackTo2d();
      if (created.mode === "webgl2") {
        created.setCrop(ox, oy, vw, vh);
        renderer = created;
      } else {
        created.dispose();
        renderer = null;
      }
      rendererOwner = canvasEl;
    }
    return renderer;
  }

  function getCanvasCtx(): CanvasRenderingContext2D | null {
    if (!canvasEl) {
      canvasCtx = null;
      canvasCtxOwner = null;
      return null;
    }
    if (canvasCtxOwner !== canvasEl || !canvasCtx) {
      canvasCtx = canvasEl.getContext("2d", { alpha: false });
      canvasCtxOwner = canvasEl;
    }
    return canvasCtx;
  }

  function makeFrameImageData(ctx: CanvasRenderingContext2D, rgba: Uint8Array, w: number, h: number): ImageData {
    if (typeof ImageData === "function" && rgba.buffer instanceof ArrayBuffer) {
      return new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength), w, h);
    }
    const img = ctx.createImageData(w, h);
    img.data.set(rgba);
    return img;
  }

  function ensureFb(minW: number, minH: number): CanvasRenderingContext2D | null {
    if (!fbCanvas) {
      fbCanvas = document.createElement("canvas");
      fbCanvas.width = Math.max(ox + vw, minW);
      fbCanvas.height = Math.max(oy + vh, minH);
      fbCtx = fbCanvas.getContext("2d", { alpha: false });
      return fbCtx;
    }
    if (fbCanvas.width < minW || fbCanvas.height < minH) {
      const nextW = Math.max(fbCanvas.width, minW);
      const nextH = Math.max(fbCanvas.height, minH);
      const copy = document.createElement("canvas");
      copy.width = fbCanvas.width;
      copy.height = fbCanvas.height;
      copy.getContext("2d", { alpha: false })?.drawImage(fbCanvas, 0, 0);
      fbCanvas.width = nextW;
      fbCanvas.height = nextH;
      fbCtx = fbCanvas.getContext("2d", { alpha: false });
      fbCtx?.drawImage(copy, 0, 0);
    }
    return fbCtx;
  }

  function blitRect(rx: number, ry: number, rw: number, rh: number): void {
    if (!canvasEl || !fbCanvas) return;
    const ix1 = Math.max(rx, ox);
    const iy1 = Math.max(ry, oy);
    const ix2 = Math.min(rx + rw, ox + vw);
    const iy2 = Math.min(ry + rh, oy + vh);
    const bw = ix2 - ix1;
    const bh = iy2 - iy1;
    if (bw <= 0 || bh <= 0) return;
    const ctx = getCanvasCtx();
    if (!ctx) return;
    ctx.drawImage(fbCanvas, ix1, iy1, bw, bh, ix1 - ox, iy1 - oy, bw, bh);
  }

  /** The backend sends only the frames that touch this window's area. */
  function mirrorRegion(): { x: number; y: number; w: number; h: number } | undefined {
    if (ox < 0 || oy < 0 || vw <= 0 || vh <= 0) return undefined;
    return { x: Math.round(ox), y: Math.round(oy), w: Math.round(vw), h: Math.round(vh) };
  }

  let repaintTimer: ReturnType<typeof setTimeout> | null = null;

  /** A copy whose source lies outside this window's area reads pixels it never received: repaint them. */
  function checkCopySource(srcX: number, srcY: number, w: number, h: number): void {
    const inside = srcX >= ox && srcY >= oy && srcX + w <= ox + vw && srcY + h <= oy + vh;
    if (inside || repaintTimer || closed) return;
    repaintTimer = setTimeout(() => {
      repaintTimer = null;
      if (!closed) void api.rdpRepaintMirror(connId, mirrorId).catch(() => {});
    }, 100);
  }

  function applyFrame(data: Uint8Array): void {
    const frame = decodeVncFrame(data);
    if (closed || !frame || !canvasEl) return;
    if (frame.op === 3) {
      desktopW = frame.w;
      desktopH = frame.h;
    }
    if (frame.op === 2) checkCopySource(frame.srcX, frame.srcY, frame.w, frame.h);

    const r = getGpuRenderer();
    if (r) {
      if (frame.op === 3) {
        gpuFbW = frame.w;
        gpuFbH = frame.h;
        r.resize(frame.w, frame.h);
        r.setCrop(ox, oy, vw, vh);
        return;
      }
      if (gpuFbW === 0 || gpuFbH === 0) {
        gpuFbW = Math.max(ox + vw, 1);
        gpuFbH = Math.max(oy + vh, 1);
        r.resize(gpuFbW, gpuFbH);
        r.setCrop(ox, oy, vw, vh);
      }
      if (frame.op === 1) {
        if (frame.w > 0 && frame.h > 0) r.putRect(frame.x, frame.y, frame.w, frame.h, frame.rgba);
        return;
      }
      if (frame.op === 5) {
        if (frame.rects.length > 0) r.putRects(frame.rects);
        return;
      }
      if (frame.op === 6 || frame.op === 7) {
        r.putYuvRect(
          frame.x,
          frame.y,
          frame.w,
          frame.h,
          frame.yPlane,
          frame.uPlane,
          frame.vPlane,
          frame.chromaW,
          frame.chromaH,
        );
        return;
      }
      if (frame.op === 2 && frame.w > 0 && frame.h > 0) {
        r.copyRect(frame.srcX, frame.srcY, frame.dstX, frame.dstY, frame.w, frame.h);
      }
      return;
    }

    if (frame.op === 3) {
      if (!fbCanvas) fbCanvas = document.createElement("canvas");
      fbCanvas.width = frame.w;
      fbCanvas.height = frame.h;
      fbCtx = fbCanvas.getContext("2d", { alpha: false });
      getCanvasCtx()?.clearRect(0, 0, canvasEl.width, canvasEl.height);
      return;
    }

    if (frame.op === 1) {
      if (frame.w === 0 || frame.h === 0) return;
      const ctx = ensureFb(frame.x + frame.w, frame.y + frame.h);
      if (!ctx) return;
      ctx.putImageData(makeFrameImageData(ctx, frame.rgba, frame.w, frame.h), frame.x, frame.y);
      blitRect(frame.x, frame.y, frame.w, frame.h);
      return;
    }

    if (frame.op === 5) {
      for (const tile of frame.rects) {
        const ctx = ensureFb(tile.x + tile.w, tile.y + tile.h);
        if (!ctx) continue;
        ctx.putImageData(makeFrameImageData(ctx, tile.rgba, tile.w, tile.h), tile.x, tile.y);
        blitRect(tile.x, tile.y, tile.w, tile.h);
      }
      return;
    }

    if (frame.op === 6 || frame.op === 7) {
      const ctx = ensureFb(frame.x + frame.w, frame.y + frame.h);
      if (!ctx) return;
      yuvRgba = yuvPlanesToRgba(
        frame.w,
        frame.h,
        frame.yPlane,
        frame.uPlane,
        frame.vPlane,
        frame.chromaW,
        frame.chromaH,
        yuvRgba,
      );
      ctx.putImageData(makeFrameImageData(ctx, yuvRgba, frame.w, frame.h), frame.x, frame.y);
      blitRect(frame.x, frame.y, frame.w, frame.h);
      return;
    }

    if (frame.op === 2) {
      if (frame.w === 0 || frame.h === 0) return;
      const ctx = ensureFb(Math.max(frame.srcX, frame.dstX) + frame.w, Math.max(frame.srcY, frame.dstY) + frame.h);
      if (!ctx || !fbCanvas) return;
      ctx.drawImage(fbCanvas, frame.srcX, frame.srcY, frame.w, frame.h, frame.dstX, frame.dstY, frame.w, frame.h);
      blitRect(frame.dstX, frame.dstY, frame.w, frame.h);
    }
  }

  function toVirtualPoint(clientX: number, clientY: number, dragging: boolean): { x: number; y: number } {
    if (!canvasEl) return { x: Math.max(0, Math.round(ox)), y: Math.max(0, Math.round(oy)) };
    const slice = { ox: Math.max(0, Math.round(ox)), oy: Math.max(0, Math.round(oy)), vw, vh };
    return mapSlicePoint(clientX, clientY, canvasEl.getBoundingClientRect(), slice, desktopW, desktopH, dragging);
  }

  let dragPoint: { x: number; y: number } | null = null;
  let lastActivity = 0;
  function reportActivity(): void {
    const now = Date.now();
    if (now - lastActivity < 1000) return;
    lastActivity = now;
    void emit("rdp-monitor-activity", connId).catch(() => {});
  }

  function releasePointer(): void {
    cancelPendingMove();
    if (dragPoint) sendPointer(dragPoint.x, dragPoint.y, 0);
    dragPoint = null;
  }

  function sendPointer(clientX: number, clientY: number, buttons: number, wheelDelta = 0, wheelX = 0): void {
    if (closed || controls.viewOnly) return;
    reportActivity();
    // The release of a drag is still part of it: it must land where the pointer is, not at the slice edge.
    const dragging = buttons !== 0 || dragPoint !== null;
    dragPoint = buttons ? { x: clientX, y: clientY } : null;
    const { x, y } = toVirtualPoint(clientX, clientY, dragging);
    keyGate.send(() => api.rdpPointer(connId, x, y, buttons, wheelDelta, wheelX || undefined));
  }

  function cancelPendingMove(): void {
    pendingMove = null;
    if (moveRafId !== null) {
      cancelAnimationFrame(moveRafId);
      moveRafId = null;
    }
  }

  function flushPendingMove(): void {
    moveRafId = null;
    const move = pendingMove;
    pendingMove = null;
    if (move) {
      sendPointer(move.clientX, move.clientY, move.buttons);
    }
  }

  function onMouseMove(e: MouseEvent): void {
    if (e.clientY <= 12 && viewW > 0 && Math.abs(e.clientX - viewW / 2) <= 220) {
      showPill();
    } else if (pillVisible && e.clientY > 64 && !pillHideTimer) {
      scheduleHidePill(250);
    }
    if (closed) return;
    pendingMove = { clientX: e.clientX, clientY: e.clientY, buttons: e.buttons & 0x1f };
    if (moveRafId === null) {
      moveRafId = requestAnimationFrame(flushPendingMove);
    }
  }

  function onMouseDown(e: MouseEvent): void {
    canvasEl?.focus();
    e.preventDefault();
    cancelPendingMove();
    sendPointer(e.clientX, e.clientY, e.buttons & 0x1f);
  }

  function onMouseUp(e: MouseEvent): void {
    e.preventDefault();
    cancelPendingMove();
    sendPointer(e.clientX, e.clientY, e.buttons & 0x1f);
  }

  const wheel = new WheelAccumulator();

  function onWheel(e: WheelEvent): void {
    if (closed) return;
    e.preventDefault();
    cancelPendingMove();
    const buttons = e.buttons & 0x1f;
    for (const [vy, vx] of rdpWheelEvents(wheel, e, desktopWheelSpeed())) {
      sendPointer(e.clientX, e.clientY, buttons, vy, vx);
    }
  }

  function sendKey(key: RdpScancode | string, down: boolean): Promise<void> {
    return typeof key === "string"
      ? api.rdpUnicodeKey(connId, key, down)
      : api.rdpKey(connId, key.scancode, key.extended, down);
  }

  const keyGate = new KeyGate();
  const queueKey = (key: RdpScancode | string, down: boolean): void => keyGate.send(() => sendKey(key, down));

  function releaseHeldKeys(): void {
    for (const key of heldKeys.values()) queueKey(key, false);
    heldKeys.clear();
  }

  let unpastableWarned = false;

  function syncClipboard(paste = false): void {
    if (closed || controls.viewOnly) return;
    const sync = api.rdpSyncOsClipboard(connId).then(
      (unpastable) => {
        if (!paste || !unpastable || unpastableWarned) return;
        unpastableWarned = true;
        toast(t("desktop.clipboardTextOnly"), "info");
      },
      () => {},
    );
    if (paste) keyGate.hold(sync);
  }

  function onKeyDown(e: KeyboardEvent): void {
    reportActivity();
    if (closed || controls.viewOnly || (!controls.keyboardGrab && isLocalShortcut(e))) return;
    const paste = e.ctrlKey && e.code === "KeyV";
    if (!e.repeat && (paste || e.key === "Control")) syncClipboard(paste);
    // Caps Lock on macOS and the lock keys: as in DesktopTab
    if (isMac() && e.code === "CapsLock") return tapCapsLock(e);
    if (needsLockSync && !isLockKey(e.code)) {
      needsLockSync = false;
      api
        // macOS has no NumLock: its keypad always types digits
        .rdpSyncLocks(connId, e.getModifierState("ScrollLock"), isMac() || e.getModifierState("NumLock"), e.getModifierState("CapsLock"))
        .catch(() => {});
    }
    const unicode = controls.unicodeInput && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey;
    const key = heldKeys.get(e.code) ?? (unicode ? e.key : codeToRdpScancode(e.code));
    if (!key) return;
    e.preventDefault();
    e.stopPropagation();
    heldKeys.set(e.code, key);
    queueKey(key, true);
  }

  function tapCapsLock(e: KeyboardEvent): void {
    e.preventDefault();
    e.stopPropagation();
    for (const down of [true, false]) queueKey({ scancode: 0x3a, extended: false }, down);
  }

  function onKeyUp(e: KeyboardEvent): void {
    // macOS sends no keyup for a key released while Cmd is held: it is released together with Cmd
    if (isMac() && e.key === "Meta") {
      for (const [code, held] of [...heldKeys]) {
        if (/^(Shift|Control|Alt|Meta|OS)/.test(code)) continue;
        heldKeys.delete(code);
        queueKey(held, false);
      }
    }
    if (isMac() && e.code === "CapsLock" && !closed && !controls.viewOnly) return tapCapsLock(e);
    const key = heldKeys.get(e.code);
    if (closed || !key) return;
    e.preventDefault();
    e.stopPropagation();
    heldKeys.delete(e.code);
    queueKey(key, false);
  }

  function closeMonitor(): void {
    api.desktopCloseMonitorWindows(connId).catch(() => {});
    window.close();
  }

  onMount(() => {
    const id = mirrorId;
    activeMirrorId = id;
    if (canvasEl) {
      canvasEl.width = vw;
      canvasEl.height = vh;
      canvasEl.focus();
    }

    let ro: ResizeObserver | null = null;
    if (viewportEl) {
      viewW = viewportEl.clientWidth;
      viewH = viewportEl.clientHeight;
      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver((entries) => {
          const entry = entries[0];
          if (!entry) return;
          viewW = Math.round(entry.contentRect.width);
          viewH = Math.round(entry.contentRect.height);
        });
        ro.observe(viewportEl);
      }
    }

    disposed = false;
    const unlisten: UnlistenFn[] = [];

    const attach = () => api.rdpAddMirror(connId, id, applyFrame, mirrorRegion()).catch(() => {});
    void attach();
    let restoreTimer: ReturnType<typeof setTimeout> | undefined;
    const lost = (e: Event) => {
      e.preventDefault();
      restoreTimer ??= setTimeout(fallBackTo2d, CONTEXT_RESTORE_MS);
    };
    const restore = () => {
      clearTimeout(restoreTimer);
      restoreTimer = undefined;
      renderer?.dispose();
      renderer = null;
      rendererOwner = null;
      gpuFbW = 0;
      gpuFbH = 0;
      void attach();
    };
    const canvas = canvasEl;
    canvas?.addEventListener("webglcontextlost", lost);
    canvas?.addEventListener("webglcontextrestored", restore);

    for (const p of [
      onVaultLocked(() => {
        closed = true;
        cancelPendingMove();
        window.close();
      }),
      listen<MonitorInputMode & { connId: string }>("rdp-monitor-input", e => {
        if (e.payload.connId !== connId) return;
        if (e.payload.viewOnly) {
          releaseHeldKeys();
          releasePointer();
        }
        mode = e.payload;
      }),
      onRdpClosed((e) => {
        if (e.connId !== connId) return;
        closed = true;
        cancelPendingMove();
        window.close();
      }),
      onRdpCursor((e) => {
        if (e.connId !== connId) return;
        cursorCss = cursorEventToCss(e, window.devicePixelRatio || 1);
      }),
    ]) {
      p.then(
        (fn) => {
          if (disposed) fn();
          else unlisten.push(fn);
        },
        () => {},
      );
    }

    const noContext = (e: MouseEvent) => e.preventDefault();
    const onGlobalKey = (e: KeyboardEvent) => {
      const ctrlAlt = e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey;
      if (e.key === "F11" || (ctrlAlt && (e.key === "Escape" || e.key === "Home"))) {
        e.preventDefault();
        e.stopPropagation();
        releaseHeldKeys();
        releasePointer();
        if (e.key === "Home") {
          showPill();
          closeButton?.focus();
        } else closeMonitor();
      }
    };
    addEventListener("contextmenu", noContext);
    addEventListener("keydown", onGlobalKey, true);
    scheduleHidePill(4000);

    return () => {
      disposed = true;
      releasePointer();
      renderer?.dispose();
      renderer = null;
      rendererOwner = null;
      gpuFbW = 0;
      gpuFbH = 0;
      if (pillHideTimer) {
        clearTimeout(pillHideTimer);
        pillHideTimer = null;
      }
      if (repaintTimer) {
        clearTimeout(repaintTimer);
        repaintTimer = null;
      }
      clearTimeout(restoreTimer);
      ro?.disconnect();
      canvas?.removeEventListener("webglcontextlost", lost);
      canvas?.removeEventListener("webglcontextrestored", restore);
      removeEventListener("contextmenu", noContext);
      removeEventListener("keydown", onGlobalKey, true);
      releaseHeldKeys();
      unlisten.forEach((u) => {
        try {
          u();
        } catch {
          // ignore teardown errors
        }
      });
      api.rdpRemoveMirror(connId, id).catch(() => {});
    };
  });
</script>

<svelte:window onblur={releasePointer} onmouseup={(e) => {
  if (dragPoint && e.target !== canvasEl) onMouseUp(e);
}} onmousemove={(e) => {
  if (dragPoint && e.target !== canvasEl) onMouseMove(e);
}} />

<div bind:this={viewportEl} class="relative flex h-screen w-screen items-center justify-center overflow-hidden bg-black select-none">
  {#key force2d}
    <canvas
      bind:this={canvasEl}
      tabindex="0"
      hidden={closed}
      data-desktop-capture={controls.keyboardGrab && !controls.viewOnly ? "" : undefined}
      aria-label={t("desktop.monitorWindowTitle", { num: idx + 1 })}
      class="block outline-none focus-visible:ring-1 focus-visible:ring-primary-500"
      style={canvasStyle}
      onmousemove={onMouseMove}
      onmousedown={onMouseDown}
      onmouseup={onMouseUp}
      onwheel={onWheel}
      onkeydown={onKeyDown}
      onkeyup={onKeyUp}
      onfocus={() => {
        focused = true;
        needsLockSync = true;
        syncClipboard();
      }}
      onblur={() => {
        focused = false;
        releasePointer();
        releaseHeldKeys();
      }}
    ></canvas>
  {/key}

  <!-- Minimal top-center hover trigger strip -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="fixed top-0 left-1/2 z-50 h-3 w-72 -translate-x-1/2"
    aria-hidden="true"
    onmouseenter={showPill}
    onmouseleave={() => scheduleHidePill(250)}
  ></div>

  <!-- Minimal top-center hover pill -->
  <div
    role="region"
    aria-label={t("desktop.monitorWindowTitle", { num: idx + 1 })}
    class="fixed top-1.5 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-white/15 bg-black/80 px-3 py-1.5 text-xs text-white/90 shadow-lg backdrop-blur-md transition-opacity duration-150 {pillVisible
      ? 'opacity-100'
      : 'pointer-events-none opacity-0'}"
    onmouseenter={showPill}
    onmouseleave={() => scheduleHidePill(250)}
  >
    <Icon name="monitor" size={13} class="text-white/75" />
    <span class="font-medium">{t("desktop.monitorWindowTitle", { num: idx + 1 })}</span>
    <span class="font-mono text-[11px] text-white/60" dir="ltr">{vw}×{vh}</span>
    <span class="hidden text-[11px] text-white/50 sm:inline">· F11 / {t("desktop.releaseHint")}</span>
    <button
      bind:this={closeButton}
      type="button"
      class="ms-1 inline-flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-white/25"
      aria-label={t("common.close")}
      title={t("common.close")}
      onclick={closeMonitor}
    >
      <Icon name="x" size={12} />
      <span>{t("common.close")}</span>
    </button>
  </div>
</div>
