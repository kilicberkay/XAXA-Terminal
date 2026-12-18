<script lang="ts">
  import { app } from "../lib/app.svelte";
  import { fold } from "../lib/fold";
  import { locale, t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";

  let { value = $bindable(""), id, placeholder }: { value?: string; id: string; placeholder?: string } = $props();

  let open = $state(false);
  let filtering = $state(false);
  let active = $state(0);
  let pos = $state("");

  const groups = $derived(
    [...new Set(app.profiles.map((p) => p.group?.trim() ?? "").filter((g) => !!g))].sort((a, b) =>
      a.localeCompare(b, locale()),
    ),
  );
  const options = $derived.by(() => {
    const typed = value.trim();
    const q = filtering ? fold(typed) : "";
    const list: { value: string; label: string; create?: boolean }[] = [{ value: "", label: t("profile.noGroup") }];
    for (const g of groups) if (fold(g).includes(q)) list.push({ value: g, label: g });
    if (filtering && typed && !groups.some((g) => g.toLocaleLowerCase(locale()) === typed.toLocaleLowerCase(locale())))
      list.push({ value: typed, label: t("profile.createGroup", { name: typed }), create: true });
    return list;
  });

  function show(input: HTMLInputElement): void {
    // The modal body scrolls (overflow): the list is fixed-positioned so it is not clipped, and opens upward if it does not fit below
    const r = input.getBoundingClientRect();
    const below = window.innerHeight - r.bottom;
    pos = `left: ${r.left}px; width: ${r.width}px; ${below < 200 && r.top > below ? `bottom: ${window.innerHeight - r.top + 4}px` : `top: ${r.bottom + 4}px`}`;
    filtering = false;
    active = Math.max(0, options.findIndex((o) => o.value === value.trim()));
    open = true;
  }

  function choose(i: number): void {
    const o = options[i];
    if (!o) return;
    value = o.value;
    open = false;
  }

  function onkeydown(e: KeyboardEvent & { currentTarget: HTMLInputElement }): void {
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) return show(e.currentTarget);
      const d = e.key === "ArrowDown" ? 1 : -1;
      active = (active + d + options.length) % options.length;
    } else if (e.key === "Enter" && open) {
      e.preventDefault();
      choose(active);
    } else if (e.key === "Escape" && open) {
      // An open list swallows Esc so the parent <dialog> does not close
      e.preventDefault();
      e.stopPropagation();
      open = false;
    } else if (e.key === "Tab") {
      open = false;
    }
  }

  $effect(() => {
    if (!open) return;
    document.getElementById(`${id}-opt-${active}`)?.scrollIntoView?.({ block: "nearest" });
    // The list's own scroll (wheel, scrollIntoView above) must not close it; a scroll under it must
    const close = (e: Event) => {
      if (e.target !== document.getElementById(`${id}-list`)) open = false;
    };
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  });
</script>

<input
  {id}
  class="field"
  {value}
  {placeholder}
  role="combobox"
  aria-expanded={open}
  aria-controls="{id}-list"
  aria-autocomplete="list"
  aria-activedescendant={open ? `${id}-opt-${active}` : undefined}
  spellcheck="false"
  autocomplete="off"
  oninput={(e) => {
    value = e.currentTarget.value;
    if (!open) show(e.currentTarget);
    filtering = true;
    active = value.trim() && options.length > 1 ? 1 : 0;
  }}
  onclick={(e) => {
    if (!open) show(e.currentTarget);
  }}
  onblur={() => (open = false)}
  {onkeydown}
/>
{#if open}
  <!-- Mouse down keeps focus in the input so blur does not close the list before the click -->
  <div
    id="{id}-list"
    role="listbox"
    tabindex="-1"
    aria-label={t("profile.group")}
    class="menu fixed z-50 max-h-60 overflow-y-auto"
    style={pos}
    onmousedown={(e) => e.preventDefault()}
  >
    {#each options as o, i (o.create ? "\u0000new" : o.value)}
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <div
        id="{id}-opt-{i}"
        role="option"
        tabindex="-1"
        aria-selected={i === active}
        class="menu-item {i === active ? 'bg-wash text-fg-strong' : ''}"
        onpointermove={() => (active = i)}
        onclick={() => choose(i)}
      >
        {#if o.create}<Icon name="plus" size={14} />{/if}
        <span class="truncate">{o.label}</span>
      </div>
    {/each}
  </div>
{/if}
