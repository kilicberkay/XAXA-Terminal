<script lang="ts" module>
  import type { IconName } from "./Icon.svelte";
  export interface MenuItem {
    label: string;
    icon: IconName;
    /** Not needed for an item that opens a submenu */
    run?: () => void;
    danger?: boolean;
    /** separator line before the item */
    sep?: boolean;
    disabled?: boolean;
    /** Submenu: opened with click, hover, Enter or ArrowRight (ArrowLeft/Esc closes it) */
    children?: MenuItem[];
    /** Secondary muted text after the label (e.g. a group name) */
    hint?: string;
    /** The action's keys, e.g. "Ctrl+Shift+G" */
    keys?: string;
    /** Color dot class shown instead of the icon (e.g. bg-red-500) */
    swatch?: string;
    /** One choice of a set (e.g. the active tab): set on every item of the set, true on the selected one */
    checked?: boolean;
    /** With checked: an on/off item (menuitemcheckbox) instead of one choice of a set */
    toggle?: boolean;
    /** Non-interactive summary row (not focusable, not a menuitem) */
    heading?: boolean;
  }
  /** Only long menus (e.g. the pane launcher with many hosts) get a filter field; short ones use type-ahead */
  const FILTER_MIN = 15;

  /** The menu's button when the current press closed that menu; the next press or key forgets it */
  let pressedButton: HTMLElement | null = null;
  for (const type of ["pointerdown", "keydown"]) window.addEventListener(type, () => (pressedButton = null), true);
  /** Whether the press behind this click already closed the button's menu: the click must not open it again */
  export const closedByPress = (button: HTMLElement): boolean => pressedButton === button;
</script>

<script lang="ts">
  import { fold } from "../lib/fold";
  import { isRtl, t } from "../lib/i18n.svelte";
  import { isMac, keyLabel } from "../lib/settings.svelte";
  import Icon from "./Icon.svelte";
  import Self from "./ContextMenu.svelte";

  let {
    x,
    y,
    bottom,
    items,
    button,
    onclose,
    ondone = onclose,
    nested = false,
  }: {
    x: number;
    y: number;
    /** The menu ends above this (its button at the bottom of the window stays free) */
    bottom?: number;
    items: MenuItem[];
    /** The button that opened the menu: the menu never covers it, see also closedByPress */
    button?: HTMLElement;
    onclose: () => void;
    /** Called when an action runs (a submenu closes its whole menu tree with it); defaults to onclose */
    ondone?: () => void;
    /** A submenu: ArrowLeft (ArrowRight in RTL) closes it */
    nested?: boolean;
  } = $props();

  let menu: HTMLDivElement | undefined = $state();
  let pos = $state<{ left: number; top: number; max?: number }>({ left: 0, top: 0 });
  const maxHeight = $derived(pos.max ?? (bottom === undefined ? undefined : bottom - 4));
  let filter = $state("");
  let sub = $state<{ index: number; x: number; y: number } | null>(null);
  const showFilter = $derived(items.length > FILTER_MIN);
  const shown = $derived.by(() => {
    const q = fold(filter.trim());
    return q ? items.filter((i) => fold(`${i.label} ${i.hint ?? ""}`).includes(q)) : items;
  });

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
    let want = isRtl() ? x - r.width : x;
    if (nested && menu.parentElement) {
      const parent = menu.parentElement.getBoundingClientRect();
      if (want + r.width > window.innerWidth - 4) want = parent.left - r.width;
      else if (want < 4) want = parent.right;
    }
    let top = Math.max(4, Math.min(y, (bottom ?? window.innerHeight - 4) - r.height));
    let max: number | undefined;
    if (button) {
      // Below the button, or above it when only that side has more room; a longer menu scrolls
      const below = window.innerHeight - 4 - y;
      const above = button.getBoundingClientRect().top - 8;
      const up = r.height > below && above > below;
      max = up ? above : below;
      top = up ? 4 + above - Math.min(r.height, above) : y;
    }
    pos = { left: Math.max(4, Math.min(want, window.innerWidth - r.width - 4)), top, max };
    (menu.querySelector<HTMLElement>(":scope > input") ?? buttons()[0] ?? menu).focus();
  });

  function buttons(): HTMLButtonElement[] {
    return menu ? [...menu.querySelectorAll<HTMLButtonElement>(":scope > button:not(:disabled)")] : [];
  }

  function openSub(index: number, el: HTMLElement): void {
    const r = el.getBoundingClientRect();
    sub = { index, x: isRtl() ? r.left : r.right, y: r.top };
  }

  function activate(item: MenuItem, index: number, el: HTMLElement): void {
    if (item.disabled) return;
    if (item.children) return openSub(index, el);
    ondone();
    item.run?.();
  }

  function onkeydown(e: KeyboardEvent) {
    // A submenu is a DOM child: its handled keys must not move focus here too
    if (e.defaultPrevented || e.isComposing) return;
    const list = buttons();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    const forward = isRtl() ? "ArrowLeft" : "ArrowRight";
    if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
      e.preventDefault();
      list[0]?.click();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      list[i < 0 && d < 0 ? list.length - 1 : (i + d + list.length) % list.length]?.focus();
    } else if ((e.key === "Home" || e.key === "End") && i >= 0) {
      e.preventDefault();
      list[e.key === "Home" ? 0 : list.length - 1]?.focus();
    } else if (e.key === forward && i >= 0 && list[i].getAttribute("aria-haspopup")) {
      e.preventDefault();
      list[i].click();
    } else if (e.key === (isRtl() ? "ArrowRight" : "ArrowLeft") && nested) {
      // Inside a submenu: back to the parent item
      e.preventDefault();
      e.stopPropagation();
      onclose();
    } else if (i >= 0 && e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Type-ahead on a focused item (not the filter field): the next item whose label starts with the typed letter
      const k = fold(e.key);
      const next = [...list.slice(i + 1), ...list.slice(0, i + 1)].find((b) => fold(b.textContent?.trim() ?? "").startsWith(k));
      if (next) {
        e.preventDefault();
        next.focus();
      }
    } else if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      // Esc must not also close listeners below (search bar, popup)
      if (e.key === "Escape") e.stopPropagation();
      onclose();
    }
  }

  function onWindowPointer(e: PointerEvent) {
    if (!menu || menu.contains(e.target as Node)) return;
    if (button?.contains(e.target as Node)) pressedButton = button;
    onclose();
  }
