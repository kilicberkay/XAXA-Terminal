<script lang="ts">
  import { onMount } from "svelte";
  import { BUILTIN_AGENTS, detectInstalledAgents } from "../lib/agentRegistry";
  import { api, profileInput, type AiAccessPolicy, type BrokerMcpConfig, type Profile } from "../lib/api";
  import { app, loadProfiles } from "../lib/app.svelte";
  import {
    brokerState,
    effectiveBrokerDefault,
    effectiveProfilePolicy,
    readStoredJitAsk,
    refreshBrokerStatus,
    setBrokerEnabled,
    setBrokerPolicy,
  } from "../lib/broker.svelte";
  import { fmtNumber, isRtl, t } from "../lib/i18n.svelte";
  import { copyText, errorText, toast } from "../lib/toast.svelte";
  import { BRIDGE_AGENT_OPTIONS, generateAgentBridge } from "./agentBridgeSnippets";
  import Icon from "./Icon.svelte";
  import Rich from "./Rich.svelte";

  const FEATURED_AGENTS = BUILTIN_AGENTS.filter((a) => a.featured);

  let mcpConfig = $state<BrokerMcpConfig | null>(null);
  let busy = $state(false);
  let savingProfileId = $state<string | null>(null);
  let installed = $state<Set<string>>(new Set());
  let selectedBridge = $state<string>(BRIDGE_AGENT_OPTIONS[0]?.id ?? "opencode");

  const bridgeSnippet = $derived(generateAgentBridge(selectedBridge));
  const defaultPolicy = $derived(effectiveBrokerDefault());
  const jitAsk = $derived(brokerState.status?.jitAsk ?? readStoredJitAsk());
  const sshProfiles = $derived(app.profiles.filter((p) => (p.protocol ?? "ssh") === "ssh"));
  const accessibleCount = $derived(
    // Just-in-time asks only for profiles left on the app default
    sshProfiles.filter((p) => effectiveProfilePolicy(p.aiAccess) !== "off" || (jitAsk && !p.aiAccess)).length,
  );

  function policyShortLabel(p: AiAccessPolicy): string {
    if (p === "read-only") return t("profile.aiAccessShortReadOnly");
    if (p === "ask") return t("profile.aiAccessShortAsk");
    if (p === "session") return t("profile.aiAccessShortSession");
    return t("profile.aiAccessShortOff");
  }

  onMount(() => {
    void refreshBrokerStatus();
    void api
      .brokerMcpConfig()
      .then((c) => (mcpConfig = c))
      .catch(() => {});
    void detectInstalledAgents(false).then((s) => (installed = s));
  });

  async function toggleBroker(next: boolean): Promise<void> {
    busy = true;
    try {
      await setBrokerEnabled(next);
      toast(t(next ? "broker.enabledToast" : "broker.disabledToast"), "info");
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      busy = false;
    }
  }

  async function updatePolicy(
    nextDefault: AiAccessPolicy,
    nextJit: boolean,
    selectEl?: HTMLSelectElement,
  ): Promise<void> {
    try {
      await setBrokerPolicy(nextDefault, nextJit);
    } catch (e) {
      if (selectEl) selectEl.value = defaultPolicy;
      toast(errorText(e), "error");
    }
  }

  async function updateProfileAccess(p: Profile, value: string, selectEl?: HTMLSelectElement): Promise<void> {
    savingProfileId = p.id;
    try {
      const next = profileInput(p);
      if (value === "") delete next.aiAccess;
      else next.aiAccess = value as AiAccessPolicy;
      await api.profileSave(next);
      await loadProfiles();
    } catch (e) {
      if (selectEl) selectEl.value = p.aiAccess ?? "";
      toast(errorText(e), "error");
    } finally {
      savingProfileId = null;
    }
  }

  function copySnippet(text: string): Promise<boolean> {
    return copyText(text, t("common.copied"), "app");
  }
</script>

