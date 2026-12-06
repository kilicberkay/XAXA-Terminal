<script lang="ts">
  import { tick } from "svelte";
  import {
    activeTab,
    app,
    closeTab,
    confirmCloseTabs,
    duplicateTab,
    lockVault,
    openForwards,
    openLocal,
    openProfile,
    runSnippet,
    setMultiExec,
    splitPane,
    toggleSidePanel,
    toggleZoom,
    type TabKind,
  } from "../lib/app.svelte";
  import { locale, t } from "../lib/i18n.svelte";
  import { toggleTheme, ui } from "../lib/settings.svelte";
  import Icon, { type IconName } from "./Icon.svelte";

  let { open = $bindable(false) }: { open?: boolean } = $props();

  const tr = (key: string, _fallback?: string): string => t(key);

  const DEFAULT_PORT: Record<string, number> = { ssh: 22, ftp: 21, ftpes: 21, ftps: 990, telnet: 23 };

  const TAB_ICON: Record<TabKind, IconName> = {
    local: "terminal",
    ssh: "server",
    sftp: "folder",
    ftp: "folder",
    telnet: "terminal",
    forwards: "network",
    serial: "usb",
  };

  type Category = "tab" | "profile" | "snippet" | "action";

  interface PaletteItem {
    id: string;
    category: Category;
    categoryLabel: string;
    label: string;
    detail?: string;
    icon: IconName;
    shortcut?: string;
    confirmMultiExec?: boolean;
    run: (shift: boolean) => void;
  }

  let query = $state("");
  let selected = $state(0);
  let confirmSnippetId = $state<string | null>(null);
  let dialogEl = $state<HTMLDialogElement>();
  let inputEl = $state<HTMLInputElement>();
  let listEl = $state<HTMLDivElement>();
  let prevFocus: Element | null = null;

  function fuzzyScore(needle: string, haystack: string): number {
    const loc = locale();
    const q = needle.toLocaleLowerCase(loc);
    const h = haystack.toLocaleLowerCase(loc);
    if (!q) return 1;
    if (h.startsWith(q)) return 1000 - h.length;
    const idx = h.indexOf(q);
    if (idx >= 0) return 500 - idx;
    let qi = 0;
    let score = 0;
    let streak = 0;
    for (let hi = 0; hi < h.length && qi < q.length; hi++) {
      if (h[hi] === q[qi]) {
        qi++;
        streak++;
        score += 10 + streak * 5 + (hi === 0 || /[\s/_@.:-]/.test(h[hi - 1]) ? 15 : 0);
      } else {
        streak = 0;
      }
    }
    return qi === q.length ? score : -1;
  }

  const allItems = $derived.by<PaletteItem[]>(() => {
    if (!open) return [];
    const items: PaletteItem[] = [];

    const tabCat = tr("palette.tabs", "Open Tabs");
    for (const id of app.order) {
      const tab = app.tabs.find((x) => x.id === id);
      if (!tab) continue;
      items.push({
        id: `tab:${tab.id}`,
        category: "tab",
        categoryLabel: tabCat,
        label: tab.title,
        detail: tab.id === app.activeId ? tr("palette.activeTab", "Active") : undefined,
        icon: TAB_ICON[tab.kind],
        run: () => {
          app.activeId = tab.id;
        },
      });
    }

    const profileCat = tr("palette.profiles", "SSH Sessions");
    for (const p of app.profiles) {
      const proto = p.protocol ?? "ssh";
      const isSsh = proto === "ssh";
      const isFtp = proto === "ftp" || proto === "ftps" || proto === "ftpes";
      const defPort = DEFAULT_PORT[proto] ?? 22;
      const hostPort = p.port !== defPort ? `${p.host}:${p.port}` : p.host;
      items.push({
        id: `profile:${p.id}`,
        category: "profile",
        categoryLabel: profileCat,
        label: p.name,
        detail: p.username ? `${p.username}@${hostPort}` : hostPort,
        icon: isFtp ? "folder" : proto === "telnet" ? "terminal" : "server",
        shortcut: isSsh ? tr("palette.shiftSftp", "Shift+↵ SFTP") : undefined,
        run: (shift) => {
          void openProfile(p, isSsh && shift ? "sftp" : "ssh");
        },
      });
    }

    const snippetCat = tr("palette.snippets", "Snippets");
    for (const s of app.snippets) {
      const needsConfirm = app.multiExec && s.execute;
      items.push({
        id: `snippet:${s.id}`,
        category: "snippet",
        categoryLabel: snippetCat,
        label: confirmSnippetId === s.id ? t("snippets.confirmBroadcast") : s.name,
        detail: s.command,
        icon: "zap",
        confirmMultiExec: needsConfirm,
        run: () => void runSnippet(s.command, s.execute, s.name),
      });
    }

    const actionCat = tr("palette.actions", "Actions");
    items.push(
      {
        id: "action:new-local",
        category: "action",
        categoryLabel: actionCat,
        label: t("tabs.newLocal"),
        icon: "terminal",
        shortcut: "Ctrl+Shift+T",
        run: () => openLocal(null),
      },
      {
        id: "action:new-profile",
        category: "action",
        categoryLabel: actionCat,
        label: t("sidebar.newSession"),
        icon: "plus",
        run: () => {
          app.editor = { profile: null };
        },
      },
      {
        id: "action:forwards",
        category: "action",
        categoryLabel: actionCat,
        label: t("tabs.forwards"),
        icon: "network",
        run: () => openForwards(),
      },
      {
        id: "action:multi-exec",
        category: "action",
        categoryLabel: actionCat,
        label: tr("palette.toggleMultiExec", "Toggle Multi-exec"),
        detail: app.multiExec ? tr("palette.on", "On") : tr("palette.off", "Off"),
        icon: "broadcast",
        run: () => setMultiExec(!app.multiExec),
      },
      {
        id: "action:theme",
        category: "action",
        categoryLabel: actionCat,
        label: ui.dark ? t("status.switchLight") : t("status.switchDark"),
        icon: ui.dark ? "sun" : "moon",
        run: () => toggleTheme(),
      },
      {
        id: "action:settings",
        category: "action",
        categoryLabel: actionCat,
        label: t("status.settings"),
        icon: "settings",
        shortcut: "Ctrl+,",
        run: () => {
          app.settingsOpen = true;
        },
      },
      {
        id: "action:lock",
        category: "action",
        categoryLabel: actionCat,
        label: t("status.lockVault"),
        icon: "lock",
        shortcut: "Ctrl+Shift+L",
        run: () => lockVault(),
      },
    );

    const cur = activeTab();
    if (cur && (cur.kind === "local" || cur.kind === "ssh")) {
      items.push(
        {
          id: "action:split-pane",
          category: "action",
          categoryLabel: actionCat,
          label: t("settings.shortcutSplitPane"),
          icon: "layout-grid",
          shortcut: "Ctrl+Shift+D",
          run: () => splitPane(cur),
        },
        {
          id: "action:zoom-pane",
          category: "action",
          categoryLabel: actionCat,
          label: t("settings.shortcutZoomPane"),
          icon: "maximize",
          shortcut: "Ctrl+Shift+Z",
          run: () => toggleZoom(cur),
        },
      );
    }
    if (cur && cur.kind === "ssh") {
      items.push({
        id: "action:toggle-files",
        category: "action",
        categoryLabel: actionCat,
        label: t("settings.shortcutTogglePanels"),
        icon: "folder",
        shortcut: "Ctrl+Shift+B",
        run: () => toggleSidePanel(cur),
      });
    }
    if (cur && cur.kind !== "forwards") {
      items.push({
        id: "action:dup-tab",
        category: "action",
        categoryLabel: actionCat,
        label: t("tabMenu.duplicate"),
        icon: "copy",
        run: () => duplicateTab(cur),
      });
    }
    if (cur) {
      items.push({
        id: "action:close-tab",
        category: "action",
        categoryLabel: actionCat,
        label: t("tabMenu.close"),
        icon: "x",
        shortcut: "Ctrl+Shift+W",
        run: () => void confirmCloseTabs([cur]).then((ok) => ok && closeTab(cur.id)),
      });
    }

    return items;
  });

  const filtered = $derived.by(() => {
    const q = query.trim();
    if (!q) return allItems;
    return allItems
      .map((item) => {
        const hay = `${item.label} ${item.detail ?? ""} ${item.categoryLabel}`;
        return { item, score: fuzzyScore(q, hay) };
      })
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.item);
  });

  $effect(() => {
    const dlg = dialogEl;
    if (!dlg) return;
    if (open) {
      prevFocus = document.activeElement;
      query = "";
      selected = 0;
      if (!dlg.open) dlg.showModal?.();
      void tick().then(() => inputEl?.focus());
    } else if (dlg.open) {
      dlg.close?.();
    }
  });

  // Arama metni değişince seçim her zaman en iyi eşleşmeye (0) sıfırlanır
  $effect(() => {
    void query;
    selected = 0;
    confirmSnippetId = null;
  });

  $effect(() => {
    if (selected >= filtered.length) selected = 0;
  });

  $effect(() => {
    if (!open) return;
    const el = listEl?.querySelector<HTMLElement>(`#palette-item-${selected}`);
    el?.scrollIntoView?.({ block: "nearest" });
  });

  function restoreFocus(): void {
    const el = prevFocus;
    prevFocus = null;
    if (el instanceof HTMLElement && el.isConnected) void tick().then(() => el.focus());
  }

  function close(): void {
    confirmSnippetId = null;
    open = false;
    restoreFocus();
  }

  function execute(item: PaletteItem | undefined, shift = false): void {
    if (!item) return;
    if (item.confirmMultiExec && item.id.startsWith("snippet:")) {
      const sid = item.id.slice("snippet:".length);
      if (confirmSnippetId !== sid) {
        confirmSnippetId = sid;
        return;
      }
    }
    confirmSnippetId = null;
    const prev = prevFocus;
    prevFocus = null;
    open = false;
    item.run(shift);
    void tick().then(() => {
      if (
        prev instanceof HTMLElement &&
        prev.isConnected &&
        !document.querySelector("dialog[open]") &&
        (document.activeElement === null || document.activeElement === document.body)
      ) {
        prev.focus();
      }
    });
  }

  function onInputKeyDown(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (filtered.length) selected = (selected + 1) % filtered.length;
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (filtered.length) selected = (selected - 1 + filtered.length) % filtered.length;
    } else if (e.key === "Home") {
      e.preventDefault();
      selected = 0;
    } else if (e.key === "End") {
      e.preventDefault();
      selected = Math.max(0, filtered.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      execute(filtered[selected], e.shiftKey);
    }
  }