</script>

<svelte:window onpointerdown={onWindowPointer} onblur={onclose} onresize={onclose} />

<div
  bind:this={menu}
  role="menu"
  tabindex="-1"
  class="menu fixed z-50 max-h-[calc(100vh-8px)] max-w-[calc(100vw-8px)] overflow-y-auto"
  style="left: {pos.left}px; top: {pos.top}px{maxHeight === undefined ? '' : `; max-height: ${maxHeight}px`}"
  {onkeydown}
>
  {#if showFilter}
    <input
      type="search"
      class="field field-sm mb-1"
      placeholder={t("sidebar.filterMenu")}
      aria-label={t("sidebar.filterMenu")}
      bind:value={filter}
      oninput={() => (sub = null)}
    />
  {/if}
  {#each shown as item, i (i)}
    {@const index = items.indexOf(item)}
    {#if item.sep && !filter.trim()}<div class="menu-sep" role="separator"></div>{/if}
    {#if item.heading}
      <div class="flex h-8 w-full items-center gap-2 px-2 text-xs text-fg-2" role="presentation" data-menu-heading>
        {#if item.swatch}
          <span class="inline-block size-3 shrink-0 rounded-full {item.swatch}" aria-hidden="true"></span>
        {:else}
          <Icon name={item.icon} size={14} class="text-muted" />
        {/if}
        <span class="min-w-0 flex-1 truncate" title={item.label}>{item.label}</span>
        {#if item.hint}<span class="ms-auto ps-3 truncate text-muted">{item.hint}</span>{/if}
      </div>
    {:else}
      <button
        type="button"
        role={item.checked === undefined ? "menuitem" : item.toggle ? "menuitemcheckbox" : "menuitemradio"}
        aria-checked={item.checked}
        class="menu-item {item.danger ? 'menu-item-danger' : ''}"
        disabled={item.disabled}
        aria-haspopup={item.children ? "menu" : undefined}
        aria-expanded={item.children ? sub?.index === index : undefined}
        aria-keyshortcuts={item.keys && !/ |^Num/.test(item.keys) ? item.keys.replace("Ctrl+", isMac() ? "Meta+" : "Control+") : undefined}
        onclick={(e) => activate(item, index, e.currentTarget)}
        onpointerenter={(e) => {
          if (item.children && !item.disabled) openSub(index, e.currentTarget);
          else if (sub) sub = null;
        }}
      >
        {#if item.swatch}
          <span class="inline-block size-3 shrink-0 rounded-full {item.swatch}" aria-hidden="true"></span>
        {:else}
          <Icon name={item.icon} size={14} />
        {/if}
        <span class="min-w-0 flex-1 truncate" title={item.label}>{item.label}</span>
        {#if item.hint}<span class="ms-auto ps-3 truncate text-xs text-muted">{item.hint}</span>{/if}
        {#if item.keys}<span class="ms-auto shrink-0 ps-3 font-mono text-[11px] text-muted" dir="ltr" aria-hidden="true">{keyLabel(item.keys)}</span>{/if}
        {#if item.checked}<Icon name="check" size={12} class="ms-auto shrink-0" />{/if}
        {#if item.children}<Icon name="chevron-right" size={12} class="ms-auto text-muted rtl:-scale-x-100" />{/if}
      </button>
    {/if}
  {/each}
  {#if sub && items[sub.index]?.children}
    <Self x={sub.x} y={sub.y} items={items[sub.index].children!} onclose={() => (sub = null)} {ondone} nested />
  {/if}
</div>
