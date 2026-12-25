<script lang="ts">
  import { tick } from "svelte";
  import { app, quickConnect } from "../lib/app.svelte";
  import { resolveProfile } from "../lib/credentials.svelte";
  import { fold } from "../lib/fold";
  import { t } from "../lib/i18n.svelte";
  import { actionKeys, actionLabel, LEADER_GROUPS, LEADER_KEYS, leaderSequence, type ActionId } from "../lib/leaderKeys";
  import { getProtocolMeta, parseQuickConnectUri } from "../lib/protocols";
  import { FIXED_KEYS, keyLabel, shortcut, SHORTCUT_IDS, SHORTCUT_LABELS, type ShortcutId } from "../lib/settings.svelte";
  import { commandItems, runAction, type ActionItem } from "./actions";
  import Icon from "./Icon.svelte";

  let {
    open = $bindable(false),
    mode = $bindable("commands"),
    onshortcut,
  }: {
    open?: boolean;
    /** shortcuts: the list of current key bindings (the cheat sheet) */
    mode?: "commands" | "shortcuts";
    /** Runs an app shortcut's action (App.svelte) */
    onshortcut?: (id: ShortcutId) => void;
  } = $props();

  /** keys: the key menu's keys, shown beside the shortcut in the shortcut list */
  type PaletteItem = ActionItem & { keys?: string };

  let query = $state("");
  let selected = $state(0);
  let confirmSnippetId = $state<string | null>(null);
  let dialogEl = $state<HTMLDialogElement>();
  let inputEl = $state<HTMLInputElement>();
  let listEl = $state<HTMLDivElement>();
  let prevFocus = $state.raw<Element | null>(null);

  /** A whole IPv4 or IPv6 address: nothing is left to type, unlike a host name that may be a search prefix */
  function fullAddress(host: string): boolean {
    if (host.includes(":")) return URL.canParse(`http://[${host}]`);
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) && host.split(".").every((n) => Number(n) <= 255);
  }

  function fuzzyScore(needle: string, haystack: string): number {
    const q = fold(needle);
    const h = fold(haystack);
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

  /** Marks the borders between the caps of a sequence */
  const SEQUENCE = "\u0000";
  const sequence = (keys: string): string => keyLabel(keys).replaceAll(" ", SEQUENCE);

  /** What an item shows at its end: its shortcut (as text) and, in the shortcut list, its keys in the key menu too */
  function shownKeys(item: PaletteItem): string[] {
    if (mode === "shortcuts") return [item.shortcut ?? "", sequence(item.keys ?? "")].filter(Boolean);
    if (item.shortcut) return [item.category === "profile" ? item.shortcut : keyLabel(item.shortcut)];
    const keys = item.action && actionKeys(item.action);
    return keys ? [sequence(keys)] : [];
  }

  const fixedKeys = (combos: string[]): string => combos.map(keyLabel).join(" / ");

  /** Cheat sheet: every app shortcut with its current keys, then the fixed ones; Enter runs the action */
  function shortcutItems(): PaletteItem[] {
    const categoryLabel = t("palette.shortcuts");
    const leader = shortcut("leader");
    const item = (id: string, label: string, keys: string, run: () => void = () => {}, sequence = "", detail?: string): PaletteItem => ({
      id: `shortcut:${id}`,
      category: "shortcut",
      categoryLabel,
      label,
      detail,
      icon: "zap",
      shortcut: keys,
      keys: sequence,
      run,
    });
    return [
      ...SHORTCUT_IDS.map((id) =>
        item(
          id,
          t(SHORTCUT_LABELS[id]),
          // The palette's own key and the fixed Ctrl+K share one entry
          id === "palette" ? fixedKeys([shortcut(id), ...FIXED_KEYS.palette].filter(Boolean)) : keyLabel(shortcut(id)),
          () => {
            if (id !== "palette" && id !== "shortcutList") onshortcut?.(id);
          },
          leaderSequence(id),
        ),
      ),
      // Actions with keys in the key menu only; the group tells which "Pause all" it is
      ...(Object.entries(LEADER_KEYS) as [ActionId, string][])
        .filter(([id]) => !(id in SHORTCUT_LABELS) && id !== "find")
        .map(([id, keys]) => item(id, actionLabel(id), "", () => void runAction(id), leaderSequence(id), t(LEADER_GROUPS[keys[0]]))),
      // Ranges: the first combo of each kind with its last digit / every arrow
      item("switch-tab", t("settings.shortcutSwitchTab"), fixedKeys(FIXED_KEYS.switchTab.slice(0, 2)).replaceAll("1", "1…9"), undefined, leader && `${leader} 1…9`),
      item("switch-pinned-project", t("settings.shortcutSwitchPinnedProject"), keyLabel(FIXED_KEYS.pinnedProject[0]).replace("1", "1…9")),
      item("focus-pane", t("settings.shortcutFocusPane"), keyLabel(FIXED_KEYS.focusPane[0]).replace("↑", "←↑→↓"), undefined, leader && `${leader} W ←↑→↓`),
      item("resize-pane", t("terminal.paneDivider"), "", undefined, leader && `${leader} W Shift+←↑→↓`),
      item("copy-paste", t("settings.shortcutCopyPaste"), fixedKeys(FIXED_KEYS.copyPaste)),
      item("search", t("settings.shortcutSearch"), fixedKeys(FIXED_KEYS.search), undefined, leaderSequence("find")),
      item("open-link", t("terminal.linkPickerTitle"), fixedKeys(FIXED_KEYS.openLink)),
      item("fm-switch", t("settings.shortcutFmSwitchPane"), "Tab"),
      item("git-stage", t("git.stage"), "Space", undefined, "", t("palette.groupGit")),
      item("git-discard", t("git.discard"), "D", undefined, "", t("palette.groupGit")),
      item("git-filter", t("git.filterFiles"), "/", undefined, "", t("palette.groupGit")),
    ];
  }

  const allItems = $derived(!open ? [] : mode === "shortcuts" ? shortcutItems() : commandItems(prevFocus));

  const filtered = $derived.by(() => {
    const q = query.trim();
    if (!q) return allItems;
    if (mode === "commands" && /^project:/i.test(q)) {
      const rest = q.slice("project:".length).trim();
      const projItems = allItems.filter((item) => item.category === "project");
      if (!rest) return projItems;
      return projItems
        .map((item) => ({ item, score: fuzzyScore(rest, `${item.label} ${item.detail ?? ""}`) }))
        .filter((x) => x.score >= 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.item);
    }
    const matches = allItems
      .map((item) => {
        const hay = `${item.label} ${item.detail ?? ""} ${item.categoryLabel}${item.category === "project" ? " project:" : ""}`;
        return { item, score: fuzzyScore(q, hay) };
      })
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.item);
    if (mode === "commands") {
      const parsed = parseQuickConnectUri(q);
      const full = !!parsed && fullAddress(parsed.host);
      if (parsed && (parsed.schemeGiven || parsed.username !== null || full)) {
        // A fuzzy match may be another host (…0.1 also matches …0.11): only a session for the same target replaces
        // Quick connect. SFTP, a path or a key file asks for more than the saved session opens.
        const same = new Set(
          parsed.sftp || parsed.path || parsed.keyPath
            ? []
            : app.profiles
                .filter(
                  (p) =>
                    (p.protocol ?? "ssh") === parsed.protocol &&
                    p.host.toLowerCase() === parsed.host.toLowerCase() &&
                    (p.port === parsed.port || (parsed.username === null && !parsed.portGiven)) &&
                    (parsed.username === null || resolveProfile(p).username === parsed.username),
                )
                .map((p) => `profile:${p.id}`),
        );
        const saved = [...matches, ...allItems].find((m) => same.has(m.id));
        if (saved) return [saved, ...matches.filter((m) => m !== saved)];
        const meta = getProtocolMeta(parsed.protocol);
        const protoLabel = parsed.sftp ? "SFTP" : meta.label;
        const target = parsed.username
          ? `${parsed.username}@${parsed.host}${parsed.portGiven ? `:${parsed.port}` : ""}`
          : `${parsed.host}${parsed.portGiven ? `:${parsed.port}` : ""}`;
        matches.splice(!full && matches.some((m) => m.category === "profile") ? 1 : 0, 0, {
          id: `quick:${q}`,
          category: "action",
          categoryLabel: t("palette.actions"),
          label: t("palette.quickConnect", { target }),
          detail: protoLabel,
          icon: parsed.sftp ? "sftp" : meta.icon,
          run: () => {
            quickConnect(q);
          },
        });
      }
    }
    return matches;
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
    } else {
      if (dlg.open) dlg.close?.();
      // Closed from outside too (the palette shortcut): focus goes back where it was
      restoreFocus();
    }
  });

  // When the query changes, selection always resets to the best match (0)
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
    void filtered; // a new query keeps item 0 selected but may leave the list scrolled away from it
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

  // The next open starts with the commands again
  $effect(() => {
    if (!open) mode = "commands";
  });

  /** Switches between the commands and the shortcut list without closing */
  function showMode(next: "commands" | "shortcuts"): void {
    mode = next;
    query = "";
    selected = 0;
    inputEl?.focus();
  }

  function execute(item: PaletteItem | undefined, shift = false): void {
    if (!item) return;
    if (item.confirmMultiExec && confirmSnippetId !== item.id) {
      confirmSnippetId = item.id;
      inputEl?.focus();
      return;
    }
    confirmSnippetId = null;
    if (item.id === "action:shortcuts") return showMode("shortcuts");
    if (item.id === "shortcut:palette") return showMode("commands");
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
    // Enter/Escape/arrows during an IME composition (CJK input) belong to the composition
    if (e.isComposing) return;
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
  aria-label={mode === "shortcuts" ? t("palette.shortcutsTitle") : t("palette.title")}
  class="modal fixed inset-x-0 top-[12vh] mx-auto mb-auto w-[calc(100%-2rem)] max-w-xl overflow-hidden rounded-xl border border-line bg-raised p-0 text-fg shadow-2xl backdrop:bg-black/50 not-open:hidden"
  oncancel={(e) => {
    e.preventDefault();
    close();
  }}
  onclose={() => {
    if (open && !dialogEl?.open) close();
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
          aria-expanded={filtered.length > 0}
          aria-controls="command-palette-list"
          aria-autocomplete="list"
          aria-activedescendant={filtered[selected] ? `palette-item-${selected}` : undefined}
          aria-label={mode === "shortcuts" ? t("palette.shortcutsPlaceholder") : t("palette.placeholder")}
          placeholder={mode === "shortcuts" ? t("palette.shortcutsPlaceholder") : t("palette.placeholder")}
          class="min-w-0 flex-1 bg-transparent text-sm text-fg placeholder:text-muted focus:outline-none"
          spellcheck="false"
          autocomplete="off"
          onkeydown={onInputKeyDown}
        />
        <kbd class="rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[10px] text-muted">Esc</kbd>
      </div>

      {#if filtered.length === 0}
        <div class="px-4.5 py-7.5 text-center text-sm text-muted" role="status">
          {t("palette.noResults")}
        </div>
      {/if}
      <div
        bind:this={listEl}
        id="command-palette-list"
        role="listbox"
        aria-label={t("palette.results")}
        class="min-h-0 flex-1 overflow-y-auto p-1.5"
        hidden={filtered.length === 0}
      >
        {#each filtered as item, i (item.id)}
          {@const active = i === selected}
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <div
            id="palette-item-{i}"
            role="option"
            tabindex="-1"
            aria-selected={active}
            class="flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors {active
              ? 'bg-accent-soft text-fg-strong'
              : 'text-fg hover:bg-wash'}"
            onpointermove={(e) => {
              if (e.movementX || e.movementY) selected = i;
            }}
            onclick={(e) => execute(item, e.shiftKey && !item.id.startsWith("workspace:"))}
          >
            <Icon name={item.icon} size={15} class={active ? "text-link" : "text-muted"} />
            <div class="min-w-0 flex-1">
              <div class="truncate font-medium" title={item.label} aria-live={item.confirmMultiExec ? "polite" : undefined}>
                {confirmSnippetId === item.id ? t("snippets.confirmBroadcast") : item.label}
              </div>
              {#if item.detail}
                <!-- Hosts and commands read left to right; other details follow their own text -->
                {@const code = item.category === "profile" || item.category === "snippet" || item.category === "project"}
                <div class="truncate text-xs text-muted {code ? 'font-mono' : ''}" dir={code ? "ltr" : "auto"} title={item.detail}>{item.detail}</div>
              {/if}
            </div>
            <!-- In the shortcut list every item has the same category: not repeated on each row -->
            {#if mode !== "shortcuts"}
              <span class="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[11px] text-muted">
                {item.categoryLabel}
              </span>
            {/if}
            {#each shownKeys(item) as keys, k (k)}
              <span class="flex shrink-0 items-center gap-0.5" dir="ltr">
                <!-- Keys pressed one after the other are separate caps -->
                {#each keys.split(SEQUENCE) as cap, c (c)}
                  <kbd class="shrink-0 rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[11px] text-muted">{cap}</kbd>
                {/each}
              </span>
            {/each}
          </div>
        {/each}
      </div>
    </div>
  {/if}
</dialog>
