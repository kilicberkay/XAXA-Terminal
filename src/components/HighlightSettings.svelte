<script lang="ts">
  import { tick } from "svelte";
  import { t } from "../lib/i18n.svelte";
  import {
    compileRules,
    findMatches,
    HIGHLIGHT_COLORS,
    MAX_PATTERN_LEN,
    MAX_RULES,
    paletteColors,
    patternError,
    type HighlightRule,
  } from "../lib/keywordHighlight";
  import { settings } from "../lib/settings.svelte";
  import Icon from "./Icon.svelte";

  const uid = $props.id();
  // The terminal pane is always dark: the preview uses the default (XAXA Ink) terminal palette
  const COLORS = paletteColors({ background: "#0e0e12" });
  let sample = $state("[12:00:01] WARN disk 91% full · upload failed: timeout · retry OK");
  let addBtn = $state<HTMLButtonElement>();

  const preview = $derived.by(() => {
    const rules = compileRules(settings.highlightRules);
    const parts: { text: string; color?: string }[] = [];
    let at = 0;
    for (const m of findMatches(sample, rules)) {
      if (m.start > at) parts.push({ text: sample.slice(at, m.start) });
      parts.push({ text: sample.slice(m.start, m.end), color: COLORS[rules[m.rule].color] });
      at = m.end;
    }
    if (at < sample.length) parts.push({ text: sample.slice(at) });
    return parts;
  });

  async function add(): Promise<void> {
    if (settings.highlightRules.length >= MAX_RULES) return;
    const rule: HighlightRule = {
      id: crypto.randomUUID(),
      pattern: "",
      regex: false,
      caseSensitive: false,
      color: "cyan",
      enabled: true,
      notify: false,
    };
    settings.highlightRules.push(rule);
    await tick();
    document.getElementById(`${uid}-${rule.id}-pattern`)?.focus();
  }

  async function move(i: number, dir: -1 | 1): Promise<void> {
    const rules = settings.highlightRules;
    const id = rules[i].id;
    [rules[i], rules[i + dir]] = [rules[i + dir], rules[i]];
    // Moving the row's DOM node drops focus: keep it on the same button, or the other one at the list's end
    await tick();
    const edge = dir === -1 ? i + dir === 0 : i + dir === rules.length - 1;
    document.getElementById(`${uid}-${id}-${(dir === -1) !== edge ? "up" : "down"}`)?.focus();
  }

  async function remove(i: number): Promise<void> {
    settings.highlightRules.splice(i, 1);
    await tick();
    addBtn?.focus();
  }
</script>

<section class="space-y-4" aria-labelledby="{uid}-h">
  <h3 id="{uid}-h" class="text-sm font-semibold text-fg-strong">{t("highlight.title")}</h3>
  <div class="flex items-start justify-between gap-4">
    <div>
      <label class="text-sm text-fg" for="{uid}-on">{t("highlight.enable")}</label>
      <p id="{uid}-on-help" class="help">{t("highlight.enableHelp")}</p>
    </div>
    <input
      id="{uid}-on"
      type="checkbox"
      class="switch mt-0.5"
      role="switch"
      aria-describedby="{uid}-on-help"
      bind:checked={settings.keywordHighlight}
    />
  </div>

  <div class="space-y-2">
    <p id="{uid}-rules-help" class="help">{t("highlight.rulesHelp")}</p>
    <ul class="space-y-2" aria-describedby="{uid}-rules-help">
      {#each settings.highlightRules as rule, i (rule.id)}
        {@const error = patternError(rule.pattern, rule.regex)}
        <li class="space-y-2 rounded-lg border border-line p-2.5" aria-label={t("highlight.ruleLabel", { n: i + 1 })}>
          <div class="flex flex-wrap items-center gap-2">
            <input
              type="checkbox"
              class="switch"
              role="switch"
              aria-label={t("highlight.enabled")}
              title={t("highlight.enabled")}
              bind:checked={rule.enabled}
            />
            <input
              id="{uid}-{rule.id}-pattern"
              class="field field-sm min-w-40 flex-1 font-mono"
              maxlength={MAX_PATTERN_LEN}
              spellcheck="false"
              autocomplete="off"
              dir="ltr"
              placeholder={t("highlight.patternPlaceholder")}
              aria-label={t("highlight.pattern")}
              aria-invalid={!!error}
              aria-describedby={error ? `${uid}-${rule.id}-err` : undefined}
              bind:value={rule.pattern}
            />
            <span class="size-3 shrink-0 rounded-full" style:background-color={COLORS[rule.color]} aria-hidden="true"></span>
            <select class="field field-sm w-auto" aria-label={t("highlight.color")} bind:value={rule.color}>
              {#each HIGHLIGHT_COLORS as c (c)}
                <option value={c}>{t(`highlight.colors.${c}`)}</option>
              {/each}
            </select>
            <div class="flex items-center">
              <button
                id="{uid}-{rule.id}-up"
                type="button"
                class="btn-icon"
                aria-label={t("highlight.moveUp")}
                title={t("highlight.moveUp")}
                disabled={i === 0}
                onclick={() => move(i, -1)}><Icon name="arrow-up" size={15} /></button
              >
              <button
                id="{uid}-{rule.id}-down"
                type="button"
                class="btn-icon"
                aria-label={t("highlight.moveDown")}
                title={t("highlight.moveDown")}
                disabled={i === settings.highlightRules.length - 1}
                onclick={() => move(i, 1)}><Icon name="arrow-down" size={15} /></button
              >
              <button
                type="button"
                class="btn-icon hover:text-danger"
                aria-label={t("highlight.remove")}
                title={t("highlight.remove")}
                onclick={() => remove(i)}><Icon name="trash" size={15} /></button
              >
            </div>
          </div>
          {#if error}
            <p id="{uid}-{rule.id}-err" class="field-error" role="alert">{t(`highlight.${error}`)}</p>
          {/if}
          <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs">
            <label class="check"><input type="checkbox" bind:checked={rule.regex} />{t("highlight.regex")}</label>
            <label class="check"><input type="checkbox" bind:checked={rule.caseSensitive} />{t("highlight.caseSensitive")}</label>
            <label class="check"><input type="checkbox" bind:checked={rule.notify} />{t("highlight.notify")}</label>
          </div>
        </li>
      {/each}
    </ul>
    <button
      bind:this={addBtn}
      type="button"
      class="btn btn-sm"
      disabled={settings.highlightRules.length >= MAX_RULES}
      onclick={add}><Icon name="plus" size={14} />{t("highlight.add")}</button
    >
  </div>

  <div>
    <label class="label" for="{uid}-sample">{t("highlight.preview")}</label>
    <input id="{uid}-sample" class="field font-mono" dir="ltr" spellcheck="false" maxlength="300" bind:value={sample} />
    <div class="dark mt-2 overflow-x-auto rounded-lg bg-term-bg px-3 py-2 font-mono text-xs whitespace-pre text-fg" dir="ltr">
      {#each preview as p, i (i)}{#if p.color}<span style:color={p.color}>{p.text}</span>{:else}{p.text}{/if}{/each}
    </div>
  </div>
</section>
