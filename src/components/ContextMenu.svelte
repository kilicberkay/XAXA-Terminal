<script lang="ts" module>
  import type { IconName } from "./Icon.svelte";
  export interface MenuItem {
    label: string;
    icon: IconName;
    run: () => void;
    danger?: boolean;
    /** separator line before the item */
    sep?: boolean;
  }
</script>

<script lang="ts">
  import { isRtl } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";

  let { x, y, items, onclose }: { x: number; y: number; items: MenuItem[]; onclose: () => void } = $props();

  let menu: HTMLDivElement | undefined = $state();
  let pos = $state({ left: 0, top: 0 });
  // On close, focus returns to the opener so the Tab order does not restart from body (UI-02)
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  $effect(() => () => {
    const a = document.activeElement;
    if (opener?.isConnected && (!a || a === document.body || menu?.contains(a))) opener.focus();
  });

  $effect(() => {
    if (!menu) return;
    // Keep it inside the window; in RTL languages the menu opens to the left of the cursor
    const r = menu.getBoundingClientRect();
    const want = isRtl() ? x - r.width : x;
    pos = {
      left: Math.max(4, Math.min(want, window.innerWidth - r.width - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)),
    };
    menu.querySelector<HTMLButtonElement>("button")?.focus();
  });

  function buttons(): HTMLButtonElement[] {
    return menu ? [...menu.querySelectorAll<HTMLButtonElement>("button")] : [];
  }

  function onkeydown(e: KeyboardEvent) {
    const list = buttons();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      list[(i + d + list.length) % list.length]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      list[e.key === "Home" ? 0 : list.length - 1]?.focus();
    } else if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      // Esc must not also close listeners below (search bar, popup)
      if (e.key === "Escape") e.stopPropagation();
      onclose();
    }
  }

  function onWindowPointer(e: PointerEvent) {
    if (menu && !menu.contains(e.target as Node)) onclose();
  }
</script>

<svelte:window onpointerdown={onWindowPointer} onblur={onclose} onresize={onclose} />

<div
  bind:this={menu}
  role="menu"
  tabindex="-1"
  class="menu fixed z-50 max-h-[calc(100vh-8px)] max-w-[calc(100vw-8px)] overflow-y-auto"
  style="left: {pos.left}px; top: {pos.top}px"
  {onkeydown}
>
  {#each items as item, i (i)}
    {#if item.sep}<div class="menu-sep" role="separator"></div>{/if}
    <button
      type="button"
      role="menuitem"
      class="menu-item {item.danger ? 'menu-item-danger' : ''}"
      onclick={() => {
        onclose();
        item.run();
      }}
    >
      <Icon name={item.icon} size={14} />
      <span class="min-w-0 truncate" title={item.label}>{item.label}</span>
    </button>
  {/each}
</div>
