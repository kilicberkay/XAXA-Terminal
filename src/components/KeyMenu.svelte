<script lang="ts">
  import { activeTab, app, cycleTab, focusAdjacentPane, moveActiveTab, tabStrip, visibleCount } from "../lib/app.svelte";
  import { isRtl, t } from "../lib/i18n.svelte";
  import { actionLabel, LEADER_GROUPS, LEADER_KEYS, pressedKey, skipRepeat, type ActionId } from "../lib/leaderKeys";
  import { comboOf, keyLabel, shortcut, SHORTCUT_LABELS, type ShortcutId } from "../lib/settings.svelte";
  import { commandItems, resizeFocusedPane } from "./actions";

  /** The menu behind the leader (Ctrl+Shift+K): the next one or two keys run an action. App.svelte passes every key to press(). */
  let {
    open = $bindable(false),
    onshortcut,
    onfocuscontent,
  }: {
    open?: boolean;
    /** Runs an app shortcut's action (App.svelte) */
    onshortcut: (id: ShortcutId) => void;
    /** Moves the focus into the active tab */
    onfocuscontent: () => Promise<void>;
  } = $props();

  interface Row {
    /** The keys that trigger it, as pressedKey gives them */
    keys: string[];
    caps: string;
    label: string;
    detail?: string;
    chord?: string;
    group?: boolean;
    disabled?: boolean;
    /** Several keys in one row, a hint and no button; inside a group the menu stays open for the next arrow */
    arrows?: boolean;
    run: (key: string) => void;
  }

  let dialogEl = $state<HTMLDialogElement>();
  let menuEl = $state<HTMLDivElement>();
  /** The open group's letter, "" at the top */
  let group = $state("");
  let origin = $state.raw<Element | null>(null);
  let start = "";

  const place = (): string => `${app.activeId} ${activeTab()?.focusedPane}`;
  /** -1 / 1 through the strip for the left / right arrow: tabs run right to left in RTL */
  const step = (key: string): 1 | -1 => ((key === "→") !== isRtl() ? 1 : -1);

  const items = $derived(open ? commandItems(origin).filter((i) => i.action && LEADER_KEYS[i.action]) : []);
  const project = $derived(group === "G" ? items.find((i) => i.project)?.project : undefined);

  const rows = $derived.by<Row[]>(() => {
    if (!open) return [];
    const actions = (Object.entries(LEADER_KEYS) as [ActionId, string][]).flatMap(([id, keys]): (Row & { path: string })[] => {
      const item = items.find((i) => i.action === id);
      // These two open the palette, which has no command for itself
      const own = id === "palette" || id === "shortcutList" ? id : null;
      if (!item && !own) return [];
      const key = keys.split(" ").at(-1)!;
      return [{
        path: keys.slice(0, -key.length).trim(),
        keys: [key],
        caps: key,
        label: id === "palette" ? t("palette.title") : !item || item.project ? actionLabel(id) : item.label,
        chord: id in SHORTCUT_LABELS ? shortcut(id as ShortcutId) : item?.shortcut,
        run: () => (own ? onshortcut(own) : item?.run(false)),
      }];
    });
    const here = actions.filter((r) => r.path === group);
    const tab = activeTab();
    const panes = tab && !tab.zoomed ? visibleCount(tab) : 0;
    const tabs = tabStrip().tabs.length;
    const arrows = ["←", "↑", "→", "↓"];
    const focus: Row = {
      keys: arrows,
      caps: "←↑→↓",
      label: t("settings.shortcutFocusPane"),
      arrows: true,
      run: (key) => tab && focusAdjacentPane(tab, key === "↑" || key === "↓" ? (key === "↓" ? 1 : -1) : step(key), key === "↑" || key === "↓"),
    };
    if (group === "T" && tabs > 1)
      here.push(
        { path: "", keys: ["←", "→"], caps: "←→", label: `${t("settings.shortcutPrevTab")} / ${t("settings.shortcutNextTab")}`, arrows: true, run: (key) => cycleTab(step(key)) },
        {
          path: "",
          keys: ["Shift+←", "Shift+→"],
          caps: "Shift+←→",
          label: `${t("settings.shortcutMoveTabLeft")} / ${t("settings.shortcutMoveTabRight")}`,
          arrows: true,
          run: (key) => moveActiveTab(step(key.slice(-1))),
        },
      );
    if (group === "W" && panes > 1)
      here.push(
        { path: "", ...focus },
        {
          path: "",
          keys: arrows.map((a) => `Shift+${a}`),
          caps: "Shift+←↑→↓",
          label: t("terminal.paneDivider"),
          arrows: true,
          run: (key) => tab && resizeFocusedPane(tab, key.slice(-1) as "←"),
        },
      );
    if (group) return here;
    const groups = Object.entries(LEADER_GROUPS).flatMap(([letter, label]): Row[] => {
      const empty = !actions.some((r) => r.path === letter);
      // Git is the one group that is often empty for a reason worth saying; an empty group of the others is left out
      if (empty && letter !== "G") return [];
      return [{ keys: [letter], caps: letter, label: t(label), detail: empty ? t("err.git.noRepo") : undefined, group: true, disabled: empty, run: () => (group = letter) }];
    });
    return [
      ...groups,
      ...here,
      ...(tabs ? [{ keys: [..."123456789"], caps: "1–9", label: t("settings.shortcutSwitchTab"), arrows: true, run: (key: string) => {
        const id = tabStrip().tabs[Number(key) - 1]?.id;
        if (id) app.activeId = id;
      } }] : []),
      ...(panes > 1 ? [focus] : []),
    ];
  });
  const title = $derived(group ? t(LEADER_GROUPS[group]) : t("settings.shortcutLeader"));

  $effect(() => {
    if (!dialogEl) return;
    if (open && !dialogEl.open) {
      origin = document.activeElement;
      start = place();
      group = "";
      dialogEl.showModal();
      menuEl?.focus();
    } else if (!open && dialogEl.open) dialogEl.close(); // locked, or closed by the app
  });

  /** Before the action runs, so it finds the focus where it was; after a walk the focus arrives a moment later */
  function close(): Promise<void> | undefined {
    if (!open) return;
    open = false;
    dialogEl?.close();
    if (place() !== start) return onfocuscontent();
    if (origin instanceof HTMLElement && origin.isConnected) origin.focus({ preventScroll: true });
  }

  function run(row: Row, key: string): void {
    if (row.disabled) return;
    if (row.group) return row.run(key);
    // Walking tabs and panes goes on until Enter or Esc
    if (group && row.arrows) return row.run(key);
    if (row.arrows) {
      row.run(key);
      void close();
      return;
    }
    const moved = close();
    // Else a terminal that takes the focus now would end a rename the action starts
    if (moved) void moved.then(() => row.run(key));
    else row.run(key);
  }

  /** Every key while the menu is open: one it does not know does nothing, and none reaches the terminal */
  export function press(e: KeyboardEvent): void {
    const combo = comboOf(e);
    if (combo && combo === shortcut("lock")) {
      close();
      return onshortcut("lock");
    }
    const key = pressedKey(e, rows.flatMap((r) => r.keys));
    const row = key ? rows.find((r) => r.keys.includes(key)) : undefined;
    // The held leader must not open and close the menu again and again
    if (e.repeat && !(group && row?.arrows)) return;
    const buttons = [...(menuEl?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape" || (combo && combo === shortcut("leader"))) close();
    else if (e.key === "Enter") {
      if (at < 0) close();
      else buttons[at].click();
    } else if (e.key === "Tab") buttons[(at + (e.shiftKey ? (at < 0 ? 0 : -1) : 1) + buttons.length) % buttons.length]?.focus();
    else if (e.key === "Backspace") {
      group = "";
      menuEl?.focus();
    } else if (row && key && !(row.arrows && skipRepeat(e))) {
      run(row, key);
      if (open) menuEl?.focus();
    }
  }
</script>

<svelte:window onblur={() => void close()} />

<!-- Modal, so nothing behind it can take the focus while the arrows walk through tabs. At the bottom: the tab strip stays visible. -->
<dialog
  bind:this={dialogEl}
  aria-label={t("settings.shortcutLeader")}
  class="key-menu fixed inset-x-0 top-auto bottom-10 mx-auto mt-0 mb-0 w-[calc(100%-2rem)] max-w-4xl overflow-hidden rounded-xl border border-line bg-raised p-0 text-sm text-fg backdrop:bg-transparent"
  oncancel={(e) => {
    e.preventDefault();
    close();
  }}
  onmousedown={(e) => e.target === e.currentTarget && close()}
>
  {#if open}
    <div class="flex h-9 items-center gap-2 border-b border-line px-3 text-xs">
      <span class="kbd" dir="ltr">{keyLabel(shortcut("leader")) || "…"}</span>
      {#if group}<span class="kbd">{group}</span>{/if}
      <span class="font-semibold text-fg-strong">{title}</span>
      {#if project}<span class="min-w-0 truncate font-mono text-muted" dir="ltr" data-key-menu-project>{project}</span>{/if}
      <span class="ms-auto flex shrink-0 items-center gap-1.5 text-muted">
        {#if group}<span class="kbd">Backspace</span>{t("settings.shortcutLeader")}{/if}
        <span class="kbd">Esc</span>{t("common.close")}
      </span>
    </div>
  {/if}
  <div
    bind:this={menuEl}
    role="menu"
    tabindex="-1"
    aria-label={title}
    aria-describedby="key-menu-entries"
    class="grid max-h-[50vh] grid-cols-2 gap-x-2 overflow-y-auto p-1.5 outline-none sm:grid-cols-3"
  >
    {#snippet entry(row: Row)}
      <span class="kbd min-w-5 shrink-0 justify-center" dir="ltr">{keyLabel(row.caps)}</span>
      <span class="min-w-0 flex-1 whitespace-normal">{row.label}{row.group && !row.disabled ? "…" : ""}</span>
      {#if row.detail}<span class="min-w-0 truncate text-xs text-muted">{row.detail}</span>{/if}
      {#if row.chord}<span class="shrink-0 font-mono text-[11px] text-muted max-lg:hidden" dir="ltr">{keyLabel(row.chord)}</span>{/if}
    {/snippet}
    {#each rows as row (row.caps)}
      {#if row.arrows}
        <div class="menu-item h-auto min-h-8 pointer-events-none" role="presentation">{@render entry(row)}</div>
      {:else}
        <button
          type="button"
          role="menuitem"
          tabindex="-1"
          class="menu-item h-auto min-h-8"
          disabled={row.disabled}
          aria-haspopup={row.group ? "menu" : undefined}
          title={row.detail ?? row.label}
          onclick={() => run(row, row.keys[0])}
        >
          {@render entry(row)}
        </button>
      {/if}
    {/each}
  </div>
  <!-- Read when the menu opens (its description) and when another group opens -->
  <div id="key-menu-entries" class="sr-only" role="status">
    {rows.map((r) => `${keyLabel(r.caps)} ${r.label}${r.detail ? `: ${r.detail}` : ""}`).join(", ")}
  </div>
</dialog>
