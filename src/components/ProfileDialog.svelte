<script lang="ts">
  import { tick, untrack } from "svelte";
  import { open as openFile } from "@tauri-apps/plugin-dialog";
  import {
    api,
    PROFILE_COLORS,
    type AuthMethod,
    type ForwardKind,
    type GeneratedKey,
    type Profile,
    type ProfileColor,
    type Protocol,
    type ProxyKind,
  } from "../lib/api";
  import { app, COLOR_CLASS, loadProfiles, openProfile } from "../lib/app.svelte";
  import { parsePort } from "./fm/util";
  import { has, isRtl, t } from "../lib/i18n.svelte";
  import { errorText, toast } from "../lib/toast.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import PasswordInput from "./security/PasswordInput.svelte";

  const tr = (key: string, fallback: string) => (has(key) ? t(key) : fallback);

  let {
    profile,
    draft,
    onsaved,
    onclose,
  }: {
    profile: Profile | null;
    /** Yeni oturum için ön doldurma (ör. hızlı bağlantı) */
    draft?: Partial<Profile>;
    onsaved?: (p: Profile) => void;
    onclose: () => void;
  } = $props();

  const init = untrack(() => profile);
  const src = untrack(() => profile ?? draft);
  let open = $state(true);
  let busy = $state(false);
  let tried = $state(false);

  /** Formdaki tünel satırı: portlar düzenlenirken metin olarak tutulur */
  interface TunnelRow {
    kind: ForwardKind;
    bindHost: string;
    bindPort: string;
    destHost: string;
    destPort: string;
  }
  const DEFAULT_PORT: Record<Protocol, number> = {
    ssh: 22,
    ftp: 21,
    ftps: 990,
    ftpes: 21,
    telnet: 23,
  };
  const STANDARD_PORTS = new Set([22, 21, 990, 23]);

  const PROTOCOLS: { value: Protocol; key: string; fallback: string }[] = [
    { value: "ssh", key: "profile.protocolSsh", fallback: "SSH" },
    { value: "ftp", key: "profile.protocolFtp", fallback: "FTP" },
    { value: "ftps", key: "profile.protocolFtps", fallback: "FTPS (Implicit TLS)" },
    { value: "ftpes", key: "profile.protocolFtpes", fallback: "FTPES (Explicit TLS)" },
    { value: "telnet", key: "profile.protocolTelnet", fallback: "Telnet" },
  ];

  const initProtocol: Protocol = src?.protocol ?? "ssh";

  const form = () => ({
    name: src?.name ?? "",
    group: src?.group ?? "",
    protocol: initProtocol,
    host: src?.host ?? "",
    port: (src?.port ?? DEFAULT_PORT[initProtocol]) as number | null,
    username: src?.username ?? "",
    auth: src?.auth ?? ("password" as AuthMethod),
    keyPath: src?.keyPath ?? "",
    certPath: src?.certPath ?? "",
    proxyKind: (src?.proxy?.kind ?? "") as ProxyKind | "",
    proxyHost: src?.proxy?.host ?? "",
    proxyPort: (src?.proxy?.port ?? null) as number | null,
    proxyUsername: src?.proxy?.username ?? "",
    /** "" = atlama yok */
    jump: src?.jumpProfileId ?? "",
    /** "" = renk yok */
    color: (src?.color ?? "") as ProfileColor | "",
    favorite: src?.favorite ?? false,
    startupCommand: src?.startupCommand ?? "",
    forwardAgent: src?.forwardAgent ?? false,
    // type="number" bağlaması number | null üretir; metin tutulursa .trim() çöker
    keepaliveSecs: (src?.keepaliveSecs ?? null) as number | null,
    compression: src?.compression ?? false,
    tunnels: (src?.tunnels ?? []).map(
      (x): TunnelRow => ({
        kind: x.kind,
        bindHost: x.bindHost,
        bindPort: String(x.bindPort),
        destHost: x.destHost ?? "",
        destPort: x.destPort == null ? "" : String(x.destPort),
      }),
    ),
  });
  let f = $state({ id: init?.id ?? "", ...untrack(form) });
  let moreOpen = $state(
    untrack(
      () =>
        !!(
          src?.color ||
          src?.favorite ||
          src?.startupCommand ||
          src?.tunnels?.length ||
          src?.forwardAgent ||
          src?.keepaliveSecs != null ||
          src?.compression ||
          src?.proxy
        ),
    ),
  );
  let hasSecret = $state(init?.hasSecret ?? false);
  let saveSecret = $state(false);
  let secret = $state("");
  let confirmDiscard = $state(false);
  let confirmClearSecret = $state(false);

  const initialSnapshot = untrack(() => JSON.stringify(form()));

  const isSsh = $derived(f.protocol === "ssh");
  const isFtp = $derived(f.protocol === "ftp" || f.protocol === "ftps" || f.protocol === "ftpes");
  const canSaveSecret = $derived(isFtp || (isSsh && f.auth !== "agent"));

  const dirty = $derived.by(() => {
    const { id: _, ...rest } = f;
    return JSON.stringify(rest) !== initialSnapshot || (canSaveSecret && saveSecret && secret.length > 0);
  });

  function onProtocolChange(next: Protocol): void {
    const prevPort = f.port;
    f.protocol = next;
    if (prevPort == null || STANDARD_PORTS.has(prevPort)) {
      f.port = DEFAULT_PORT[next];
    }
  }

  function onProxyKindChange(next: ProxyKind | ""): void {
    f.proxyKind = next;
    if (next === "http" && (f.proxyPort == null || f.proxyPort === 1080)) f.proxyPort = 8080;
    else if (next === "socks5" && (f.proxyPort == null || f.proxyPort === 8080)) f.proxyPort = 1080;
  }

  const tunnelInvalid = (r: TunnelRow): boolean =>
    !r.bindHost.trim() ||
    !parsePort(r.bindPort) ||
    (r.kind !== "dynamic" && (!r.destHost.trim() || !parsePort(r.destPort)));

  // ---- Anahtar üretici ----
  let keygenOpen = $state(false);
  let keyName = $state("id_xaxa_ed25519");
  let keyPass = $state("");
  let keygenBusy = $state(false);
  let generated = $state<GeneratedKey | null>(null);

  async function generateKey(): Promise<void> {
    if (keygenBusy) return;
    keygenBusy = true;
    try {
      generated = await api.sshKeygen(keyName.trim(), keyPass || null);
      f.keyPath = generated.privatePath;
      keyPass = "";
      keygenOpen = false;
      toast(t("profile.keyCreated"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    } finally {
      keygenBusy = false;
    }
  }

  async function copyPublicKey(): Promise<void> {
    if (!generated) return;
    try {
      await navigator.clipboard.writeText(generated.publicKey);
      toast(t("profile.publicKeyCopied"), "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  $effect(() => {
    if (!dirty) confirmDiscard = false;
  });

  const isPublicKey = $derived(f.auth === "key" && /\.pub$/i.test(f.keyPath.trim()));

  const AUTHS: { value: AuthMethod; key: string }[] = [
    { value: "password", key: "profile.authPassword" },
    { value: "key", key: "profile.authKey" },
    { value: "agent", key: "profile.authAgent" },
  ];

  // Çoklu atlama (Multi-Hop ProxyJump): döngü oluşturacak profiller elenir
  const createsJumpCycle = (candidateId: string): boolean => {
    if (!f.id) return false;
    let cur: string | null = candidateId;
    const seen = new Set<string>([f.id]);
    let depth = 0;
    while (cur) {
      if (seen.has(cur) || ++depth > 5) return true;
      seen.add(cur);
      cur = app.profiles.find((x) => x.id === cur)?.jumpProfileId ?? null;
    }
    return false;
  };
  const jumpOptions = $derived(
    app.profiles.filter(
      (p) => p.id !== f.id && ((!p.protocol || p.protocol === "ssh") || p.id === f.jump) && (!createsJumpCycle(p.id) || p.id === f.jump),
    ),
  );
  const secretLabel = $derived(t(isSsh && f.auth === "key" ? "profile.passphrase" : "profile.password"));

  const groups = $derived([...new Set(app.profiles.map((p) => p.group?.trim()).filter((g) => !!g))].sort());

  // Backend kurallarının aynısı; son kontrol yine sunucu tarafında
  const errors = $derived({
    name: !f.name.trim() ? t("profile.nameRequired") : f.name.trim().length > 100 ? t("profile.nameTooLong", { max: 100 }) : "",
    host: !f.host.trim() ? t("profile.hostRequired") : /\s/.test(f.host.trim()) ? t("profile.hostSpaces") : "",
    port: Number.isInteger(f.port) && f.port! >= 1 && f.port! <= 65535 ? "" : t("profile.portRange"),
    username: isSsh && !f.username.trim() ? t("profile.usernameRequired") : "",
    keyPath: isSsh && f.auth === "key" && !f.keyPath.trim() ? t("profile.keyFileRequired") : "",
    secret:
      canSaveSecret && saveSecret && !secret
        ? tr("profile.secretRequired", "Password is required when saving to vault")
        : "",
    proxyHost:
      isSsh && f.proxyKind
        ? !f.proxyHost.trim()
          ? t("profile.hostRequired")
          : /\s/.test(f.proxyHost.trim())
            ? t("profile.hostSpaces")
            : ""
        : "",
    proxyPort:
      isSsh && f.proxyKind
        ? Number.isInteger(f.proxyPort) && f.proxyPort! >= 1 && f.proxyPort! <= 65535
          ? ""
          : t("profile.portRange")
        : "",
    keepaliveSecs:
      !isSsh ||
      f.keepaliveSecs == null ||
      f.keepaliveSecs === 0 ||
      (Number.isInteger(f.keepaliveSecs) && f.keepaliveSecs >= 5 && f.keepaliveSecs <= 3600)
        ? ""
        : tr("profile.keepaliveRange", "Enter 0 or a whole number between 5 and 3600."),
    startupCommand: isSsh && f.startupCommand.trim().length > 500 ? t("profile.startupTooLong", { max: 500 }) : "",
    tunnels: isSsh && f.tunnels.some(tunnelInvalid) ? t("profile.tunnelInvalid") : "",
  });
  const err = (k: keyof typeof errors) => (tried ? errors[k] : "");

  function handleBeforeClose(): boolean {
    if (!dirty || confirmDiscard) return true;
    confirmDiscard = true;
    return false;
  }

  function requestClose(): void {
    if (handleBeforeClose()) open = false;
  }

  function onKeydown(e: KeyboardEvent): void {
    if (!open || busy) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyS") {
      e.preventDefault();
      void doSave(false);
    }
  }

  async function browse(): Promise<void> {
    try {
      const path = await openFile({ title: t("profile.chooseKey"), multiple: false, directory: false });
      if (typeof path === "string") f.keyPath = path;
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  async function browseCert(): Promise<void> {
    try {
      const path = await openFile({
        title: tr("profile.chooseCert", "Choose SSH certificate"),
        multiple: false,
        directory: false,
      });
      if (typeof path === "string") f.certPath = path;
    } catch (e) {
      toast(errorText(e), "error");
    }
  }

  let saveError = $state<string | null>(null);
  let discardBannerEl = $state<HTMLDivElement>();

  $effect(() => {
    if (confirmDiscard && discardBannerEl) {
      discardBannerEl.scrollIntoView?.({ block: "nearest" });
      discardBannerEl.querySelector<HTMLButtonElement>("button")?.focus();
    }
  });

  async function doSave(andConnect = false): Promise<void> {
    if (busy) return;
    tried = true;
    saveError = null;
    if (errors.proxyHost || errors.proxyPort || errors.keepaliveSecs || errors.startupCommand || errors.tunnels) {
      moreOpen = true; // hata kapalı bölümde kalmasın
    }
    if (Object.values(errors).some(Boolean)) {
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>('#profile-form [aria-invalid="true"]')?.focus();
      });
      return;
    }
    busy = true;
    try {
      const proxy =
        isSsh && f.proxyKind
          ? {
              kind: f.proxyKind,
              host: f.proxyHost.trim(),
              port: f.proxyPort!,
              username: f.proxyUsername.trim() || null,
            }
          : null;
      const saved = await api.profileSave({
        id: f.id,
        name: f.name.trim(),
        group: f.group.trim() || null,
        protocol: f.protocol,
        host: f.host.trim(),
        port: f.port!,
        username: f.protocol === "telnet" ? "" : f.username.trim(),
        auth: isSsh ? f.auth : "password",
        keyPath: isSsh && f.auth === "key" ? f.keyPath.trim() : null,
        certPath: isSsh && f.auth === "key" ? f.certPath.trim() || null : null,
        proxy,
        jumpProfileId: isSsh ? f.jump || null : null,
        color: f.color || null,
        favorite: f.favorite,
        startupCommand: isSsh ? f.startupCommand.trim() || null : null,
        forwardAgent: isSsh ? f.forwardAgent : false,
        keepaliveSecs: isSsh ? f.keepaliveSecs : null,
        compression: isSsh ? f.compression : false,
        tunnels: isSsh
          ? f.tunnels.map((r) => ({
              kind: r.kind,
              bindHost: r.bindHost.trim(),
              bindPort: parsePort(r.bindPort)!,
              destHost: r.kind === "dynamic" ? null : r.destHost.trim(),
              destPort: r.kind === "dynamic" ? null : parsePort(r.destPort),
            }))
          : [],
      });
      f.id = saved.id; // gizli bilgi kaydı başarısız olursa tekrar denemede kopya oluşmasın
      if (saveSecret && secret && canSaveSecret) await api.secretSet(saved.id, secret);
      secret = "";
      confirmDiscard = false;
      toast(t("profile.saved"), "success");
      await loadProfiles();
      onsaved?.(saved);
      open = false;
      if (andConnect) void openProfile(saved, "ssh");
    } catch (e) {
      const msg = errorText(e);
      saveError = msg;
      toast(msg, "error");
    } finally {
      busy = false;
    }
  }

  function save(e: SubmitEvent): void {
    e.preventDefault();
    void doSave(false);
  }

  async function clearSecret(): Promise<void> {
    try {
      await api.secretClear(f.id);
      hasSecret = false;
      confirmClearSecret = false;
      toast(t("profile.secretCleared"), "success");
      await loadProfiles();
    } catch (e) {
      toast(errorText(e), "error");
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />

<Modal
  bind:open
  title={t(init ? "profile.editTitle" : "profile.newTitle")}
  width="max-w-lg"
  onBeforeClose={handleBeforeClose}
  onclose={() => {
    secret = "";
    onclose();
  }}
>
  {#if saveError}
    <div class="mb-4 flex items-center gap-2 rounded-lg border border-danger/30 bg-danger-soft p-3 text-xs text-danger" role="alert">
      <Icon name="alert" size={14} class="shrink-0" />
      <span class="min-w-0 flex-1 break-words">{saveError}</span>
    </div>
  {/if}
  {#if confirmDiscard}
    <div
      bind:this={discardBannerEl}
      class="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warn-line bg-warn-soft p-3 text-xs text-warn-fg"
      role="alert"
    >
      <span class="flex items-center gap-2">
        <Icon name="alert" size={14} class="text-warn-strong" />
        {tr("profile.unsavedChanges", "You have unsaved changes. Discard them?")}
      </span>
      <div class="flex shrink-0 gap-1.5">
        <button type="button" class="btn btn-sm" onclick={() => (confirmDiscard = false)}>
          {tr("profile.keepEditing", "Keep editing")}
        </button>
        <button type="button" class="btn btn-danger btn-sm" onclick={() => (open = false)}>
          {tr("profile.discard", "Discard")}
        </button>
      </div>
    </div>
  {/if}
  <form id="profile-form" class="grid grid-cols-6 gap-x-3 gap-y-4" onsubmit={save} novalidate>
    <div class="col-span-3">
      <label class="label" for="pf-name">{t("profile.name")}</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="pf-name"
        class="field"
        bind:value={f.name}
        maxlength="100"
        autofocus
        aria-invalid={!!err("name")}
        aria-describedby={err("name") ? "pf-name-err" : undefined}
      />
      {#if err("name")}<p id="pf-name-err" class="field-error">{err("name")}</p>{/if}
    </div>
    <div class="col-span-3">
      <label class="label" for="pf-group">{t("profile.group")}</label>
      <input id="pf-group" class="field" bind:value={f.group} list="pf-groups" placeholder={t("profile.optional")} />
      <datalist id="pf-groups">
        {#each groups as g (g)}<option value={g}></option>{/each}
      </datalist>
    </div>
    <div class="col-span-6">
      <label class="label" for="pf-protocol">{tr("profile.protocol", "Protocol")}</label>
      <select
        id="pf-protocol"
        class="field"
        value={f.protocol}
        onchange={(e) => onProtocolChange(e.currentTarget.value as Protocol)}
      >
        {#each PROTOCOLS as p (p.value)}
          <option value={p.value}>{tr(p.key, p.fallback)}</option>
        {/each}
      </select>
      {#if f.protocol === "ftp" || f.protocol === "telnet"}
        <p class="mt-1 flex items-center gap-1.5 text-xs text-warning" role="status">
          <Icon name="alert" size={13} class="shrink-0" />
          <span>{t("profile.unencryptedWarning")}</span>
        </p>
      {/if}
    </div>
    <div class="col-span-4">
      <label class="label" for="pf-host">{t("profile.host")}</label>
      <input
        id="pf-host"
        class="field font-mono"
        dir="ltr"
        bind:value={f.host}
        placeholder={t("profile.hostPlaceholder")}
        spellcheck="false"
        aria-invalid={!!err("host")}
        aria-describedby={err("host") ? "pf-host-err" : undefined}
      />
      {#if err("host")}<p id="pf-host-err" class="field-error">{err("host")}</p>{/if}
    </div>
    <div class="col-span-2">
      <label class="label" for="pf-port">{t("profile.port")}</label>
      <input
        id="pf-port"
        class="field font-mono"
        dir="ltr"
        type="number"
        min="1"
        max="65535"
        bind:value={f.port}
        aria-invalid={!!err("port")}
        aria-describedby={err("port") ? "pf-port-err" : undefined}
      />
      {#if err("port")}<p id="pf-port-err" class="field-error">{err("port")}</p>{/if}
    </div>
    {#if f.protocol !== "telnet"}
      <div class="col-span-6">
        <label class="label" for="pf-user">{t("profile.username")}</label>
        <input
          id="pf-user"
          class="field font-mono"
          dir="ltr"
          bind:value={f.username}
          placeholder={isFtp ? tr("profile.anonymousPlaceholder", "anonymous") : undefined}
          spellcheck="false"
          autocomplete="off"
          aria-invalid={!!err("username")}
          aria-describedby={err("username") ? "pf-user-err" : undefined}
        />
        {#if err("username")}<p id="pf-user-err" class="field-error">{err("username")}</p>{/if}
      </div>
    {/if}

    {#if isSsh}
      <div class="col-span-6">
        <label class="label" for="pf-jump">{t("profile.jump")}</label>
        <select id="pf-jump" class="field" bind:value={f.jump} aria-describedby="pf-jump-help">
          <option value="">{t("profile.jumpNone")}</option>
          {#each jumpOptions as p (p.id)}
            <option value={p.id}>{p.name} ({p.username}@{p.host})</option>
          {/each}
        </select>
        <p id="pf-jump-help" class="help">
          {t("profile.jumpHelp")}
        </p>
      </div>

      <div class="col-span-6">
        <span class="label" id="pf-auth">{t("profile.auth")}</span>
        <div class="segmented" role="group" aria-labelledby="pf-auth">
          {#each AUTHS as a (a.value)}
            <button type="button" class="segment" aria-pressed={f.auth === a.value} onclick={() => (f.auth = a.value)}>
              {t(a.key)}
            </button>
          {/each}
        </div>
        {#if f.auth === "agent"}<p class="help">{t("profile.agentHelp")}</p>{/if}
      </div>

      {#if f.auth === "key"}
        <div class="col-span-6">
          <label class="label" for="pf-key">{t("profile.keyFile")}</label>
          <div class="flex gap-2">
            <input
              id="pf-key"
              class="field font-mono text-xs"
              dir="ltr"
              bind:value={f.keyPath}
              placeholder="~/.ssh/id_ed25519"
              spellcheck="false"
              aria-invalid={!!err("keyPath")}
              aria-describedby={err("keyPath") ? "pf-key-err" : undefined}
            />
            <button type="button" class="btn shrink-0" onclick={browse}>{t("profile.browse")}</button>
            <button type="button" class="btn shrink-0" aria-expanded={keygenOpen} onclick={() => (keygenOpen = !keygenOpen)}>
              <Icon name="key" size={14} />{t("profile.generateKey")}
            </button>
          </div>
          {#if keygenOpen}
            <div class="mt-2 space-y-2 rounded-lg border border-line bg-wash p-3">
              <p class="help mt-0">{t("profile.generateHelp")}</p>
              <div>
                <label class="label" for="pf-keyname">{t("profile.keyName")}</label>
                <input id="pf-keyname" class="field font-mono text-xs" dir="ltr" bind:value={keyName} maxlength="64" spellcheck="false" />
              </div>
              <PasswordInput id="pf-keypass" label={t("profile.keyPassphraseOptional")} bind:value={keyPass} autocomplete="new-password" />
              <div class="flex justify-end">
                <button type="button" class="btn btn-primary btn-sm" disabled={keygenBusy || !keyName.trim()} onclick={generateKey}>
                  {t("profile.createKey")}
                </button>
              </div>
            </div>
          {/if}
          {#if generated}
            <div class="mt-2 space-y-1.5 rounded-lg border border-line p-3 text-xs" role="status">
              <div class="flex items-center justify-between gap-2">
                <span class="font-medium text-fg-strong">{t("profile.publicKey")}</span>
                <button type="button" class="btn btn-sm" onclick={copyPublicKey}><Icon name="copy" size={12} />{t("profile.copyPublicKey")}</button>
              </div>
              <p class="font-mono break-all text-fg-2 select-text" dir="ltr">{generated.publicKey}</p>
              <p class="font-mono text-muted" dir="ltr">{generated.fingerprint}</p>
              <p class="help">{t("profile.publicKeyHelp")}</p>
            </div>
          {/if}
          {#if err("keyPath")}<p id="pf-key-err" class="field-error">{err("keyPath")}</p>{/if}
          {#if isPublicKey}
            <p class="help flex items-center gap-1.5 text-warn-fg" role="status">
              <Icon name="alert" size={12} class="text-warn-strong" />
              {tr("profile.publicKeyWarning", "This looks like a public key (.pub). Select the private key file instead.")}
            </p>
          {/if}
        </div>
        <div class="col-span-6">
          <label class="label" for="pf-cert">{tr("profile.certPath", "SSH Certificate (optional)")}</label>
          <div class="flex gap-2">
            <input
              id="pf-cert"
              class="field font-mono text-xs"
              dir="ltr"
              bind:value={f.certPath}
              placeholder={tr("profile.certPathPlaceholder", "~/.ssh/id_ed25519-cert.pub")}
              spellcheck="false"
            />
            <button type="button" class="btn shrink-0" onclick={browseCert}>{t("profile.browse")}</button>
          </div>
        </div>
      {/if}
    {/if}

    {#if canSaveSecret}
      <div class="col-span-6 space-y-3 rounded-lg border border-line p-3">
        <label class="check">
          <input type="checkbox" bind:checked={saveSecret} />
          {t(isSsh && f.auth === "key" ? "profile.savePassphrase" : "profile.savePassword")}
        </label>
        {#if saveSecret}
          <PasswordInput
            id="pf-secret"
            label={secretLabel}
            bind:value={secret}
            error={err("secret")}
            help={t("profile.secretHelp")}
            autocomplete="off"
          />
        {/if}
        {#if hasSecret && f.id}
          {#if confirmClearSecret}
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs text-danger">{tr("profile.clearSecretConfirm", "Delete saved password?")}</span>
              <div class="flex shrink-0 gap-1.5">
                <button type="button" class="btn btn-sm" onclick={() => (confirmClearSecret = false)}>{t("common.cancel")}</button>
                <button type="button" class="btn btn-danger btn-sm" onclick={clearSecret}>{t("common.delete")}</button>
              </div>
            </div>
          {:else}
            <div class="flex items-center justify-between gap-2">
              <span class="badge"><Icon name="lock" size={11} />{t("profile.hasSecret")}</span>
              <button type="button" class="btn btn-ghost btn-sm text-danger" onclick={() => (confirmClearSecret = true)}>
                {t("profile.clearSecret")}
              </button>
            </div>
          {/if}
        {/if}
      </div>
    {/if}

    <details class="col-span-6 rounded-lg border border-line" bind:open={moreOpen}>
      <summary class="cursor-pointer px-3 py-2 text-sm font-medium text-fg-2 select-none">{t("profile.moreOptions")}</summary>
      <div class="space-y-4 border-t border-line p-3">
        <div>
          <span class="label" id="pf-color">{t("profile.color")}</span>
          <!-- Radyo grubu: ok tuşlarıyla seçilir, yalnız seçili renk sekme sırasındadır -->
          <div
            class="flex flex-wrap items-center gap-2"
            role="radiogroup"
            aria-labelledby="pf-color"
            tabindex="-1"
            onkeydown={(e) => {
              const fwd = e.key === "ArrowRight" || e.key === "ArrowDown";
              if (!fwd && e.key !== "ArrowLeft" && e.key !== "ArrowUp") return;
              e.preventDefault();
              const group = e.currentTarget;
              const opts: (ProfileColor | "")[] = ["", ...PROFILE_COLORS];
              const step = (e.key === "ArrowRight" || e.key === "ArrowLeft") && isRtl() ? (fwd ? -1 : 1) : fwd ? 1 : -1;
              f.color = opts[(opts.indexOf(f.color) + step + opts.length) % opts.length];
              void tick().then(() => group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
            }}
          >
            <button
              type="button"
              role="radio"
              aria-checked={f.color === ""}
              tabindex={f.color === "" ? 0 : -1}
              class="btn btn-sm {f.color === '' ? 'btn-primary' : ''}"
              onclick={() => (f.color = "")}
            >
              {t("profile.colorNone")}
            </button>
            {#each PROFILE_COLORS as c (c)}
              <button
                type="button"
                role="radio"
                aria-checked={f.color === c}
                tabindex={f.color === c ? 0 : -1}
                aria-label={t(`profile.color_${c}`)}
                title={t(`profile.color_${c}`)}
                class="size-6 rounded-full {COLOR_CLASS[c]} ring-offset-2 ring-offset-surface {f.color === c ? 'ring-2 ring-fg' : ''}"
                onclick={() => (f.color = c)}
              ></button>
            {/each}
          </div>
          <p class="help">{t("profile.colorHelp")}</p>
        </div>
        <label class="check">
          <input type="checkbox" bind:checked={f.favorite} />
          {t("profile.favorite")}
        </label>
        {#if isSsh}
          <div class="space-y-2">
            <label class="label" for="pf-proxy-kind">{tr("profile.proxy", "Proxy")}</label>
            <select
              id="pf-proxy-kind"
              class="field"
              value={f.proxyKind}
              onchange={(e) => onProxyKindChange(e.currentTarget.value as ProxyKind | "")}
            >
              <option value="">{tr("profile.proxyNone", "None")}</option>
              <option value="http">{tr("profile.proxyHttp", "HTTP")}</option>
              <option value="socks5">{tr("profile.proxySocks5", "SOCKS5")}</option>
            </select>
            {#if f.proxyKind}
              <div class="grid grid-cols-6 gap-2">
                <div class="col-span-4">
                  <input
                    id="pf-proxy-host"
                    class="field font-mono text-xs"
                    dir="ltr"
                    bind:value={f.proxyHost}
                    placeholder={tr("profile.proxyHost", "Proxy host")}
                    aria-label={tr("profile.proxyHost", "Proxy host")}
                    spellcheck="false"
                    aria-invalid={!!err("proxyHost")}
                    aria-describedby={err("proxyHost") ? "pf-proxy-host-err" : undefined}
                  />
                  {#if err("proxyHost")}<p id="pf-proxy-host-err" class="field-error" role="alert">{err("proxyHost")}</p>{/if}
                </div>
                <div class="col-span-2">
                  <input
                    id="pf-proxy-port"
                    class="field font-mono text-xs"
                    dir="ltr"
                    type="number"
                    min="1"
                    max="65535"
                    bind:value={f.proxyPort}
                    placeholder={tr("profile.proxyPort", "Port")}
                    aria-label={tr("profile.proxyPort", "Port")}
                    aria-invalid={!!err("proxyPort")}
                    aria-describedby={err("proxyPort") ? "pf-proxy-port-err" : undefined}
                  />
                  {#if err("proxyPort")}<p id="pf-proxy-port-err" class="field-error" role="alert">{err("proxyPort")}</p>{/if}
                </div>
                <div class="col-span-6">
                  <input
                    id="pf-proxy-user"
                    class="field font-mono text-xs"
                    dir="ltr"
                    bind:value={f.proxyUsername}
                    maxlength="64"
                    placeholder={tr("profile.proxyUser", "Username (optional)")}
                    aria-label={tr("profile.proxyUser", "Username (optional)")}
                    spellcheck="false"
                    autocomplete="off"
                  />
                </div>
              </div>
            {/if}
          </div>
          <div class="grid grid-cols-2 gap-3">
            <label class="check">
              <input type="checkbox" bind:checked={f.forwardAgent} />
              {tr("profile.forwardAgent", "Forward SSH agent (-A)")}
            </label>
            <label class="check">
              <input type="checkbox" bind:checked={f.compression} />
              {tr("profile.compression", "Compression (-C)")}
            </label>
          </div>
          <div>
            <label class="label" for="pf-keepalive">{tr("profile.keepaliveSecs", "KeepAlive interval (seconds)")}</label>
            <input
              id="pf-keepalive"
              class="field w-36 font-mono text-xs"
              dir="ltr"
              type="number"
              min="0"
              max="3600"
              placeholder="30"
              bind:value={f.keepaliveSecs}
              aria-invalid={!!err("keepaliveSecs")}
              aria-describedby={err("keepaliveSecs") ? "pf-keepalive-err pf-keepalive-help" : "pf-keepalive-help"}
            />
            {#if err("keepaliveSecs")}<p id="pf-keepalive-err" class="field-error" role="alert">{err("keepaliveSecs")}</p>{/if}
            <p id="pf-keepalive-help" class="help">{tr("profile.keepaliveHelp", "Empty = 30s default, 0 = disabled, 5–3600s.")}</p>
          </div>
          <div>
            <label class="label" for="pf-startup">{t("profile.startupCommand")}</label>
            <input
              id="pf-startup"
              class="field font-mono text-xs"
              dir="ltr"
              bind:value={f.startupCommand}
              placeholder="cd /srv/app && tmux attach"
              spellcheck="false"
              autocomplete="off"
              aria-invalid={!!err("startupCommand")}
              aria-describedby={err("startupCommand") ? "pf-startup-err pf-startup-help" : "pf-startup-help"}
            />
            {#if err("startupCommand")}<p id="pf-startup-err" class="field-error" role="alert">{err("startupCommand")}</p>{/if}
            <p id="pf-startup-help" class="help">{t("profile.startupHelp")}</p>
          </div>
          <fieldset>
            <legend class="label">{t("profile.tunnels")}</legend>
            {#each f.tunnels as r, i (i)}
              <div class="mb-2 flex flex-wrap items-center gap-1.5" dir="ltr">
                <select class="field w-auto" bind:value={r.kind} aria-label={t("forwards.kind")}>
                  <option value="local">-L</option>
                  <option value="remote">-R</option>
                  <option value="dynamic">-D</option>
                </select>
                <input
                  class="field w-20 font-mono text-xs"
                  dir="ltr"
                  inputmode="numeric"
                  bind:value={r.bindPort}
                  placeholder="8080"
                  aria-label={t("profile.tunnelBindPort")}
                  aria-invalid={tried && parsePort(r.bindPort) === null}
                />
                {#if r.kind !== "dynamic"}
                  <span class="text-muted" aria-hidden="true">→</span>
                  <input
                    class="field min-w-0 flex-1 font-mono text-xs"
                    dir="ltr"
                    bind:value={r.destHost}
                    placeholder="localhost"
                    spellcheck="false"
                    aria-label={t("profile.tunnelDestHost")}
                    aria-invalid={tried && !r.destHost.trim()}
                  />
                  <input
                    class="field w-20 font-mono text-xs"
                    dir="ltr"
                    inputmode="numeric"
                    bind:value={r.destPort}
                    placeholder="80"
                    aria-label={t("profile.tunnelDestPort")}
                    aria-invalid={tried && parsePort(r.destPort) === null}
                  />
                {/if}
                <button type="button" class="btn-icon" aria-label={t("profile.removeTunnel")} title={t("profile.removeTunnel")} onclick={() => f.tunnels.splice(i, 1)}>
                  <Icon name="x" size={14} />
                </button>
              </div>
            {/each}
            {#if err("tunnels")}<p class="field-error" role="alert">{err("tunnels")}</p>{/if}
            <button
              type="button"
              class="btn btn-sm"
              disabled={f.tunnels.length >= 20}
              onclick={() => f.tunnels.push({ kind: "local", bindHost: "127.0.0.1", bindPort: "", destHost: "localhost", destPort: "" })}
            >
              <Icon name="plus" size={12} />{t("profile.addTunnel")}
            </button>
            <p class="help">{t("profile.tunnelsHelp")}</p>
          </fieldset>
        {/if}
      </div>
    </details>
  </form>

  {#snippet footer()}
    <button type="button" class="btn" onclick={requestClose}>{t("common.dismiss")}</button>
    <button type="button" class="btn" disabled={busy} onclick={() => void doSave(true)}>
      <Icon name="plug" size={14} />{tr("profile.saveAndConnect", "Save & Connect")}
    </button>
    <button type="submit" form="profile-form" class="btn btn-primary" disabled={busy}>{t("common.save")}</button>
  {/snippet}
</Modal>
