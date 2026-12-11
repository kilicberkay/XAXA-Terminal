<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { t } from "../lib/i18n.svelte";
  import { toast, UNDO_MS } from "../lib/toast.svelte";
  import {
    compileRules,
    HIGHLIGHT_COLORS,
    matchText,
    MAX_PATTERN_LEN,
    MAX_RULES,
    paletteColors,
    patternError,
    regexTooSlow,
    type HighlightRule,
    type Match,
  } from "../lib/keywordHighlight";
  import { markRuleSlow, settings, ui } from "../lib/settings.svelte";
  import { terminalTheme } from "../lib/terminalTheme";
  import Icon from "./Icon.svelte";

  const uid = $props.id();
  /** How long typing must pause before a pattern is validated (also on blur) */
  const VALIDATE_DELAY_MS = 600;
  let sample = $state("[12:00:01] WARN disk 91% full · upload failed: timeout · retry OK");
  let addBtn = $state<HTMLButtonElement>();
  let previewBox = $state<HTMLDivElement>();
  /** Announced by screen readers after a move */
  let announce = $state("");
  /** Syntax errors are shown after a pause or on blur, not on every keystroke */
  let shown = $state<Record<string, boolean>>({});
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  onDestroy(() => {
    for (const id of timers.values()) clearTimeout(id);
    timers.clear();
  });

  // Same palette as the terminal: the scheme, and --term-bg of the (always dark) pane for the default one
  const theme = $derived.by(() => {
    void ui.dark;
    const bg = previewBox && getComputedStyle(previewBox).getPropertyValue("--term-bg").trim();
    return terminalTheme(settings.terminalScheme, bg || undefined);
  });
  const colors = $derived(paletteColors(theme));

  // Regex rules match in the worker, so the preview is asynchronous like the terminal
  let matches = $state<Match[]>([]);
  const compiled = $derived(compileRules(settings.highlightRules));
  $effect(() => {
    const text = sample;
    const rules = compiled;
    let stale = false;
    void matchText(text, rules, markRuleSlow).then((m) => {
      if (!stale) matches = m;
    });
    return () => (stale = true);
  });
  const preview = $derived.by(() => {
    const parts: { text: string; color?: string }[] = [];
    let at = 0;
    for (const m of matches) {
      if (m.end > sample.length || !compiled[m.rule]) continue;
      if (m.start > at) parts.push({ text: sample.slice(at, m.start) });
      parts.push({ text: sample.slice(m.start, m.end), color: colors[compiled[m.rule].color] });
      at = m.end;
    }
    if (at < sample.length) parts.push({ text: sample.slice(at) });
    return parts;
  });

  function errorOf(rule: HighlightRule): string {
    if (rule.slow) return t("highlight.slow");
    return shown[rule.id] && patternError(rule.pattern, rule.regex) ? t("highlight.invalid") : "";
  }

  /** Shows syntax errors and runs the regex against hostile input in the worker */
  async function validate(rule: HighlightRule): Promise<void> {
    clearTimeout(timers.get(rule.id));
    timers.delete(rule.id);
    shown[rule.id] = true;
    if (!rule.regex || !rule.pattern || patternError(rule.pattern, true)) return;
    const pattern = rule.pattern;
    if ((await regexTooSlow(pattern, rule.caseSensitive)) && rule.pattern === pattern) markRuleSlow(rule.id);
  }

  function edited(rule: HighlightRule): void {
    rule.slow = false;
    shown[rule.id] = false;
    clearTimeout(timers.get(rule.id));
    timers.set(
      rule.id,
      setTimeout(() => void validate(rule), VALIDATE_DELAY_MS),
    );
  }

  async function add(): Promise<void> {
    if (settings.highlightRules.length >= MAX_RULES) return;
    const rule: HighlightRule = {
      id: crypto.randomUUID(),
      pattern: "",
      regex: false,
      caseSensitive: false,
      wholeWord: true,
      color: "cyan",
      enabled: true,
      notify: false,
      slow: false,
    };
    settings.highlightRules.push(rule);
    await tick();
    document.getElementById(`${uid}-${rule.id}-pattern`)?.focus();
  }

  async function move(i: number, dir: -1 | 1): Promise<void> {
    const rules = settings.highlightRules;
    const id = rules[i].id;
    [rules[i], rules[i + dir]] = [rules[i + dir], rules[i]];
    announce = t("highlight.moved", { n: i + dir + 1 });
    // Moving the row's DOM node drops focus: keep it on the same button, or the other one at the list's end
    await tick();
    const edge = dir === -1 ? i + dir === 0 : i + dir === rules.length - 1;
    document.getElementById(`${uid}-${id}-${(dir === -1) !== edge ? "up" : "down"}`)?.focus();
  }

  async function remove(i: number): Promise<void> {
    const [rule] = settings.highlightRules.splice(i, 1);
    clearTimeout(timers.get(rule.id));
    timers.delete(rule.id);
    delete shown[rule.id];
    toast(t("highlight.removed"), "info", UNDO_MS, {
      label: t("common.undo"),
      run: () => {
        const rules = settings.highlightRules;
        if (!rules.some((r) => r.id === rule.id)) rules.splice(Math.min(i, rules.length), 0, rule);
      },
    });
    await tick();
    // The next row (now at the same index), else the previous one, else Add
    const next = settings.highlightRules[i] ?? settings.highlightRules[i - 1];
    (next ? document.getElementById(`${uid}-${next.id}-delete`) : addBtn)?.focus();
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
  {#if !settings.keywordHighlight}
    <p class="help">{t("highlight.offNote")}</p>
  {/if}

  <div class="space-y-4 transition-opacity {settings.keywordHighlight ? '' : 'opacity-60'}">
    <div>
      <label class="label" for="{uid}-sample">{t("highlight.preview")}</label>
      <input id="{uid}-sample" class="field font-mono" dir="ltr" spellcheck="false" maxlength="300" bind:value={sample} />
      <div
        bind:this={previewBox}
        class="dark mt-2 overflow-x-auto rounded-lg bg-term-bg px-3 py-2 font-mono text-xs whitespace-pre"
        style:background-color={theme.background}
        style:color={theme.foreground}
        dir="ltr"
      >
        {#each preview as p, i (i)}{#if p.color}<span style:color={p.color}>{p.text}</span>{:else}{p.text}{/if}{/each}
      </div>
    </div>

    <div class="space-y-2">
      <p id="{uid}-rules-help" class="help">{t("highlight.rulesHelp")} {t("highlight.caseHelp")}</p>
      <p id="{uid}-notify-help" class="help">{t("highlight.notifyHelp")}</p>
      <ul class="space-y-2" aria-describedby="{uid}-rules-help">
        {#each settings.highlightRules as rule, i (rule.id)}
          {@const error = errorOf(rule)}
          {@const n = i + 1}
          <li class="space-y-2 rounded-lg border border-line p-2.5" aria-label={t("highlight.ruleLabel", { n })}>
            <input
              id="{uid}-{rule.id}-pattern"
              class="field field-sm w-full font-mono"
              maxlength={MAX_PATTERN_LEN}
              spellcheck="false"
              autocomplete="off"
              dir="ltr"
              title={rule.pattern}
              placeholder={t(rule.regex ? "highlight.regexPlaceholder" : "highlight.patternPlaceholder")}
              aria-label={t("highlight.patternOf", { n })}
              aria-invalid={!!error}
              aria-describedby="{uid}-{rule.id}-err"
              bind:value={rule.pattern}
              oninput={() => edited(rule)}
              onblur={() => void validate(rule)}
            />
            <p id="{uid}-{rule.id}-err" class={error ? "field-error" : "sr-only"} aria-live="polite">{error}</p>
            <div class="flex flex-wrap items-center gap-2">
              <input
                type="checkbox"
                class="switch"
                role="switch"
                aria-label={t("highlight.enabledOf", { n })}
                title={t("highlight.enabled")}
                bind:checked={rule.enabled}
              />
              <span class="size-3 shrink-0 rounded-full" style:background-color={colors[rule.color]} aria-hidden="true"></span>
              <select class="field field-sm w-auto" aria-label={t("highlight.colorOf", { n })} bind:value={rule.color}>
                {#each HIGHLIGHT_COLORS as c (c)}
                  <option value={c}>{t(`highlight.colors.${c}`)}</option>
                {/each}
              </select>
              <div class="ms-auto flex items-center">
                <button
                  id="{uid}-{rule.id}-up"
                  type="button"
                  class="btn-icon"
                  aria-label={t("highlight.moveUp", { n })}
                  title={t("highlight.moveUp", { n })}
                  disabled={i === 0}
                  onclick={() => move(i, -1)}><Icon name="arrow-up" size={15} /></button
                >
                <button
                  id="{uid}-{rule.id}-down"
                  type="button"
                  class="btn-icon"
                  aria-label={t("highlight.moveDown", { n })}
                  title={t("highlight.moveDown", { n })}
                  disabled={i === settings.highlightRules.length - 1}
                  onclick={() => move(i, 1)}><Icon name="arrow-down" size={15} /></button
                >
                <button
                  id="{uid}-{rule.id}-delete"
                  type="button"
                  class="btn-icon hover:text-danger"
                  aria-label={t("highlight.remove", { n })}
                  title={t("highlight.remove", { n })}
                  onclick={() => remove(i)}><Icon name="trash" size={15} /></button
                >
              </div>
            </div>
            <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs">
              <label class="check"
                ><input type="checkbox" bind:checked={rule.regex} onchange={() => edited(rule)} />{t("highlight.regex")}</label
              >
              <label class="check"
                ><input type="checkbox" bind:checked={rule.caseSensitive} onchange={() => edited(rule)} />{t(
                  "highlight.caseSensitive",
                )}</label
              >
              {#if !rule.regex}
                <label class="check"><input type="checkbox" bind:checked={rule.wholeWord} />{t("highlight.wholeWord")}</label>
              {/if}
              <label class="check" title={t("highlight.notifyHelp")}
                ><input type="checkbox" aria-describedby="{uid}-notify-help" bind:checked={rule.notify} />{t(
                  "highlight.notify",
                )}</label
              >
            </div>
          </li>
        {/each}
      </ul>
      <p class="sr-only" aria-live="polite">{announce}</p>
      <button
        bind:this={addBtn}
        type="button"
        class="btn btn-sm"
        disabled={settings.highlightRules.length >= MAX_RULES}
        onclick={add}><Icon name="plus" size={14} />{t("highlight.add")}</button
      >
    </div>
  </div>
</section>
