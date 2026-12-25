<script lang="ts">
  import { tick } from "svelte";
  import { t } from "../lib/i18n.svelte";
  import type { TerminalLinkMatch } from "../lib/terminalLinks";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let {
    open,
    links,
    isRemote = false,
    onopen,
    onreveal,
    oncopy,
    onclose,
  }: {
    open: boolean;
    links: TerminalLinkMatch[];
    isRemote?: boolean;
    onopen: (link: TerminalLinkMatch) => void;
    onreveal: (link: TerminalLinkMatch) => void;
    oncopy: (link: TerminalLinkMatch) => void;
    onclose: () => void;
  } = $props();

  const uid = $props.id();
  let query = $state("");
  let selected = $state(0);
  let inputEl = $state<HTMLInputElement>();
  let listEl = $state<HTMLUListElement>();

  const filtered = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return links;
    return links.filter(
      (l) => l.raw.toLowerCase().includes(q) || l.target.toLowerCase().includes(q) || l.kind.includes(q),
    );
  });

  const selectedItem = $derived(filtered[selected]);

  let wasOpen = false;
  $effect(() => {
    if (open && !wasOpen) {
      query = "";
      selected = 0;
      void tick().then(() => inputEl?.focus());
    }
    wasOpen = open;
  });

  $effect(() => {
    void query;
    selected = 0;
  });

  $effect(() => {
    if (selected >= filtered.length) selected = Math.max(0, filtered.length - 1);
  });

  $effect(() => {
    if (!open) return;
    void filtered;
    const el = listEl?.querySelector<HTMLElement>(`#${CSS.escape(`${uid}-opt-${selected}`)}`);
    el?.scrollIntoView?.({ block: "nearest" });
  });

  function canReveal(link: TerminalLinkMatch): boolean {
    return link.kind === "local-path" || (link.kind === "file-uri" && !isRemote);
  }

  function badge(link: TerminalLinkMatch): string {
    if (link.kind === "web") return "WEB";
    if (link.kind === "remote-path") return "SFTP";
    if (link.kind === "file-uri") return "FILE";
    return "PATH";
  }

  function openLabel(link: TerminalLinkMatch): string {
    if (link.kind === "web") return t("terminal.openUrl");
    if (link.kind === "remote-path" || (link.kind === "file-uri" && isRemote)) return t("terminal.openInSftp");
    return t("terminal.openPath");
  }

  function onKey(e: KeyboardEvent): void {
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
      e.preventDefault();
      if (filtered.length) selected = (selected + 1) % filtered.length;
    } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
      e.preventDefault();
      if (filtered.length) selected = (selected - 1 + filtered.length) % filtered.length;
    } else if (e.key === "Home") {
      e.preventDefault();
      selected = 0;
    } else if (e.key === "End") {
      e.preventDefault();
      selected = Math.max(0, filtered.length - 1);
    } else if (e.key === "Enter") {
      const item = filtered[selected];
      if (!item) return;
      e.preventDefault();
      if (e.shiftKey && canReveal(item)) onreveal(item);
      else onopen(item);
      onclose();
    } else if ((e.ctrlKey || e.metaKey) && e.code === "KeyC") {
      const hasInputSel = inputEl ? inputEl.selectionStart !== inputEl.selectionEnd : false;
      const hasDocSel = !!window.getSelection()?.toString();
      if (hasInputSel || hasDocSel) return;
      const item = filtered[selected];
      if (!item) return;
      e.preventDefault();
      oncopy(item);
      onclose();
    }
  }
</script>

<Modal {open} title={t("terminal.linkPickerTitle")} onclose={onclose} width="max-w-xl">
  <div class="flex flex-col gap-3">
    <input
      bind:this={inputEl}
      bind:value={query}
      onkeydown={onKey}
      type="text"
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={filtered.length > 0}
      aria-controls="{uid}-list"
      aria-activedescendant={selectedItem ? `${uid}-opt-${selected}` : undefined}
      class="field w-full"
      placeholder={t("terminal.linkPickerPlaceholder")}
      aria-label={t("terminal.linkPickerPlaceholder")}
      spellcheck="false"
      autocomplete="off"
    />

    {#if filtered.length === 0}
      <p class="py-6 text-center text-sm text-muted" role="status">{t("terminal.linkPickerEmpty")}</p>
    {:else}
      <ul
        bind:this={listEl}
        id="{uid}-list"
        class="max-h-80 overflow-y-auto divide-y divide-hairline rounded-md border border-line bg-surface"
        role="listbox"
        aria-label={t("terminal.linkPickerTitle")}
      >
        {#each filtered as item, idx (`${item.kind}:${item.target}:${item.line ?? ""}:${idx}`)}
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <li
            id="{uid}-opt-{idx}"
            role="option"
            aria-selected={idx === selected}
            class="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-xs transition-colors {idx === selected
              ? 'bg-accent-soft text-fg-strong'
              : 'text-fg-2 hover:bg-wash'}"
            onmouseenter={() => (selected = idx)}
            onmousedown={(e) => e.preventDefault()}
            onclick={() => {
              onopen(item);
              onclose();
            }}
          >
            <span class="shrink-0 rounded bg-wash px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted">
              {badge(item)}
            </span>
            <span class="min-w-0 flex-1 truncate font-mono" dir="ltr" title={item.raw}>{item.raw}</span>
          </li>
        {/each}
      </ul>
    {/if}
    <p class="text-[11px] text-muted">{t("terminal.linkPickerHint")}</p>
  </div>

  {#snippet footer()}
    {#if selectedItem}
      <button
        type="button"
        class="btn btn-sm"
        onclick={() => {
          oncopy(selectedItem);
          onclose();
        }}
      >
        <Icon name="copy" size={13} />
        {t("termMenu.copy")}
      </button>
      {#if canReveal(selectedItem)}
        <button
          type="button"
          class="btn btn-sm"
          onclick={() => {
            onreveal(selectedItem);
            onclose();
          }}
        >
          <Icon name="folder" size={13} />
          {t("terminal.revealInFolder")}
        </button>
      {/if}
      <button
        type="button"
        class="btn btn-primary btn-sm"
        onclick={() => {
          onopen(selectedItem);
          onclose();
        }}
      >
        <Icon name={selectedItem.kind === "web" ? "external-link" : "folder"} size={13} />
        {openLabel(selectedItem)}
      </button>
    {/if}
  {/snippet}
</Modal>