</script>

<dialog
  bind:this={dialogEl}
  aria-label={tr("palette.title")}
  class="modal fixed inset-x-0 top-[12vh] mx-auto mb-auto w-[calc(100%-2rem)] max-w-xl overflow-hidden rounded-xl border border-line bg-raised p-0 text-fg shadow-2xl backdrop:bg-black/50 not-open:hidden"
  oncancel={(e) => {
    e.preventDefault();
    close();
  }}
  onclose={() => {
    if (open) close();
  }}
  onmousedown={(e) => {
    if (e.target === e.currentTarget) close();
  }}
>
  {#if open}
    <div class="flex max-h-[70vh] flex-col">
      <div class="flex items-center gap-2 border-b border-line px-3 py-2.5">
        <Icon name="search" size={16} class="text-muted" />
        <input
          bind:this={inputEl}
          bind:value={query}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="command-palette-list"
          aria-autocomplete="list"
          aria-activedescendant={filtered[selected] ? `palette-item-${selected}` : undefined}
          aria-label={tr("palette.placeholder")}
          placeholder={tr("palette.placeholder")}
          class="min-w-0 flex-1 bg-transparent text-sm text-fg placeholder:text-muted focus:outline-none"
          spellcheck="false"
          autocomplete="off"
          onkeydown={onInputKeyDown}
        />
        <kbd class="rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[10px] text-muted">Esc</kbd>
      </div>

      <div
        bind:this={listEl}
        id="command-palette-list"
        role="listbox"
        aria-label={tr("palette.results")}
        class="min-h-0 flex-1 overflow-y-auto p-1.5"
      >
        {#if filtered.length === 0}
          <div class="px-3 py-6 text-center text-sm text-muted">
            {tr("palette.noResults")}
          </div>
        {:else}
          {#each filtered as item, i (item.id)}
            {@const active = i === selected}
            <!-- svelte-ignore a11y_click_events_have_key_events -->
            <div
              id="palette-item-{i}"
              role="option"
              tabindex="-1"
              aria-selected={active}
              class="flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors {active
                ? 'bg-primary-500/15 text-fg-strong'
                : 'text-fg hover:bg-wash'}"
              onpointermove={(e) => {
                if (e.movementX || e.movementY) selected = i;
              }}
              onclick={(e) => execute(item, e.shiftKey)}
            >
              <Icon name={item.icon} size={15} class={active ? "text-link" : "text-muted"} />
              <div class="min-w-0 flex-1">
                <div class="truncate font-medium">{item.label}</div>
                {#if item.detail}
                  <div class="truncate font-mono text-xs text-muted" dir="ltr">{item.detail}</div>
                {/if}
              </div>
              <span class="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[10px] text-muted">
                {item.categoryLabel}
              </span>
              {#if item.shortcut}
                <kbd class="shrink-0 rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[10px] text-muted">
                  {item.shortcut}
                </kbd>
              {/if}
            </div>
          {/each}
        {/if}
      </div>
    </div>
  {/if}
</dialog>
