<script lang="ts">
  import type { ApprovalDecision, BrokerApprovalPrompt } from "../lib/api";
  import { brokerState } from "../lib/broker.svelte";
  import { fmtNumber, t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let {
    prompt,
    ondecide,
  }: {
    prompt: BrokerApprovalPrompt;
    ondecide: (decision: ApprovalDecision) => void;
  } = $props();

  const uid = $props.id();
  const requestId = $derived(prompt.requestId);
  let decidedId = $state<string | null>(null);
  const decided = $derived(decidedId === requestId);

  /** A click, Esc or Enter meant for the previous request or for a terminal must not answer one nobody has read yet */
  const ARM_MS = 600;
  let armedId = $state<string | null>(null);
  const armed = $derived(armedId === requestId);
  $effect(() => {
    const id = requestId;
    const timer = setTimeout(() => (armedId = id), ARM_MS);
    return () => clearTimeout(timer);
  });

  function decide(decision: ApprovalDecision): void {
    if (decided || !armed) return;
    decidedId = requestId;
    ondecide(decision);
  }

  /** Characters that hide or reorder text are shown by code: what is on screen is what runs */
  const visible = (text: string, multiline = false): string =>
    text.replace(/[\p{Cc}\p{Cf}\p{DI}\p{Zl}\p{Zp}]/gu, (c) =>
      multiline && (c === "\n" || c === "\t") ? c : `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`,
    );

  const isProd = $derived(
    prompt.profileColor === "red" ||
      (prompt.profileTags ?? []).some((tag) => /^prod(uction)?$/i.test(tag.trim())),
  );
  const hasDiff = $derived(!!prompt.diffBefore || !!prompt.diffAfter);
  const profileName = $derived(visible(prompt.profileName));
  const queuedMore = $derived(Math.max(0, (brokerState.status?.pendingApprovals ?? 0) - 1));
</script>

<Modal
  open
  role="alertdialog"
  title={t("broker.approvalTitle")}
  describedby="{uid}-desc"
  onBeforeClose={() => armed}
  onclose={() => decide("deny")}
  width={hasDiff ? "max-w-xl" : "max-w-md"}
>
  <div class="space-y-3">
    <div id="{uid}-desc" class="space-y-2.5">
      {#if queuedMore > 0}
        <div class="inline-flex items-center gap-1.5 rounded-full border border-line bg-raised px-2 py-0.5 text-[11px] font-medium text-fg-2">
          <Icon name="clock" size={12} class="text-muted" />
          <span>{t("broker.queuedMore", { count: fmtNumber(queuedMore) })}</span>
        </div>
      {/if}

      {#if prompt.jit}
        <div class="flex items-start gap-2 rounded-md border border-primary-strong/30 bg-accent-soft p-2.5 text-xs text-fg" role="status">
          <Icon name="info" size={16} class="mt-0.5 shrink-0 text-link" />
          <span>{t("broker.jitPromptNote", { name: profileName })}</span>
        </div>
      {/if}

      {#if isProd}
        <div class="flex items-center gap-2 rounded-md border border-danger-border/40 bg-danger-soft px-2.5 py-2 text-xs font-medium text-danger" role="alert">
          <Icon name="shield-alert" size={16} class="shrink-0" />
          <span>{t("broker.prodWarning", { name: profileName })}</span>
        </div>
      {/if}

      {#if prompt.risky}
        <div class="flex items-start gap-2 rounded-md border border-danger-border/40 bg-danger-soft p-2.5 text-xs text-danger" role="alert">
          <Icon name="shield-alert" size={16} class="mt-0.5 shrink-0" />
          <span>{t("broker.riskyWarning")}</span>
        </div>
      {/if}

      {#if prompt.detailTruncated}
        <div class="flex items-start gap-2 rounded-md border border-warn-line bg-warn-soft p-2.5 text-xs text-warn-fg" role="alert">
          <Icon name="alert" size={16} class="mt-0.5 shrink-0" />
          <span>
            {t("broker.truncatedNotice", {
              shown: fmtNumber(prompt.detail.length),
              total: fmtNumber(prompt.detailTotalChars ?? prompt.detail.length),
            })}
          </span>
        </div>
      {/if}

      {#if prompt.diffTruncated}
        <div class="flex items-start gap-2 rounded-md border border-warn-line bg-warn-soft p-2.5 text-xs text-warn-fg" role="alert">
          <Icon name="alert" size={16} class="mt-0.5 shrink-0" />
          <span>{t("broker.diffTruncatedNotice")}</span>
        </div>
      {/if}

      {#if prompt.replacesFile}
        <div class="flex items-start gap-2 rounded-md border border-warn-line bg-warn-soft p-2.5 text-xs text-warn-fg" role="alert">
          <Icon name="alert" size={16} class="mt-0.5 shrink-0" />
          <span>{t(prompt.diffAfter ? "broker.replacesFile" : "broker.emptiesFile")}</span>
        </div>
      {/if}

      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs">
        <span class="text-muted">{t("broker.client")}</span>
        <span class="min-w-0 break-words font-medium text-fg-strong"><bdi>{visible(prompt.client)}</bdi> <span class="font-normal text-muted">{t("broker.clientNote")}</span></span>
        <span class="text-muted">{t("broker.profile")}</span>
        <span class="min-w-0 break-words font-medium text-fg-strong"><bdi>{profileName}</bdi> <span class="font-mono font-normal text-muted" dir="ltr">{visible(prompt.host)}</span></span>
        <span class="text-muted">{t("broker.tool")}</span>
        <span class="min-w-0 break-words font-mono text-fg" dir="ltr">{prompt.tool}</span>
      </div>
    </div>

    <div>
      <p id="{uid}-cmd-label" class="mb-1 text-xs text-muted">{t("broker.commandDetail")}</p>
      <!-- Focusable: WebKit scrolls a box by keyboard only when it can take the focus -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <pre id="{uid}-cmd" role="group" aria-labelledby="{uid}-cmd-label" tabindex="0" class="max-h-36 overflow-auto rounded-md border border-line bg-sunken p-2.5 font-mono text-xs break-all whitespace-pre-wrap text-fg-strong" dir="ltr">{visible(prompt.detail, true)}</pre>
    </div>

    {#if hasDiff}
      <div class="space-y-1">
        <p id="{uid}-diff-label" class="text-xs text-muted">{t("broker.diffPreview")}</p>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div role="group" aria-labelledby="{uid}-diff-label" tabindex="0" class="max-h-52 overflow-auto rounded-md border border-line bg-sunken font-mono text-[11px] leading-5" dir="ltr">
          {#if prompt.diffBefore}
            {#each visible(prompt.diffBefore, true).split("\n") as line, idx (`b-${idx}`)}
              <div class="bg-danger-soft/60 px-2.5 text-danger whitespace-pre-wrap break-all">- {line}</div>
            {/each}
          {/if}
          {#if prompt.diffAfter}
            {#each visible(prompt.diffAfter, true).split("\n") as line, idx (`a-${idx}`)}
              <div class="bg-success/10 px-2.5 text-success whitespace-pre-wrap break-all">+ {line}</div>
            {/each}
          {/if}
        </div>
      </div>
    {/if}

    <p class="text-[11px] text-muted">{t("broker.zeroSecretNote")}</p>
  </div>

  {#snippet footer()}
    <!-- svelte-ignore a11y_autofocus -->
    <button type="button" class="btn" autofocus aria-describedby="{uid}-cmd" aria-disabled={!armed} disabled={decided} onclick={() => decide("deny")}>
      {t("broker.deny")}
    </button>
    {#if prompt.jit && prompt.readOnly && !prompt.risky}
      <button type="button" class="btn" aria-disabled={!armed} disabled={decided} onclick={() => decide("allow-read-only")}>
        {t("broker.allowReadOnly")}
      </button>
    {:else if !prompt.jit && !prompt.risky && !prompt.detailTruncated}
      <button type="button" class="btn" aria-disabled={!armed} disabled={decided} onclick={() => decide("allow-lease15m")}>
        {t(prompt.readOnly ? "broker.allowReads15m" : "broker.allowLease15m")}
      </button>
    {/if}
    <button
      type="button"
      class="btn {prompt.risky || isProd ? 'btn-danger' : 'btn-primary'}"
      aria-disabled={!armed}
      disabled={decided}
      onclick={() => decide("allow-once")}
    >
      {t("broker.allowOnce")}
    </button>
  {/snippet}
</Modal>
