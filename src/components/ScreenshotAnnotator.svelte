<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  type Tool = "arrow" | "rect" | "blur";

  interface AnnotationOp {
    tool: Tool;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  }

  let {
    imageUrl,
    onsave,
    oncopy,
    onclose,
  }: {
    imageUrl: string;
    onsave: (pngDataUrl: string) => void;
    oncopy: (pngDataUrl: string) => void;
    onclose: () => void;
  } = $props();

  let open = $state(true);
  let tool: Tool = $state("arrow");
  let ops: AnnotationOp[] = $state([]);
  let draft: AnnotationOp | null = $state(null);
  let canvas: HTMLCanvasElement | undefined = $state();
  let baseImage: HTMLImageElement | null = $state(null);
  let drawing = false;

  const TOOLS: { id: Tool; icon: IconName; label: string }[] = [
    { id: "arrow", icon: "arrow-right", label: "desktop.annotateArrow" },
    { id: "rect", icon: "maximize", label: "desktop.annotateRect" },
    { id: "blur", icon: "eye-off", label: "desktop.annotateBlur" },
  ];

  $effect(() => {
    const url = imageUrl;
    if (!url) {
      baseImage = null;
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      baseImage = img;
      ops = [];
      draft = null;
      renderCanvas();
    };
    img.src = url;
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    void baseImage;
    void ops;
    void draft;
    void canvas;
    renderCanvas();
  });

  function renderCanvas(): void {
    if (!canvas || !baseImage) return;
    const w = baseImage.naturalWidth || baseImage.width;
    const h = baseImage.naturalHeight || baseImage.height;
    if (!w || !h) return;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;

    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(baseImage, 0, 0, w, h);

    for (const op of ops) drawOp(ctx, op, w, h);
    if (draft) drawOp(ctx, draft, w, h, true);
  }

  function drawOp(ctx: CanvasRenderingContext2D, op: AnnotationOp, w: number, h: number, isPreview = false): void {
    const scale = Math.max(1, Math.min(w, h) / 720);
    if (op.tool === "blur") {
      applyPixelate(ctx, op.x1, op.y1, op.x2, op.y2, w, h, isPreview);
      return;
    }
    if (op.tool === "rect") {
      const rx = Math.min(op.x1, op.x2);
      const ry = Math.min(op.y1, op.y2);
      const rw = Math.abs(op.x2 - op.x1);
      const rh = Math.abs(op.y2 - op.y1);
      if (rw < 2 && rh < 2) return;
      ctx.save();
      ctx.strokeStyle = "#ef4444";
      ctx.lineWidth = 3 * scale;
      ctx.lineJoin = "miter";
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();
      return;
    }
    if (op.tool === "arrow") {
      const dx = op.x2 - op.x1;
      const dy = op.y2 - op.y1;
      const len = Math.hypot(dx, dy);
      if (len < 4) return;
      const angle = Math.atan2(dy, dx);
      const stroke = 3.5 * scale;
      const headLen = Math.min(len * 0.45, Math.max(14 * scale, stroke * 4.2));
      const headWidth = headLen * 0.65;
      const lineEndX = op.x2 - Math.cos(angle) * (headLen * 0.72);
      const lineEndY = op.y2 - Math.sin(angle) * (headLen * 0.72);

      ctx.save();
      ctx.strokeStyle = "#f74a87";
      ctx.fillStyle = "#f74a87";
      ctx.lineWidth = stroke;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(op.x1, op.y1);
      ctx.lineTo(lineEndX, lineEndY);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(op.x2, op.y2);
      ctx.lineTo(
        op.x2 - headLen * Math.cos(angle) + (headWidth / 2) * Math.sin(angle),
        op.y2 - headLen * Math.sin(angle) - (headWidth / 2) * Math.cos(angle),
      );
      ctx.lineTo(
        op.x2 - headLen * Math.cos(angle) - (headWidth / 2) * Math.sin(angle),
        op.y2 - headLen * Math.sin(angle) + (headWidth / 2) * Math.cos(angle),
      );
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
  }

  /** 10x10 block pixelation average on canvas pixels to cleanly mask sensitive regions */
  function applyPixelate(
    ctx: CanvasRenderingContext2D,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    w: number,
    h: number,
    isPreview: boolean,
  ): void {
    const rx = Math.max(0, Math.floor(Math.min(x1, x2)));
    const ry = Math.max(0, Math.floor(Math.min(y1, y2)));
    const xEnd = Math.min(w, Math.ceil(Math.max(x1, x2)));
    const yEnd = Math.min(h, Math.ceil(Math.max(y1, y2)));
    const rw = xEnd - rx;
    const rh = yEnd - ry;
    if (rw < 2 || rh < 2) return;

    const imgData = ctx.getImageData(rx, ry, rw, rh);
    const data = imgData.data;
    const block = 10;

    for (let by = 0; by < rh; by += block) {
      const yMax = Math.min(by + block, rh);
      for (let bx = 0; bx < rw; bx += block) {
        const xMax = Math.min(bx + block, rw);
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        let count = 0;
        for (let py = by; py < yMax; py++) {
          let rowOff = py * rw * 4;
          for (let px = bx; px < xMax; px++) {
            const idx = rowOff + px * 4;
            r += data[idx];
            g += data[idx + 1];
            b += data[idx + 2];
            a += data[idx + 3];
            count++;
          }
        }
        if (!count) continue;
        const avgR = Math.round(r / count);
        const avgG = Math.round(g / count);
        const avgB = Math.round(b / count);
        const avgA = Math.round(a / count);
        for (let py = by; py < yMax; py++) {
          let rowOff = py * rw * 4;
          for (let px = bx; px < xMax; px++) {
            const idx = rowOff + px * 4;
            data[idx] = avgR;
            data[idx + 1] = avgG;
            data[idx + 2] = avgB;
            data[idx + 3] = avgA;
          }
        }
      }
    }

    ctx.putImageData(imgData, rx, ry);

    if (isPreview) {
      ctx.save();
      ctx.strokeStyle = "rgba(247, 74, 135, 0.8)";
      ctx.lineWidth = Math.max(1.5, Math.min(w, h) / 720);
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(rx + 0.5, ry + 0.5, rw - 1, rh - 1);
      ctx.restore();
    }
  }

  function canvasPoint(e: PointerEvent): { x: number; y: number } | null {
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: ((e.clientX - rect.left) * canvas.width) / rect.width,
      y: ((e.clientY - rect.top) * canvas.height) / rect.height,
    };
  }

  function onPointerDown(e: PointerEvent): void {
    if (e.button !== 0 || !canvas) return;
    const pt = canvasPoint(e);
    if (!pt) return;
    drawing = true;
    canvas.setPointerCapture(e.pointerId);
    draft = { tool, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
  }

  function onPointerMove(e: PointerEvent): void {
    if (!drawing || !draft) return;
    const pt = canvasPoint(e);
    if (!pt) return;
    draft = { ...draft, x2: pt.x, y2: pt.y };
  }

  function finishDrawing(e: PointerEvent): void {
    if (!drawing) return;
    drawing = false;
    if (canvas?.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
    if (draft) {
      const dist = Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1);
      if (dist >= 4) {
        ops = [...ops, draft];
      }
      draft = null;
    }
  }

  function undo(): void {
    if (!ops.length) return;
    ops = ops.slice(0, -1);
  }

  function handleKeydown(e: KeyboardEvent): void {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
      if (ops.length > 0) {
        e.preventDefault();
        undo();
      }
    }
  }

  function exportPng(): string {
    if (!canvas) return imageUrl;
    return canvas.toDataURL("image/png");
  }

  function handleCopy(): void {
    oncopy(exportPng());
  }

  function handleSave(): void {
    onsave(exportPng());
  }

  function handleClose(): void {
    open = false;
    onclose();
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<Modal bind:open title={t("desktop.annotateScreenshot")} width="max-w-4xl" flush onclose={onclose}>
  <div class="flex min-h-0 flex-1 flex-col">
    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-page/50 px-4 py-2">
      <div class="flex items-center gap-1" role="toolbar" aria-label={t("desktop.annotateScreenshot")}>
        {#each TOOLS as item (item.id)}
          <button
            type="button"
            class="btn btn-sm {tool === item.id
              ? 'border-primary-500/60 bg-accent-soft text-link'
              : 'btn-ghost'}"
            aria-pressed={tool === item.id}
            onclick={() => (tool = item.id)}
          >
            <Icon name={item.icon} size={14} />
            <span>{t(item.label)}</span>
          </button>
        {/each}
      </div>

      <button
        type="button"
        class="btn btn-ghost btn-sm"
        disabled={ops.length === 0}
        onclick={undo}
        title="{t('desktop.annotateUndo')} (Ctrl+Z)"
      >
        <Icon name="arrow-left" size={14} />
        <span>{t("desktop.annotateUndo")}</span>
      </button>
    </div>

    <div class="flex min-h-[240px] flex-1 items-center justify-center overflow-auto bg-page p-4">
      <canvas
        bind:this={canvas}
        class="max-h-[60vh] max-w-full cursor-crosshair rounded border border-line bg-black/80 shadow-sm touch-none"
        onpointerdown={onPointerDown}
        onpointermove={onPointerMove}
        onpointerup={finishDrawing}
        onpointercancel={finishDrawing}
      ></canvas>
    </div>
  </div>

  {#snippet footer()}
    <button type="button" class="btn btn-sm" onclick={handleCopy} title={t("desktop.screenshotCopy")}>
      <Icon name="copy" size={14} />
      <span>{t("termMenu.copy")}</span>
    </button>
    <button type="button" class="btn btn-primary btn-sm" onclick={handleSave} title={t("desktop.screenshot")}>
      <Icon name="save" size={14} />
      <span>{t("common.save")}</span>
    </button>
    <button type="button" class="btn btn-ghost btn-sm" onclick={handleClose}>
      {t("common.close")}
    </button>
  {/snippet}
</Modal>