<section class="mt-6 space-y-4 border-t border-line pt-5" aria-labelledby="st-h-ai-bridge">
  <div>
    <h3 id="st-h-ai-bridge" class="text-sm font-semibold text-fg-strong">{t("broker.settingsTitle")}</h3>
    <p class="help mt-0.5">{t("broker.settingsHelp")}</p>
  </div>

  <div class="flex items-start justify-between gap-3">
    <div class="min-w-0">
      <label class="text-sm text-fg" for="st-broker-enabled">{t("broker.enableLabel")}</label>
      <p id="st-broker-help" class="help">{t("broker.enableHelp")}</p>
    </div>
    <input
      id="st-broker-enabled"
      type="checkbox"
      role="switch"
      class="switch mt-0.5"
      aria-describedby="st-broker-help"
      disabled={busy}
      checked={!!brokerState.status?.running}
      onchange={(e) => {
        const next = e.currentTarget.checked;
        e.currentTarget.checked = !!brokerState.status?.running;
        void toggleBroker(next);
      }}
    />
  </div>

  <div class="space-y-3 rounded-md border border-line bg-raised p-3">
    <div>
      <label class="label" for="st-broker-default-policy">{t("broker.defaultPolicyLabel")}</label>
      <select
        id="st-broker-default-policy"
        class="field w-80 max-w-full text-xs"
        aria-describedby="st-broker-default-policy-help"
        value={defaultPolicy}
        onchange={(e) => void updatePolicy(e.currentTarget.value as AiAccessPolicy, jitAsk, e.currentTarget)}
      >
        <option value="off">{t("broker.defaultPolicyOff")}</option>
        <option value="read-only">{t("broker.defaultPolicyReadOnly")}</option>
        <option value="ask">{t("broker.defaultPolicyAsk")}</option>
      </select>
      <p id="st-broker-default-policy-help" class="help">{t("broker.defaultPolicyHelp")}</p>
    </div>

    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0">
        <label class="text-xs font-medium text-fg" for="st-broker-jit">{t("broker.jitLabel")}</label>
        <p id="st-broker-jit-help" class="help">{t("broker.jitHelp")}</p>
      </div>
      <input
        id="st-broker-jit"
        type="checkbox"
        role="switch"
        class="switch mt-0.5"
        aria-describedby="st-broker-jit-help"
        checked={jitAsk}
        onchange={(e) => {
          const next = e.currentTarget.checked;
          e.currentTarget.checked = jitAsk;
          void updatePolicy(defaultPolicy, next);
        }}
      />
    </div>

    <div class="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2 text-xs">
      <span class="font-medium {sshProfiles.length === 0 ? 'text-muted' : accessibleCount > 0 ? 'text-fg-strong' : 'text-warning'}">
        {t("broker.accessibleSummary", { open: fmtNumber(accessibleCount), total: fmtNumber(sshProfiles.length) })}
      </span>
      {#if sshProfiles.length > 0 && accessibleCount === 0}
        <span class="text-[11px] text-muted">{t("broker.accessibleZeroHint")}</span>
      {/if}
    </div>

    {#if sshProfiles.length > 0}
      <ul class="max-h-48 divide-y divide-hairline overflow-y-auto rounded border border-line bg-surface text-xs">
        {#each sshProfiles as p (p.id)}
          <li class="flex items-center justify-between gap-2 px-2.5 py-1.5">
            <div class="min-w-0">
              <div class="truncate font-medium text-fg-strong">{p.name}</div>
              {#if p.group}
                <div class="truncate text-[11px] text-muted">{p.group}</div>
              {/if}
            </div>
            <select
              class="field h-7 w-44 shrink-0 py-0 text-[11px]"
              aria-label={t("broker.profileAccessAria", { name: p.name })}
              disabled={savingProfileId === p.id}
              value={p.aiAccess ?? ""}
              onchange={(e) => void updateProfileAccess(p, e.currentTarget.value, e.currentTarget)}
            >
              <option value="">{t("profile.aiAccessDefault", { mode: policyShortLabel(defaultPolicy) })}</option>
              <option value="off">{t("profile.aiAccessShortOff")}</option>
              <option value="read-only">{t("profile.aiAccessShortReadOnly")}</option>
              <option value="ask">{t("profile.aiAccessShortAsk")}</option>
              <option value="session">{t("profile.aiAccessShortSession")}</option>
            </select>
          </li>
        {/each}
      </ul>
    {/if}
  </div>

  {#if mcpConfig}
    <div class="space-y-2 rounded-md border border-line bg-raised p-3 text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="font-medium text-fg-strong">{t("broker.mcpConfigLabel")}</span>
        {#if mcpConfig.binaryFound}
          <div class="flex gap-1.5">
            <button
              type="button"
              class="btn btn-xs"
              aria-label={t("broker.copyClaudeCli")}
              onclick={() => void copySnippet(mcpConfig!.claudeCliCmd)}
            >
              <Icon name="copy" size={12} /> Claude CLI
            </button>
            <button
              type="button"
              class="btn btn-xs"
              aria-label={t("broker.copyMcpJson")}
              onclick={() => void copySnippet(mcpConfig!.genericJson)}
            >
              <Icon name="copy" size={12} /> JSON
            </button>
          </div>
        {/if}
      </div>
      {#if mcpConfig.binaryFound}
        <pre class="overflow-x-auto rounded border border-line bg-sunken p-2 font-mono text-[11px] text-fg-2 select-all" dir="ltr">{mcpConfig.genericJson}</pre>
      {:else}
        <p class="flex items-start gap-2 rounded-md border border-warn-line bg-warn-soft p-2.5 text-warn-fg" role="alert">
          <Icon name="alert" size={16} class="mt-0.5 shrink-0" />
          <span>{t("broker.mcpMissing")}</span>
        </p>
      {/if}
      <p class="text-[11px] text-muted">{t("broker.perProfileHint", { sep: isRtl() ? "←" : "→" })}</p>
    </div>
  {/if}

  <div class="space-y-2 pt-2">
    <h4 class="text-xs font-semibold text-fg-strong">{t("broker.agentBridgeTitle")}</h4>
    <p class="help">{t("broker.agentBridgeHelp")}</p>

    <div class="flex flex-wrap gap-1.5">
      {#each FEATURED_AGENTS as ag (ag.id)}
        {@const found = installed.has(ag.bin.toLowerCase())}
        {@const statusLabel = t(found ? "broker.agentInstalled" : "broker.agentNotDetected")}
        <span
          class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] {found
            ? 'border-primary-strong/30 bg-accent-soft text-fg'
            : 'border-line text-muted'}"
          title={`${ag.name}: ${statusLabel}`}
        >
          {#if found}
            <span class="size-1.5 rounded-full bg-success-border" aria-hidden="true"></span>
            <Icon name="check" size={10} class="text-success" />
          {:else}
            <span class="size-1.5 rounded-full bg-muted/40" aria-hidden="true"></span>
          {/if}
          <span>{ag.name}</span>
          <span class="sr-only"> — {statusLabel}</span>
        </span>
      {/each}
    </div>

    <div class="flex flex-wrap items-center gap-2 pt-1">
      <select
        class="field w-60 max-w-full text-xs"
        aria-label={t("broker.agentBridgeSelect")}
        bind:value={selectedBridge}
      >
        {#each BRIDGE_AGENT_OPTIONS as opt (opt.id)}
          <option value={opt.id}>{t(opt.labelKey)}</option>
        {/each}
      </select>
      {#if bridgeSnippet}
        <button
          type="button"
          class="btn btn-sm"
          onclick={() => void copySnippet(bridgeSnippet.code)}
        >
          <Icon name="copy" size={13} />
          {t("broker.copyBridge")}
        </button>
      {/if}
    </div>

    {#if bridgeSnippet}
      <div class="space-y-1.5 rounded-md border border-line bg-raised p-2.5 text-xs">
        <p class="text-[11px] leading-5 text-muted">
          <Rich
            key={bridgeSnippet.instructionsKey}
            tag="code"
            tagClass="rounded bg-wash px-1 py-0.5 font-mono text-[10px] text-fg-2"
            dir="ltr"
          />
        </p>
        <pre class="max-h-44 overflow-auto rounded border border-line bg-sunken p-2 font-mono text-[11px] text-fg-2 select-all" dir="ltr">{bridgeSnippet.code}</pre>
      </div>
    {/if}
  </div>
</section>
