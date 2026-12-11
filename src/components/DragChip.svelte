<script lang="ts">
  import type { HTMLAttributes } from "svelte/elements";
  import { isRtl } from "../lib/i18n.svelte";

  let {
    x,
    y,
    text,
    live = false,
    ...rest
  }: HTMLAttributes<HTMLDivElement> & {
    x: number;
    y: number;
    text: string;
    /** Announce the text (role="status") instead of hiding the chip from assistive tech */
    live?: boolean;
  } = $props();
</script>

<!-- Label that follows the pointer during a drag, on the reading side of the cursor -->
<div
  class="pointer-events-none fixed z-50 rounded-md bg-primary-700 px-2 py-0.5 text-[11px] font-medium text-on-accent shadow-lg {isRtl()
    ? '-translate-x-full'
    : ''}"
  style="left: {x + (isRtl() ? -12 : 12)}px; top: {y + 12}px"
  role={live ? "status" : undefined}
  aria-hidden={live ? undefined : "true"}
  {...rest}
>
  {text}
</div>
